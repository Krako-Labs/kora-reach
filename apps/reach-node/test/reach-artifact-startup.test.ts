import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createServices } from "../src/mcp-server.js";
import { ReachJobManager } from "../src/reach-job-manager.js";
import { atomicJson } from "../src/reach-durability.js";
import { closeTaskAccessProbes } from "../src/task-access-isolation.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile), rename: vi.fn(actual.rename) };
});
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock("../src/reach-durability.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/reach-durability.js")>();
  return { ...actual, atomicJson: vi.fn(actual.atomicJson) };
});
const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const actualSpawn = (await vi.importActual<typeof import("node:child_process")>("node:child_process")).spawn;
const actualAtomicJson = (await vi.importActual<typeof import("../src/reach-durability.js")>("../src/reach-durability.js")).atomicJson;

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it("serializes startup reconciliation and artifact commits so an older atomic rename cannot regress another job", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "reach-artifact-startup-")));
  const workspace = path.join(root, "workspace"), state = path.join(root, "state");
  await mkdir(workspace); await mkdir(state);
  const jobsFile = path.join(state, "jobs.json");
  const first = { id: randomUUID(), runId: randomUUID(), controlKey: "a".repeat(64), command: "never replay A",
    cwd: workspace, status: "succeeded", recovery: "terminal", exitCode: 0,
    startedAt: "2026-12-01T00:00:01.000Z", endedAt: "2026-12-01T00:00:02.000Z",
    artifacts: [], baseline: [], baselineComplete: true, artifactDiscovery: { state: "pending" } };
  const second = { id: randomUUID(), runId: randomUUID(), controlKey: "b".repeat(64), command: "never replay B",
    cwd: workspace, status: "running", recovery: "attached", startedAt: "2026-12-01T00:00:00.000Z",
    artifacts: [], baseline: [], baselineComplete: false, artifactDiscovery: { state: "unavailable" } };
  const secondResult = path.join(state, "runs", second.id, "result.json");
  await mkdir(path.dirname(secondResult), { recursive: true });
  await writeFile(secondResult, JSON.stringify({ jobId: second.id, runId: second.runId,
    status: "succeeded", exitCode: 0, signal: null, endedAt: "2026-12-01T00:00:03.000Z" }));
  await writeFile(jobsFile, JSON.stringify({ version: 2, jobs: [first, second] }));
  const config = loadConfig({ MCP_AUTH_TOKEN: "synthetic-startup-test", MCP_DEFAULT_CWD: workspace,
    KRAKO_REACH_STATE_DIR: state }, root);
  const services = createServices(config);
  const workerClosed = gate(), staleSerialized = gate(), terminalCommitted = gate();
  let artifactCommitStarted = false, delayedResult = false, staleRenameObserved = false;
  let jobs: ReachJobManager | undefined;
  const containsStaleSecond = (value: unknown) => {
    const rows = (value as { jobs?: Array<{ id: string; status: string; artifactDiscovery?: { state: string } }> }).jobs;
    return rows?.find(job => job.id === first.id)?.artifactDiscovery?.state === "available"
      && rows.find(job => job.id === second.id)?.status === "running";
  };

  vi.mocked(spawn).mockImplementation((command, args, options) => {
    const child = actualSpawn(command, args as string[], options!);
    if ((args as string[]).some(arg => /task-access-worker\.[jt]s$/.test(arg))) child.once("close", workerClosed.resolve);
    return child;
  });
  vi.mocked(atomicJson).mockImplementation(async (target, value) => {
    if (target === jobsFile && containsStaleSecond(value)) artifactCommitStarted = true;
    await actualAtomicJson(target, value);
  });
  vi.mocked(readFile).mockImplementation(async (target, options) => {
    if (String(target) === secondResult && !delayedResult) {
      delayedResult = true;
      await workerClosed.promise;
      // Drain the worker response and its promise continuations. With serialized
      // startup the artifact commit is queued; with the old code it has started.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (artifactCommitStarted) await staleSerialized.promise;
    }
    return actualFs.readFile(target, options);
  });
  vi.mocked(rename).mockImplementation(async (source, target) => {
    if (String(target) !== jobsFile) return actualFs.rename(source, target);
    const value = JSON.parse(await actualFs.readFile(source, "utf8"));
    if (containsStaleSecond(value)) {
      staleRenameObserved = true;
      staleSerialized.resolve();
      // Force the old snapshot to rename AFTER the second terminal commit.
      await terminalCommitted.promise;
      return actualFs.rename(source, target);
    }
    await actualFs.rename(source, target);
    if (value.jobs.find((job: { id: string; status: string }) => job.id === second.id)?.status === "succeeded") {
      terminalCommitted.resolve();
    }
  });

  let watchdog: NodeJS.Timeout | undefined;
  const opening = ReachJobManager.open(config, services.processManager, services.fileService);
  try {
    jobs = await Promise.race([opening, new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(Error("Startup ordering fixture did not finish")), 5000);
    })]);
    await expect.poll(async () => {
      const stored = JSON.parse(await actualFs.readFile(jobsFile, "utf8"));
      return stored.jobs.find((job: { id: string; artifactDiscovery?: { state: string } }) => job.id === first.id)?.artifactDiscovery?.state;
    }, { timeout: 5000 }).toBe("available");
    const stored = JSON.parse(await actualFs.readFile(jobsFile, "utf8"));
    expect((await jobs.get(second.id)).status).toBe("succeeded");
    expect(stored.jobs.find((job: { id: string }) => job.id === second.id))
      .toMatchObject({ status: "succeeded", recovery: "terminal" });
    expect(staleRenameObserved).toBe(false);
    expect(vi.mocked(spawn).mock.calls.every(([, args]) =>
      (args as string[]).some(arg => /task-access-worker\.[jt]s$/.test(arg)))).toBe(true);
    console.log(JSON.stringify({ fixture: "startup-atomic-rename-ordering", terminalMemoryAndDiskAgree: true,
      staleSnapshotCommitted: false, commandReplayed: false }));
  } finally {
    if (watchdog) clearTimeout(watchdog);
    workerClosed.resolve(); staleSerialized.resolve(); terminalCommitted.resolve();
    jobs ??= await opening.catch(() => undefined);
    await jobs?.close();
    await closeTaskAccessProbes(services.fileService);
    await services.processManager.shutdown();
    vi.mocked(readFile).mockImplementation(actualFs.readFile);
    vi.mocked(rename).mockImplementation(actualFs.rename);
    vi.mocked(atomicJson).mockImplementation(actualAtomicJson);
    vi.mocked(spawn).mockImplementation(actualSpawn);
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
