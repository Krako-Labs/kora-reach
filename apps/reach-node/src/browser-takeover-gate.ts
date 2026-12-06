/**
 * In-process admission/drain primitive for the future owner-authenticated
 * takeover boundary. NOT an authentication mechanism or an OS sandbox.
 * Do not expose transitions as ordinary MCP tools. The trusted transport
 * must independently authenticate the owner and bind the requested scope.
 * A restart loses this memory: durable recovery and transport-level drain
 * are required before a production takeover is enabled.
 */
export type TakeoverScope = Readonly<{
  jobId: string; ownerId: string; nodeId: string; profileId: string;
  tabId: string; origin: string; accountId: string;
}>;
type State = "agent_control" | "draining" | "owner_control" | "verifying" | "blocked";
type Lease = Readonly<{ generation: number; scope: TakeoverScope }>;
export class TakeoverHeld extends Error {
  readonly code = "TAKEOVER_HELD";
  constructor() { super("Browser control held; reconcile prior work before resuming."); }
}
const fields = ["jobId", "ownerId", "nodeId", "profileId", "tabId", "origin", "accountId"] as const;
const exactScope = (a: TakeoverScope, b: TakeoverScope) => fields.every(k => a[k] === b[k]);
export class BrowserTakeoverGate {
  #state: State = "agent_control";
  #generation = 0;
  #agentInFlight = 0;
  #effectsInFlight = 0;
  #ownerInFlight = 0;
  #lease?: Lease;
  #deadline = 0;
  constructor(private readonly now: () => number = () => performance.now()) {}
  #expire() {
    if (this.#lease && this.#state !== "blocked" && this.now() >= this.#deadline) {
      this.#state = "blocked";
    }
  }
  status() {
    this.#expire();
    return { state: this.#state, agentInFlight: this.#agentInFlight, effectsInFlight: this.#effectsInFlight,
      ownerInFlight: this.#ownerInFlight, generation: this.#generation };
  }
  async agent<T>(kind: "observation" | "effect", operation: () => Promise<T>): Promise<T> {
    this.#expire();
    if (this.#state !== "agent_control" || (kind !== "observation" && kind !== "effect")) throw new TakeoverHeld();
    const generation = this.#generation;
    this.#agentInFlight++;
    if (kind === "effect") this.#effectsInFlight++;
    try {
      const result = await operation();
      // Do not return stale observations or errors across the private boundary.
      // An effect may already have happened; this is NOT a retry instruction.
      if (generation !== this.#generation || this.#state !== "agent_control") throw new TakeoverHeld();
      return result;
    } catch (error) {
      if (generation !== this.#generation || this.#state !== "agent_control") throw new TakeoverHeld();
      throw error;
    } finally {
      this.#agentInFlight--;
      if (kind === "effect") this.#effectsInFlight--;
    }
  }
  // Only a separately authenticated owner boundary may invoke this method.
  request(scope: TakeoverScope, ttlMs: number): Lease {
    this.#expire();
    // A pending mutation needs its normal durable receipt first. Do not
    // interrupt it or issue a new lease that obscures an uncertain result.
    if (this.#state !== "agent_control" || this.#effectsInFlight !== 0 || !fields.every(k => typeof scope[k] === "string" && scope[k].trim())
      || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 15 * 60_000) throw new TakeoverHeld();
    let origin: URL;
    try { origin = new URL(scope.origin); } catch { throw new TakeoverHeld(); }
    if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== scope.origin) throw new TakeoverHeld();
    const snapshot = Object.freeze(Object.fromEntries(fields.map(k => [k, scope[k]])) as TakeoverScope);
    this.#lease = Object.freeze({ generation: ++this.#generation, scope: snapshot });
    this.#deadline = this.now() + ttlMs;
    this.#state = "draining";
    return this.#lease;
  }
  #assert(lease: Lease, state: State) {
    this.#expire();
    if (lease !== this.#lease || this.#state !== state) throw new TakeoverHeld();
  }
  beginOwner(lease: Lease) {
    this.#assert(lease, "draining");
    if (this.#agentInFlight !== 0) throw new TakeoverHeld();
    this.#state = "owner_control";
  }
  async owner<T>(lease: Lease, operation: () => Promise<T>): Promise<T> {
    this.#assert(lease, "owner_control");
    if (this.#ownerInFlight !== 0) throw new TakeoverHeld();
    this.#ownerInFlight++;
    try {
      const result = await operation();
      this.#assert(lease, "owner_control");
      return result;
    } catch (error) {
      this.#assert(lease, "owner_control");
      throw error;
    } finally { this.#ownerInFlight--; }
  }
  finishOwner(lease: Lease) {
    this.#assert(lease, "owner_control");
    if (this.#ownerInFlight !== 0) throw new TakeoverHeld();
    this.#state = "verifying";
  }
  // Observed scope is supplied by a trusted verifier, not by owner UI claims.
  // This method is deliberately not a general unblock/recovery endpoint.
  completeVerification(lease: Lease, observed: TakeoverScope) {
    this.#assert(lease, "verifying");
    if (!exactScope(lease.scope, observed)) {
      this.#state = "blocked";
      throw new TakeoverHeld();
    }
    this.#state = "agent_control";
    this.#lease = undefined;
    this.#deadline = 0;
  }
  revoke(lease: Lease) {
    this.#expire();
    if (lease !== this.#lease) throw new TakeoverHeld();
    this.#state = "blocked";
  }
}
