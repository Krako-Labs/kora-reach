import { spawn, execFileSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { FileService } from "../src/file-service.js";
import { AuditUnavailable } from "../src/reach-audit.js";
import { WorkspacePolicy, PolicyDenied } from "../src/workspace-policy.js";
import { manageWorkspacePolicy } from "../src/workspace-policy-management.js";
import { policyRevision } from "../src/workspace-policy-storage.js";
import { inspectIsolatedTaskAccess, closeTaskAccessProbes, taskAccessProbeStatus,
  taskAccessWorkerCommand, taskAccessWorkerEnvironment } from "../src/task-access-isolation.js";
import { observeTaskAccess } from "../src/task-access-worker.js";
import { taskAccessSchema } from "../src/task-access.js";
import { taskAccessWorkerRequestSchema } from "../src/task-access-protocol.js";
import { randomUUID } from "node:crypto";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const actualSpawn = (await vi.importActual<typeof import("node:child_process")>("node:child_process")).spawn;
const spawnSpy = vi.mocked(spawn);
const cleanup: Array<() => Promise<void>> = [];
beforeEach(() => { spawnSpy.mockReset(); spawnSpy.mockImplementation(actualSpawn); });
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(options: { second?: boolean; execution?: boolean } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "reach-task-child-")));
  const first = path.join(root, "first"), second = path.join(root, "second"), state = path.join(root, "owner-state");
  await Promise.all([first, second, state].map(directory => mkdir(directory, { mode: 0o700 })));
  const policyFile = path.join(state, "policy.json");
  await writeFile(policyFile, JSON.stringify({ version: 2, mode: "restricted",
    roots: options.second === false ? [first] : [first, second], allowExecution: options.execution !== false }), { mode: 0o600 });
  const config = loadConfig({ MCP_AUTH_TOKEN: "synthetic-parent-only-token",
    MCP_DEFAULT_CWD: first, KRAKO_REACH_POLICY_FILE: policyFile,
    KRAKO_REACH_STATE_DIR: path.join(first, "private-control"),
    MCP_OAUTH_STATE_FILE: path.join(first, "oauth-state.json"),
  }, root);
  await mkdir(config.reachStateDirectory, { mode: 0o700 });
  await writeFile(path.join(config.reachStateDirectory, "node.json"), "synthetic-private-state", { mode: 0o600 });
  await writeFile(config.oauthStateFile, "synthetic-private-credential", { mode: 0o600 });
  await writeFile(path.join(first, "only-first.txt"), "synthetic readable first");
  await writeFile(path.join(second, "only-second.txt"), "synthetic readable second");
  const policy = new WorkspacePolicy(config);
  const files = new FileService({ policy, defaultCwd: first, maxChunkBytes: 4096,
    maxEditFileBytes: 4096, maxOutputBytes: 4096 });
  cleanup.push(async () => {
    expect(await closeTaskAccessProbes(files)).toEqual({ active: 0, queued: 0, unreaped: 0 });
    await rm(root, { recursive: true, force: true });
  });
  return { root, first, second, policyFile, config, policy, files };
}

describe("isolated read-only task access", () => {
  it("uses the actual FileService cwd and never resolves a target in the parent", async () => {
    const f = await fixture();
    f.config.defaultCwd = f.second;
    const raw = await readFile(f.policyFile);
    const resolve = vi.spyOn(f.files, "resolve").mockImplementation(() => { throw Error("Parent target I/O"); });
    const policyPath = vi.spyOn(f.policy, "path").mockImplementation(() => { throw Error("Parent target I/O"); });
    const result = await inspectIsolatedTaskAccess(f.config, f.files, { operation: "read_file", path: "only-first.txt" });
    expect(result).toMatchObject({ state: "observed", operationVerified: true, sampledBytes: 1,
      isolation: "child_process", childCleanupVerified: true });
    expect(resolve).not.toHaveBeenCalled();
    expect(policyPath).not.toHaveBeenCalled();
    expect(await readFile(f.policyFile)).toEqual(raw);
    const options = spawnSpy.mock.calls[0]![2]!;
    expect(options.cwd).toBe(path.dirname(process.execPath));
    expect(options.cwd).not.toBe(f.first);
  });

  it("preserves listing and eligibility semantics, creates no file, and emits no path or contents", async () => {
    const f = await fixture();
    const destination = path.join(f.first, "never-created.txt");
    const results = await Promise.all([
      inspectIsolatedTaskAccess(f.config, f.files, { operation: "list_directory", path: f.first }),
      inspectIsolatedTaskAccess(f.config, f.files, { operation: "shell_workdir", path: f.second }),
      inspectIsolatedTaskAccess(f.config, f.files, { operation: "create_file", path: destination }),
    ]);
    expect(results[0]).toMatchObject({ state: "observed", operationVerified: true, childCleanupVerified: true });
    expect(results[1]).toMatchObject({ state: "eligible", operationVerified: false });
    expect(results[2]).toMatchObject({ state: "eligible", operationVerified: false, reason: "creation_not_attempted" });
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.stringify(results)).not.toContain(f.root);
    expect(JSON.stringify(results)).not.toContain("synthetic readable");
  });

  it("retains protected control paths, explicit host execution and outside-root denials", async () => {
    const f = await fixture({ execution: false });
    const results = await Promise.all([
      inspectIsolatedTaskAccess(f.config, f.files, { operation: "read_file", path: path.join(f.config.reachStateDirectory, "node.json") }),
      inspectIsolatedTaskAccess(f.config, f.files, { operation: "read_file", path: f.config.oauthStateFile }),
      inspectIsolatedTaskAccess(f.config, f.files, { operation: "read_file", path: path.join(f.root, "outside") }),
      inspectIsolatedTaskAccess(f.config, f.files, { operation: "shell_workdir", path: f.first }),
    ]);
    expect(results.map(result => result.state)).toEqual(["blocked", "blocked", "blocked", "blocked"]);
    expect(results.map(result => result.scopeReason)).toEqual(["control_state", "control_state", "outside_workspace", "execution_disabled"]);
    expect(results.every(result => result.childCleanupVerified === true)).toBe(true);
  });

  it("rejects a replacement legacy root instead of capturing a fresh approval", async () => {
    const f = await fixture();
    await rename(f.first, path.join(f.root, "original-first"));
    await mkdir(f.first);
    await writeFile(path.join(f.first, "replacement.txt"), "unapproved replacement");
    const result = await inspectIsolatedTaskAccess(f.config, f.files, { operation: "list_directory", path: f.first });
    expect(result).toMatchObject({ state: "blocked", scopeReason: "root_identity_changed", operationVerified: false });
  });

  it("rejects a retargeted legacy alias even when its new destination is another approved root", async () => {
    const f = await fixture();
    const alias = path.join(f.root, "alias");
    await symlink(f.first, alias);
    await writeFile(f.policyFile, JSON.stringify({ version: 2, mode: "restricted",
      roots: [alias, f.second], allowExecution: true }));
    const policy = new WorkspacePolicy(f.config);
    const files = new FileService({ policy, defaultCwd: alias, maxChunkBytes: 4096, maxEditFileBytes: 4096, maxOutputBytes: 4096 });
    cleanup.push(async () => { expect(await closeTaskAccessProbes(files)).toEqual({ active: 0, queued: 0, unreaped: 0 }); });
    await rm(alias);
    await symlink(f.second, alias);
    expect(await inspectIsolatedTaskAccess(f.config, files, { operation: "list_directory", path: alias }))
      .toMatchObject({ state: "blocked", scopeReason: "root_identity_changed" });
  });

  it("does not let a fresh child accept an unmanaged edit or a failed parent policy audit", async () => {
    const f = await fixture({ second: false });
    const raw = await readFile(f.policyFile, "utf8");
    await writeFile(f.policyFile, JSON.stringify({ version: 2, mode: "restricted", roots: [f.second], allowExecution: true }));
    expect(await inspectIsolatedTaskAccess(f.config, f.files, { operation: "list_directory", path: f.second }))
      .toMatchObject({ state: "blocked", code: "POLICY_CHANGED", childStarted: false });
    expect(spawnSpy).not.toHaveBeenCalled();
    await writeFile(f.policyFile, raw);
    f.policy.observeChanges(() => { throw new AuditUnavailable(); });
    await manageWorkspacePolicy({ action: "grant", policyFile: f.policyFile, approvePath: f.second,
      expectedRevision: policyRevision(raw) });
    expect(await inspectIsolatedTaskAccess(f.config, f.files, { operation: "list_directory", path: f.second }))
      .toMatchObject({ state: "blocked", code: "AUDIT_UNAVAILABLE", childStarted: false });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("fences a child seed against owner revocation at startup and during a live observation", async () => {
    const f = await fixture({ second: false });
    await manageWorkspacePolicy({ action: "grant", policyFile: f.policyFile, approvePath: f.second,
      expectedRevision: policyRevision(await readFile(f.policyFile, "utf8")) });
    const seed = f.policy.readOnlyProbeSeed();
    const childPolicy = new WorkspacePolicy(f.config, seed);
    const request = taskAccessWorkerRequestSchema.parse({ version: 1, nonce: randomUUID(),
      context: { defaultCwd: f.first, reachPolicyFile: f.policyFile,
        reachStateDirectory: f.config.reachStateDirectory, oauthStateFile: f.config.oauthStateFile },
      policy: seed, task: { operation: "list_directory", path: f.second } });
    const before = await readFile(f.policyFile, "utf8");
    await manageWorkspacePolicy({ action: "revoke", policyFile: f.policyFile, approvePath: f.second,
      expectedRevision: policyRevision(before) });
    expect(() => childPolicy.readOnlyProbeSeed()).toThrow(PolicyDenied);
    expect(await observeTaskAccess(request)).toMatchObject({ state: "blocked", code: "POLICY_CHANGED", operationVerified: false });
    expect(await inspectIsolatedTaskAccess(f.config, f.files, taskAccessSchema.parse(request.task)))
      .toMatchObject({ state: "blocked", scopeReason: "outside_workspace" });
  });

  it("rechecks the caller grant before returning a deduplicated observation", async () => {
    const f = await fixture();
    let checks = 0;
    const auth = { method: "static_bearer" as const, checkCurrentGrant: async () => ++checks < 3 };
    const result = await inspectIsolatedTaskAccess(f.config, f.files, { operation: "read_file", path: "only-first.txt" }, auth);
    expect(result).toMatchObject({ state: "unknown", reason: "authorization_unverified", operationVerified: false });
    expect(checks).toBe(3);
  });

  it("uses fixed source/built entrypoints and strips tokens, loader options and unrelated environment", async () => {
    vi.stubEnv("MCP_AUTH_TOKEN", "never-pass-fixture-token");
    vi.stubEnv("MCP_OAUTH_APPROVAL_KEY", "never-pass-fixture-approval");
    vi.stubEnv("NODE_OPTIONS", "--require=/untrusted-fixture");
    vi.stubEnv("NODE_PATH", "/untrusted-fixture");
    vi.stubEnv("UNRELATED_PROVIDER_KEY", "never-pass-fixture-provider");
    const env = taskAccessWorkerEnvironment();
    for (const name of ["MCP_AUTH_TOKEN", "MCP_OAUTH_APPROVAL_KEY", "NODE_OPTIONS", "NODE_PATH", "UNRELATED_PROVIDER_KEY"]) {
      expect(env).not.toHaveProperty(name);
    }
    expect(taskAccessWorkerCommand("file:///fixed/dist/src/task-access-isolation.js"))
      .toEqual(["/fixed/dist/src/task-access-worker.js", "--task-access-worker"]);
    expect(taskAccessWorkerCommand()).toEqual(["--import", expect.stringContaining("tsx"),
      expect.stringMatching(/task-access-worker\.ts$/), "--task-access-worker"]);
    const f = await fixture();
    expect(await inspectIsolatedTaskAccess(f.config, f.files, { operation: "read_file", path: "only-first.txt" }))
      .toMatchObject({ operationVerified: true, childCleanupVerified: true });
  });

  it.skipIf(process.platform === "win32")("retains a real helper group after its leader exits and reports cleanup as unverified", async () => {
    const f = await fixture();
    const script = path.join(f.root, "synthetic-orphan-worker.mjs");
    await writeFile(script, `import { spawn } from "node:child_process";
process.stdin.resume();
process.stdin.on("end", () => {
  const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.send?.({ready:true}); setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"]
  });
  process.send?.({ helperPid: helper.pid });
  helper.once("message", () => process.send?.({ helperReady: true }));
});
process.on("SIGTERM", () => process.send?.({ workerSignal: "SIGTERM" }, () => process.exit(0)));
setInterval(() => {}, 1000);
`);
    let worker: ChildProcess | undefined, helperPid = 0, helperReady = false, workerSignal: string | undefined;
    let ready!: () => void;
    const submitted = new Promise<void>(resolve => { ready = resolve; });
    spawnSpy.mockImplementationOnce((command, _args, options) => {
      worker = actualSpawn(command, [script], options as SpawnOptions);
      worker.on("message", value => {
        const message = value as { helperPid?: number; helperReady?: boolean; workerSignal?: string };
        if (message.helperPid) helperPid = message.helperPid;
        if (message.helperReady) { helperReady = true; ready(); }
        if (message.workerSignal) workerSignal = message.workerSignal;
      });
      return worker;
    });
    // Only the child allocated by this disposable fixture is stopped here.
    const finishHelper = () => {
      if (!helperPid) return;
      try { process.kill(helperPid, "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      helperPid = 0;
    };
    cleanup.push(async () => {
      finishHelper();
      await vi.waitFor(() => expect(taskAccessProbeStatus(f.files).active).toBe(0), { timeout: 3000 });
    });
    const task = { operation: "list_directory" as const, path: f.first };
    const pending = inspectIsolatedTaskAccess(f.config, f.files, task);
    await submitted;
    const helperGroup = Number(execFileSync("/bin/ps", ["-p", String(helperPid), "-o", "pgid="], { encoding: "utf8" }).trim());
    expect(helperReady).toBe(true);
    expect(helperGroup).toBe(worker!.pid);
    const result = await pending;
    expect(workerSignal).toBe("SIGTERM");
    expect(worker!.exitCode).toBe(0);
    expect(process.kill(helperPid, 0)).toBe(true);
    expect(result).toMatchObject({ operationVerified: false, childCleanupVerified: false });
    expect(taskAccessProbeStatus(f.files)).toEqual({ active: 1, queued: 0, unreaped: 1 });
    expect(await inspectIsolatedTaskAccess(f.config, f.files, task)).toMatchObject({ reason: "probe_still_running" });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect((await f.files.getInfo(path.join(f.second, "only-second.txt"))).type).toBe("file");
    finishHelper();
    await vi.waitFor(() => expect(taskAccessProbeStatus(f.files)).toEqual({ active: 0, queued: 0, unreaped: 0 }));
    console.log(JSON.stringify({ fixture: "leader-exit-with-live-helper", leaderExited: true,
      helperReadyConfirmed: true, sharedOwnedGroupConfirmed: true, helperAliveAfterLeaderExit: true,
      cleanupInitiallyVerified: false, duplicateSpawned: false, independentFileOperation: true,
      groupEventuallyGone: true }));
  }, 12_000);

  it.skipIf(process.platform === "win32")("isolates a real stuck native read, deduplicates repeats, and continues another approved root", async () => {
    const f = await fixture();
    const fifo = path.join(f.root, "blocked-native-read");
    execFileSync("/usr/bin/mkfifo", [fifo]);
    const script = path.join(f.root, "synthetic-blocked-worker.mjs");
    // This fixture substitutes only the native fault, not the production healthy
    // worker. A blocking FIFO open occupies this child's actual libuv worker.
    await writeFile(script, `import { open } from "node:fs/promises";
process.on("SIGTERM", () => {});
process.on("disconnect", () => process.exit(1));
process.stdin.resume();
process.stdin.on("end", () => {
  process.send?.({ fixture: "native-read-submitted" });
  void open(${JSON.stringify(fifo)}, "r");
});
`);
    let blocked: ChildProcess | undefined;
    let ready!: () => void;
    const submitted = new Promise<void>(resolve => { ready = resolve; });
    spawnSpy.mockImplementationOnce((command, args, options) => {
      blocked = actualSpawn(command, [script], options as SpawnOptions);
      blocked.once("message", ready);
      return blocked;
    });
    const task = { operation: "list_directory" as const, path: f.first };
    const first = inspectIsolatedTaskAccess(f.config, f.files, task);
    await submitted;
    const repeated = Array.from({ length: 20 }, () => inspectIsolatedTaskAccess(f.config, f.files, task));
    const started = performance.now();
    const healthy = await inspectIsolatedTaskAccess(f.config, f.files,
      { operation: "read_file", path: path.join(f.second, "only-second.txt") });
    expect(healthy).toMatchObject({ operationVerified: true, childCleanupVerified: true });
    const independentDurationMs = Math.round(performance.now() - started);
    expect(blocked!.exitCode).toBeNull();
    expect(blocked!.signalCode).toBeNull();
    expect(await readFile(path.join(f.first, "only-first.txt"), "utf8")).toBe("synthetic readable first");
    const results = await Promise.all([first, ...repeated]);
    expect(results.every(result => result.operationVerified === false && result.childCleanupVerified === true)).toBe(true);
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    expect(blocked!.signalCode).toBe("SIGKILL");
    expect(taskAccessProbeStatus(f.files)).toEqual({ active: 0, queued: 0, unreaped: 0 });
    console.log(JSON.stringify({ fixture: "isolated-native-read", repeatedRequests: 21, blockedChildren: 1,
      totalChildren: 2, healthyIndependentRoot: true, independentDurationMs, mainFilesystemContinued: true,
      blockedWorkerSignal: blocked!.signalCode, cleanupVerified: true }));
  }, 12_000);
});
