import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { withGoalWriter } from "./goal-checkpoint-writer.js";
import { syncDirectory } from "./reach-durability.js";
import { within } from "./workspace-policy.js";
import { finishRootCreation, inspectRootCreation, prepareRootCreation } from "./workspace-root-create.js";
import {
  captureRootIdentity, describeRootIdentities, inspectRootIdentity, policyHistoryDirectory, policyRecordDigest,
  policyRevision, readManagedPolicyHead, readManagedPolicyRecord, readPendingPolicyTransition,
  readOwnerFile, readPolicyRecord, requireOwnerDirectory, unavailableRootIdentity, VolumeIdentityUnavailable, workspacePolicySchema,
  type WorkspacePolicyHead, type WorkspacePolicyRecord, type WorkspaceRootIdentity,
} from "./workspace-policy-storage.js";

export interface WorkspacePolicyCommand {
  action: "status" | "history" | "grant" | "revoke" | "rebind" | "recover";
  policyFile: string;
  path?: string;
  approvePath?: string;
  expectedRevision?: string;
  dryRun?: boolean;
  createRoot?: boolean;
  limit?: number;
}

const authority = {
  authorizationScope: "node_owner_configured_roots_for_all_authenticated_clients",
  fileRights: ["read", "write"], shellSandboxed: false, ownerUidIsHumanProof: false,
  runtimeActivationVerified: false,
};

function privateLocation(file: string): string {
  if (!path.isAbsolute(file) || file.includes("\0")) throw Error("Policy file must be an absolute path.");
  const target = path.resolve(file);
  requireOwnerDirectory(path.dirname(target));
  readOwnerFile(target);
  return target;
}

async function replacePrivate(file: string, content: string): Promise<void> {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(content); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}

async function saveRecord(file: string, record: WorkspacePolicyRecord): Promise<WorkspacePolicyRecord> {
  const directory = policyHistoryDirectory(file), target = path.join(directory, record.revision + ".json");
  try {
    const handle = await open(target, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(record) + "\n"); await handle.sync(); }
    finally { await handle.close(); }
    await syncDirectory(directory);
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = readPolicyRecord(file, record.revision);
    // An interrupted first adoption can leave its complete immutable baseline.
    if (previous.action === "adopt" && previous.previousRevision === null && record.action === "adopt" &&
        previous.policyText === record.policyText) return previous;
    if (policyRecordDigest(previous) !== policyRecordDigest(record)) throw Error("An immutable policy record already exists with different contents.");
    return previous;
  }
}

const saveHead = (file: string, head: WorkspacePolicyHead) =>
  replacePrivate(path.join(policyHistoryDirectory(file), "managed.json"), JSON.stringify(head) + "\n");

export function readPolicyHistory(file: string, limit = 20) {
  privateLocation(file);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error("History limit must be between 1 and 100.");
  const head = readManagedPolicyHead(file);
  if (!head) return { managed: false, currentRevision: null, pendingRevision: null, entries: [] };
  const entries: Array<Omit<WorkspacePolicyRecord, "policyText" | "roots" | "previousRecordDigest">> = [];
  let cursor: string | null = head.currentRevision, digest: string | null = head.currentRecordDigest;
  const seen = new Set<string>();
  while (cursor && entries.length < limit) {
    if (seen.has(cursor) || !digest) throw Error("Policy history contains an invalid chain.");
    seen.add(cursor);
    const { policyText: _policy, roots: _roots, previousRecordDigest, ...event } = readPolicyRecord(file, cursor, digest);
    entries.push(event);
    cursor = event.previousRevision;
    digest = previousRecordDigest;
  }
  if (head.pendingRevision) readPendingPolicyTransition(file, readOwnerFile(file), head);
  return { managed: true, currentRevision: head.currentRevision, pendingRevision: head.pendingRevision,
    entries, hasMore: Boolean(cursor) };
}

function storedStatus(file: string) {
  const raw = readOwnerFile(file), document = workspacePolicySchema.parse(JSON.parse(raw));
  const revision = policyRevision(raw), head = readManagedPolicyHead(file);
  const managed = Boolean(head);
  let record: WorkspacePolicyRecord | undefined, pending = false;
  if (head?.pendingRevision) {
    readPendingPolicyTransition(file, raw, head);
    record = readPolicyRecord(file, revision, revision === head.currentRevision ? head.currentRecordDigest : head.pendingRecordDigest!);
    pending = true;
  } else {
    record = readManagedPolicyRecord(file, raw);
    if (!record && document.version === 2 && document.mode === "restricted" && document.revision) {
      throw Error("Managed policy lacks its control record. Repair managed state before using it.");
    }
  }
  let roots: WorkspaceRootIdentity[] = [], allowed = true;
  if (!(document.version === 2 && document.mode === "full")) {
    roots = record?.roots ?? document.roots.map(root => {
      try { return captureRootIdentity(root); } catch { return unavailableRootIdentity(root); }
    });
    allowed = document.allowExecution;
  }
  return {
    ...authority, status: pending ? "pending_recovery" : "stored", policyFile: file,
    schemaVersion: document.version, revision, currentRevision: head?.currentRevision ?? revision,
    pendingRevision: head?.pendingRevision ?? null, managed,
    roots: describeRootIdentities(roots, Boolean(record)),
    allowExecution: allowed, executionAuthority: allowed ? "host_account" : "disabled",
    recoveryAction: pending ? "recover_pending_transition" : null,
    requiresManagedPolicyRuntime: managed, legacyBinaryRollbackAllowed: !managed,
    ownerUid: lstatSync(file).uid,
  };
}

function coverage(target: string, roots: WorkspaceRootIdentity[], prior: WorkspaceRootIdentity[] = []) {
  const aliases = new Set([target]);
  for (const root of [...prior, ...roots]) {
    if (root.canonicalPath && within(root.path, target)) aliases.add(path.join(root.canonicalPath, path.relative(root.path, target)));
  }
  const coveringRoots = roots.filter(root => [...aliases].some(alias =>
    within(root.path, alias) || (root.canonicalPath && within(root.canonicalPath, alias)))).map(root => root.path);
  return { targetStillCovered: coveringRoots.length > 0, coveringRoots,
    coverageBasis: "configured_paths_only" as const, actualAccessVerified: false as const };
}

function approvedTarget(command: WorkspacePolicyCommand, target = command.path ?? command.approvePath): string {
  if (!target || !path.isAbsolute(target) || target.includes("\0")) throw Error("An absolute project path is required.");
  const resolved = path.resolve(target);
  if (!command.approvePath || command.approvePath !== resolved || (command.path !== undefined && command.path !== resolved)) {
    throw Error("Use --approve-path with the exact normalized project path already authorized by the owner.");
  }
  return resolved;
}

async function recover(file: string, command: WorkspacePolicyCommand) {
  const raw = readOwnerFile(file), current = policyRevision(raw), head = readManagedPolicyHead(file);
  if (command.expectedRevision !== current) throw Error("Policy revision changed. Inspect status before retrying.");
  if (!head?.pendingRevision) {
    // storedStatus validates both the committed head and full record. A stale
    // restored policy must never be reported as an unchanged successful recovery.
    return { ...storedStatus(file), operation: "unchanged" };
  }
  const next = readPendingPolicyTransition(file, raw, head);
  approvedTarget(command, next.approvedPath ?? undefined);
  if (command.dryRun) return { ...storedStatus(file), operation: "recover_planned", targetRevision: next.revision };
  if (current === head.currentRevision) await replacePrivate(file, next.policyText);
  await saveHead(file, { version: 1, currentRevision: next.revision, currentRecordDigest: head.pendingRecordDigest!,
    pendingRevision: null, pendingRecordDigest: null });
  return { ...storedStatus(file), operation: "recovered" };
}

export async function manageWorkspacePolicy(command: WorkspacePolicyCommand) {
  const file = privateLocation(command.policyFile), action = command.action;
  if (command.createRoot && action !== "grant") throw Error("--create-root is only valid with an exact owner grant.");
  if (action === "status") return { ...storedStatus(file), ...(command.approvePath ? {
    rootCreation: inspectRootCreation(file, approvedTarget(command)),
  } : {}) };
  if (action === "history") return readPolicyHistory(file, command.limit);
  if (!/^[a-f0-9]{64}$/.test(command.expectedRevision ?? "")) throw Error("Use --expected-revision from the current owner status.");
  return withGoalWriter(path.dirname(file), async () => {
    if (action === "recover") return recover(file, command);
    const raw = readOwnerFile(file), revision = policyRevision(raw);
    if (command.expectedRevision !== revision) throw Error("Policy revision changed. Inspect status before retrying.");
    const document = workspacePolicySchema.parse(JSON.parse(raw));
    if (document.version === 2 && document.mode === "full") throw Error("Full access does not support scoped root changes.");
    const head = readManagedPolicyHead(file);
    if (head?.pendingRevision) throw Error("An owner policy transition needs recovery before a new change.");
    const previous = readManagedPolicyRecord(file, raw);
    if (document.version === 2 && document.revision && !previous) throw Error("Managed policy lacks its control record.");
    const target = approvedTarget(command);
    const roots: WorkspaceRootIdentity[] = previous ? [...previous.roots] : document.roots.map(root => {
      try { return captureRootIdentity(root, true); }
      catch (error) { if (error instanceof VolumeIdentityUnavailable) throw error; return unavailableRootIdentity(root); }
    });
    const baselineRoots = [...roots];
    const index = roots.findIndex(root => root.path === target);
    if (action === "grant" && index >= 0 && previous) {
      if (inspectRootIdentity(roots[index]!) !== "ready") throw Error("Existing root identity is unavailable or changed. Inspect it and explicitly rebind if approved.");
      const rootCreation = command.createRoot && !command.dryRun ? await finishRootCreation(file, target, revision) : null;
      return { ...storedStatus(file), operation: "unchanged", ...coverage(target, roots), ...(rootCreation ? { rootCreation } : {}) };
    }
    if (action === "revoke" && index < 0) return { ...storedStatus(file), operation: "no_exact_grant", ...coverage(target, roots) };
    if (action === "rebind" && index < 0) throw Error("Only an existing approved root can be rebound.");
    if (command.createRoot && index < 0 && roots.length >= 32) throw Error("At most 32 project roots may be approved.");
    const creation = command.createRoot ? await prepareRootCreation(file, target, revision, command.dryRun) : undefined;
    if (creation?.phase === "planned") return { ...storedStatus(file), operation: "create_and_grant_planned",
      approvedPath: target, resultingRoots: [...roots.map(root => root.path), target],
      executionPermissionChanged: false, requiresManagedPolicyRuntime: true, legacyBinaryRollbackAllowed: false,
      rootCreation: { recordedPhase: "planned", target, filesystemChanged: false },
      ...coverage(target, roots, baselineRoots) };
    if (action === "revoke") roots.splice(index, 1);
    else {
      const identity = creation?.identity ?? captureRootIdentity(target, true);
      if (creation && (inspectRootIdentity(identity) !== "ready" || lstatSync(target).isSymbolicLink())) {
        throw Error("Created root identity changed before policy registration. Inspect its receipt; no scope was granted.");
      }
      if (index < 0) roots.push(identity);
      else if (action === "rebind" || !previous) roots[index] = identity;
    }
    if (roots.length > 32) throw Error("At most 32 project roots may be approved.");
    const nextRaw = JSON.stringify({ version: 2, mode: "restricted", roots: roots.map(root => root.path),
      allowExecution: document.allowExecution, revision: randomUUID() }, null, 2) + "\n";
    const nextRevision = policyRevision(nextRaw);
    const actorUid = process.getuid!(), recordedAt = new Date().toISOString();
    if (command.dryRun) return { ...storedStatus(file), operation: action + "_planned", approvedPath: target,
      resultingRoots: roots.map(root => root.path), requiresManagedPolicyRuntime: true,
      legacyBinaryRollbackAllowed: false, executionPermissionChanged: false, ...coverage(target, roots, baselineRoots) };
    const directory = policyHistoryDirectory(file);
    await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    requireOwnerDirectory(directory);
    const baseline = previous ?? await saveRecord(file, {
      version: 1, revision, previousRevision: null, previousRecordDigest: null, action: "adopt", approvedPath: null,
      actorUid, recordedAt, policyText: raw, roots: baselineRoots,
    });
    const next: WorkspacePolicyRecord = { version: 1, revision: nextRevision, previousRevision: revision,
      previousRecordDigest: policyRecordDigest(baseline), action, approvedPath: target, actorUid, recordedAt, policyText: nextRaw, roots };
    await saveRecord(file, next);
    // Immutable history is durable before an active pointer changes. A crash at
    // either later boundary is explicit pending recovery, never a silent replay.
    if (policyRevision(readOwnerFile(file)) !== revision) throw Error("Policy changed during the owner transaction.");
    await saveHead(file, { version: 1, currentRevision: revision, currentRecordDigest: policyRecordDigest(baseline),
      pendingRevision: nextRevision, pendingRecordDigest: policyRecordDigest(next) });
    await replacePrivate(file, nextRaw);
    await saveHead(file, { version: 1, currentRevision: nextRevision, currentRecordDigest: policyRecordDigest(next),
      pendingRevision: null, pendingRecordDigest: null });
    const rootCreation = creation ? await finishRootCreation(file, target, nextRevision) : null;
    return { ...storedStatus(file), operation: action, approvedPath: target, executionPermissionChanged: false,
      ...coverage(target, roots, baselineRoots), ...(rootCreation ? { rootCreation } : {}) };
  });
}
