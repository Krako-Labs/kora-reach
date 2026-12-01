import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { WorkspacePolicy } from "../src/workspace-policy.js";
import { FileService } from "../src/file-service.js";
import { inspectIsolatedTaskAccess, inspectIsolatedArtifactSnapshot, closeArtifactSnapshotProbes, taskAccessProbeStatus, closeTaskAccessProbes } from "../src/task-access-isolation.js";
import { taskAccessWorkerRequestSchema, ARTIFACT_SNAPSHOT_OUTPUT_BYTES, type TaskAccessWorkerRequest } from "../src/task-access-protocol.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const spawnSpy = vi.mocked(spawn);
const groups = new Set<number>();
const children: FakeChild[] = [];
const cleanup: Array<() => Promise<void>> = [];

class FakeChild extends EventEmitter {
  readonly pid = 2_000_000_000 + children.length;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  input = "";
  constructor() {
    super();
    groups.add(-this.pid);
    this.stdin.on("data", data => { this.input += String(data); });
  }
  request(): TaskAccessWorkerRequest { return taskAccessWorkerRequestSchema.parse(JSON.parse(this.input)); }
  response(extra: Record<string, unknown> = {}) {
    const request = this.request();
    return { version: 1, nonce: request.nonce, result: {
      operation: request.task.operation, state: "observed", reason: "directory_sample_read",
      policy: "admitted", observation: "directory_open_and_one_entry_or_eof", operationVerified: true,
      sampledEntries: 1, recursiveCoverageVerified: false, ...extra,
    } };
  }
  close(code = 0, groupRemains = false) {
    this.exitCode = code;
    if (!groupRemains) groups.delete(-this.pid);
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  spawnSpy.mockReset();
  spawnSpy.mockImplementation(() => {
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ChildProcess;
  });
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal === 0 && !groups.has(pid)) throw Object.assign(Error("gone"), { code: "ESRCH" });
    return true;
  });
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    groups.delete(-child.pid);
    if (child.exitCode === null) child.close(1);
  }
  await vi.advanceTimersByTimeAsync(200);
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "reach-task-supervisor-")));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const file = path.join(root, "policy.json");
  await writeFile(file, JSON.stringify({ version: 2, mode: "restricted", roots: [workspace], allowExecution: true }), { mode: 0o600 });
  await writeFile(path.join(workspace, "ordinary.txt"), "independent actual file");
  const config = loadConfig({ MCP_AUTH_TOKEN: "synthetic-supervisor-only",
    MCP_DEFAULT_CWD: workspace, KRAKO_REACH_POLICY_FILE: file,
    KRAKO_REACH_STATE_DIR: path.join(root, "state"), MCP_OAUTH_STATE_FILE: path.join(root, "oauth.json") }, root);
  const policy = new WorkspacePolicy(config);
  const files = new FileService({ policy, defaultCwd: workspace,
    maxChunkBytes: 4096, maxEditFileBytes: 4096, maxOutputBytes: 4096 });
  cleanup.push(async () => {
    expect(await closeTaskAccessProbes(files)).toEqual({ active: 0, queued: 0, unreaped: 0 });
    await rm(root, { recursive: true, force: true });
  });
  return { root, workspace, file, config, files };
}

describe("task access supervisor lifetime boundaries", () => {
  it("bounds distinct pending tasks, deduplicates repeats, and retains both unreaped slots", async () => {
    const f = await fixture();
    const request = (name: string) => inspectIsolatedTaskAccess(f.config, f.files,
      { operation: "list_directory", path: path.join(f.workspace, name) });
    const first = request("first");
    const second = request("second");
    const queued = Array.from({ length: 8 }, (_, index) => request("queued-" + index));
    await vi.advanceTimersByTimeAsync(0);
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    expect(taskAccessProbeStatus(f.files)).toEqual({ active: 2, queued: 8, unreaped: 0 });
    expect(await request("over-capacity")).toMatchObject({ reason: "probe_capacity_exceeded", childStarted: false,
      recheckAfter: "probe_capacity_available", retryable: false });
    const duplicate = request("first");
    await vi.advanceTimersByTimeAsync(3601);
    const results = await Promise.all([first, second, duplicate, ...queued]);
    expect(results.slice(0, 3).every(result => result.childCleanupVerified === false)).toBe(true);
    expect(taskAccessProbeStatus(f.files)).toEqual({ active: 2, queued: 0, unreaped: 2 });
    expect(await request("first")).toMatchObject({ reason: "probe_still_running", childCleanupVerified: false,
      recheckAfter: "probe_cleanup_verified", nextAction: "continue_independent_approved_work", retryable: false });
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    expect(process.kill).toHaveBeenCalledWith(-children[0]!.pid, "SIGTERM");
    expect(process.kill).toHaveBeenCalledWith(-children[0]!.pid, "SIGKILL");
  });

  it("does not call leader close group cleanup, and allows unrelated real file work", async () => {
    const f = await fixture();
    const task = { operation: "list_directory" as const, path: f.workspace };
    const result = inspectIsolatedTaskAccess(f.config, f.files, task);
    await vi.advanceTimersByTimeAsync(0);
    const child = children[0]!;
    child.stdout.write(JSON.stringify(child.response()));
    child.close(0, true);
    expect(taskAccessProbeStatus(f.files)).toEqual({ active: 1, queued: 0, unreaped: 1 });
    await vi.advanceTimersByTimeAsync(3601);
    const timedOut = await result;
    expect(timedOut).toMatchObject({ operationVerified: false, childCleanupVerified: false });
    expect(await inspectIsolatedTaskAccess(f.config, f.files, task)).toMatchObject({ reason: "probe_still_running" });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const info = await f.files.getInfo(path.join(f.workspace, "ordinary.txt"));
    expect(info.type).toBe("file");
    expect(await readFile(path.join(f.workspace, "ordinary.txt"), "utf8")).toBe("independent actual file");
    groups.delete(-child.pid);
    await vi.advanceTimersByTimeAsync(101);
    expect(taskAccessProbeStatus(f.files)).toEqual({ active: 0, queued: 0, unreaped: 0 });
    expect(timedOut.childCleanupVerified).toBe(false); // no late rewriting of reported evidence
  });

  it.each(["wrong_nonce", "unknown_field", "oversized"])("rejects %s output without claiming completion", async variant => {
    const f = await fixture();
    const pending = inspectIsolatedTaskAccess(f.config, f.files, { operation: "list_directory", path: f.workspace });
    await vi.advanceTimersByTimeAsync(0);
    const child = children[0]!;
    const value = child.response(variant === "unknown_field" ? { secretPath: "/private/synthetic" } : {});
    if (variant === "wrong_nonce") value.nonce = "00000000-0000-4000-8000-000000000000";
    child.stdout.write(variant === "oversized" ? "x".repeat(8193) : JSON.stringify(value));
    child.close(0);
    expect(await pending).toMatchObject({ state: "unknown", reason: "probe_output_rejected",
      operationVerified: false, childCleanupVerified: true });
  });

  it("rejects a late positive observation after a policy edit", async () => {
    const f = await fixture();
    const pending = inspectIsolatedTaskAccess(f.config, f.files, { operation: "list_directory", path: f.workspace });
    await vi.advanceTimersByTimeAsync(0);
    const child = children[0]!;
    await writeFile(f.file, JSON.stringify({ version: 2, mode: "restricted", roots: [f.workspace], allowExecution: false }));
    child.stdout.write(JSON.stringify(child.response()));
    child.close(0);
    expect(await pending).toMatchObject({ state: "blocked", code: "POLICY_CHANGED", operationVerified: false });
  });

  it("uses a single process-wide capacity across services and closes only the selected service probes", async () => {
    const first = await fixture(), second = await fixture();
    const one = inspectIsolatedTaskAccess(first.config, first.files, { operation: "list_directory", path: first.workspace });
    const two = inspectIsolatedTaskAccess(second.config, second.files, { operation: "list_directory", path: second.workspace });
    const three = inspectIsolatedTaskAccess(second.config, second.files, { operation: "list_directory", path: path.join(second.workspace, "later") });
    await vi.advanceTimersByTimeAsync(0);
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    const closing = closeTaskAccessProbes(first.files);
    expect(process.kill).toHaveBeenCalledWith(-children[0]!.pid, "SIGTERM");
    expect(process.kill).not.toHaveBeenCalledWith(-children[1]!.pid, "SIGTERM");
    children[0]!.close(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(await one).toMatchObject({ reason: "probe_service_closing" });
    expect(await closing).toEqual({ active: 0, queued: 0, unreaped: 0 });
    expect(spawnSpy).toHaveBeenCalledTimes(3);
    for (const child of children.slice(1)) { child.stdout.write(JSON.stringify(child.response())); child.close(0); }
    await Promise.all([two, three]);
    expect(await inspectIsolatedTaskAccess(first.config, first.files, { operation: "list_directory", path: first.workspace }))
      .toMatchObject({ reason: "probe_service_closing", childStarted: false });
  });

  it("rejects unknown worker context and path/config overrides before execution", () => {
    expect(() => taskAccessWorkerRequestSchema.parse({ version: 1, nonce: "invalid", context: {
      defaultCwd: "/fixture", reachStateDirectory: "/fixture/state", oauthStateFile: "/fixture/oauth",
      authToken: "not-allowed", workerPath: "/untrusted",
    }, policy: null, task: { operation: "list_directory", path: "/fixture" } })).toThrow();
    expect(spawnSpy).not.toHaveBeenCalled();
  });
});

describe("private artifact supervisor bounds", () => {
  it.each(["traversal", "absolute", "oversized"])("rejects %s snapshot output and reaps its child", async variant => {
    const f = await fixture();
    const pending = inspectIsolatedArtifactSnapshot(f.config, f.files,
      { operation: "artifact_scan", path: f.workspace, ignoredRoot: path.join(f.root, "state") }, {});
    await vi.advanceTimersByTimeAsync(0);
    const child = children[0]!;
    const response = { version: 1, nonce: child.request().nonce, result: {
      operation: "artifact_scan", policy: "admitted", observation: "artifact_metadata_snapshot",
      operationVerified: false, state: "observed", reason: "snapshot_complete", coverage: "complete",
      entries: [{ relativePath: variant === "absolute" ? f.workspace : "../outside.txt", modifiedMs: 1, size: 1 }],
    } };
    child.stdout.write(variant === "oversized" ? "x".repeat(ARTIFACT_SNAPSHOT_OUTPUT_BYTES + 1) : JSON.stringify(response));
    child.close();
    expect(await pending).toMatchObject({ complete: false, entries: [], reason: "probe_output_rejected", childCleanupVerified: true });
    expect(taskAccessProbeStatus(f.files)).toEqual({ active: 0, queued: 0, unreaped: 0 });
  });

  it("closes an artifact owner before the first queue turn without closing the diagnostic service", async () => {
    const f = await fixture(), owner = {};
    const snapshot = inspectIsolatedArtifactSnapshot(f.config, f.files,
      { operation: "artifact_scan", path: f.workspace, ignoredRoot: path.join(f.root, "state") }, owner);
    await closeArtifactSnapshotProbes(f.files, owner);
    expect(await snapshot).toMatchObject({ complete: false, reason: "probe_service_closing" });
    expect(spawnSpy).not.toHaveBeenCalled();
    const diagnostic = inspectIsolatedTaskAccess(f.config, f.files, { operation: "list_directory", path: f.workspace });
    await vi.advanceTimersByTimeAsync(0);
    const child = children[0]!;
    child.stdout.write(JSON.stringify(child.response()));
    child.close();
    expect(await diagnostic).toMatchObject({ state: "observed", childCleanupVerified: true });
  });
});
