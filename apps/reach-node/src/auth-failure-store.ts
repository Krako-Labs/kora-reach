import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { withGoalWriter, GoalWriterBusy } from "./goal-checkpoint-writer.js";
import { atomicJson, syncDirectory } from "./reach-durability.js";

export const authFailureCodes = ["AUTH_REQUIRED", "AUTH_EXPIRED", "AUTH_DENIED",
  "AUTH_INTERACTIVE_REQUIRED", "AUTH_PERMISSION_DENIED", "AUTH_HELPER_TIMEOUT",
  "SSH_HOST_KEY_MISMATCH", "NETWORK_UNAVAILABLE", "AUTH_UNKNOWN"] as const;
export type AuthFailureCode = typeof authFailureCodes[number];
const outcomeSchema = z.object({
  code: z.enum(["READY", ...authFailureCodes]), observedAt: z.string().datetime(),
  readVerified: z.boolean(), pid: z.number().int().positive().optional(),
  exitCode: z.number().int().nullable().optional(), timedOut: z.boolean().optional(),
  cleanupVerified: z.boolean().optional(),
  evidence: z.array(z.string().regex(/^[a-z0-9_]{1,80}$/)).max(12),
}).strict();
export type AuthProbeOutcome = z.infer<typeof outcomeSchema>;
const stateSchema = z.object({
  version: z.literal(1), generation: z.string().uuid(), status: z.enum(["idle", "running", "ready", "backoff", "blocked"]),
  attempts: z.number().int().min(0).max(3), updatedAt: z.number().int().nonnegative(),
  retryAt: z.number().int().nonnegative().optional(), outcome: outcomeSchema.optional(),
}).strict();
type State = z.infer<typeof stateSchema>;
async function writeState(file: string, state: Omit<State, "generation">): Promise<void> {
  await atomicJson(file, { ...state, generation: randomUUID() });
}
export interface CoordinatedAuthResult {
  failureKey: string;
  disposition: "executed" | "reused" | "suppressed" | "busy";
  outcome: AuthProbeOutcome;
  retryAt?: string;
  retryCount?: number;
  ownerResumeRequired: boolean;
}
const flights = new Map<string, Promise<CoordinatedAuthResult>>();

export function authFailureKey(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
function unavailable(): Error { return new Error("Authentication failure state is unavailable or unsafe"); }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }

async function privateDirectory(directory: string, create: boolean): Promise<void> {
  if (create) {
    try { await mkdir(directory, { mode: 0o700 }); await syncDirectory(path.dirname(directory)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 ||
      typeof process.getuid !== "function" || info.uid !== process.getuid?.()) throw unavailable();
}
async function readState(file: string): Promise<State | undefined> {
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (missing(error)) return undefined; throw unavailable(); }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 16384 || (info.mode & 0o077) !== 0 ||
        info.uid !== process.getuid?.()) throw unavailable();
    const buffer = Buffer.alloc(16385);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > 16384) throw unavailable();
    return stateSchema.parse(JSON.parse(buffer.toString("utf8", 0, used)));
  } catch { throw unavailable(); }
  finally { await handle.close(); }
}
function unknown(evidence: string): AuthProbeOutcome {
  return { code: "AUTH_UNKNOWN", observedAt: new Date().toISOString(), readVerified: false, evidence: [evidence] };
}

/**
 * Private metadata only: never credentials, raw URLs, stderr, or caller commands.
 * The local owner may explicitly resume a key. No MCP tool exposes that mutation.
 */
export class AuthFailureStore {
  constructor(readonly stateDirectory: string) {}

  async #directory(key: string): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(key)) throw unavailable();
    await privateDirectory(this.stateDirectory, false);
    const root = path.join(this.stateDirectory, "auth-failures");
    await privateDirectory(root, true);
    const directory = path.join(root, key);
    await privateDirectory(directory, true);
    return realpath(directory);
  }

  async run(key: string, operation: () => Promise<AuthProbeOutcome>): Promise<CoordinatedAuthResult> {
    const directory = await this.#directory(key);
    const existing = flights.get(directory);
    if (existing) return { ...await existing, disposition: "reused" };
    const running = withGoalWriter(directory, async () => {
      const file = path.join(directory, "state.json");
      const previous = await readState(file);
      const now = Date.now();
      const receipt = (outcome: AuthProbeOutcome, disposition: CoordinatedAuthResult["disposition"],
        ownerResumeRequired: boolean, retryAt?: number, attemptCount = previous?.attempts ?? 0): CoordinatedAuthResult => ({
        failureKey: key, disposition, outcome, ownerResumeRequired, retryCount: Math.max(0, attemptCount - 1),
        ...(retryAt === undefined ? {} : { retryAt: new Date(retryAt).toISOString() }),
      });
      if (previous?.status === "running") {
        // A process died after dispatch. Do not repeat an operation with unknown outcome.
        const outcome = unknown("previous_probe_interrupted");
        await writeState(file, { ...previous, status: "blocked", outcome, updatedAt: now });
        return receipt(outcome, "suppressed", true);
      }
      if (previous?.status === "blocked") {
        return receipt(previous.outcome ?? unknown("blocked_state_without_evidence"), "suppressed", true);
      }
      if (previous?.status === "backoff" && (previous.retryAt ?? Infinity) > now) {
        return receipt(previous.outcome!, "suppressed", false, previous.retryAt);
      }
      // Brief deduplication only. Reused evidence retains its original timestamp.
      if (previous?.status === "ready" && previous.outcome && now >= previous.updatedAt && now - previous.updatedAt < 2000) {
        return receipt(previous.outcome, "reused", false);
      }
      const attempts = Math.min((previous?.status === "ready" ? 0 : previous?.attempts ?? 0) + 1, 3);
      await writeState(file, { version: 1, status: "running", attempts, updatedAt: now });
      let outcome: AuthProbeOutcome;
      try { outcome = outcomeSchema.parse(await operation()); }
      catch { outcome = unknown("probe_failed_without_classified_evidence"); }
      if (outcome.code === "READY" && (!outcome.readVerified || outcome.cleanupVerified !== true)) outcome = unknown("inconsistent_read_evidence");
      const networkRetry = outcome.code === "NETWORK_UNAVAILABLE" && attempts < 3;
      const status = outcome.code === "READY" ? "ready" : networkRetry ? "backoff" : "blocked";
      const retryAt = networkRetry ? Date.now() + 1000 * 2 ** (attempts - 1) : undefined;
      await writeState(file, { version: 1, status, attempts,
        updatedAt: Date.now(), outcome, ...(retryAt === undefined ? {} : { retryAt }) });
      return receipt(outcome, "executed", status === "blocked", retryAt, attempts);
    }).catch(error => {
      if (!(error instanceof GoalWriterBusy)) throw error;
      return { failureKey: key, disposition: "busy", outcome: unknown("concurrent_probe_in_progress"),
        ownerResumeRequired: false } satisfies CoordinatedAuthResult;
    });
    flights.set(directory, running);
    try { return await running; }
    finally { if (flights.get(directory) === running) flights.delete(directory); }
  }

  /** Local owner interface. The revision prevents clearing a newer denial. */
  async status(key: string): Promise<{ failureKey: string; revision: string; state: State }> {
    const directory = await this.#directory(key);
    return withGoalWriter(directory, async () => {
      const state = await readState(path.join(directory, "state.json"));
      if (!state) throw new Error("Authentication failure key has no recorded state");
      return { failureKey: key, revision: authFailureKey([JSON.stringify(state)]), state };
    });
  }

  async #ownerUpdate(key: string, expectedRevision: string, denied: boolean): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(expectedRevision)) throw new Error("Authentication state revision is required");
    const directory = await this.#directory(key);
    await withGoalWriter(directory, async () => {
      const file = path.join(directory, "state.json");
      const previous = await readState(file);
      if (!previous || authFailureKey([JSON.stringify(previous)]) !== expectedRevision)
        throw new Error("Authentication state changed; inspect it again before the owner action");
      const next = stateSchema.parse({ version: 1, generation: randomUUID(), status: denied ? "blocked" : "idle",
        attempts: 0, updatedAt: Date.now(),
        ...(denied ? { outcome: { code: "AUTH_DENIED", observedAt: new Date().toISOString(), readVerified: false,
          evidence: ["owner_denied_authentication"] } } : {}) });
      const actions = path.join(directory, "owner-actions");
      await privateDirectory(actions, true);
      const actionId = randomUUID();
      const record = { version: 1, actionId, action: denied ? "deny" : "resume",
        observedAt: new Date().toISOString(), actor: "local_os_owner", uid: process.getuid?.(),
        previousRevision: expectedRevision, nextRevision: authFailureKey([JSON.stringify(next)]),
        previousGeneration: previous.generation, nextGeneration: next.generation };
      // Intent is durable first. Unique files preserve earlier denial provenance.
      await atomicJson(path.join(actions, actionId + ".intent.json"), { ...record, status: "intent" });
      await atomicJson(file, next);
      // Failure here is a partial outcome, never evidence that the state change did not happen.
      await atomicJson(path.join(actions, actionId + ".applied.json"), { ...record, status: "applied" });
    });
  }

  async recordDenial(key: string, expectedRevision: string): Promise<void> {
    await this.#ownerUpdate(key, expectedRevision, true);
  }

  async resume(key: string, expectedRevision: string): Promise<void> {
    await this.#ownerUpdate(key, expectedRevision, false);
  }
}
