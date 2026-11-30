import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { GoalWriterBusy, goalWriterPorts, withGoalWriter } from "../src/goal-checkpoint-writer.js";

const close = (s: Server) => new Promise<void>(resolve => s.close(() => resolve()));

async function isolatedPorts(onContact: () => void) {
  for (let attempt = 0; attempt < 24; attempt++) {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "goal-quorum-")));
    const held: Server[] = [];
    try {
      const ports = goalWriterPorts(dir);
      expect(new Set(ports).size).toBe(3);
      for (const port of ports) {
        const server = createServer(socket => { onContact(); socket.destroy(); });
        server.listen(port, "127.0.0.1");
        await once(server, "listening");
        held.push(server);
      }
      const [foreign, ...spares] = held;
      await Promise.all(spares.map(close));
      return {dir, foreign: foreign!};
    } catch (error) {
      await Promise.all(held.filter(s => s.listening).map(close));
      await rm(dir, {recursive:true, force:true});
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  throw Error("Could not reserve three unused loopback ports in an isolated fixture.");
}

it("isolates one foreign listener, excludes concurrent writers even after it leaves, and releases on process death", async () => {
  let foreignContacts = 0;
  const {dir, foreign} = await isolatedPorts(() => { foreignContacts++; });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const module = new URL("../src/goal-checkpoint-writer.ts", import.meta.url);
    child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { withGoalWriter } from ${JSON.stringify(module.href)};
      await withGoalWriter(process.argv[1], async () => {
        process.stdout.write("owned");
        await new Promise(() => setInterval(() => {}, 1000));
      });
    `, dir], {stdio: ["ignore", "pipe", "pipe"]});
    const exit = once(child, "exit");
    expect(String(await Promise.race([
      once(child.stdout!, "data").then(([chunk]) => chunk),
      exit.then(() => "child exited before acquisition"),
    ]))).toBe("owned");
    await close(foreign);
    let illegalDispatch = false;
    await expect(withGoalWriter(dir, async () => { illegalDispatch = true; })).rejects.toBeInstanceOf(GoalWriterBusy);
    expect(illegalDispatch).toBe(false);
    expect(foreignContacts).toBe(0);
    child.kill("SIGKILL");
    await exit;
    await expect(withGoalWriter(dir, async () => "after crash")).resolves.toBe("after crash");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }
    if (foreign.listening) await close(foreign);
    await rm(dir, {recursive:true, force:true});
  }
});
