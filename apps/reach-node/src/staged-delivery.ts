import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { syncDirectory } from "./reach-durability.js";
import type { FileService } from "./file-service.js";

// Read through a bounded descriptor. A FIFO or symbolic link cannot become a source.
async function checkedBytes(filename: string, maximum: number, sha256: string) {
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > maximum) throw Error("Expected a bounded regular file");
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const result = await handle.read(bytes, count, bytes.length - count, count);
      if (!result.bytesRead) break;
      count += result.bytesRead;
    }
    const data = bytes.subarray(0, count);
    if (count !== before.size || createHash("sha256").update(data).digest("hex") !== sha256) {
      throw Error("Content differs from the staging receipt. Delivery remains pending.");
    }
    const named = await lstat(filename);
    if (named.dev !== before.dev || named.ino !== before.ino) throw Error("File changed during verification");
    return data;
  } finally { await handle.close(); }
}

export async function deliverStagedFile(files: FileService, stagedName: string, destination: string, sha256: string, maximum: number) {
  if (!/^kora-staged-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(txt|bin)$/.test(stagedName) ||
      !/^[a-f0-9]{64}$/.test(sha256)) throw Error("Invalid staging receipt");
  const workspace = await realpath(files.resolve("."));
  const source = files.resolve(path.join(workspace, stagedName));
  const target = files.resolve(destination, undefined, true);
  const directory = await realpath(files.resolve(path.dirname(target)));
  const finalPath = files.resolve(path.join(directory, path.basename(target)), undefined, true);
  if (finalPath === source) throw Error("Choose a final location distinct from the staging file");
  const data = await checkedBytes(source, maximum, sha256);
  const temporary = files.resolve(path.join(directory, ".kora-delivery-" + randomUUID()), undefined, true);
  const handle = await open(temporary, "wx", 0o600);
  const owned = await handle.stat();
  try {
    await handle.writeFile(data);
    await handle.sync();
    const named = await lstat(files.resolve(temporary, undefined, true));
    if (named.dev !== owned.dev || named.ino !== owned.ino ||
        await realpath(path.dirname(target)) !== directory) throw Error("Delivery path changed");
    let existing = false;
    try {
      await link(temporary, files.resolve(finalPath, undefined, true));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      existing = true;
    }
    await checkedBytes(files.resolve(finalPath), maximum, sha256);
    await syncDirectory(directory);
    return { status: "delivered", verified: true, path: finalPath, sha256, bytes: data.length, existing };
  } finally {
    try {
      const named = await lstat(files.resolve(temporary, undefined, true));
      if (named.dev === owned.dev && named.ino === owned.ino) await unlink(temporary);
    } finally { await handle.close(); }
  }
}
