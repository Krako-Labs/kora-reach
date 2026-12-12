import { fileURLToPath } from "node:url";
import path from "node:path";
import { opendir, stat } from "node:fs/promises";
import { FileService } from "./file-service.js";
import { inspectTaskAccess } from "./task-access.js";
import { PolicyDenied, WorkspacePolicy } from "./workspace-policy.js";
import { policyDenialDetails } from "./policy-denial.js";
import { TASK_ACCESS_REQUEST_BYTES, TASK_ACCESS_OUTPUT_BYTES, taskAccessWorkerRequestSchema,
  ARTIFACT_SNAPSHOT_OUTPUT_BYTES, ARTIFACT_SNAPSHOT_MAX_ENTRIES, artifactSnapshotObservationSchema,
  safeTaskAccessObservation, type ArtifactSnapshotObservation, type ArtifactSnapshotEntry,
  type ArtifactSnapshotTask, type TaskAccessWorkerRequest, type TaskAccessObservation } from "./task-access-protocol.js";

const ARTIFACT_EXTENSIONS = new Set([
  ".avif", ".csv", ".gif", ".html", ".jpeg", ".jpg", ".json", ".md",
  ".mov", ".mp3", ".mp4", ".pdf", ".png", ".svg", ".txt", ".wav", ".webm", ".webp",
]);
const IGNORED_DIRECTORIES = new Set([".git", ".kora-reach", "node_modules", ".next", "dist", "build"]);

// Metadata discovery only. All target I/O stays in this killable fixed worker.
// An incomplete snapshot is never a valid baseline for classifying new files.
async function snapshotArtifacts(files: FileService, task: ArtifactSnapshotTask): Promise<ArtifactSnapshotObservation> {
  const root = files.resolve(task.path);
  const ignoredRoot = path.resolve(task.ignoredRoot);
  const queue = [root];
  const entries: ArtifactSnapshotEntry[] = [];
  let count = 0, bytes = 0;
  let reason: "snapshot_complete" | "snapshot_partial" | "snapshot_limit" = "snapshot_complete";
  const result = (): ArtifactSnapshotObservation => ({
    operation: "artifact_scan", policy: "admitted", observation: "artifact_metadata_snapshot",
    operationVerified: false, state: "observed", reason,
    coverage: reason === "snapshot_complete" ? "complete" : "partial", entries,
  });
  while (queue.length) {
    const directory = queue.shift()!;
    try {
      files.policy?.path(directory);
      // Streaming avoids allocating a whole directory before the entry limit.
      const listing = await opendir(directory, { bufferSize: 32 });
      for await (const entry of listing) {
        if (++count > ARTIFACT_SNAPSHOT_MAX_ENTRIES) { reason = "snapshot_limit"; return result(); }
        const absolutePath = path.join(directory, entry.name);
        if (absolutePath === ignoredRoot || absolutePath.startsWith(ignoredRoot + path.sep)) continue;
        try { files.policy?.path(absolutePath); }
        catch (error) {
          if (error instanceof PolicyDenied && error.code === "POLICY_CHANGED") throw error;
          if (error instanceof PolicyDenied && error.scopeReason === "control_state") continue;
          reason = "snapshot_partial"; continue;
        }
        if (entry.isDirectory()) {
          if (!IGNORED_DIRECTORIES.has(entry.name)) queue.push(absolutePath);
          continue;
        }
        if (!entry.isFile() || !ARTIFACT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
        try {
          const info = await stat(absolutePath);
          if (!info.isFile()) { reason = "snapshot_partial"; continue; }
          const value = { relativePath: path.relative(root, absolutePath), modifiedMs: info.mtimeMs, size: info.size };
          const size = Buffer.byteLength(JSON.stringify(value)) + 1;
          if (bytes + size > ARTIFACT_SNAPSHOT_OUTPUT_BYTES - 8192) { reason = "snapshot_limit"; return result(); }
          bytes += size; entries.push(value);
        } catch (error) {
          if (error instanceof PolicyDenied && error.code === "POLICY_CHANGED") throw error;
          reason = "snapshot_partial";
        }
      }
    } catch (error) {
      if (error instanceof PolicyDenied) throw error;
      reason = "snapshot_partial";
    }
  }
  return result();
}

export async function observeTaskAccess(request: TaskAccessWorkerRequest): Promise<TaskAccessObservation | ArtifactSnapshotObservation> {
  const base = { operation: request.task.operation, policy: "not_checked", observation: "not_checked", operationVerified: false };
  try {
    // No server, browser, registry, credentials, or policy management is opened.
    // The seed pins the same authority and root identities as the live parent.
    const policy = new WorkspacePolicy(request.context, request.policy);
    const files = new FileService({ policy, defaultCwd: request.context.defaultCwd,
      maxChunkBytes: 1, maxEditFileBytes: 1, maxOutputBytes: TASK_ACCESS_OUTPUT_BYTES });
    const result = request.task.operation === "artifact_scan"
      ? await snapshotArtifacts(files, request.task) : await inspectTaskAccess(files, request.task);
    if (JSON.stringify(policy.readOnlyProbeSeed()) !== JSON.stringify(request.policy)) {
      throw new PolicyDenied("POLICY_CHANGED");
    }
    return request.task.operation === "artifact_scan"
      ? artifactSnapshotObservationSchema.parse(result) : safeTaskAccessObservation(result);
  } catch (error) {
    if (request.task.operation === "artifact_scan") {
      return artifactSnapshotObservationSchema.parse({
        operation: "artifact_scan", policy: error instanceof PolicyDenied ? "denied" : "not_checked",
        observation: "artifact_metadata_snapshot", operationVerified: false,
        state: error instanceof PolicyDenied ? "blocked" : "unknown",
        reason: error instanceof PolicyDenied ? error.code : "probe_failed", coverage: "unavailable", entries: [],
        ...(error instanceof PolicyDenied ? { code: error.code, scopeReason: error.scopeReason } : {}),
      });
    }
    return safeTaskAccessObservation(error instanceof PolicyDenied
      ? { ...base, ...policyDenialDetails(error), policy: "denied", state: "blocked", reason: error.code }
      : { ...base, state: "unknown", reason: "probe_failed" });
  }
}

async function main(): Promise<void> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const part of process.stdin) {
    const chunk = Buffer.from(part as Buffer);
    length += chunk.length;
    if (length > TASK_ACCESS_REQUEST_BYTES) throw Error("Request too large");
    chunks.push(chunk);
  }
  const request = taskAccessWorkerRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  const result = await observeTaskAccess(request);
  const output = Buffer.from(JSON.stringify({ version: 1, nonce: request.nonce, result }) + "\n");
  if (output.length > (request.task.operation === "artifact_scan" ? ARTIFACT_SNAPSHOT_OUTPUT_BYTES : TASK_ACCESS_OUTPUT_BYTES)) throw Error("Response too large");
  await new Promise<void>((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
}

// Only the fixed private executable entrypoint runs stdin. Importing this file
// for an isolated test cannot start a probe or consume the importing process's stdin.
if (process.argv[2] === "--task-access-worker" && process.argv[1] &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parentGone = () => {
    // The parent creates a private POSIX group. Stop only this worker's group
    // if its owner disappears while an asynchronous native read is pending.
    if (process.platform !== "win32") {
      try { process.kill(-process.pid, "SIGKILL"); } catch { /* Fall through to own exit. */ }
    }
    process.exit(1);
  };
  process.once("disconnect", parentGone);
  process.once("SIGTERM", parentGone);
  const finish = () => {
    process.removeListener("disconnect", parentGone);
    process.removeListener("SIGTERM", parentGone);
    if (process.connected) process.disconnect();
  };
  void main().then(finish, () => { process.exitCode = 1; finish(); });
}
