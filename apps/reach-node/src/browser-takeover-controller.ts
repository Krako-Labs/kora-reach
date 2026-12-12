import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import type { Server } from "node:net";

import { BrowserTakeoverGate, TakeoverHeld, type TakeoverScope } from "./browser-takeover-gate.js";
import { acquireStateWriter, atomicJson, syncDirectory } from "./reach-durability.js";

type Phase = "draining" | "owner_control" | "verifying" | "blocked" | "completed" | "cancelled_before_owner";
interface Checkpoint {
  version: 1;
  id: string;
  phase: Phase;
  scope: TakeoverScope;
  expiresAt: number;
  verifiedAt?: number;
}

export interface BrowserTakeoverDependencies {
  /** Trusted server inspection. Include detached jobs, subprocesses and pending control effects. */
  inspectIdle(): Promise<boolean>;
  /** Recheck policy, job, node, profile, exact tab and site; never trust browser form claims. */
  inspectBinding(scope: TakeoverScope): Promise<boolean>;
  /** Read only, nonsecret evidence from the exact page. Return nothing if account is unverified. */
  verifyAuthenticated(scope: TakeoverScope): Promise<TakeoverScope | undefined>;
  /** Wall clock is used only for durable/display timestamps. */
  now?: () => number;
  /** Lease lifetime uses a monotonic clock so changing system time cannot extend it. */
  monotonicNow?: () => number;
}

const scopeFields = ["jobId", "ownerId", "nodeId", "profileId", "tabId", "origin", "accountId"] as const;
const equalScope = (left: TakeoverScope, right: TakeoverScope) => scopeFields.every(key => left[key] === right[key]);

function validScope(value: unknown): value is TakeoverScope {
  if (!value || typeof value !== "object") return false;
  const scope = value as TakeoverScope;
  if (!scopeFields.every(key => typeof scope[key] === "string" && scope[key].length <= 2048 &&
      scope[key].trim() === scope[key] && scope[key].length > 0 && !/[\u0000-\u001f\u007f]/u.test(scope[key]))) return false;
  try {
    const origin = new URL(scope.origin);
    return ["http:", "https:"].includes(origin.protocol) && origin.origin === scope.origin;
  } catch { return false; }
}

function validCheckpoint(value: unknown): value is Checkpoint {
  if (!value || typeof value !== "object") return false;
  const record = value as Checkpoint;
  return record.version === 1 && /^[0-9a-f-]{36}$/u.test(record.id) && validScope(record.scope) &&
    ["draining", "owner_control", "verifying", "blocked", "completed", "cancelled_before_owner"].includes(record.phase) &&
    Number.isSafeInteger(record.expiresAt) && record.expiresAt > 0 &&
    (record.phase !== "completed" || (Number.isSafeInteger(record.verifiedAt) && record.verifiedAt! > 0));
}

async function privateDirectory(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 ||
      (process.geteuid && info.uid !== process.geteuid())) throw new TakeoverHeld();
}

/** A configuration change cannot erase an unfinished private browser interval. */
export async function assertBrowserTakeoverDisabledIsSafe(stateDirectory: string): Promise<void> {
  const directory = path.join(stateDirectory, "browser-takeover");
  try { await lstat(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  let handle;
  try {
    await privateDirectory(stateDirectory);
    await privateDirectory(directory);
    try { handle = await open(path.join(directory, "checkpoint.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const info = await handle.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size < 1 || info.size > 32768 ||
        (process.geteuid && info.uid !== process.geteuid())) throw new TakeoverHeld();
    const record: unknown = JSON.parse(await handle.readFile("utf8"));
    if (!validCheckpoint(record) || !["completed", "cancelled_before_owner"].includes(record.phase)) throw new TakeoverHeld();
  } catch {
    throw new Error("An unfinished or unreadable browser handoff is present. Enable browser takeover and verify owner recovery before starting ordinary agent access.");
  } finally { await handle?.close(); }
}

async function bounded<T>(operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TakeoverHeld()), 3000); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * One controller belongs to one running node. All agent HTTP requests and
 * background control callbacks must enter it; typed port wrappers alone do
 * not fence arbitrary shell execution. Owner routes authenticate separately.
 * No credential, screenshot or page body is ever written to this checkpoint.
 * Active/corrupt state after a restart holds control until owner-authenticated
 * reconciliation proves the same job/tab/account. It never replays an effect.
 */
export class BrowserTakeoverController {
  readonly #directory: string;
  readonly #file: string;
  readonly #now: () => number;
  readonly #monotonicNow: () => number;
  #gate: BrowserTakeoverGate;
  #writer?: Server;
  #checkpoint?: Checkpoint;
  #lease?: ReturnType<BrowserTakeoverGate["request"]>;
  #held = false;
  #closed = false;
  #busy = false;
  #activeRequests = 0;
  #uncertainRequests = 0;
  #epoch = 0;
  #writes: Promise<void> = Promise.resolve();

  private constructor(stateDirectory: string, private readonly dependencies: BrowserTakeoverDependencies) {
    this.#directory = path.join(stateDirectory, "browser-takeover");
    this.#file = path.join(this.#directory, "checkpoint.json");
    this.#now = dependencies.now ?? Date.now;
    this.#monotonicNow = dependencies.monotonicNow ?? (() => performance.now());
    this.#gate = new BrowserTakeoverGate(this.#monotonicNow);
  }

  static async open(stateDirectory: string, dependencies: BrowserTakeoverDependencies): Promise<BrowserTakeoverController> {
    await privateDirectory(stateDirectory);
    const controller = new BrowserTakeoverController(stateDirectory, dependencies);
    try { await mkdir(controller.#directory, { mode: 0o700 }); await syncDirectory(stateDirectory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    await privateDirectory(controller.#directory);
    controller.#writer = await acquireStateWriter(controller.#directory);
    let handle;
    try {
      handle = await open(controller.#file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await handle.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size < 1 || info.size > 32768 ||
          (process.geteuid && info.uid !== process.geteuid())) throw new TakeoverHeld();
      const record: unknown = JSON.parse(await handle.readFile("utf8"));
      if (!validCheckpoint(record)) throw new TakeoverHeld();
      controller.#checkpoint = record;
      controller.#held = record.phase !== "completed" && record.phase !== "cancelled_before_owner";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") controller.#held = true;
    } finally { await handle?.close(); }
    return controller;
  }

  status() {
    const gate = this.#gate.status();
    if (this.#lease && gate.state === "blocked") this.#held = true;
    return {
      state: this.#closed || (this.#held && (!this.#lease || gate.state === "blocked")) ? "blocked" :
        this.#held ? gate.state : "agent_control",
      id: this.#checkpoint?.id,
      expiresAt: this.#checkpoint?.expiresAt,
      activeRequests: this.#activeRequests,
      uncertainRequests: this.#uncertainRequests,
      ownerInFlight: gate.ownerInFlight,
      recoveryRequired: this.#held && !this.#lease,
    };
  }

  /** Internal trusted transport use only; do not serialize private target details into MCP results. */
  currentScope(): TakeoverScope | undefined {
    return this.#checkpoint ? { ...this.#checkpoint.scope } : undefined;
  }

  /** Release only when the entire response/control callback has settled. */
  enterAgentRequest(): (() => void) | undefined {
    if (this.#closed || this.#held || this.#busy) return undefined;
    this.#activeRequests++;
    let released = false;
    return () => { if (!released) { released = true; this.#activeRequests--; } };
  }

  noteUncertainDisconnect(): void { this.#uncertainRequests++; }

  async agent<T>(kind: "observation" | "effect", operation: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#held || this.#busy) throw new TakeoverHeld();
    return this.#gate.agent(kind, operation);
  }

  #sameEpoch(epoch: number): void {
    if (this.#closed || this.#epoch !== epoch) throw new TakeoverHeld();
  }

  #require(id: string): Checkpoint {
    if (this.#closed || !this.#checkpoint || this.#checkpoint.id !== id) throw new TakeoverHeld();
    return this.#checkpoint;
  }

  async #save(record: Checkpoint, epoch: number): Promise<void> {
    const next = this.#writes.catch(() => undefined).then(async () => {
      this.#sameEpoch(epoch);
      await privateDirectory(this.#directory);
      await atomicJson(this.#file, record);
      this.#sameEpoch(epoch);
      this.#checkpoint = record;
    });
    this.#writes = next;
    return next;
  }

  async #inspect(scope: TakeoverScope, epoch: number): Promise<void> {
    if (!await bounded(() => this.dependencies.inspectIdle())) throw new TakeoverHeld();
    this.#sameEpoch(epoch);
    if (!await bounded(() => this.dependencies.inspectBinding(scope))) throw new TakeoverHeld();
    this.#sameEpoch(epoch);
  }

  async #block(record: Checkpoint, epoch: number): Promise<void> {
    if (this.#epoch !== epoch) return;
    this.#held = true;
    if (this.#lease) this.#gate.revoke(this.#lease);
    await this.#save({ ...record, phase: "blocked" }, epoch).catch(() => undefined);
  }

  async #cancelBeforeOwner(record: Checkpoint, epoch: number): Promise<void> {
    this.#sameEpoch(epoch);
    const gate = this.#gate.status();
    if (gate.ownerInFlight || gate.agentInFlight || this.#activeRequests) throw new TakeoverHeld();
    // No owner callback can run until begin succeeds. A rejected idle/binding
    // inspection therefore cancels preparation, not a private authentication.
    // Release only after this explicit cancellation receipt is durable.
    await this.#save({ ...record, phase: "cancelled_before_owner" }, epoch);
    this.#sameEpoch(epoch);
    this.#gate = new BrowserTakeoverGate(this.#monotonicNow);
    this.#lease = undefined;
    this.#held = false;
  }

  /** Only call after authenticating the actual owner, never from an MCP tool. */
  async begin(scope: TakeoverScope, ttlMs = 300_000) {
    const current = this.#gate.status();
    if (this.#closed || this.#held || this.#busy || this.#activeRequests || this.#uncertainRequests ||
        current.agentInFlight || current.ownerInFlight || !validScope(scope) ||
        !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 900_000) throw new TakeoverHeld();
    this.#lease = this.#gate.request(scope, ttlMs);
    this.#held = true; this.#busy = true;
    const epoch = ++this.#epoch;
    const record: Checkpoint = { version: 1, id: randomUUID(), phase: "draining",
      scope: { ...scope }, expiresAt: this.#now() + ttlMs };
    this.#checkpoint = record;
    let canCancel = false;
    try {
      // Persist the hold before any owner frame/input can be admitted.
      await this.#save(record, epoch);
      canCancel = true;
      await this.#inspect(scope, epoch);
      this.#gate.beginOwner(this.#lease);
      canCancel = false;
      await this.#save({ ...record, phase: "owner_control" }, epoch);
      return { id: record.id, scope: { ...record.scope }, expiresAt: record.expiresAt, state: "owner_control" as const };
    } catch {
      let cancelled = false;
      if (canCancel && this.#epoch === epoch) {
        try { await this.#cancelBeforeOwner(record, epoch); cancelled = true; } catch { /* Hold on uncertain storage. */ }
      }
      if (!cancelled) await this.#block(record, epoch);
      throw new TakeoverHeld();
    } finally { this.#busy = false; }
  }

  /** The callback is trusted server code, scoped to one tab; never arbitrary client JavaScript. */
  async owner<T>(id: string, operation: (scope: TakeoverScope) => Promise<T>): Promise<T> {
    const record = this.#require(id);
    if (!this.#lease || this.#busy || record.phase !== "owner_control") throw new TakeoverHeld();
    const epoch = this.#epoch;
    return this.#gate.owner(this.#lease, async () => {
      try {
        if (!await bounded(() => this.dependencies.inspectBinding(record.scope))) throw new TakeoverHeld();
        this.#sameEpoch(epoch);
        const result = await operation({ ...record.scope });
        if (!await bounded(() => this.dependencies.inspectBinding(record.scope))) throw new TakeoverHeld();
        this.#sameEpoch(epoch);
        return result;
      } catch {
        await this.#block(record, epoch);
        // Never propagate Playwright errors that may contain entered values.
        throw new TakeoverHeld();
      }
    });
  }

  async #verifyAndResume(record: Checkpoint, epoch: number): Promise<{ state: "agent_control"; jobId: string }> {
    await this.#inspect(record.scope, epoch);
    const observed = await bounded(() => this.dependencies.verifyAuthenticated(record.scope));
    this.#sameEpoch(epoch);
    if (!observed || !validScope(observed) || !equalScope(record.scope, observed)) throw new TakeoverHeld();
    if (this.#lease && this.#gate.status().state === "verifying") {
      this.#gate.completeVerification(this.#lease, observed);
      this.#lease = undefined;
    }
    // The outer hold remains closed while this verified receipt is fsynced.
    await this.#save({ ...record, phase: "completed", verifiedAt: this.#now() }, epoch);
    this.#sameEpoch(epoch);
    this.#gate = new BrowserTakeoverGate(this.#monotonicNow);
    this.#lease = undefined; this.#held = false; this.#uncertainRequests = 0;
    return { state: "agent_control", jobId: record.scope.jobId };
  }

  async finish(id: string): Promise<{ state: "agent_control"; jobId: string }> {
    const record = this.#require(id);
    if (!this.#held && record.phase === "completed") return { state: "agent_control", jobId: record.scope.jobId };
    if (!this.#lease || this.#busy || this.#gate.status().ownerInFlight) throw new TakeoverHeld();
    this.#gate.finishOwner(this.#lease);
    this.#busy = true;
    const epoch = ++this.#epoch;
    try {
      await this.#save({ ...record, phase: "verifying" }, epoch);
      return await this.#verifyAndResume(record, epoch);
    } catch {
      await this.#block(record, epoch);
      throw new TakeoverHeld();
    } finally { this.#busy = false; }
  }

  /** Fresh owner authentication is required. An expired link/session is insufficient. */
  async reconcile(id: string): Promise<{ state: "agent_control"; jobId: string }> {
    const record = this.#require(id);
    if (!this.#held && record.phase === "completed") return { state: "agent_control", jobId: record.scope.jobId };
    if (!this.#held) throw new TakeoverHeld();
    const gate = this.#gate.status();
    if (this.#busy || this.#activeRequests || gate.agentInFlight || gate.ownerInFlight ||
        (this.#lease && gate.state !== "blocked")) throw new TakeoverHeld();
    this.#held = true; this.#busy = true;
    const epoch = ++this.#epoch;
    try {
      await this.#save({ ...record, phase: "verifying" }, epoch);
      return await this.#verifyAndResume(record, epoch);
    } catch {
      await this.#block(record, epoch);
      throw new TakeoverHeld();
    } finally { this.#busy = false; }
  }

  async revoke(id: string): Promise<void> {
    const record = this.#require(id);
    if (!this.#held) throw new TakeoverHeld();
    this.#held = true;
    const epoch = ++this.#epoch;
    if (this.#lease) this.#gate.revoke(this.#lease);
    await this.#save({ ...record, phase: "blocked" }, epoch);
  }

  async close(): Promise<void> {
    const gate = this.#gate.status();
    if (this.#busy || this.#activeRequests || gate.agentInFlight || gate.ownerInFlight) throw new TakeoverHeld();
    this.#closed = true;
    await this.#writes.catch(() => undefined);
    await new Promise<void>((resolve, reject) => this.#writer?.close(error => error ? reject(error) : resolve()) ?? resolve());
    this.#writer = undefined;
  }
}
