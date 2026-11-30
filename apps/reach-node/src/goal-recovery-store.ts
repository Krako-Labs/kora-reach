import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import path from "node:path";
import { acquireStateWriter, atomicJson, durableExclusiveClaim, syncDirectory } from "./reach-durability.js";

async function privateDirectory(directory: string, create = false): Promise<void> {
  if (create) {
    try { await mkdir(directory, { mode: 0o700 }); await syncDirectory(path.dirname(directory)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.()) throw Error("Recovery state requires a private directory owned by the Reach service.");
}

// Each HTTP tool call creates a fresh MCP server. Serialize concurrent requests here and
// use the existing OS-held reservation for process crashes and separate server instances.
const queues = new Map<string, Promise<void>>();

async function exclusive<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(directory) ?? Promise.resolve();
  let release!: () => void;
  const queued = new Promise<void>(resolve => { release = resolve; });
  queues.set(directory, queued);
  await previous;
  try {
    const reservation = await acquireStateWriter(directory);
    try { return await run(); }
    finally { await new Promise<void>(resolve => reservation.close(() => resolve())); }
  } finally {
    if (queues.get(directory) === queued) queues.delete(directory);
    release();
  }
}

export class RecoveryCheckpoint {
  private readonly key: Buffer;
  private readonly root: string;
  private readonly directory: string;
  private readonly scope: string;

  constructor(private readonly state: string, authority: string, node: string, goalId: string) {
    this.scope = createHmac("sha256", authority).update("reach-goal-recovery/1\0" + node).digest("hex");
    this.key = createHmac("sha256", this.scope).update("private-plan/1\0" + goalId).digest();
    this.root = path.join(state, "goal-recovery");
    const id = createHmac("sha256", this.scope).update("goal/1\0" + goalId).digest("hex");
    this.directory = path.join(this.root, id);
  }

  async update<T>(mayCreate: boolean, run: () => Promise<T>): Promise<T> {
    await privateDirectory(this.state);
    try {
      await privateDirectory(this.root, mayCreate);
      await privateDirectory(this.directory, mayCreate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw Error("No recovery plan under this device and authorization.");
      throw error;
    }
    return exclusive(this.directory, run);
  }

  async inspect<T>(run: () => Promise<T>): Promise<T> {
    try {
      await privateDirectory(this.state);
      await privateDirectory(this.root);
      await privateDirectory(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw Error("No recovery plan under this device and authorization.");
      throw error;
    }
    // The writer publishes one whole authenticated snapshot by atomic rename.
    return run();
  }

  hash(action: unknown): string {
    return createHmac("sha256", this.scope).update("action/1\0" + JSON.stringify(action)).digest("hex");
  }

  async browserSave<T>(run: () => Promise<T>): Promise<T> {
    // Different goals may share a tab and an action. Hold this across read, claim, save and independent read-back.
    const directory = path.join(this.root, "browser-writer");
    await privateDirectory(directory, true);
    return exclusive(directory, run);
  }

  async claimEffect(action: unknown): Promise<boolean> {
    const key = this.hash(action);
    const own = path.join(this.directory, key + ".spent");
    try { await lstat(own); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!await durableExclusiveClaim(path.join(this.root, key + ".claim"))) return false;
    // A goal may dispatch this intent once, even after a receipt is later verified from a different client.
    return durableExclusiveClaim(own);
  }

  async settleEffect(action: unknown): Promise<void> {
    try { await unlink(path.join(this.root, this.hash(action) + ".claim")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    await syncDirectory(this.root);
  }

  async read(): Promise<unknown | null> {
    let handle;
    try { handle = await open(path.join(this.directory, "checkpoint.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    try {
      const info = await handle.stat();
      if (!info.isFile() || (info.mode & 0o077) || info.uid !== process.getuid?.() || info.size < 1 || info.size > 512 * 1024)
        throw Error("Invalid recovery checkpoint");
      const envelope = JSON.parse(await handle.readFile("utf8"));
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(envelope.iv, "base64"));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const body = Buffer.concat([decipher.update(Buffer.from(envelope.body, "base64")), decipher.final()]);
      return JSON.parse(body.toString("utf8"));
    } catch { throw Error("The private recovery checkpoint could not be authenticated."); }
    finally { await handle.close(); }
  }

  async write(record: unknown): Promise<void> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(record), "utf8"), cipher.final()]);
    await atomicJson(path.join(this.directory, "checkpoint.json"), {
      iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), body: body.toString("base64"),
    });
  }
}
