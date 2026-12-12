import { spawn, execFileSync, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createServices } from "../src/mcp-server.js";
import { ReachJobManager } from "../src/reach-job-manager.js";
import { closeTaskAccessProbes, inspectIsolatedArtifactSnapshot, inspectIsolatedTaskAccess,
  taskAccessProbeStatus } from "../src/task-access-isolation.js";
import { taskAccessSchema } from "../src/task-access.js";
import { ARTIFACT_SNAPSHOT_MAX_ENTRIES, TASK_ACCESS_OUTPUT_BYTES } from "../src/task-access-protocol.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const actualSpawn = (await vi.importActual<typeof import("node:child_process")>("node:child_process")).spawn;
const spawnSpy = vi.mocked(spawn);
const cleanup: Array<() => Promise<void>> = [];
const native = it.skipIf(process.platform === "win32");
beforeEach(() => { spawnSpy.mockReset(); spawnSpy.mockImplementation(actualSpawn); });
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
});

async function fixture(restricted = false) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "reach-artifact-isolation-")));
  const first = path.join(root, "first"), second = path.join(root, "second"), state = path.join(root, "state");
  await Promise.all([first, second].map(directory => mkdir(directory)));
  const policyFile = path.join(root, "policy.json");
  if (restricted) await writeFile(policyFile, JSON.stringify({ version: 2, mode: "restricted",
    roots: [first, second], allowExecution: true }));
  const config = loadConfig({ MCP_AUTH_TOKEN: "synthetic-artifact-test", MCP_DEFAULT_CWD: first,
    KRAKO_REACH_STATE_DIR: state, ...(restricted ? { KRAKO_REACH_POLICY_FILE: policyFile } : {}) }, root);
  const services = createServices(config);
  const managers = new Set<ReachJobManager>();
  async function create() {
    const jobs = await ReachJobManager.open(config, services.processManager, services.fileService);
    managers.add(jobs); return jobs;
  }
  const jobs = await create();
  async function close(manager: ReachJobManager) { await manager.close(); managers.delete(manager); }
  cleanup.push(async () => {
    for (const manager of managers) {
      for (const job of manager.list()) if (job.status === "running") await manager.stop(job.id).catch(() => undefined);
      await manager.close();
    }
    expect(await closeTaskAccessProbes(services.fileService)).toEqual({ active: 0, queued: 0, unreaped: 0 });
    await services.processManager.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return { root, first, second, state, policyFile, config, services, jobs, create, close };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function persisted(f: Fixture, id: string) {
  return JSON.parse(await readFile(path.join(f.state, "jobs.json"), "utf8")).jobs.find((job: { id: string }) => job.id === id);
}
async function terminal(jobs: ReachJobManager, id: string) {
  await expect.poll(async () => (await jobs.get(id)).status, { timeout: 5000 }).toBe("succeeded");
  return jobs.get(id);
}

// Only this temp source copy changes. The real supervisor still creates,
// deadlines, fences, and reaps the worker. The worker blocks in native FIFO
// open(), not in a mocked unresolved JavaScript promise.
async function nativeFault(f: Fixture, phase: "scan" | "after_snapshot" | "final_scan" | "final_snapshot" = "scan") {
  const source = path.join(f.root, "worker-source");
  const extension = fileURLToPath(import.meta.url).endsWith(".ts") ? ".ts" : ".js";
  await cp(fileURLToPath(new URL("../src", import.meta.url)), source, { recursive: true });
  await writeFile(path.join(f.root, "package.json"), '{"type":"module"}');
  await symlink(fileURLToPath(new URL(extension === ".ts" ? "../node_modules" : "../../node_modules", import.meta.url)), path.join(f.root, "node_modules"), "junction");
  const fifo = path.join(f.root, "native.fifo"), armed = path.join(f.root, "armed"), ready = path.join(f.root, "ready");
  execFileSync("mkfifo", [fifo]);
  const worker = path.join(source, "task-access-worker" + extension);
  let code = await readFile(worker, "utf8");
  const block = [
    'if (TARGET === ' + JSON.stringify(f.first) + ' && (await import("node:fs")).existsSync(' + JSON.stringify(armed) + ')' +
      (phase.startsWith("final_") ? ' && (await import("node:fs")).existsSync(' + JSON.stringify(path.join(f.first, "final.txt")) + ')' : '') + ') {',
    'await (await import("node:fs/promises")).unlink(' + JSON.stringify(armed) + ');',
    // Existence must mean a complete JSON payload, including on slower CI filesystems.
    'await (await import("node:fs/promises")).writeFile(' + JSON.stringify(ready + ".tmp") + ', JSON.stringify({ pid: process.pid, entries: ENTRIES }));',
    'await (await import("node:fs/promises")).rename(' + JSON.stringify(ready + ".tmp") + ', ' + JSON.stringify(ready) + ');',
    'const blocked = await (await import("node:fs/promises")).open(' + JSON.stringify(fifo) + ', "r");',
    'await blocked.close();',
    '}',
  ].join("\n") + "\n";
  if (phase === "scan" || phase === "final_scan") {
    const marker = "const listing = await opendir(directory, { bufferSize: 32 });";
    expect(code).toContain(marker);
    code = code.replace(marker, block.replace("TARGET", "directory").replace("ENTRIES", "[]") + marker);
  } else {
    const marker = "if (JSON.stringify(policy.readOnlyProbeSeed()) !== JSON.stringify(request.policy))";
    expect(code).toContain(marker);
    code = code.replace(marker, block.replace("TARGET", '(request.task.operation === "artifact_scan" ? request.task.path : "")')
      .replace("ENTRIES", '"entries" in result ? result.entries : []') + marker);
  }
  await writeFile(worker, code);
  spawnSpy.mockImplementation((command, args, options) => {
    const replaced = (args as string[]).map(arg => arg.endsWith("/task-access-worker" + extension) ? worker : arg);
    return actualSpawn(command, replaced, options as SpawnOptions);
  });
  return {
    async arm() { await writeFile(armed, "armed"); },
    async ready() {
      await expect.poll(() => existsSync(ready), { timeout: 5000 }).toBe(true);
      return JSON.parse(await readFile(ready, "utf8")) as { pid: number; entries: Array<{ relativePath: string }> };
    },
    async release() { const handle = await open(fifo, "w"); await handle.close(); },
  };
}

describe("bounded job artifact discovery", () => {
  native("bounds native baseline I/O without holding another start or classifying old files as new", async () => {
    const f = await fixture();
    const fault = await nativeFault(f);
    await writeFile(path.join(f.first, "preexisting.txt"), "existing");
    await fault.arm();
    const startedAt = Date.now();
    let firstSettled = false;
    const starting = f.jobs.start("printf x >> launches.txt").finally(() => { firstSettled = true; });
    const worker = await fault.ready();
    const other = await f.jobs.start("printf independent > other.txt", f.second);
    await terminal(f.jobs, other.id);
    expect(firstSettled).toBe(false);
    expect(await readFile(path.join(f.second, "other.txt"), "utf8")).toBe("independent");
    const job = await starting;
    const done = await terminal(f.jobs, job.id);
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(done.artifactDiscovery).toMatchObject({ state: "unavailable", reason: "baseline_incomplete" });
    expect(done.artifacts).toEqual([]);
    expect(await readFile(path.join(f.first, "launches.txt"), "utf8")).toBe("x");
    expect(() => process.kill(worker.pid, 0)).toThrow();
    console.log(JSON.stringify({ fixture: "native-baseline-scan", independentJobCompletedBeforeDeadline: true,
      baselineIncomplete: true, oldFilesMisclassified: false, commandLaunches: 1, workerReaped: true }));
  }, 10000);

  native("persists terminal evidence and serves another job while a native final scan is blocked", async () => {
    const f = await fixture();
    const fault = await nativeFault(f, "final_scan");
    const job = await f.jobs.start("sleep 0.7; printf done > final.txt");
    await fault.arm();
    const worker = await fault.ready();
    const done = await terminal(f.jobs, job.id);
    expect(done.artifactDiscovery?.state).toBe("pending");
    expect(await persisted(f, job.id)).toMatchObject({ status: "succeeded", recovery: "terminal" });
    const other = await f.jobs.start("printf independent > other.txt", f.second);
    await terminal(f.jobs, other.id);
    await expect.poll(async () => (await f.jobs.get(job.id)).artifactDiscovery?.state,
      { timeout: 5000 }).toBe("unavailable");
    expect(() => process.kill(worker.pid, 0)).toThrow();
    expect((await f.jobs.get(job.id)).status).toBe("succeeded");
    console.log(JSON.stringify({ fixture: "native-final-scan", terminalPersistedBeforeScan: true,
      getAndIndependentStartCompleted: true, discoveryUnavailable: true, workerReaped: true }));
  }, 10000);

  native("recovers terminal pending discovery after close without replaying the command", async () => {
    const f = await fixture();
    const fault = await nativeFault(f, "final_scan");
    const job = await f.jobs.start("printf x >> launches.txt; sleep 0.7; printf done > final.txt");
    await fault.arm();
    await fault.ready();
    await terminal(f.jobs, job.id);
    expect(await persisted(f, job.id)).toMatchObject({ status: "succeeded", artifactDiscovery: { state: "pending" } });
    await f.close(f.jobs);
    expect(await persisted(f, job.id)).toMatchObject({ status: "succeeded", artifactDiscovery: { state: "pending" } });
    const restored = await f.create();
    expect(await restored.get(job.id)).toMatchObject({ status: "succeeded", runId: job.runId });
    await expect.poll(async () => (await restored.get(job.id)).artifactDiscovery?.state,
      { timeout: 5000 }).toBe("available");
    expect((await restored.get(job.id)).artifacts.map(artifact => artifact.name)).toContain("final.txt");
    expect(await readFile(path.join(f.first, "launches.txt"), "utf8")).toBe("x");
  }, 10000);

  native("close cancels only owned discovery, rejects late preparation, and leaves diagnostics usable", async () => {
    const f = await fixture();
    const fault = await nativeFault(f);
    await fault.arm();
    const starting = f.jobs.start("printf unsafe > never.txt").then(() => "launched", error => String(error));
    const worker = await fault.ready();
    const diagnostic = inspectIsolatedTaskAccess(f.config, f.services.fileService, { operation: "list_directory", path: f.second });
    const at = Date.now();
    await f.close(f.jobs);
    // pregate-literal: timeout=1500 bounds owned artifact-worker cancellation; this path does not connect to a browser.
    expect(Date.now() - at).toBeLessThan(1500);
    expect(await starting).toContain("closed");
    expect(await diagnostic).toMatchObject({ state: "observed", childCleanupVerified: true });
    expect(await inspectIsolatedTaskAccess(f.config, f.services.fileService,
      { operation: "list_directory", path: f.second })).toMatchObject({ state: "observed" });
    expect(existsSync(path.join(f.first, "never.txt"))).toBe(false);
    expect(() => process.kill(worker.pid, 0)).toThrow();
  }, 10000);

  native("rechecks current authority after baseline preparation and refuses a revoked launch", async () => {
    const f = await fixture(true);
    const fault = await nativeFault(f);
    await fault.arm();
    const starting = f.jobs.start("printf unsafe > never.txt").then(() => "launched", error => String(error));
    await fault.ready();
    await writeFile(f.policyFile, JSON.stringify({ version: 2, mode: "restricted", roots: [f.second], allowExecution: true }));
    await fault.release();
    expect(await starting).not.toBe("launched");
    expect(f.jobs.list()).toEqual([]);
    expect(existsSync(path.join(f.first, "never.txt"))).toBe(false);
  }, 10000);

  native("discards a revoked final snapshot without changing the verified runner outcome", async () => {
    const f = await fixture(true);
    const fault = await nativeFault(f, "final_snapshot");
    const job = await f.jobs.start("sleep 0.7; printf done > final.txt");
    await fault.arm();
    await fault.ready();
    await terminal(f.jobs, job.id);
    await writeFile(f.policyFile, JSON.stringify({ version: 2, mode: "restricted", roots: [f.second], allowExecution: true }));
    await fault.release();
    await expect.poll(async () => (await persisted(f, job.id)).artifactDiscovery?.state,
      { timeout: 5000 }).toBe("unavailable");
    expect(await persisted(f, job.id)).toMatchObject({ status: "succeeded", artifacts: [] });
    expect(await f.jobs.get(job.id)).toMatchObject({ status: "succeeded", contentAccess: "withheld", artifacts: [] });
  }, 10000);

  native("follows a stale running snapshot with a final snapshot that sees the last file", async () => {
    const f = await fixture();
    const fault = await nativeFault(f, "after_snapshot");
    const job = await f.jobs.start("printf old > early.txt; while [ ! -f release-command ]; do sleep 0.05; done; printf late > late.txt");
    await fault.arm();
    const old = await fault.ready();
    expect(old.entries.map(entry => entry.relativePath)).not.toContain("late.txt");
    await writeFile(path.join(f.first, "release-command"), "go");
    await terminal(f.jobs, job.id);
    expect((await persisted(f, job.id)).artifactDiscovery?.state).toBe("pending");
    await fault.release();
    await expect.poll(async () => (await f.jobs.get(job.id)).artifactDiscovery?.state, { timeout: 5000 }).toBe("available");
    expect((await f.jobs.get(job.id)).artifacts.map(artifact => artifact.name)).toContain("late.txt");
    console.log(JSON.stringify({ fixture: "running-scan-terminal-race", oldSnapshotExcludedLateFile: true,
      finalSnapshotIncludedLateFile: true, terminalPersistedBeforeDiscovery: true }));
  }, 10000);

  it("keeps the private operation out of public diagnostics and permits bounded metadata above 8 KiB", async () => {
    const f = await fixture();
    const task = { operation: "artifact_scan" as const, path: f.first, ignoredRoot: f.state };
    expect(taskAccessSchema.safeParse(task).success).toBe(false);
    await Promise.all(Array.from({ length: 150 }, (_, i) => writeFile(path.join(f.first, "ordinary-" + i + ".txt"), "existing")));
    const result = await inspectIsolatedArtifactSnapshot(f.config, f.services.fileService, task, {});
    expect(result).toMatchObject({ complete: true, childCleanupVerified: true });
    expect(result.entries).toHaveLength(150);
    expect(Buffer.byteLength(JSON.stringify(result.entries))).toBeGreaterThan(TASK_ACCESS_OUTPUT_BYTES);
    expect(JSON.stringify(result.entries)).not.toContain(f.root);
    expect(taskAccessProbeStatus(f.services.fileService)).toEqual({ active: 0, queued: 0, unreaped: 0 });
  });

  it("does not treat an entry-limited baseline as an empty or complete baseline", async () => {
    const f = await fixture();
    for (let start = 0; start < ARTIFACT_SNAPSHOT_MAX_ENTRIES + 1; start += 100) {
      await Promise.all(Array.from({ length: Math.min(100, ARTIFACT_SNAPSHOT_MAX_ENTRIES + 1 - start) },
        (_, i) => writeFile(path.join(f.first, "old-" + (start + i) + ".txt"), "old")));
    }
    const job = await f.jobs.start("printf generated > new.txt");
    const done = await terminal(f.jobs, job.id);
    expect(done.artifactDiscovery).toMatchObject({ state: "unavailable", reason: "baseline_incomplete" });
    expect(done.artifacts).toEqual([]);
    expect(await persisted(f, job.id)).toMatchObject({ baselineComplete: false, baseline: [] });
  }, 10000);

  it("restores an unmarked legacy baseline conservatively and never replays its command", async () => {
    const f = await fixture();
    await writeFile(path.join(f.first, "preexisting.txt"), "old");
    const job = await f.jobs.start("printf x >> launches.txt; sleep 0.7; printf done > final.txt");
    await f.close(f.jobs);
    const file = path.join(f.state, "jobs.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    delete state.jobs[0].baselineComplete;
    delete state.jobs[0].artifactDiscovery;
    state.jobs[0].baseline = [];
    await writeFile(file, JSON.stringify(state));
    await expect.poll(() => existsSync(path.join(f.state, "runs", job.id, "result.json")), { timeout: 5000 }).toBe(true);
    const restored = await f.create();
    const done = await terminal(restored, job.id);
    expect(done.artifactDiscovery).toMatchObject({ state: "unavailable", reason: "baseline_incomplete" });
    expect(done.artifacts.map(artifact => artifact.name)).not.toContain("preexisting.txt");
    expect(await readFile(path.join(f.first, "launches.txt"), "utf8")).toBe("x");
  }, 10000);
});
