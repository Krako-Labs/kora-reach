import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { syncDirectory } from "./reach-durability.js";
import {
  captureRootIdentity, inspectRootIdentity, policyHistoryDirectory, readOwnerFile,
  policyRevision, readManagedPolicyHead, readPolicyRecord, requireOwnerDirectory, rootIdentitySchema, type WorkspaceRootIdentity,
} from "./workspace-policy-storage.js";

// This is a local owner command, never an MCP authorization endpoint. Python's
// dir_fd operations bind creation to an opened parent without a broad data grant.
const createDirectoryProgram = String.raw`
import json, os, sys
r = json.load(sys.stdin)
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open("/", flags)
try:
    for component in r["parent"].split("/")[1:]:
        if not component:
            continue
        if component in (".", ".."):
            raise ValueError("Invalid canonical parent")
        next_fd = os.open(component, flags, dir_fd=fd)
        os.close(fd)
        fd = next_fd
    info = os.fstat(fd)
    if (str(info.st_dev), str(info.st_ino)) != (r["device"], r["inode"]):
        raise ValueError("Parent identity changed")
    leaf = r["leaf"]
    if leaf in ("", ".", "..") or "/" in leaf or chr(0) in leaf:
        raise ValueError("Invalid root name")
    os.mkdir(leaf, mode=0o700, dir_fd=fd)
    child = os.open(leaf, flags, dir_fd=fd)
    try:
        created = os.fstat(child)
        os.fsync(child)
        current = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
        if (created.st_dev, created.st_ino) != (current.st_dev, current.st_ino):
            raise ValueError("Created root identity changed")
    finally:
        os.close(child)
    os.fsync(fd)
    print(json.dumps({"device": str(created.st_dev), "inode": str(created.st_ino)}))
finally:
    os.close(fd)
`;

const journalSchema = z.object({
  version: z.literal(1), id: z.uuid(), target: z.string(), policyFile: z.string(),
  originalRevision: z.string().regex(/^[a-f0-9]{64}$/),
  phase: z.enum(["prepared", "created", "registered"]),
  parent: rootIdentitySchema, root: rootIdentitySchema.nullable(),
  recordedAt: z.iso.datetime(), registeredRevision: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
}).strict().refine(value => (value.phase === "prepared") === (value.root === null) &&
  (value.phase === "registered") === (value.registeredRevision !== null), "Incomplete creation receipt.");
type CreationJournal = z.infer<typeof journalSchema>;

export class WorkspaceRootCreationError extends Error {
  constructor(readonly code: string, message: string, readonly rootCreation?: Record<string, unknown>) { super(message); }
}

const receiptPath = (file: string, target: string) => path.join(policyHistoryDirectory(file),
  "create-root-" + createHash("sha256").update(target).digest("hex") + ".json");

function readJournal(file: string, target: string): CreationJournal | undefined {
  const receipt = receiptPath(file, target);
  try { lstatSync(receipt); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  requireOwnerDirectory(policyHistoryDirectory(file));
  const journal = journalSchema.parse(JSON.parse(readOwnerFile(receipt, 16 * 1024)));
  if (journal.target !== target || journal.policyFile !== file || journal.parent.path !== path.dirname(target) ||
      (journal.root && (journal.root.path !== target || journal.root.canonicalPath !== path.join(journal.parent.canonicalPath!, path.basename(target))))) {
    throw Error("Root creation receipt does not match the exact requested scope.");
  }
  return journal;
}

async function writeJournal(file: string, target: string, journal: CreationJournal, first = false): Promise<void> {
  const directory = policyHistoryDirectory(file), receipt = receiptPath(file, target);
  await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  requireOwnerDirectory(directory);
  const temporary = first ? receipt : receipt + "." + randomUUID() + ".tmp";
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(journalSchema.parse(journal)) + "\n"); await handle.sync(); }
    finally { await handle.close(); }
    if (!first) await rename(temporary, receipt);
    await syncDirectory(directory);
  } finally { if (!first) await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}

function ensurePython(): void {
  if (!["darwin", "linux"].includes(process.platform)) {
    throw new WorkspaceRootCreationError("ROOT_CREATE_UNSUPPORTED", "--create-root requires macOS or Linux with Python 3.");
  }
  const check = spawnSync("python3", ["-I", "-S", "-c",
    "import os; assert os.mkdir in os.supports_dir_fd and os.open in os.supports_dir_fd; assert hasattr(os, 'O_NOFOLLOW') and hasattr(os, 'O_DIRECTORY')"],
  { encoding: "utf8", timeout: 5000, maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"] });
  if (check.error || check.status !== 0) {
    throw new WorkspaceRootCreationError("ROOT_CREATE_HELPER_UNAVAILABLE", "--create-root needs Python 3 with POSIX directory-descriptor support. No directory or policy change was attempted.");
  }
}

// Exported for isolated native regression tests; the owner manager is the only caller in the product.
export function createRootDirectory(parent: WorkspaceRootIdentity, target: string): WorkspaceRootIdentity {
  if (!parent.canonicalPath || path.dirname(target) !== parent.path || path.basename(target) === "." || target === path.parse(target).root) {
    throw Error("Creation requires an exact child of the verified existing parent.");
  }
  const result = spawnSync("python3", ["-I", "-S", "-c", createDirectoryProgram], {
    input: JSON.stringify({ parent: parent.canonicalPath, device: parent.device, inode: parent.inode, leaf: path.basename(target) }),
    encoding: "utf8", timeout: 5000, maxBuffer: 4096,
  });
  if (result.error || result.status !== 0) {
    throw new WorkspaceRootCreationError("ROOT_CREATE_OUTCOME_UNVERIFIED",
      "Exact-root creation did not return a verified receipt. Inspect the saved creation intent; do not retry filesystem creation or remove a possibly created root.");
  }
  const identity = z.object({ device: z.string().regex(/^\d+$/), inode: z.string().regex(/^\d+$/) }).strict().parse(JSON.parse(result.stdout));
  return { path: target, canonicalPath: path.join(parent.canonicalPath, path.basename(target)),
    device: identity.device, inode: identity.inode, volumeId: parent.volumeId };
}

export function inspectRootCreation(file: string, target: string) {
  const journal = readJournal(file, target);
  return journal ? { recordedPhase: journal.phase, target, receiptPath: receiptPath(file, target),
    rootState: journal.root ? inspectRootIdentity(journal.root) : "unverified",
    registeredRevision: journal.registeredRevision, automaticFilesystemRetryAllowed: false } : null;
}

function requireCreatedIdentity(journal: CreationJournal): WorkspaceRootIdentity {
  if (!journal.root || inspectRootIdentity(journal.parent) !== "ready" || inspectRootIdentity(journal.root) !== "ready" ||
      lstatSync(journal.target).isSymbolicLink()) {
    throw new WorkspaceRootCreationError("ROOT_CREATE_IDENTITY_CHANGED", "The created root or its parent no longer matches the saved receipt. Inspect policy status; access remains unverified.");
  }
  return journal.root;
}

function requireUnconsumedCreation(file: string, journal: CreationJournal): void {
  const head = readManagedPolicyHead(file);
  if (!head) {
    if (policyRevision(readOwnerFile(file)) !== journal.originalRevision) throw Error("The creation's original policy revision cannot be established.");
    return;
  }
  let cursor: string | null = head.currentRevision, digest: string | null = head.currentRecordDigest;
  for (let depth = 0; cursor && digest && depth < 256; depth++) {
    const record = readPolicyRecord(file, cursor, digest);
    if (record.revision === journal.originalRevision) return;
    if (record.approvedPath === journal.target && ["grant", "revoke", "rebind"].includes(record.action)) {
      throw new WorkspaceRootCreationError("ROOT_CREATE_PREVIOUSLY_REGISTERED",
        "An owner policy action already consumed or changed this creation's scope. A saved creation cannot restore it; inspect the policy history.");
    }
    cursor = record.previousRevision; digest = record.previousRecordDigest;
  }
  throw Error("The creation's original policy history could not be verified within the bounded history check.");
}

export async function prepareRootCreation(file: string, target: string, revision: string, dryRun = false) {
  const prior = readJournal(file, target);
  if (prior) {
    if (prior.phase === "prepared") {
      throw new WorkspaceRootCreationError("ROOT_CREATE_OUTCOME_UNVERIFIED",
        "A previous creation intent has no verified result. Inspect it before any further filesystem action.", inspectRootCreation(file, target) ?? undefined);
    }
    if (prior.phase === "registered") {
      throw new WorkspaceRootCreationError("ROOT_CREATE_PREVIOUSLY_REGISTERED",
        "This root creation already completed. It cannot restore a removed grant. Use the normal exact grant workflow only if the owner has authorized a new grant.", inspectRootCreation(file, target) ?? undefined);
    }
    requireUnconsumedCreation(file, prior);
    return { identity: requireCreatedIdentity(prior), phase: "created" as const, receiptPath: receiptPath(file, target), filesystemChanged: false };
  }
  try {
    lstatSync(target);
    throw new WorkspaceRootCreationError("ROOT_CREATE_ALREADY_EXISTS", "--create-root requires a missing root. Use normal grant for an existing owner-approved directory.");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const parent = captureRootIdentity(path.dirname(target), true);
  if (inspectRootIdentity(parent) !== "ready") throw Error("The existing parent identity could not be verified.");
  if (dryRun) return { identity: null, phase: "planned" as const, receiptPath: null, filesystemChanged: false };
  ensurePython();
  const journal: CreationJournal = { version: 1, id: randomUUID(), target, policyFile: file, originalRevision: revision,
    phase: "prepared", parent, root: null, recordedAt: new Date().toISOString(), registeredRevision: null };
  await writeJournal(file, target, journal, true);
  let root: WorkspaceRootIdentity;
  try { root = createRootDirectory(parent, target); }
  catch (error) {
    if (error instanceof WorkspaceRootCreationError) throw new WorkspaceRootCreationError(error.code, error.message, inspectRootCreation(file, target) ?? undefined);
    throw error;
  }
  const created = { ...journal, phase: "created" as const, root };
  // Record the exact effect before checking the live path; a changed path is never granted or silently removed.
  await writeJournal(file, target, created);
  requireCreatedIdentity(created);
  return { identity: root, phase: "created" as const, receiptPath: receiptPath(file, target), filesystemChanged: true };
}

export async function finishRootCreation(file: string, target: string, revision: string) {
  const journal = readJournal(file, target);
  if (!journal) return null;
  if (journal.phase === "prepared") throw new WorkspaceRootCreationError("ROOT_CREATE_OUTCOME_UNVERIFIED", "Creation intent lacks a verified directory identity.");
  requireCreatedIdentity(journal);
  if (journal.phase !== "registered") await writeJournal(file, target, { ...journal, phase: "registered", registeredRevision: revision });
  return inspectRootCreation(file, target);
}
