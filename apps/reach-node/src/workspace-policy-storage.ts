import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const absolutePath = z.string().min(1).max(4096).refine(value => path.isAbsolute(value) && !value.includes("\0"));
const roots = z.array(absolutePath).max(32);
export const workspacePolicySchema = z.union([
  z.object({ version: z.literal(1), roots: roots.min(1), allowExecution: z.boolean() }).strict(),
  z.object({ version: z.literal(2), mode: z.literal("restricted"), roots,
    allowExecution: z.boolean(), revision: z.uuid().optional() }).strict()
    .refine(value => value.roots.length > 0 || value.revision !== undefined, "An empty scope requires an owner-managed revision."),
  z.object({ version: z.literal(2), mode: z.literal("full") }).strict(),
]);
export type WorkspacePolicyDocument = z.infer<typeof workspacePolicySchema>;
const decimal = z.string().regex(/^\d+$/);
export const rootIdentitySchema = z.object({
  path: absolutePath, canonicalPath: absolutePath.nullable(),
  device: decimal.nullable(), inode: decimal.nullable(),
  volumeId: z.string().regex(/^[a-z0-9-]{8,128}$/i).nullable(),
}).strict().refine(value => (value.canonicalPath === null) === (value.device === null) &&
  (value.canonicalPath === null) === (value.inode === null), "Incomplete root identity.");
export type WorkspaceRootIdentity = z.infer<typeof rootIdentitySchema>;
export type WorkspaceRootState = "ready" | "unavailable" | "identity_changed" | "unverified";
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const policyRecordSchema = z.object({
  version: z.literal(1), revision, previousRevision: revision.nullable(), previousRecordDigest: revision.nullable(),
  recordedAt: z.iso.datetime(), action: z.enum(["adopt", "grant", "revoke", "rebind"]), approvedPath: absolutePath.nullable(),
  actorUid: z.number().int().nonnegative(), policyText: z.string().min(1).max(1024 * 1024),
  roots: z.array(rootIdentitySchema).max(32),
}).strict().refine(value => (value.previousRevision === null) === (value.previousRecordDigest === null),
  "Incomplete previous policy identity.");
export type WorkspacePolicyRecord = z.infer<typeof policyRecordSchema>;
export const policyRevision = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const policyRecordDigest = (record: WorkspacePolicyRecord) => policyRevision(JSON.stringify(policyRecordSchema.parse(record)));
export const policyHistoryDirectory = (file: string) => path.join(path.dirname(file), "workspace-policy-history");

export function readBoundedPolicyFile(file: string, ownerOnly = false, maximum = 1024 * 1024): string {
  const owner = process.getuid?.();
  if (ownerOnly && owner === undefined) throw Error("Owner policy management requires a POSIX service account.");
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (ownerOnly ? constants.O_NOFOLLOW : 0));
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > maximum || (ownerOnly &&
        (info.nlink !== 1 || info.uid !== owner || (info.mode & 0o077)))) {
      throw Error(ownerOnly ? "Policy control file must be private and owned by the service account." : "Invalid policy file.");
    }
    const bytes = Buffer.alloc(Math.min(maximum, info.size) + 1);
    let count = 0, added: number;
    while (count < bytes.length && (added = readSync(descriptor, bytes, count, bytes.length - count, null))) count += added;
    if (count > info.size || count > maximum) throw Error("Policy control file changed or exceeds its size limit.");
    return bytes.subarray(0, count).toString("utf8");
  } finally { closeSync(descriptor); }
}
export const readOwnerFile = (file: string, maximum = 1024 * 1024) => readBoundedPolicyFile(file, true, maximum);

export function requireOwnerDirectory(directory: string): void {
  const info = lstatSync(directory), owner = process.getuid?.();
  if (owner === undefined || !info.isDirectory() || info.uid !== owner || (info.mode & 0o077)) {
    throw Error("Policy control directory must be private and owned by the service account.");
  }
}

export function volumeIdentity(directory: string, timeoutMs = 1500): string | null {
  try {
    let value: string;
    if (process.platform === "darwin") {
      const deadline = performance.now() + timeoutMs, deviceNumber = statSync(directory, { bigint: true }).dev;
      // diskutil accepts mounted volumes/devices, not arbitrary project folders.
      // df resolves APFS firmlinks such as /Users to the actual data volume.
      const devices = execFileSync("/bin/df", ["-P", directory],
        { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024, stdio: ["ignore", "pipe", "ignore"] })
        .split("\n").map(line => line.trim().split(/\s+/)[0] ?? "").filter(item => /^\/dev\/disk\d+(s\d+)*$/.test(item));
      const remaining = Math.ceil(deadline - performance.now());
      if (devices.length !== 1 || remaining <= 0) return null;
      const result = execFileSync("/usr/sbin/diskutil", ["info", "-plist", devices[0]!],
        { encoding: "utf8", timeout: remaining, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "ignore"] });
      const field = (name: string) => {
        const text = new RegExp("<key>" + name + "</key>\\s*<string>([^<]*)</string>").exec(result)?.[1] ?? "";
        return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_whole, entity: string) => {
          const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
          if (entity.startsWith("#")) return String.fromCodePoint(entity[1]?.toLowerCase() === "x"
            ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10));
          return named[entity.toLowerCase()]!;
        });
      };
      const mountPoint = field("MountPoint");
      if (!path.isAbsolute(mountPoint) || field("DeviceIdentifier") !== path.basename(devices[0]!) ||
          statSync(mountPoint, { bigint: true }).dev !== deviceNumber ||
          statSync(directory, { bigint: true }).dev !== deviceNumber) return null;
      value = field("VolumeUUID");
    } else if (process.platform === "linux") {
      value = execFileSync("/usr/bin/findmnt", ["--noheadings", "--output", "UUID", "--target", directory],
        { encoding: "utf8", timeout: timeoutMs, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } else return null;
    return /^[a-z0-9-]{8,128}$/i.test(value) ? value.toLowerCase() : null;
  } catch { return null; }
}

export class VolumeIdentityUnavailable extends Error {
  constructor() { super("Stable external volume identity is unavailable. Retry when macOS volume metadata is readable; no scope change was applied."); }
}

export function captureRootIdentity(input: string, persistent = false): WorkspaceRootIdentity {
  const lexical = path.resolve(input), canonicalPath = realpathSync(lexical), info = statSync(lexical, { bigint: true });
  if (!info.isDirectory()) throw Error("Approved root must be a directory.");
  const volumeId = persistent ? volumeIdentity(canonicalPath) : null;
  if (persistent && process.platform === "darwin" && canonicalPath.startsWith("/Volumes/") && !volumeId) {
    throw new VolumeIdentityUnavailable();
  }
  return { path: lexical, canonicalPath, device: info.dev.toString(), inode: info.ino.toString(), volumeId };
}

export function unavailableRootIdentity(input: string): WorkspaceRootIdentity {
  return { path: path.resolve(input), canonicalPath: null, device: null, inode: null, volumeId: null };
}

export function inspectRootIdentity(root: WorkspaceRootIdentity, checkVolume = true, timeoutMs = 1500): WorkspaceRootState {
  try {
    const canonical = realpathSync(root.path), info = statSync(root.path, { bigint: true });
    if (!root.canonicalPath) return "unverified";
    if (!info.isDirectory() || canonical !== root.canonicalPath || info.ino.toString() !== root.inode) return "identity_changed";
    // Device numbers can be reused by a different mounted volume. Check a recorded
    // UUID even when device and inode happen to match the previous observation.
    if (root.volumeId) {
      if (!checkVolume) return "unverified";
      const volume = volumeIdentity(canonical, timeoutMs);
      return volume === null ? "unverified" : volume === root.volumeId ? "ready" : "identity_changed";
    }
    return info.dev.toString() === root.device ? "ready" : "unverified";
  } catch { return "unavailable"; }
}

// Diagnostics have a total synchronous I/O budget. Deferred volume proofs are
// explicitly unverified; action admission always performs its own fresh check.
export function describeRootIdentities(roots: WorkspaceRootIdentity[], persistent: boolean) {
  const deadline = performance.now() + 1500;
  return roots.map(root => {
    const remaining = Math.ceil(deadline - performance.now()), checkVolume = remaining > 0;
    return { path: root.path, canonicalPath: root.canonicalPath,
      state: inspectRootIdentity(root, checkVolume, Math.max(1, remaining)), identityPersistent: persistent,
      stableVolumeIdentity: Boolean(root.volumeId), volumeCheckDeferred: Boolean(root.volumeId) && !checkVolume };
  });
}

export function readPolicyRecord(file: string, hash: string, expectedDigest?: string): WorkspacePolicyRecord {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid policy revision.");
  const directory = policyHistoryDirectory(file);
  requireOwnerDirectory(directory);
  const record = policyRecordSchema.parse(JSON.parse(readOwnerFile(path.join(directory, hash + ".json"), 2 * 1024 * 1024)));
  if (record.revision !== hash || policyRevision(record.policyText) !== hash ||
      (expectedDigest !== undefined && policyRecordDigest(record) !== expectedDigest)) {
    throw Error("Policy history integrity check failed.");
  }
  const policy = workspacePolicySchema.parse(JSON.parse(record.policyText));
  if (policy.version === 2 && policy.mode === "full") throw Error("Managed history requires a restricted policy.");
  if (JSON.stringify(record.roots.map(root => root.path)) !== JSON.stringify(policy.roots.map(root => path.resolve(root)))) {
    throw Error("Policy root identities differ from the recorded policy.");
  }
  return record;
}

export const policyHeadSchema = z.object({ version: z.literal(1), currentRevision: revision, currentRecordDigest: revision,
  pendingRevision: revision.nullable(), pendingRecordDigest: revision.nullable() }).strict()
  .refine(value => (value.pendingRevision === null) === (value.pendingRecordDigest === null), "Incomplete pending policy identity.");
export type WorkspacePolicyHead = z.infer<typeof policyHeadSchema>;

export function readManagedPolicyHead(file: string): WorkspacePolicyHead | undefined {
  const directory = policyHistoryDirectory(file), marker = path.join(directory, "managed.json");
  try { lstatSync(marker); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  requireOwnerDirectory(directory);
  return policyHeadSchema.parse(JSON.parse(readOwnerFile(marker, 1024)));
}

export function readManagedPolicyRecord(file: string, raw: string): WorkspacePolicyRecord | undefined {
  const head = readManagedPolicyHead(file);
  if (!head) return;
  if (head.pendingRevision || head.currentRevision !== policyRevision(raw)) {
    throw Error("Owner policy transition is incomplete or its active revision differs.");
  }
  const record = readPolicyRecord(file, head.currentRevision, head.currentRecordDigest);
  if (record.policyText !== raw) throw Error("Policy history does not match the configured revision.");
  return record;
}

export function readPendingPolicyTransition(file: string, raw: string, head: WorkspacePolicyHead) {
  if (!head.pendingRevision || !head.pendingRecordDigest) throw Error("There is no pending owner transition.");
  const current = policyRevision(raw);
  readPolicyRecord(file, head.currentRevision, head.currentRecordDigest);
  const next = readPolicyRecord(file, head.pendingRevision, head.pendingRecordDigest);
  if (next.previousRevision !== head.currentRevision || next.previousRecordDigest !== head.currentRecordDigest ||
      ![head.currentRevision, head.pendingRevision].includes(current)) {
    throw Error("Pending transition does not match the current policy. Inspect the owner history.");
  }
  return next;
}
