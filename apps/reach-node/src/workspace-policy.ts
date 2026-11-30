import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AppConfig } from "./config.js";

export type WorkspaceAccessMode = "legacy-unrestricted" | "restricted" | "full";

export const executionScopeSchema = z.enum(["host_account", "workspace_only"])
  .describe("host_account uses the operator-enabled service account. workspace_only requires OS isolation and is refused by this runtime.");
export type ExecutionScope = z.infer<typeof executionScopeSchema>;

export class PolicyDenied extends Error {
  constructor(readonly code = "WORKSPACE_DENIED", message = "Operation denied by local workspace policy", readonly scopeReason?: "outside_workspace") {
    super(message);
    this.name = "PolicyDenied";
  }
}
export function admitHostExecution(policy?: WorkspacePolicy, required: ExecutionScope = "host_account"): void {
  policy?.execution();
  if (required === "workspace_only") {
    throw new PolicyDenied("WORKSPACE_ISOLATION_UNAVAILABLE", "Workspace-only execution requires an OS-isolated runner");
  }
}
export const hostExecutionTools = new Set(["exec_command", "run_script", "write_stdin", "kora_local_task", "reach_job_start"]);

export function canReadExecutionDetails(policy: WorkspacePolicy | undefined, cwd: string): boolean {
  if (!policy) return true;
  if (!policy.allowExecution) return false;
  try { policy.path(cwd); return true; } catch { return false; }
}

export function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function canonicalTarget(target: string): string {
  try { return realpathSync(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new PolicyDenied();
    // A dangling symlink is not a new destination.
    try { lstatSync(target); throw new PolicyDenied(); }
    catch (leafError) {
      if ((leafError as NodeJS.ErrnoException).code !== "ENOENT") throw new PolicyDenied();
    }
    const parent = path.dirname(target);
    if (parent === target) throw new PolicyDenied();
    return path.join(canonicalTarget(parent), path.basename(target));
  }
}

const rootsSchema = z.array(z.string().min(1).refine(value => path.isAbsolute(value))).min(1).max(32);
const policySchema = z.union([
  // M5 compatibility. Version 1 always means restricted workspace admission.
  z.object({ version: z.literal(1), roots: rootsSchema, allowExecution: z.boolean() }).strict(),
  z.object({
    version: z.literal(2),
    mode: z.literal("restricted"),
    roots: rootsSchema,
    allowExecution: z.boolean(),
  }).strict(),
  // Explicit Full Computer Access. Shell and file operations retain the service account's OS permissions.
  z.object({ version: z.literal(2), mode: z.literal("full") }).strict(),
]);

export class WorkspacePolicy {
  readonly enabled: boolean;
  #configuredExecution: boolean;
  readonly #file?: string;
  #fileInfo?: ReturnType<typeof statSync>;
  #invalidated = false;
  readonly mode: WorkspaceAccessMode;
  readonly digest?: string;
  readonly #roots: Array<{ lexical: string; canonical: string; dev: number; ino: number }> = [];
  readonly #protected: string[] = [];

  constructor(config: AppConfig) {
    this.enabled = Boolean(config.reachPolicyFile);
    this.mode = this.enabled ? "restricted" : "legacy-unrestricted";
    this.#configuredExecution = !this.enabled;
    this.#file = config.reachPolicyFile;
    if (!config.reachPolicyFile) return;
    try {
      this.#fileInfo = statSync(config.reachPolicyFile);
      const raw = readFileSync(config.reachPolicyFile, "utf8");
      const policy = policySchema.parse(JSON.parse(raw));
      this.digest = createHash("sha256").update(raw).digest("hex");
      this.#protected = [config.reachStateDirectory, config.oauthStateFile, config.reachPolicyFile]
        .flatMap(value => [path.resolve(value), canonicalTarget(path.resolve(value))]);

      if (policy.version === 2 && policy.mode === "full") {
        this.mode = "full";
        this.#configuredExecution = true;
        return;
      }

      this.mode = "restricted";
      this.#configuredExecution = policy.allowExecution;
      this.#roots = policy.roots.map(root => {
        const lexical = path.resolve(root), canonical = realpathSync(lexical);
        const info = statSync(canonical);
        if (!info.isDirectory()) throw new Error("Root is not a directory");
        return { lexical, canonical, dev: info.dev, ino: info.ino };
      });
    } catch { throw new Error("Invalid local workspace policy; startup refused"); }
  }

  get fullComputerAccess(): boolean { return this.mode === "full" && this.policyCurrent; }
  get restricted(): boolean { return this.mode === "restricted"; }
  get unrestrictedHostAccess(): boolean { return this.mode !== "restricted" && this.policyCurrent; }

  get policyCurrent(): boolean {
    if (!this.#file) return true;
    if (this.#invalidated) return false;
    try {
      const current = statSync(this.#file);
      const previous = this.#fileInfo;
      if (previous && current.dev === previous.dev && current.ino === previous.ino &&
          current.ctimeMs === previous.ctimeMs && current.mtimeMs === previous.mtimeMs &&
          current.size === previous.size) return true;
      if (current.isFile() && current.size <= 1024 * 1024 && createHash("sha256").update(readFileSync(this.#file)).digest("hex") === this.digest) {
        this.#fileInfo = current;
        return true;
      }
    } catch { /* A missing or unreadable policy cannot authorize a new effect. */ }
    this.#invalidated = true;
    return false;
  }

  get allowExecution(): boolean { return this.#configuredExecution && this.policyCurrent; }

  #assertCurrent(): void {
    if (!this.policyCurrent) throw new PolicyDenied("POLICY_CHANGED", "Local workspace policy changed; reload the node before accepting new work");
  }

  execution(): void {
    this.#assertCurrent();
    if (!this.#configuredExecution) throw new PolicyDenied();
  }

  #protectControlState(lexical: string, canonical: string, mutation: boolean): void {
    // Even Full Computer Access excludes Reach's own credential/control state from direct file tools.
    // Shell execution remains the service account's normal OS authority by design.
    const protectedPaths = this.#protected.flatMap(value => [value, canonicalTarget(value)]);
    for (const candidate of [lexical, canonical]) {
      if (protectedPaths.some(root => within(root, candidate) || (mutation && within(candidate, root)))) {
        throw new PolicyDenied();
      }
    }
  }

  path(target: string, mutation = false): string {
    if (!this.enabled) return target;
    this.#assertCurrent();
    try {
      const lexical = path.resolve(target);
      if (this.restricted && !this.#roots.some(root => within(root.lexical, lexical) || within(root.canonical, lexical))) {
        throw new PolicyDenied("WORKSPACE_DENIED", undefined, "outside_workspace");
      }
      const canonical = canonicalTarget(lexical);
      this.#protectControlState(lexical, canonical, mutation);
      if (this.mode === "full") return lexical;

      // Check all restricted-mode pins: moving or retargeting a configured root invalidates admission.
      for (const root of this.#roots) {
        const info = statSync(root.lexical);
        if (realpathSync(root.lexical) !== root.canonical || info.dev !== root.dev || info.ino !== root.ino) throw new PolicyDenied();
      }
      if (!this.#roots.some(root => within(root.canonical, canonical))) throw new PolicyDenied();
      for (const candidate of [lexical, canonical]) {
        if (mutation && this.#roots.some(root => within(candidate, root.canonical) || within(candidate, root.lexical))) {
          throw new PolicyDenied();
        }
      }
      return lexical;
    } catch (error) { if (error instanceof PolicyDenied) throw error; throw new PolicyDenied(); }
  }

  unsupported(): void {
    if (this.mode === "restricted") throw new PolicyDenied();
  }
}
