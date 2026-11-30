import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

// Targets are registered by the device owner outside the MCP workspace. A request can select only an alias.
export async function readPrivateGoalFile(directory: string, filename: "goal-targets.json" | "goal-ssh-known_hosts" | "goal-browser-targets.json"): Promise<string> {
  const parent = await lstat(directory);
  const owner = process.getuid?.();
  if (owner === undefined || !parent.isDirectory() || parent.uid !== owner || (parent.mode & 0o077)) {
    throw Error("Unsafe target directory");
  }
  const handle = await open(path.join(directory, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.nlink !== 1 || file.uid !== owner || (file.mode & 0o077) || file.size > 64 * 1024) {
      throw Error("Unsafe target file");
    }
    const content = Buffer.alloc(file.size + 1);
    const { bytesRead } = await handle.read(content);
    if (bytesRead !== file.size) throw Error("Target file changed");
    return content.toString("utf8", 0, bytesRead);
  } finally { await handle.close(); }
}
