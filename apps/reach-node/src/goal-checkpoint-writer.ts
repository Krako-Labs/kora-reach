import { createHash, randomInt } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

export class GoalWriterBusy extends Error {
  constructor() { super("The scoped goal writer is busy. Retry the same request."); }
}

// Keep the first (historical) slot. Offsets in disjoint ranges guarantee three distinct ports.
export function goalWriterPorts(canonical: string): number[] {
  const digest = createHash("sha256").update(canonical).digest();
  const first = digest.readUInt32BE(0) % 20000;
  const offsets = [0, 1 + digest.readUInt32BE(4) % 9999, 10000 + digest.readUInt32BE(8) % 10000];
  return offsets.map(offset => 10000 + (first + offset) % 20000);
}

async function reserve(port: number): Promise<Server | undefined> {
  const listener = createServer(socket => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen({host: "127.0.0.1", port, exclusive: true}, resolve);
    });
    listener.unref();
    return listener;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return;
    throw error;
  }
}

export async function withGoalWriter<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const ports = goalWriterPorts(await realpath(directory));
  // Two majorities of three always intersect. Either a writer holds two reservations for
  // its whole critical section or it runs nothing. A process exit releases all reservations.
  for (const wait of [0, 25, 75, 150]) {
    if (wait) await delay(wait + randomInt(16));
    const held: Server[] = [];
    try {
      for (const port of ports) {
        const listener = await reserve(port);
        if (listener) held.push(listener);
        if (held.length === 2) return await run();
      }
    } finally {
      await Promise.all(held.map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
    }
  }
  throw new GoalWriterBusy();
}
