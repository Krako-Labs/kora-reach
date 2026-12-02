import { realpathSync, lstatSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { DEFAULT_MANAGED_BROWSER_PROFILE, MANAGED_BROWSER_ENDPOINT_NAME } from "./managed-browser-paths.js";
import {
  captureRootIdentity, describeRootIdentities, inspectRootIdentity, policyHistoryDirectory, policyRecordDigest, policyRevision,
  readBoundedPolicyFile, readManagedPolicyHead, readManagedPolicyRecord, readPendingPolicyTransition,
  readOwnerFile, unavailableRootIdentity, workspacePolicySchema, rootIdentitySchema, type WorkspacePolicyDocument, type WorkspaceRootIdentity,
} from "./workspace-policy-storage.js";

export type WorkspaceAccessMode = "legacy-unrestricted" | "restricted" | "full";
export type WorkspaceScopeReason = "outside_workspace" | "execution_disabled" | "root_unavailable" |
  "root_identity_changed" | "root_identity_unverified" | "control_state" | "root_mutation";
export const executionScopeSchema = z.enum(["host_account", "workspace_only"])
  .describe("host_account uses the operator-enabled service account. workspace_only requires OS isolation and is refused by this runtime.");
export type ExecutionScope = z.infer<typeof executionScopeSchema>;

export class PolicyDenied extends Error {
  constructor(readonly code = "WORKSPACE_DENIED", message = "Operation denied by local workspace policy", readonly scopeReason?: WorkspaceScopeReason) {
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
export const hostExecutionTools = new Set(["exec_command", "run_script", "write_stdin", "kora_local_task", "reach_job_start", "reach_auth_preflight"]);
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
    try { lstatSync(target); throw new PolicyDenied(); }
    catch (leafError) { if ((leafError as NodeJS.ErrnoException).code !== "ENOENT") throw new PolicyDenied(); }
    const parent = path.dirname(target);
    if (parent === target) throw new PolicyDenied();
    return path.join(canonicalTarget(parent), path.basename(target));
  }
}

const policySnapshotSchema = z.object({
  schemaVersion: z.number().int().min(1).max(2),
  mode: z.enum(["restricted", "full"]),
  allowExecution: z.boolean(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  managedRecord: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  roots: z.array(rootIdentitySchema).max(32),
}).strict();
type PolicySnapshot = z.infer<typeof policySnapshotSchema>;
/** Private child-process context, never a user-supplied MCP input or a grant. */
export const workspacePolicyProbeSeedSchema = policySnapshotSchema.nullable();
export type WorkspacePolicyProbeSeed = z.infer<typeof workspacePolicyProbeSeedSchema>;
export interface WorkspacePolicyChange {
  previousRevision: string;
  revision: string;
  mode: WorkspaceAccessMode;
  allowExecution: boolean;
}

export class WorkspacePolicy {
  readonly enabled: boolean;
  readonly #file?: string;
  readonly #protected: string[];
  readonly #probeOnly: boolean;
  #snapshot?: PolicySnapshot;
  #invalidated = false;
  #auditBlocked = false;
  #observer?: (change: WorkspacePolicyChange) => void;

  constructor(config: Pick<AppConfig, "reachPolicyFile" | "reachStateDirectory" | "oauthStateFile">,
    probeSeed?: WorkspacePolicyProbeSeed) {
    this.enabled = Boolean(config.reachPolicyFile);
    this.#probeOnly = probeSeed !== undefined;
    this.#file = config.reachPolicyFile;
    this.#protected = config.reachPolicyFile ? [config.reachStateDirectory, config.oauthStateFile,
      config.reachPolicyFile, policyHistoryDirectory(config.reachPolicyFile),
      path.join(DEFAULT_MANAGED_BROWSER_PROFILE, MANAGED_BROWSER_ENDPOINT_NAME),
      ...["mcp-token", "approval-key", "settings.json", "start.sh"].map(name => path.join(path.dirname(config.reachPolicyFile!), name))].map(value => path.resolve(value)) : [];
    if (probeSeed !== undefined) {
      probeSeed = workspacePolicyProbeSeedSchema.parse(probeSeed);
      if (Boolean(probeSeed) !== this.enabled) throw new PolicyDenied("POLICY_CHANGED");
    }
    if (this.#file) {
      try {
        if (probeSeed) {
          const raw = this.#rawPolicy();
          if (policyRevision(raw) !== probeSeed.revision) throw new PolicyDenied("POLICY_CHANGED");
          this.#snapshot = this.#snapshotFrom(raw, workspacePolicySchema.parse(JSON.parse(raw)), probeSeed.roots);
          // Fresh children must retain the live server's legacy root pins. A
          // new constructor must not silently approve a replaced root or alias.
          if (JSON.stringify(this.#snapshot) !== JSON.stringify(probeSeed)) throw new PolicyDenied("POLICY_CHANGED");
        } else this.#snapshot = this.#readSnapshot();
      } catch {
        if (probeSeed !== undefined) throw new PolicyDenied("POLICY_CHANGED");
        throw new Error("Invalid local workspace policy; startup refused");
      }
    }
  }

  /** Control-state reads only; do not resolve or inspect any approved target. */
  readOnlyProbeSeed(): WorkspacePolicyProbeSeed {
    this.#assertCurrent();
    return this.#snapshot ? structuredClone(this.#snapshot) : null;
  }

  // The callback records a validated transition before it can authorize a new effect.
  // It receives no request token, credential, or policy file content.
  observeChanges(observer: (change: WorkspacePolicyChange) => void): void { this.#observer = observer; }

  #rawPolicy(): string {
    return readBoundedPolicyFile(this.#file!);
  }

  #snapshotFrom(raw: string, document: WorkspacePolicyDocument, rootPins?: WorkspaceRootIdentity[]): PolicySnapshot {
    const record = readManagedPolicyRecord(this.#file!, raw);
    if (record) readOwnerFile(this.#file!);
    if (document.version === 2 && document.mode === "restricted" && document.revision && !record) {
      throw Error("Managed policy revision lacks its owner record.");
    }
    if (document.version === 2 && document.mode === "full") {
      return { schemaVersion: 2, mode: "full", allowExecution: true, revision: policyRevision(raw), managedRecord: null, roots: [] };
    }
    if (rootPins && !record && JSON.stringify(rootPins.map(root => root.path)) !==
        JSON.stringify(document.roots.map(root => path.resolve(root)))) throw new PolicyDenied("POLICY_CHANGED");
    const roots = record?.roots ?? rootPins ?? document.roots.map(root => {
      try { return captureRootIdentity(root); }
      catch { return unavailableRootIdentity(root); }
    });
    return { schemaVersion: document.version, mode: "restricted",
      allowExecution: document.allowExecution, revision: policyRevision(raw),
      managedRecord: record ? policyRecordDigest(record) : null, roots };
  }
  #readSnapshot(): PolicySnapshot {
    const raw = this.#rawPolicy();
    return this.#snapshotFrom(raw, workspacePolicySchema.parse(JSON.parse(raw)));
  }

  get policyCurrent(): boolean {
    if (!this.#file) return true;
    try {
      const raw = this.#rawPolicy(), revision = policyRevision(raw);
      const record = readManagedPolicyRecord(this.#file, raw);
      const managedRecord = record ? policyRecordDigest(record) : null;
      const previous = this.#snapshot!;
      if (this.#probeOnly && (revision !== previous.revision || managedRecord !== previous.managedRecord)) {
        throw Error("Policy changed during read-only child observation.");
      }
      if (revision === previous.revision && managedRecord === previous.managedRecord) {
        if (record) { readOwnerFile(this.#file); this.#invalidated = false; this.#auditBlocked = false; }
        return !this.#invalidated;
      }
      // Owner CLI commits the complete private record before replacing the policy.
      // Arbitrary file edits retain the original fail-closed reload contract.
      if (!record) throw Error("Policy changed without an owner-managed record.");
      const candidate = this.#snapshotFrom(raw, workspacePolicySchema.parse(JSON.parse(raw)));
      this.#observer?.({ previousRevision: previous.revision, revision: candidate.revision,
        mode: candidate.mode, allowExecution: candidate.allowExecution });
      this.#snapshot = candidate;
      this.#invalidated = false;
      this.#auditBlocked = false;
      return true;
    } catch (error) {
      this.#auditBlocked = typeof error === "object" && error !== null && "code" in error && error.code === "AUDIT_UNAVAILABLE";
      this.#invalidated = true;
      return false;
    }
  }

  get mode(): WorkspaceAccessMode { this.policyCurrent; return this.#snapshot?.mode ?? "legacy-unrestricted"; }
  get digest(): string | undefined { this.policyCurrent; return this.#snapshot?.revision; }
  get fullComputerAccess(): boolean { return this.policyCurrent && this.#snapshot?.mode === "full"; }
  get restricted(): boolean { this.policyCurrent; return this.#snapshot?.mode === "restricted"; }
  get unrestrictedHostAccess(): boolean { return this.policyCurrent && this.#snapshot?.mode !== "restricted"; }
  get allowExecution(): boolean { return this.policyCurrent && (this.#snapshot?.allowExecution ?? true); }

  diagnostics() {
    const current = this.policyCurrent, snapshot = this.#snapshot;
    let persistedRevision: string | null = null, ownerUid: number | null = null;
    try {
      if (this.#file) {
        persistedRevision = policyRevision(this.#rawPolicy());
        ownerUid = statSync(this.#file).uid;
      }
    } catch { /* Report unavailable persisted state independently of the loaded snapshot. */ }
    let recoveryAction: "recover_pending_transition" | "repair_managed_state" | "reload_unmanaged_policy" | "repair_audit_storage" | null = null;
    if (!current && this.#file) {
      recoveryAction = snapshot?.managedRecord ? "repair_managed_state" : "reload_unmanaged_policy";
      try {
        const head = readManagedPolicyHead(this.#file);
        if (head) {
          recoveryAction = "repair_managed_state";
          if (head.pendingRevision) {
            readPendingPolicyTransition(this.#file, readOwnerFile(this.#file), head);
            recoveryAction = "recover_pending_transition";
          }
        }
      } catch { recoveryAction = "repair_managed_state"; }
      if (this.#auditBlocked) recoveryAction = "repair_audit_storage";
    }
    return {
      mode: snapshot?.mode ?? "legacy-unrestricted", enabled: this.enabled, current,
      revision: snapshot?.revision ?? null, persistedRevision, schemaVersion: snapshot?.schemaVersion ?? null,
      policyFile: this.#file ?? null, historyDirectory: this.#file ? policyHistoryDirectory(this.#file) : null, ownerUid,
      roots: describeRootIdentities(snapshot?.roots ?? [], Boolean(snapshot?.managedRecord)),
      execution: { allowed: current && (snapshot?.allowExecution ?? true),
        authority: current && (snapshot?.allowExecution ?? true) ? "host_account" as const : "disabled" as const, sandboxed: false as const },
      reloadRequired: recoveryAction === "reload_unmanaged_policy", recoveryAction, ownerUidIsHumanProof: false as const,
    };
  }

  #assertCurrent(): void {
    if (!this.policyCurrent) {
      if (this.#auditBlocked) throw new PolicyDenied("AUDIT_UNAVAILABLE", "Policy activation requires writable private audit storage");
      throw new PolicyDenied("POLICY_CHANGED", "Local workspace policy changed; inspect owner status for recovery");
    }
  }
  execution(): void {
    this.#assertCurrent();
    if (!(this.#snapshot?.allowExecution ?? true)) throw new PolicyDenied("WORKSPACE_DENIED", undefined, "execution_disabled");
  }

  #protectControlState(lexical: string, canonical: string, mutation: boolean): void {
    const protectedPaths = this.#protected.flatMap(value => [value, canonicalTarget(value)]);
    for (const candidate of [lexical, canonical]) {
      if (protectedPaths.some(root => within(root, candidate) || (mutation && within(candidate, root)))) {
        throw new PolicyDenied("WORKSPACE_DENIED", undefined, "control_state");
      }
    }
  }

  path(target: string, mutation = false): string {
    if (!this.enabled) return target;
    this.#assertCurrent();
    try {
      const lexical = path.resolve(target), roots = this.#snapshot!.roots;
      const lexicalCandidates = roots.filter(root => within(root.path, lexical) || (root.canonicalPath && within(root.canonicalPath, lexical)));
      if (this.#snapshot!.mode === "restricted" && !lexicalCandidates.length) {
        throw new PolicyDenied("WORKSPACE_DENIED", undefined, "outside_workspace");
      }
      const canonical = canonicalTarget(lexical);
      // Resolve aliases before selecting a nested grant. Otherwise a long parent
      // alias could conceal the stricter child identity and admit its replacement.
      const candidates = roots.filter(root => lexicalCandidates.includes(root) ||
        (root.canonicalPath && within(root.canonicalPath, canonical)));
      const canonicalSpecificity = (entry: WorkspaceRootIdentity) =>
        entry.canonicalPath && within(entry.canonicalPath, canonical) ? entry.canonicalPath.length : 0;
      const root = candidates.sort((a, b) => canonicalSpecificity(b) - canonicalSpecificity(a) || b.path.length - a.path.length)[0];
      const lexicalSpecificity = (entry: WorkspaceRootIdentity) => Math.max(
        within(entry.path, lexical) ? entry.path.length : 0,
        entry.canonicalPath && within(entry.canonicalPath, lexical) ? entry.canonicalPath.length : 0);
      const lexicalRoot = lexicalCandidates.sort((a, b) => lexicalSpecificity(b) - lexicalSpecificity(a))[0];
      // A retargeted approved alias must not become valid merely because its new
      // destination happens to be another approved root.
      for (const applicable of new Set([lexicalRoot, root])) {
        if (!applicable) continue;
        const state = inspectRootIdentity(applicable);
        if (state !== "ready") {
          const reason = state === "unavailable" ? "root_unavailable"
            : state === "identity_changed" ? "root_identity_changed" : "root_identity_unverified";
          throw new PolicyDenied("WORKSPACE_DENIED", undefined, reason);
        }
      }
      this.#protectControlState(lexical, canonical, mutation);
      if (this.#snapshot!.mode === "full") return lexical;
      if (!root?.canonicalPath || !within(root.canonicalPath, canonical)) {
        throw new PolicyDenied("WORKSPACE_DENIED", undefined, "outside_workspace");
      }
      for (const candidate of [lexical, canonical]) {
        if (mutation && roots.some(entry => within(candidate, entry.path) || (entry.canonicalPath && within(candidate, entry.canonicalPath)))) {
          throw new PolicyDenied("WORKSPACE_DENIED", undefined, "root_mutation");
        }
      }
      return lexical;
    } catch (error) { if (error instanceof PolicyDenied) throw error; throw new PolicyDenied(); }
  }

  unsupported(): void { if (this.restricted) throw new PolicyDenied(); }
}
