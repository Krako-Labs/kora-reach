import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, opendir, realpath, stat, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { policyDenialDetails } from "./policy-denial.js";
import type { FileService } from "./file-service.js";
import { admitHostExecution, executionScopeSchema, PolicyDenied, within } from "./workspace-policy.js";

const targetPath = z.string().min(1).max(4096).refine(value => !value.includes("\0"));
export const taskAccessSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("read_file"), path: targetPath }).strict(),
  z.object({ operation: z.literal("list_directory"), path: targetPath }).strict(),
  z.object({ operation: z.literal("write_file"), path: targetPath }).strict(),
  z.object({ operation: z.literal("create_file"), path: targetPath,
    requiredBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedVolumeRoot: targetPath.optional() }).strict(),
  z.object({ operation: z.literal("shell_workdir"), path: targetPath, executionScope: executionScopeSchema.optional() }).strict(),
]);

type TaskAccess = z.infer<typeof taskAccessSchema>;
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export async function inspectTaskAccess(files: FileService, task: TaskAccess) {
  const report = {
    operation: task.operation,
    policy: "not_checked",
    observation: "not_checked",
    operationVerified: false,
  };
  try {
    if (task.operation === "shell_workdir") admitHostExecution(files.policy, task.executionScope);
    const mutation = task.operation === "create_file" || task.operation === "write_file";
    const target = files.resolve(task.path, undefined, mutation);
    report.policy = "admitted";

    if (task.operation === "create_file") {
      if (task.expectedVolumeRoot) {
        const expected = files.resolve(task.expectedVolumeRoot);
        if (!within(expected, target)) return { ...report, state: "blocked", reason: "target_outside_expected_volume" };
        try {
          const volume = await stat(expected);
          if (!volume.isDirectory()) return { ...report, state: "blocked", reason: "expected_volume_path_not_directory" };
          // The existence of a mount directory alone does not establish a mounted volume.
          // A same-device mount (including a bind mount) cannot be identified with stat.
          const parent = path.dirname(expected);
          let parentDevice: number | undefined;
          if (parent !== expected) {
            try { parentDevice = (await stat(files.resolve(parent))).dev; }
            catch { return { ...report, state: "unknown", reason: "expected_volume_mount_unverified" }; }
          }
          if (volume.dev === parentDevice) {
            return { ...report, state: "unknown", reason: "expected_volume_mount_unverified" };
          }
          // A nested volume or a symlink can redirect the final parent elsewhere.
          const parentPath = files.resolve(path.dirname(target));
          if (!within(await realpath(expected), await realpath(parentPath)) ||
              (await stat(parentPath)).dev !== volume.dev) {
            return { ...report, state: "blocked", reason: "destination_volume_mismatch" };
          }
        } catch (error) {
          if (codeOf(error) === "ENOENT") return { ...report, state: "unknown", reason: "expected_volume_or_parent_missing" };
          throw error;
        }
      }
      try {
        await lstat(target);
        return { ...report, state: "blocked", reason: "destination_exists" };
      } catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
      const parent = files.resolve(path.dirname(target));
      if (!(await stat(parent)).isDirectory()) return { ...report, state: "blocked", reason: "parent_not_directory" };
      await access(parent, constants.W_OK | constants.X_OK);
      const space = await statfs(parent, { bigint: true });
      if (space.bavail < 0n || space.bsize <= 0n) return { ...report, state: "unknown", reason: "available_space_unverified" };
      const free = space.bavail * space.bsize;
      const capacity = { availableBytes: free.toString(), requiredBytes: task.requiredBytes ?? null };
      if (task.requiredBytes !== undefined && free < BigInt(task.requiredBytes)) {
        return { ...report, ...capacity, observation: "filesystem_space", state: "blocked", reason: "insufficient_space" };
      }
      return { ...report, ...capacity, observation: "parent_access_and_space", state: "eligible", reason: "creation_not_attempted" };
    }

    const info = await stat(target);
    if (task.operation === "list_directory" || task.operation === "shell_workdir") {
      if (!info.isDirectory()) return { ...report, state: "blocked", reason: "not_directory" };
      if (task.operation === "shell_workdir") {
        await access(target, constants.X_OK);
        return { ...report, observation: "workdir_access", state: "eligible", reason: "host_command_not_executed" };
      }
      const directory = await opendir(files.resolve(target));
      try {
        const sample = await directory.read();
        return { ...report, observation: "directory_open_and_one_entry_or_eof", state: "observed",
          sampledEntries: sample ? 1 : 0, recursiveCoverageVerified: false, operationVerified: true, reason: "directory_sample_read" };
      } finally { await directory.close(); }
    }

    if (!info.isFile()) return { ...report, state: "blocked", reason: "not_regular_file" };
    if (task.operation === "write_file") {
      await access(target, constants.W_OK);
      return { ...report, observation: "existing_file_access", state: "eligible", reason: "write_not_attempted" };
    }
    const canonical = files.resolve(await realpath(target));
    const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
        return { ...report, state: "unknown", reason: "target_changed" };
      }
      const { bytesRead } = await handle.read(Buffer.alloc(1), 0, 1, 0);
      return { ...report, observation: bytesRead ? "one_byte_read" : "eof_observed", state: "observed",
        sampledBytes: bytesRead, wholeFileVerified: false, operationVerified: true, reason: "file_sample_read" };
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof PolicyDenied) return { ...report, ...policyDenialDetails(error), state: "blocked", policy: "denied", reason: error.code };
    switch (codeOf(error)) {
      case "ENOENT": return { ...report, state: "blocked", reason: "path_not_found", layer: "filesystem", recheckAfter: "path_created_or_restored" };
      case "ENOTDIR": return { ...report, state: "blocked", reason: "not_directory" };
      case "ENOSPC": return { ...report, state: "blocked", reason: "insufficient_space" };
      case "EACCES": case "EPERM": return { ...report, state: "blocked", reason: "os_denied_cause_unverified", layer: "os_permissions", posixCauseVerified: false, macOSPrivacyCauseVerified: false, recheckAfter: "os_permission_changed" };
      case "EROFS": return { ...report, state: "blocked", reason: "read_only_filesystem", layer: "filesystem", recheckAfter: "writable_mount_available" };
      default: return { ...report, state: "unknown", reason: "probe_failed" };
    }
  }
}

/** Explicit mutating probe. Only the fresh random file is opened or removed. */
export async function probeWorkspaceWrite(files: FileService, directory: string) {
  const folder = await realpath(files.resolve(directory));
  const target = files.resolve(path.join(folder, ".kora-write-probe-" + randomUUID()), undefined, true);
  const handle = await open(target, "wx+", 0o600);
  try {
    const identity = await handle.stat();
    const matches = async () => {
      const entry = await lstat(files.resolve(target, undefined, true));
      return entry.isFile() && entry.dev === identity.dev && entry.ino === identity.ino && await realpath(path.dirname(target)) === folder;
    };
    try {
      if (!await matches()) throw new Error("Write probe target changed");
      const marker = Buffer.from(randomUUID());
      await handle.writeFile(marker);
      await handle.sync();
      const observed = Buffer.alloc(marker.length);
      const { bytesRead } = await handle.read(observed, 0, observed.length, 0);
      if (bytesRead !== marker.length || !marker.equals(observed)) throw new Error("Write probe verification failed");
    } finally {
      if (!await matches()) throw new Error("Write probe target changed; cleanup could not be verified");
      await unlink(target);
    }
  } finally { await handle.close(); }
  return { state: "observed", observation: "temporary_file_write_read_delete", verified: true, cleanup: "completed" };
}
