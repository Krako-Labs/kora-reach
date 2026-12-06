import { diagnoseRun } from "./reach-diagnostics.js";
import { realpathSync } from "node:fs";
import { within, PolicyDenied, admitHostExecution, canReadExecutionDetails, type ExecutionScope } from "./workspace-policy.js";
import { createHash, randomUUID, randomBytes } from "node:crypto";
import { mkdir, open, readFile, stat, writeFile, chmod, realpath } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Server } from "node:net";
import { z } from "zod";
import { acquireStateWriter, atomicJson, readResult, runnerRequest, inspectRunner } from "./reach-durability.js";

import type { AppConfig } from "./config.js";
import type { FileService } from "./file-service.js";
import type { ProcessManager } from "./process-manager.js";
import { closeArtifactSnapshotProbes, inspectIsolatedArtifactSnapshot,
  type ArtifactSnapshotResult } from "./task-access-isolation.js";

const OUTPUT_LIMIT_BYTES = 1024 * 1024;
export type ReachJobStatus = "running" | "succeeded" | "failed" | "stopped" | "interrupted";

export type ReachArtifactKind = "image" | "video" | "audio" | "document" | "web" | "data" | "text";
export type ReachPreviewMode = "image" | "video" | "audio" | "pdf" | "html" | "markdown" | "json" | "csv" | "text";

export interface ReachArtifact {
  id: string;
  name: string;
  relativePath: string;
  size: number;
  modifiedAt: string;
  mediaType: string;
  kind: ReachArtifactKind;
  previewMode: ReachPreviewMode;
  revision: string;
}

export interface ReachArtifactFile extends ReachArtifact {
  absolutePath: string;
}

export interface ReachArtifactDiscovery {
  state: "pending" | "available" | "unavailable";
  reason?: string;
  observedAt?: string;
}

export interface ReachJob {
  id: string;
  sessionId?: string;
  command: string;
  cwd: string;
  status: ReachJobStatus;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  error?: string;
  artifacts: ReachArtifact[];
  artifactDiscovery?: ReachArtifactDiscovery;
  contentAccess?: "withheld";
  retryOf?: string;
  runId?: string;
  recovery?: "attached" | "terminal" | "unverified";
  retryJobId?: string;
}

interface StoredReachJob extends Omit<ReachJob, "artifacts"> {
  artifacts: ReachArtifactFile[];
  controlKey?: string;
  baseline?: Array<[string, FileSnapshot]>;
  baselineComplete?: boolean;
}

interface PersistedState {
  version: 1 | 2;
  jobs: StoredReachJob[];
}

interface FileSnapshot {
  modifiedMs: number;
  size: number;
}

interface PreparedStart {
  command: string;
  workdir?: string;
  cwd: string;
  policy: string;
  snapshot: ArtifactSnapshotResult;
  scope?: ExecutionScope;
}

function mediaTypeFor(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".avif": return "image/avif";
    case ".gif": return "image/gif";
    case ".jpeg": case ".jpg": return "image/jpeg";
    case ".png": return "image/png";
    case ".svg": return "image/svg+xml";
    case ".webp": return "image/webp";
    case ".mp4": return "video/mp4";
    case ".mov": return "video/quicktime";
    case ".webm": return "video/webm";
    case ".mp3": return "audio/mpeg";
    case ".wav": return "audio/wav";
    case ".pdf": return "application/pdf";
    case ".html": return "text/html";
    case ".json": return "application/json";
    case ".csv": return "text/csv";
    case ".md": return "text/markdown";
    default: return "text/plain";
  }
}

function artifactPresentation(filePath: string): Pick<ReachArtifact, "kind" | "previewMode"> {
  const extension = path.extname(filePath).toLowerCase();
  if ([".avif", ".gif", ".jpeg", ".jpg", ".png", ".svg", ".webp"].includes(extension)) return { kind: "image", previewMode: "image" };
  if ([".mov", ".mp4", ".webm"].includes(extension)) return { kind: "video", previewMode: "video" };
  if ([".mp3", ".wav"].includes(extension)) return { kind: "audio", previewMode: "audio" };
  if (extension === ".pdf") return { kind: "document", previewMode: "pdf" };
  if (extension === ".html") return { kind: "web", previewMode: "html" };
  if (extension === ".md") return { kind: "document", previewMode: "markdown" };
  if (extension === ".json") return { kind: "data", previewMode: "json" };
  if (extension === ".csv") return { kind: "data", previewMode: "csv" };
  return { kind: "text", previewMode: "text" };
}

function artifactId(jobId: string, relativePath: string): string {
  return `artifact_${createHash("sha256").update(jobId).update("\\0").update(relativePath).digest("hex").slice(0, 32)}`;
}

function artifactRevision(snapshot: FileSnapshot): string {
  return createHash("sha256")
    .update(String(snapshot.modifiedMs))
    .update(":")
    .update(String(snapshot.size))
    .digest("base64url")
    .slice(0, 24);
}

export class ReachJobManager {
  readonly audit: import("./reach-audit.js").ReachAudit;
  readonly #jobs = new Map<string, StoredReachJob>();
  readonly #baselines = new Map<string, Map<string, FileSnapshot>>();
  readonly #lastArtifactScan = new Map<string, number>();
  readonly #fileService: FileService;
  readonly #config: AppConfig;
  readonly #artifactOwner = {};
  readonly #artifactScans = new Map<string, Promise<void>>();
  readonly #stateDirectory: string;
  readonly #stateFile: string;
  readonly #logsDirectory: string;
  readonly #defaultShell: string;
  readonly #maxProcesses: number;
  #writer?: Server;
  #timer?: NodeJS.Timeout;
  #closed = false;
  #busy = false;
  #operations: Promise<unknown> = Promise.resolve();

  private constructor(config: AppConfig, _processManager: ProcessManager, fileService: FileService) {
    this.#fileService = fileService;
    this.#config = config;
    this.audit = fileService.audit;
    this.#stateDirectory = config.reachStateDirectory;
    this.#stateFile = path.join(this.#stateDirectory, "jobs.json");
    this.#logsDirectory = path.join(this.#stateDirectory, "logs");
    this.#defaultShell = config.defaultShell;
    this.#maxProcesses = config.maxProcesses;
  }

  static async open(config: AppConfig, processManager: ProcessManager, fileService: FileService): Promise<ReachJobManager> {
    await mkdir(config.reachStateDirectory, { recursive: true, mode: 0o700 });
    const manager = new ReachJobManager({ ...config, reachStateDirectory: await realpath(config.reachStateDirectory) }, processManager, fileService);
    manager.#writer = await acquireStateWriter(manager.#stateDirectory);
    try {
      await chmod(manager.#stateDirectory, 0o700);
      await mkdir(manager.#logsDirectory, { recursive: true, mode: 0o700 });
      await manager.#restore();
      // Startup reconciliation and asynchronous discovery share one state writer queue.
      await manager.#exclusive(() => manager.#reconcileAll());
      manager.#timer = setInterval(() => {
        if (manager.#busy || manager.#closed) return;
        manager.#busy = true;
        void manager.#exclusive(() => manager.#reconcileAll())
          .catch(() => undefined).finally(() => { manager.#busy = false; });
      }, 250);
      manager.#timer.unref();
      return manager;
    } catch (error) {
      await manager.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    await closeArtifactSnapshotProbes(this.#fileService, this.#artifactOwner);
    await this.#operations;
    await Promise.all(this.#artifactScans.values());
    const writer = this.#writer;
    this.#writer = undefined;
    if (writer) await new Promise<void>((resolve, reject) => writer.close(error => error ? reject(error) : resolve()));
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("Reach job manager is closed"));
    const task = this.#operations.then(() => {
      if (this.#closed) throw new Error("Reach job manager is closed");
      return operation();
    });
    this.#operations = task.catch(() => undefined);
    return task;
  }

  list(): ReachJob[] {
    return [...this.#jobs.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((job) => this.#publicJob(job));
  }

  async get(id: string): Promise<ReachJob & { output: string }> {
    await this.#operations;
    // Reconciliation can publish while log I/O awaits. Keep this response on
    // its starting observation; #publicJob still checks current access below.
    const job = { ...this.#require(id) };
    const output = canReadExecutionDetails(this.#fileService.policy, job.cwd) ? await this.#readLog(id) : "";
    const visible = this.#publicJob(job);
    return { ...visible, output: visible.contentAccess === "withheld" ? "" : output };
  }

  // Persistent Goal observation needs only runner outcome metadata, not the
  // job's stdout/stderr log. A corrupt or missing log must not change a
  // separately verified terminal outcome or expose log content to the observer.
  async goalOutcome(id: string): Promise<Pick<ReachJob, "id" | "runId" | "status" | "recovery" | "exitCode" | "endedAt">> {
    await this.#operations;
    const job = this.#require(id);
    return {
      id: job.id, runId: job.runId, status: job.status,
      recovery: job.recovery, exitCode: job.exitCode, endedAt: job.endedAt,
    };
  }

  // Bind an existing effect to its original authorized workspace, without execution.
  async goalBinding(id: string, workspace: string): Promise<{ jobId: string; runId: string }> {
    await this.#operations;
    this.#fileService.policy?.path(workspace);
    const canonical = await realpath(workspace);
    const job = this.#require(id);
    if (job.cwd !== canonical || !job.runId || !job.controlKey) {
      throw new Error("Goal requires an existing job with matching authorized workspace and runner identity");
    }
    return { jobId: job.id, runId: job.runId };
  }

  // A Goal acceptance file is always a single basename inside the original
  // authorized job workspace. Recheck current policy on every status query.
  async goalEvidenceFile(id: string, workspace: string, fileName: string): Promise<string> {
    await this.goalBinding(id, workspace);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(fileName)) {
      throw new Error("Goal evidence requires a single safe filename");
    }
    const target = path.join(workspace, fileName);
    this.#fileService.policy?.path(target);
    return target;
  }

  diagnostics(id: string) {
    return this.#exclusive(async () => {
      const job = this.#require(id);
      const stored = { status: job.status, recovery: job.recovery ?? "unavailable" };
      const identity = job.runId && job.controlKey ? this.#identity(job) : undefined;
      return { ...await diagnoseRun(this.#runDirectory(job), job.id, identity), stored };
    });
  }

  start(command: string, workdir?: string, retryOf?: string, scope?: ExecutionScope): Promise<ReachJob> {
    return this.audit.run("console", "job_start", async () => {
      // Baseline discovery has no command effects and never owns the job queue.
      const prepared = await this.#prepareStart(command, workdir, scope);
      return this.#exclusive(() => this.#start(prepared, retryOf));
    });
  }

  #validateCommand(command: string, scope?: ExecutionScope): string {
    if (this.#closed) throw new Error("Reach job manager is closed");
    admitHostExecution(this.#fileService.policy, scope);
    const normalized = command.trim();
    if (!normalized || normalized.length > 32_768) throw new Error("Command must contain between 1 and 32768 characters");
    return normalized;
  }

  #checkCapacity(): void {
    if ([...this.#jobs.values()].filter(job => job.status === "running" || job.recovery === "unverified").length >= this.#maxProcesses) {
      throw new Error("Maximum active or unverified Reach job count reached");
    }
  }

  async #workingDirectory(workdir?: string): Promise<string> {
    const cwd = await realpath(this.#fileService.resolve(".", workdir));
    if (cwd === this.#stateDirectory || cwd.startsWith(this.#stateDirectory + path.sep)) {
      throw new Error("Reach state directory cannot be a job workspace");
    }
    if (!(await stat(cwd)).isDirectory()) throw new Error("Working directory must be a directory");
    return cwd;
  }

  #policySeed(): string {
    return JSON.stringify(this.#fileService.policy?.readOnlyProbeSeed() ?? null);
  }

  async #prepareStart(command: string, workdir?: string, scope?: ExecutionScope): Promise<PreparedStart> {
    const normalized = this.#validateCommand(command, scope);
    this.#checkCapacity();
    const cwd = await this.#workingDirectory(workdir);
    const policy = this.#policySeed();
    if (this.#closed) throw new Error("Reach job manager is closed");
    const snapshot = await inspectIsolatedArtifactSnapshot(this.#config, this.#fileService,
      { operation: "artifact_scan", path: cwd, ignoredRoot: this.#stateDirectory }, this.#artifactOwner);
    if (this.#closed) throw new Error("Reach job manager is closed");
    return { command: normalized, workdir, cwd, policy, snapshot, scope };
  }

  async #start(prepared: PreparedStart, retryOf?: string): Promise<ReachJob> {
    const normalizedCommand = this.#validateCommand(prepared.command, prepared.scope);
    const cwd = await this.#workingDirectory(prepared.workdir);
    if (cwd !== prepared.cwd || this.#policySeed() !== prepared.policy) throw new PolicyDenied("POLICY_CHANGED");
    this.#checkCapacity();
    const id = randomUUID();
    const baseline = new Map(prepared.snapshot.entries.map(entry =>
      [path.join(cwd, entry.relativePath), { modifiedMs: entry.modifiedMs, size: entry.size }] as const));
    const job: StoredReachJob = {
      id, runId: randomUUID(), controlKey: randomBytes(32).toString("hex"),
      command: normalizedCommand, cwd, status: "running", recovery: "attached",
      startedAt: new Date().toISOString(), artifacts: [], baseline: [...baseline],
      baselineComplete: prepared.snapshot.complete,
      artifactDiscovery: prepared.snapshot.complete ? { state: "pending" }
        : { state: "unavailable", reason: "baseline_incomplete", observedAt: new Date().toISOString() },
      ...(retryOf ? { retryOf } : {}),
    };
    const directory = this.#runDirectory(job);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(this.#logPath(id), "", { mode: 0o600, flag: "wx" });
    await atomicJson(path.join(directory, "spec.json"), {
      jobId: id, runId: job.runId, controlKey: job.controlKey,
      command: normalizedCommand, cwd, shell: this.#defaultShell, logPath: this.#logPath(id),
    });
    this.#jobs.set(id, job);
    this.#baselines.set(id, baseline);
    if (retryOf) this.#require(retryOf).retryJobId = id;
    // Durable intent precedes the only command launch. Recheck authority after
    // preparation and again after writing intent; an unlaunched intent is never replayed.
    await this.#persist();
    this.#validateCommand(normalizedCommand, prepared.scope);
    this.#fileService.policy?.path(cwd);
    if (this.#policySeed() !== prepared.policy) throw new PolicyDenied("POLICY_CHANGED");
    const runner = spawn(process.execPath, [fileURLToPath(new URL("./reach-runner.mjs", import.meta.url)), directory], {
      detached: true, stdio: "ignore", windowsHide: true,
    });
    runner.on("error", () => { /* No replay; reconciliation marks unverified. */ });
    runner.unref();
    // Wait for evidence, not a PID, before acknowledging a live attempt.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        if (await readResult(directory, this.#identity(job))) break;
        await runnerRequest(directory, this.#identity(job), "status");
        break;
      } catch { await new Promise(resolve => setTimeout(resolve, 25)); }
    }
    await this.#reconcile(job);
    return this.#publicJob(job);
  }

  retry(id: string): Promise<ReachJob> {
    return this.audit.run("console", "job_retry", async () => {
      const initial = await this.#exclusive(async () => {
        const source = this.#require(id);
        await this.#reconcile(source);
        if (source.retryJobId) return { existing: this.#publicJob(this.#require(source.retryJobId)) };
        this.#requireRetryable(source);
        return { command: source.command, cwd: source.cwd, runId: source.runId };
      });
      if (initial.existing) return initial.existing;
      const prepared = await this.#prepareStart(initial.command!, initial.cwd);
      return this.#exclusive(async () => {
        const source = this.#require(id);
        await this.#reconcile(source);
        // Concurrent preparations coalesce at the same durable retry successor.
        if (source.retryJobId) return this.#publicJob(this.#require(source.retryJobId));
        this.#requireRetryable(source);
        if (source.runId !== initial.runId || source.command !== prepared.command || source.cwd !== prepared.cwd) {
          throw new Error("Retry source changed during preparation");
        }
        return this.#start(prepared, source.id);
      });
    });
  }

  #requireRetryable(source: StoredReachJob): void {
    if (source.status === "running" || source.recovery === "unverified" || source.status === "interrupted") {
      throw new Error("Retry requires a verified terminal outcome");
    }
  }

  stop(id: string): Promise<ReachJob> {
    return this.audit.run("console", "job_stop", () => this.#exclusive(async () => {
      const job = this.#require(id);
      await this.#reconcile(job);
      if (job.recovery === "unverified") throw new Error("Runner identity is unverified; stop refused");
      if (job.status !== "running") return this.#publicJob(job);
      try {
        await runnerRequest(this.#runDirectory(job), this.#identity(job), "stop");
      } catch (error) {
        if (!await readResult(this.#runDirectory(job), this.#identity(job))) throw error;
      }
      // Only a terminal runner result can mark the job stopped.
      await this.#reconcile(job);
      return this.#publicJob(job);
    }));
  }

  artifact(jobId: string, artifactId: string): ReachArtifactFile {
    const job = this.#require(jobId);
    this.#fileService.policy?.path(job.cwd);
    const artifact = job.artifacts.find((candidate) => candidate.id === artifactId);
    if (!artifact) throw new Error("Unknown artifact");
    this.#fileService.policy?.path(artifact.absolutePath);
    const target = realpathSync(artifact.absolutePath);
    if (!within(realpathSync(job.cwd), target) || within(this.#stateDirectory, target)) throw new PolicyDenied();
    return artifact;
  }

  #runDirectory(job: StoredReachJob): string {
    return path.join(this.#stateDirectory, "runs", job.id);
  }

  #identity(job: StoredReachJob) {
    if (!job.runId || !job.controlKey) throw new Error("No recoverable runner identity");
    return { jobId: job.id, runId: job.runId, controlKey: job.controlKey };
  }

  async #observation(job: StoredReachJob, type: string): Promise<void> {
    const handle = await open(path.join(this.#stateDirectory, "lifecycle.jsonl"), "a", 0o600);
    try {
      await handle.writeFile(JSON.stringify({ jobId: job.id, runId: job.runId, type, at: new Date().toISOString() }) + "\n");
      await handle.sync();
    } finally { await handle.close(); }
  }

  async #reconcileAll(): Promise<void> {
    for (const job of this.#jobs.values()) {
      if (job.status === "running" || job.recovery === "unverified") await this.#reconcile(job);
      else if (job.artifactDiscovery?.state === "pending") this.#scheduleArtifactScan(job);
    }
  }

  async #reconcile(job: StoredReachJob): Promise<void> {
    if (job.status !== "running" && job.recovery !== "unverified") return;
    const previous = JSON.stringify(job);
    // Readers can run while log/artifact I/O awaits. Keep the published object
    // unchanged until the full next observation has been durably committed.
    const next: StoredReachJob = { ...job };
    let terminal = false;
    try {
      const identity = this.#identity(next);
      const result = await inspectRunner(this.#runDirectory(next), identity);
      if (result) {
        next.status = result.status;
        next.exitCode = result.exitCode;
        next.endedAt = result.endedAt;
        next.error = result.error;
        next.recovery = "terminal";
        terminal = true;
      } else {
        next.status = "running";
        next.recovery = "attached";
        delete next.endedAt;
        delete next.error;
      }
    } catch {
      next.status = "interrupted";
      next.recovery = "unverified";
      delete next.endedAt;
      delete next.exitCode;
      next.error = "Runner outcome is unverified; automatic retry and signalling are disabled";
    }
    // Runner completion and final discovery are distinct durable observations.
    if (terminal && next.baselineComplete === true) next.artifactDiscovery = { state: "pending" };
    if (JSON.stringify(next) !== previous) {
      if (next.status !== job.status || next.recovery !== job.recovery) {
        await this.#observation(next, terminal ? "reconciled" : next.recovery === "unverified" ? "interrupted" : "recovered");
      }
      await this.#persist(next);
      // Preserve references held by start/stop/retry, and publish synchronously.
      for (const field of ["endedAt", "exitCode", "error"] as const) {
        if (!(field in next)) delete job[field];
      }
      Object.assign(job, next);
    }
    if (terminal && job.baselineComplete !== true) this.#baselines.delete(job.id);
    // Publish runner outcome before optional target I/O. Neither discovery nor
    // its cleanup can hold the serialized get/stop/start/recovery queue.
    if (job.recovery !== "unverified" &&
        (terminal || Date.now() - (this.#lastArtifactScan.get(job.id) ?? 0) >= 1000)) {
      this.#scheduleArtifactScan(job);
    }
  }

  #scheduleArtifactScan(job: StoredReachJob): void {
    if (this.#closed || job.baselineComplete !== true || this.#artifactScans.has(job.id)) return;
    this.#lastArtifactScan.set(job.id, Date.now());
    const runId = job.runId;
    const wasTerminal = job.recovery === "terminal";
    const scan = (async () => {
      let seed: string | undefined;
      let snapshot: ArtifactSnapshotResult;
      try {
        seed = this.#policySeed();
        snapshot = await inspectIsolatedArtifactSnapshot(this.#config, this.#fileService,
          { operation: "artifact_scan", path: job.cwd, ignoredRoot: this.#stateDirectory }, this.#artifactOwner);
      } catch {
        snapshot = { complete: false, entries: [], reason: "snapshot_unavailable", childCleanupVerified: false };
      }
      if (this.#closed) return;
      await this.#exclusive(async () => {
        if (this.#jobs.get(job.id) !== job || job.runId !== runId || job.recovery === "unverified") return;
        // A scan started while running cannot finish terminal discovery. The
        // bounded final scan below must see files created just before exit.
        if (!wasTerminal && job.recovery === "terminal") return;
        try {
          if (seed === undefined || this.#policySeed() !== seed) throw new PolicyDenied("POLICY_CHANGED");
        } catch {
          snapshot = { complete: false, entries: [], reason: "POLICY_CHANGED", childCleanupVerified: true };
        }
        // Never publish the discovery result before its durable replacement.
        // A failed write leaves the previous snapshot (including pending) intact.
        const next: StoredReachJob = { ...job };
        if (snapshot.complete) next.artifacts = this.#collectArtifacts(job, snapshot);
        next.artifactDiscovery = { state: snapshot.complete ? "available" : "unavailable",
          reason: snapshot.complete ? undefined : snapshot.reason, observedAt: new Date().toISOString() };
        await this.#persist(next);
        Object.assign(job, next);
        if (wasTerminal) {
          this.#baselines.delete(job.id);
          this.#lastArtifactScan.delete(job.id);
        }
      });
    })().catch(() => undefined).finally(() => {
      if (this.#artifactScans.get(job.id) !== scan) return;
      this.#artifactScans.delete(job.id);
      if (!this.#closed && !wasTerminal && job.recovery === "terminal" && job.artifactDiscovery?.state === "pending") {
        this.#scheduleArtifactScan(job);
      }
    });
    this.#artifactScans.set(job.id, scan);
  }

  #collectArtifacts(job: StoredReachJob, snapshot: ArtifactSnapshotResult): ReachArtifactFile[] {
    const baseline = this.#baselines.get(job.id);
    if (job.baselineComplete !== true || !baseline) return job.artifacts;
    const current = new Map(snapshot.entries.map(entry =>
      [path.join(job.cwd, entry.relativePath), { modifiedMs: entry.modifiedMs, size: entry.size }] as const));
    const artifacts: ReachArtifactFile[] = [];
    for (const [absolutePath, snapshot] of current) {
      const before = baseline.get(absolutePath);
      if (before && before.modifiedMs === snapshot.modifiedMs && before.size === snapshot.size) continue;
      const relativePath = path.relative(job.cwd, absolutePath);
      artifacts.push({
        id: artifactId(job.id, relativePath),
        name: path.basename(absolutePath),
        relativePath,
        absolutePath,
        size: snapshot.size,
        modifiedAt: new Date(snapshot.modifiedMs).toISOString(),
        mediaType: mediaTypeFor(absolutePath),
        ...artifactPresentation(absolutePath),
        revision: artifactRevision(snapshot),
      });
    }
    return artifacts.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, 100);
  }

  async #restore(): Promise<void> {
    let raw: unknown;
    try { raw = JSON.parse(await readFile(this.#stateFile, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const artifactSchema = z.object({
      id: z.string(), name: z.string(), relativePath: z.string(), absolutePath: z.string(),
      size: z.number().nonnegative(), modifiedAt: z.string(), mediaType: z.string(),
    }).passthrough();
    const jobSchema = z.object({
      id: z.uuid(), command: z.string(), cwd: z.string(),
      status: z.enum(["running", "succeeded", "failed", "stopped", "interrupted"]),
      startedAt: z.string(), artifacts: z.array(artifactSchema),
      runId: z.uuid().optional(), controlKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      recovery: z.enum(["attached", "terminal", "unverified"]).optional(),
      retryOf: z.uuid().optional(), retryJobId: z.uuid().optional(),
      baseline: z.array(z.tuple([z.string(), z.object({ modifiedMs: z.number(), size: z.number().nonnegative() })])).optional(),
      baselineComplete: z.boolean().optional(),
      artifactDiscovery: z.object({ state: z.enum(["pending", "available", "unavailable"]),
        reason: z.string().optional(), observedAt: z.string().optional() }).optional(),
    }).passthrough();
    const state = z.object({ version: z.union([z.literal(1), z.literal(2)]), jobs: z.array(jobSchema) }).parse(raw);
    for (const entry of state.jobs) {
      const job = entry as unknown as StoredReachJob;
      if (this.#jobs.has(job.id)) throw new Error("Duplicate persisted job ID");
      if (job.runId && (!job.controlKey || !job.baseline)) throw new Error("Incomplete recovery record");
      job.artifacts = job.artifacts.map(artifact => ({
        ...artifact, id: artifactId(job.id, artifact.relativePath),
        ...artifactPresentation(artifact.absolutePath),
        revision: artifact.revision ?? artifactRevision({ modifiedMs: new Date(artifact.modifiedAt).getTime(), size: artifact.size }),
      }));
      if (job.status === "running") job.recovery = "unverified";
      // Older snapshots never recorded whether the cap/errors truncated them.
      // Retain prior artifacts, but do not mistake an unknown baseline for empty.
      if (job.baselineComplete !== true) {
        job.artifactDiscovery = { state: "unavailable", reason: "baseline_incomplete" };
      } else if (!job.artifactDiscovery) job.artifactDiscovery = { state: "pending" };
      if (job.baselineComplete && job.baseline) this.#baselines.set(job.id, new Map(job.baseline));
      this.#jobs.set(job.id, job);
    }
    for (const job of this.#jobs.values()) {
      if (job.retryJobId && this.#jobs.get(job.retryJobId)?.retryOf !== job.id) throw new Error("Invalid retry successor");
    }
  }

  #persist(replacement?: StoredReachJob): Promise<void> {
    const jobs = [...this.#jobs.values()].map(job =>
      replacement && job.id === replacement.id ? replacement : job);
    const state: PersistedState = { version: 2, jobs: jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt)) };
    return atomicJson(this.#stateFile, state);
  }

  async #readLog(id: string): Promise<string> {
    try {
      const handle = await open(this.#logPath(id), "r");
      try {
        const info = await handle.stat();
        const length = Math.min(info.size, OUTPUT_LIMIT_BYTES);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, Math.max(0, info.size - length));
        return buffer.toString("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  #logPath(id: string): string { return path.join(this.#logsDirectory, `${id}.log`); }

  #publicJob(job: StoredReachJob): ReachJob {
    if (!canReadExecutionDetails(this.#fileService.policy, job.cwd)) {
      return {
        id: job.id, runId: job.runId, status: job.status, recovery: job.recovery,
        startedAt: job.startedAt, endedAt: job.endedAt, exitCode: job.exitCode,
        command: "", cwd: "", artifacts: [], contentAccess: "withheld",
      };
    }
    const { controlKey: _controlKey, baseline: _baseline, baselineComplete: _baselineComplete, cwd, ...publicFields } = job;
    return {
      ...publicFields,
      cwd: path.basename(cwd),
      artifacts: job.artifacts.map(({ absolutePath: _absolutePath, ...artifact }) => ({ ...artifact })),
    };
  }

  #require(id: string): StoredReachJob {
    const job = this.#jobs.get(id);
    if (!job) throw new Error("Unknown Reach job");
    return job;
  }
}
