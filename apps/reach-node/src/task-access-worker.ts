import { fileURLToPath } from "node:url";
import path from "node:path";
import { FileService } from "./file-service.js";
import { inspectTaskAccess } from "./task-access.js";
import { PolicyDenied, WorkspacePolicy } from "./workspace-policy.js";
import { policyDenialDetails } from "./policy-denial.js";
import { TASK_ACCESS_REQUEST_BYTES, TASK_ACCESS_OUTPUT_BYTES, taskAccessWorkerRequestSchema,
  safeTaskAccessObservation, type TaskAccessWorkerRequest, type TaskAccessObservation } from "./task-access-protocol.js";

export async function observeTaskAccess(request: TaskAccessWorkerRequest): Promise<TaskAccessObservation> {
  const base = { operation: request.task.operation, policy: "not_checked", observation: "not_checked", operationVerified: false };
  try {
    // No server, browser, registry, credentials, or policy management is opened.
    // The seed pins the same authority and root identities as the live parent.
    const policy = new WorkspacePolicy(request.context, request.policy);
    const files = new FileService({ policy, defaultCwd: request.context.defaultCwd,
      maxChunkBytes: 1, maxEditFileBytes: 1, maxOutputBytes: TASK_ACCESS_OUTPUT_BYTES });
    const result = await inspectTaskAccess(files, request.task);
    if (JSON.stringify(policy.readOnlyProbeSeed()) !== JSON.stringify(request.policy)) {
      throw new PolicyDenied("POLICY_CHANGED");
    }
    return safeTaskAccessObservation(result);
  } catch (error) {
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
  if (output.length > TASK_ACCESS_OUTPUT_BYTES) throw Error("Response too large");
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
