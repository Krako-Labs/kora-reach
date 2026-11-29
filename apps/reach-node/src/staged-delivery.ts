import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FileService } from "./file-service.js";

const helper = fileURLToPath(new URL("./staged-file.py", import.meta.url));
const missingHelper = "Staged publication requires Python 3 and the packaged staged-file.py helper on macOS or Linux.";
type Pin = { handle: FileHandle; path: string; identity: string[] };
type Publication = { identity: string[]; bytes: number; existing: boolean };

async function confirmDirectory(files: FileService, input: string, pin: Pin) {
  const canonical = await realpath(files.resolve(input));
  const named = await lstat(files.resolve(canonical), { bigint: true });
  if (canonical !== pin.path || !named.isDirectory() ||
      named.dev.toString() !== pin.identity[0] || named.ino.toString() !== pin.identity[1])
    throw Error("Approved directory changed. Check the destination and retry.");
}

async function pinDirectory(files: FileService, input: string): Promise<Pin> {
  const canonical = files.resolve(await realpath(files.resolve(input)));
  const handle = await open(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat({ bigint: true });
    const pin = { handle, path: canonical, identity: [stat.dev.toString(), stat.ino.toString()] };
    await confirmDirectory(files, input, pin);
    return pin;
  } catch (error) { await handle.close(); throw error; }
}

async function invokeHelper(dest: Pin, source: Pin | undefined, request: Record<string, unknown>, bytes?: Buffer) {
  const child = spawn("python3", ["-I", "-S", helper], {
    // Both directory descriptors are duplicates of open, policy-admitted objects.
    stdio: ["pipe", "pipe", "ignore", dest.handle.fd, source?.handle.fd ?? "ignore"],
    // Ignore workspace-specific PATH entries and keep service credentials out of the helper.
    env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" },
    timeout: 30000, killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  let output = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    if (output.length < 4096) output += chunk.slice(0, 4096 - output.length);
    if (output.length >= 4096) child.kill("SIGKILL");
  });
  // A helper which fails before reading stdin closes its input. Its exit records the failure.
  child.stdin!.on("error", () => {});
  child.stdin!.write(JSON.stringify(request) + "\n");
  child.stdin!.end(bytes);
  let code;
  try { [code] = await closed; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw Error(missingHelper);
    throw error;
  }
  if (code !== 0) throw Error("The POSIX staged-file helper did not finish. Verify the destination before retrying.");
  const result = JSON.parse(output);
  if (typeof result.error === "string") throw Object.assign(Error(result.error), { code: result.code });
  if (!Array.isArray(result.identity) || result.identity.length !== 2 ||
      !result.identity.every((n: unknown) => typeof n === "string" && /^\d+$/.test(n)) ||
      !Number.isSafeInteger(result.bytes) || result.bytes < 0 || typeof result.existing !== "boolean")
    throw Error("The staged-file helper returned an invalid receipt.");
  return result as Publication;
}

async function publish(files: FileService, destination: string, sha256: string, maximum: number,
  input: { data: Buffer } | { stagedName: string }) {
  if (!["linux", "darwin"].includes(process.platform)) throw Error(missingHelper);
  await access(helper, constants.R_OK).catch(() => { throw Error(missingHelper); });
  const target = files.resolve(destination, undefined, true);
  const directory = path.dirname(target);
  const parent = await pinDirectory(files, directory);
  let source: Pin | undefined;
  try {
    const finalPath = files.resolve(path.join(parent.path, path.basename(target)), undefined, true);
    const request: Record<string, unknown> = { name: path.basename(finalPath), parent: parent.identity, limit: maximum, sha256 };
    if ("stagedName" in input) {
      source = await pinDirectory(files, ".");
      const staged = files.resolve(path.join(source.path, input.stagedName));
      if (staged === finalPath) throw Error("Choose a final location distinct from the staging file");
      request.source = input.stagedName;
      request.sourceParent = source.identity;
    } else {
      request.size = input.data.length;
    }
    // Check per-request policy again after opening both descriptors.
    await confirmDirectory(files, directory, parent);
    files.resolve(finalPath, undefined, true);
    if (source && "stagedName" in input) {
      await confirmDirectory(files, ".", source);
      files.resolve(path.join(source.path, input.stagedName));
    }
    const result = await invokeHelper(parent, source, request, "data" in input ? input.data : undefined);
    await confirmDirectory(files, directory, parent);
    const final = await lstat(files.resolve(finalPath), { bigint: true });
    if (!final.isFile() || result.identity[0] !== final.dev.toString() ||
        result.identity[1] !== final.ino.toString() || final.size !== BigInt(result.bytes))
      throw Error("Published file changed. Check the destination before retrying.");
    return { path: finalPath, bytes: result.bytes, existing: result.existing };
  } finally {
    try { await source?.handle.close(); } finally { await parent.handle.close(); }
  }
}

export async function stageOutput(files: FileService, data: Buffer, encoding: "utf8" | "base64", maximum: number) {
  if (data.length > maximum) throw Error(`Staged file exceeds the ${maximum} byte limit`);
  const name = `kora-staged-${randomUUID()}.${encoding === "utf8" ? "txt" : "bin"}`;
  const sha256 = createHash("sha256").update(data).digest("hex");
  const result = await publish(files, name, sha256, maximum, { data });
  return { status: "staged", delivery: "pending", path: result.path, bytesWritten: result.bytes, sha256 };
}

export async function deliverStagedFile(files: FileService, stagedName: string, destination: string, sha256: string, maximum: number) {
  if (!/^kora-staged-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(txt|bin)$/.test(stagedName) ||
      !/^[a-f0-9]{64}$/.test(sha256)) throw Error("Invalid staging receipt");
  const result = await publish(files, destination, sha256, maximum, { stagedName });
  return { status: "delivered", verified: true, sha256, ...result };
}
