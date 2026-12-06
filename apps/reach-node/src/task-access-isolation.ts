import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "./config.js";
import type { FileService } from "./file-service.js";
import type { VerifiedRequestAuth } from "./auth.js";
import { expandPath } from "./paths.js";
import { PolicyDenied } from "./workspace-policy.js";
import { policyDenialDetails } from "./policy-denial.js";
import {
  TASK_ACCESS_REQUEST_BYTES, TASK_ACCESS_OUTPUT_BYTES, TASK_ACCESS_DEADLINE_MS,
  TASK_ACCESS_KILL_GRACE_MS, TASK_ACCESS_REAP_GRACE_MS, TASK_ACCESS_MAX_CHILDREN,
  TASK_ACCESS_MAX_QUEUED, taskAccessWorkerRequestSchema, taskAccessWorkerResponseSchema,
  ARTIFACT_SNAPSHOT_OUTPUT_BYTES, artifactSnapshotObservationSchema,
  type TaskAccess, type IsolatedReadTask, type ArtifactSnapshotTask, type ArtifactSnapshotEntry, type TaskAccessWorkerRequest,
} from "./task-access-protocol.js";

type Observation = Record<string, unknown>;
interface Probe {
  files: FileService;
  key: string;
  request: TaskAccessWorkerRequest;
  auth?: VerifiedRequestAuth;
  artifactOwner?: object;
  result: Promise<Observation>;
  resolve: (value: Observation) => void;
  closed: Promise<void>;
  resolveClosed: () => void;
  phase: "queued" | "starting" | "running" | "closed";
  child?: ChildProcess;
  stopped?: string;
  responded: boolean;
  timer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  reapTimer?: NodeJS.Timeout;
  groupTimer?: NodeJS.Timeout;
  closeObserved?: boolean;
}

// Shared across both MCP diagnostics and every request-scoped McpServer.
// Capacity is process-wide, including children belonging to another fixture/server.
const pending = new WeakMap<FileService, Map<string, Probe>>();
const closedServices = new WeakSet<FileService>();
const active = new Set<Probe>();
const queue: Probe[] = [];
const artifactOwnerKeys = new WeakMap<object, string>();
const closedArtifactOwners = new WeakSet<object>();
const outputLimit = (task: IsolatedReadTask) => task.operation === "artifact_scan" ? ARTIFACT_SNAPSHOT_OUTPUT_BYTES : TASK_ACCESS_OUTPUT_BYTES;

export function taskAccessProbeStatus(files: FileService): Readonly<{ active: number; queued: number; unreaped: number }> {
  const owned = [...active].filter(probe => probe.files === files);
  return { active: owned.length, queued: queue.filter(probe => probe.files === files).length,
    unreaped: owned.filter(probe => probe.child && (probe.stopped || probe.closeObserved)).length };
}

export function openTaskAccessProbes(files: FileService): void {
  if (taskAccessProbeStatus(files).active) throw Error("Task access probe cleanup remains unverified");
  closedServices.delete(files);
}

function unknown(task: IsolatedReadTask, reason: string, started = false, cleanup = true): Observation {
  const recheckAfter = !cleanup || reason === "probe_still_running" ? "probe_cleanup_verified"
    : reason === "probe_capacity_exceeded" || reason === "probe_queue_timeout" ? "probe_capacity_available"
    : reason === "probe_service_closing" ? "service_running"
    : reason === "probe_timeout_or_error" ? "target_or_os_state_changed"
    : reason === "authorization_unverified" ? "current_grant_verified" : "runtime_or_policy_verified";
  const nextAction = ["probe_cleanup_verified", "probe_capacity_available", "service_running"].includes(recheckAfter)
    ? "continue_independent_approved_work" : "inspect_specific_cause";
  return { operation: task.operation, state: "unknown", reason, policy: "not_verified",
    observation: "not_verified", operationVerified: false, isolation: "child_process",
    childStarted: started, childCleanupVerified: cleanup, retryable: false, recheckAfter, nextAction };
}

function denied(task: IsolatedReadTask, error: PolicyDenied, started = false, cleanup = true): Observation {
  return { ...unknown(task, error.code, started, cleanup), ...policyDenialDetails(error),
    state: "blocked", policy: "denied" };
}

function reply(probe: Probe, value: Observation): void {
  if (probe.responded) return;
  probe.responded = true;
  probe.resolve(value);
}

function retire(probe: Probe): void {
  if (probe.phase === "closed") return;
  clearTimeout(probe.timer);
  clearTimeout(probe.killTimer);
  clearTimeout(probe.reapTimer);
  clearTimeout(probe.groupTimer);
  const index = queue.indexOf(probe);
  if (index !== -1) queue.splice(index, 1);
  active.delete(probe);
  const entries = pending.get(probe.files);
  if (entries?.get(probe.key) === probe) entries.delete(probe.key);
  probe.phase = "closed";
  probe.resolveClosed();
  pump();
}

function signal(probe: Probe, value: NodeJS.Signals): void {
  const child = probe.child;
  if (!child?.pid || probe.phase === "closed" || child.exitCode !== null || child.signalCode !== null) return;
  try {
    // The only group we signal is the group created for this ChildProcess.
    // It contains only this read-only worker and its fixed metadata helpers.
    if (process.platform !== "win32") process.kill(-child.pid, value);
    else child.kill(value);
  } catch { /* A signal attempt is never treated as proof of process exit. */ }
}

function groupGone(probe: Probe): boolean {
  if (process.platform === "win32" || !probe.child?.pid) return true;
  try { process.kill(-probe.child.pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

function stop(probe: Probe, reason: string): void {
  if (probe.phase === "closed" || probe.stopped) return;
  probe.stopped = reason;
  if (!probe.child) {
    reply(probe, unknown(probe.request.task, reason));
    retire(probe);
    return;
  }
  signal(probe, "SIGTERM");
  probe.killTimer = setTimeout(() => signal(probe, "SIGKILL"), TASK_ACCESS_KILL_GRACE_MS).unref();
  probe.reapTimer = setTimeout(() => {
    // Do not free capacity or erase the key until the actual close event.
    reply(probe, unknown(probe.request.task, reason, true, false));
  }, TASK_ACCESS_REAP_GRACE_MS).unref();
}

function authorityUnchanged(probe: Probe): void {
  const current = probe.files.policy?.readOnlyProbeSeed() ?? null;
  if (JSON.stringify(current) !== JSON.stringify(probe.request.policy)) throw new PolicyDenied("POLICY_CHANGED");
}

async function grantCurrent(auth?: VerifiedRequestAuth): Promise<boolean> {
  try { return auth?.checkCurrentGrant ? await auth.checkCurrentGrant() : true; }
  catch { return false; }
}

export function taskAccessWorkerCommand(moduleUrl = import.meta.url): readonly string[] {
  const source = fileURLToPath(moduleUrl).endsWith(".ts");
  const entry = fileURLToPath(new URL(source ? "./task-access-worker.ts" : "./task-access-worker.js", moduleUrl));
  // Source development already declares tsx. A production package never needs
  // it, and no caller-controlled loader, eval string or execArgv is inherited.
  return source ? ["--import", import.meta.resolve("tsx"), entry, "--task-access-worker"]
    : [entry, "--task-access-worker"];
}

export function taskAccessWorkerEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: homedir(), UV_THREADPOOL_SIZE: "1" };
  for (const key of ["PATH", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR", "USERPROFILE"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

async function start(probe: Probe): Promise<void> {
  try {
    if (!await grantCurrent(probe.auth)) {
      reply(probe, unknown(probe.request.task, "authorization_unverified"));
      retire(probe);
      return;
    }
    if (probe.phase === "closed") return;
    authorityUnchanged(probe);
    const payload = JSON.stringify(probe.request);
    if (Buffer.byteLength(payload) > TASK_ACCESS_REQUEST_BYTES) throw Error("Request exceeds limit");
    const child = spawn(process.execPath, [...taskAccessWorkerCommand()], {
      cwd: path.dirname(process.execPath),
      env: taskAccessWorkerEnvironment(),
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      detached: process.platform !== "win32",
      windowsHide: true,
      shell: false,
    });
    probe.child = child;
    probe.phase = "running";
    let stdout = "";
    let bytes = 0;
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > outputLimit(probe.request.task)) { stop(probe, "probe_output_rejected"); return; }
      stdout += chunk;
    });
    child.stderr!.on("data", (chunk: string) => {
      // Never forward stderr, environment, target paths or native error text.
      bytes += Buffer.byteLength(chunk);
      if (bytes > outputLimit(probe.request.task)) stop(probe, "probe_output_rejected");
    });
    child.stdin!.on("error", () => { /* close is the only cleanup receipt. */ });
    child.on("error", () => stop(probe, "probe_start_failed"));
    child.on("close", code => {
      const stopped = probe.stopped;
      let observation: Observation;
      try {
        if (stopped) observation = unknown(probe.request.task, stopped, true, true);
        else {
          const parsed = taskAccessWorkerResponseSchema.parse(JSON.parse(stdout));
          if (code !== 0 || parsed.nonce !== probe.request.nonce ||
              parsed.result.operation !== probe.request.task.operation) throw Error("Invalid worker result");
          authorityUnchanged(probe);
          const result = parsed.result;
          observation = { ...result,
            ...(result.code ? policyDenialDetails(new PolicyDenied(result.code, undefined, result.scopeReason)) : {}),
            isolation: "child_process", childStarted: true, childCleanupVerified: true };
        }
      } catch (error) {
        observation = error instanceof PolicyDenied
          ? denied(probe.request.task, error, true, true)
          : unknown(probe.request.task, "probe_output_rejected", true, true);
      }
      probe.closeObserved = true;
      const finishAfterGroup = () => {
        if (!groupGone(probe)) {
          // A helper can outlive its leader. Do not signal a possibly reused
          // group after leader exit, or free capacity while cleanup is unknown.
          probe.groupTimer = setTimeout(finishAfterGroup, 100).unref();
          return;
        }
        reply(probe, probe.stopped ? unknown(probe.request.task, probe.stopped, true, true) : observation);
        retire(probe);
      };
      finishAfterGroup();
    });
    child.stdin!.end(payload);
  } catch (error) {
    if (probe.phase === "closed") return;
    if (probe.child) { stop(probe, "probe_start_failed"); return; }
    reply(probe, error instanceof PolicyDenied ? denied(probe.request.task, error)
      : unknown(probe.request.task, "probe_start_failed"));
    retire(probe);
  }
}

function pump(): void {
  while (active.size < TASK_ACCESS_MAX_CHILDREN && queue.length) {
    const probe = queue.shift()!;
    if (probe.phase !== "queued") continue;
    if (closedServices.has(probe.files) || (probe.artifactOwner && closedArtifactOwners.has(probe.artifactOwner))) {
      stop(probe, "probe_service_closing"); continue;
    }
    probe.phase = "starting";
    active.add(probe);
    void start(probe);
  }
}

async function inspectIsolatedRead(
  config: AppConfig, files: FileService, task: IsolatedReadTask, auth?: VerifiedRequestAuth, artifactOwner?: object,
): Promise<Observation> {
  let selected: Probe | undefined;
  try {
    if (closedServices.has(files) || (artifactOwner && closedArtifactOwners.has(artifactOwner))) return unknown(task, "probe_service_closing");
    if (!await grantCurrent(auth)) return unknown(task, "authorization_unverified");
    if (closedServices.has(files) || (artifactOwner && closedArtifactOwners.has(artifactOwner))) return unknown(task, "probe_service_closing");
    const policy = files.policy?.readOnlyProbeSeed() ?? null;
    // A missing service policy must not turn a configured restriction off.
    if (Boolean(config.reachPolicyFile) !== Boolean(policy)) throw new PolicyDenied("POLICY_CHANGED");
    const request = taskAccessWorkerRequestSchema.parse({ version: 1, nonce: randomUUID(),
      context: { defaultCwd: files.defaultCwd, reachPolicyFile: config.reachPolicyFile,
        reachStateDirectory: config.reachStateDirectory, oauthStateFile: config.oauthStateFile },
      policy, task });
    const normalizedTask = { ...task, path: expandPath(task.path, files.defaultCwd),
      ...(task.operation === "create_file" && task.expectedVolumeRoot
        ? { expectedVolumeRoot: expandPath(task.expectedVolumeRoot, files.defaultCwd) } : {}) };
    let ownerKey: string | undefined;
    if (artifactOwner) {
      ownerKey = artifactOwnerKeys.get(artifactOwner);
      if (!ownerKey) { ownerKey = randomUUID(); artifactOwnerKeys.set(artifactOwner, ownerKey); }
    }
    const key = createHash("sha256").update(JSON.stringify({ context: request.context, policy, artifactOwner: ownerKey,
      artifactSnapshot: task.operation === "artifact_scan" ? request.nonce : undefined,
      task: normalizedTask, principal: auth?.uploadCheckpointScope ?? auth?.method ?? "local" })).digest("hex");
    let entries = pending.get(files);
    if (!entries) { entries = new Map(); pending.set(files, entries); }
    let probe = entries.get(key);
    if (probe?.stopped) return unknown(task, "probe_still_running", Boolean(probe.child), false);
    if (!probe) {
      if (queue.length >= TASK_ACCESS_MAX_QUEUED) return unknown(task, "probe_capacity_exceeded");
      let resolve!: (value: Observation) => void;
      let resolveClosed!: () => void;
      const result = new Promise<Observation>(done => { resolve = done; });
      const closed = new Promise<void>(done => { resolveClosed = done; });
      probe = { files, key, request, auth, artifactOwner, result, resolve, closed, resolveClosed,
        phase: "queued", responded: false };
      entries.set(key, probe);
      queue.push(probe);
      const owned = probe;
      probe.timer = setTimeout(() => stop(owned,
        owned.phase === "queued" ? "probe_queue_timeout" : "probe_timeout_or_error"), TASK_ACCESS_DEADLINE_MS).unref();
      pump();
    }
    selected = probe;
    const result = await probe.result;
    // Each joining request keeps its own grant check. A deduplicated observation
    // is never permission to reuse another client's grant or a prior revision.
    if (!await grantCurrent(auth)) return unknown(task, "authorization_unverified",
      result.childStarted === true, result.childCleanupVerified === true);
    authorityUnchanged(probe);
    return result;
  } catch (error) {
    const started = Boolean(selected?.child), cleanup = !started || selected?.phase === "closed";
    return error instanceof PolicyDenied ? denied(task, error, started, cleanup)
      : unknown(task, "probe_context_unverified", started, cleanup);
  }
}

export function inspectIsolatedTaskAccess(
  config: AppConfig, files: FileService, task: TaskAccess, auth?: VerifiedRequestAuth,
): Promise<Observation> {
  return inspectIsolatedRead(config, files, task, auth);
}

export interface ArtifactSnapshotResult {
  complete: boolean;
  entries: ArtifactSnapshotEntry[];
  reason: string;
  childCleanupVerified: boolean;
}

export async function inspectIsolatedArtifactSnapshot(
  config: AppConfig, files: FileService, task: ArtifactSnapshotTask, owner: object,
): Promise<ArtifactSnapshotResult> {
  const result = await inspectIsolatedRead(config, files, task, undefined, owner);
  const parsed = artifactSnapshotObservationSchema.safeParse(Object.fromEntries(
    Object.keys(artifactSnapshotObservationSchema.shape).filter(key => key in result).map(key => [key, result[key]]),
  ));
  const complete = parsed.success && parsed.data.state === "observed" && parsed.data.coverage === "complete"
    && result.childCleanupVerified === true;
  return { complete, entries: complete && parsed.success ? parsed.data.entries : [],
    reason: typeof result.reason === "string" ? result.reason : "snapshot_unavailable",
    childCleanupVerified: result.childCleanupVerified === true };
}

// Closing a job manager must not close diagnostic probes on the same service.
export async function closeArtifactSnapshotProbes(files: FileService, owner: object): Promise<void> {
  closedArtifactOwners.add(owner);
  const owned = [...queue, ...active].filter(probe => probe.files === files && probe.artifactOwner === owner);
  for (const probe of owned) stop(probe, "probe_service_closing");
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all(owned.map(probe => probe.closed)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, TASK_ACCESS_REAP_GRACE_MS + 50); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

export async function closeTaskAccessProbes(files: FileService): Promise<ReturnType<typeof taskAccessProbeStatus>> {
  closedServices.add(files);
  const owned = [...queue, ...active].filter(probe => probe.files === files);
  for (const probe of owned) stop(probe, "probe_service_closing");
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all(owned.map(probe => probe.closed)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, TASK_ACCESS_REAP_GRACE_MS + 50); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
  return taskAccessProbeStatus(files);
}
