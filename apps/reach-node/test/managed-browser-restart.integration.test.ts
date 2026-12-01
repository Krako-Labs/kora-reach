import http from "node:http";
import { fork, spawnSync, type ChildProcess } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { PlaywrightBrowserAdapter } from "../src/adapters/playwright-browser.js";

const source = fileURLToPath(new URL("../src/adapters/playwright-browser.ts", import.meta.url));
const owned: Array<{ directory: string; chromePid?: number; processes: ChildProcess[]; server: http.Server }> = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "reach-managed-restart-"));
  const counts = { reads: 0, writes: 0 };
  const server = http.createServer((request, response) => {
    if (request.method !== "GET") { counts.writes++; response.writeHead(405).end(); return; }
    counts.reads++;
    response.setHeader("cache-control", "no-store");
    response.setHeader("content-type", "text/html");
    if (request.url === "/login") {
      response.setHeader("set-cookie", "owned-fixture=yes; Path=/; HttpOnly; SameSite=Strict");
      response.writeHead(303, { location: "/page" }).end();
      return;
    }
    const signedIn = (request.headers.cookie ?? "").split("; ").includes("owned-fixture=yes");
    response.end('<!doctype html><title>Owned restart</title><button aria-label="' +
      (signedIn ? "Synthetic owner" : "Sign in") + '">Account</button>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No fixture listener");
  const entry = { directory, server, processes: [] as ChildProcess[], chromePid: undefined as number | undefined };
  owned.push(entry);
  const profile = path.join(directory, "profile");
  const worker = path.join(directory, "worker.mjs");
  await writeFile(worker, `
import { PlaywrightBrowserAdapter } from ${JSON.stringify(source)};
const [mode, profile, origin] = process.argv.slice(2);
const browser = new PlaywrightBrowserAdapter(profile);
const answer = value => process.send(value, () => process.exit(0));
if (mode === "start") {
  await browser.start();
  const tab = (await browser.listTabs())[0];
  await browser.navigate(tab.id, origin + "/login");
  process.send({state:"ready", pid:browser.managedPid()});
  process.once("message", async value => {
    if (value !== "close") throw Error("Unexpected message");
    await browser.close();
    answer({state:"closed"});
  });
} else {
  try {
    const tabs = await browser.listTabs();
    const tab = tabs.find(item => item.url === origin + "/page");
    const snapshot = tab && await browser.snapshot(tab.id, 30);
    const marker = snapshot?.elements.some(item => item.name === "Synthetic owner");
    const sameBrowser = browser.managedPid();
    await browser.stop(true);
    answer({state:"observed", marker, pid:sameBrowser});
  } catch (error) {
    await browser.close();
    answer({state:"unavailable", code:error.code ?? "unknown"});
  }
}
`, { mode: 0o600 });
  return {
    ...entry, profile, counts,
    launch(mode: string) {
      const child = fork(worker, [mode, profile, "http://127.0.0.1:" + address.port], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        execArgv: ["--import", "tsx"],
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      entry.processes.push(child);
      return child;
    },
    trackChrome(pid: number) { entry.chromePid = pid; },
  };
}

function message(child: ChildProcess): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Owned child did not answer")), 35_000);
    child.once("message", value => { clearTimeout(timer); resolve(value as Record<string, unknown>); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
  });
}
function exited(child: ChildProcess): Promise<number | null> {
  return child.exitCode !== null ? Promise.resolve(child.exitCode) :
    new Promise(resolve => child.once("exit", resolve));
}

afterEach(async () => {
  for (const entry of owned.splice(0)) {
    for (const child of entry.processes) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (entry.chromePid && alive(entry.chromePid)) {
      process.kill(entry.chromePid, "SIGTERM");
      for (let attempt = 0; attempt < 30 && alive(entry.chromePid); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
    }
    await new Promise<void>(resolve => entry.server.close(() => resolve()));
    await rm(entry.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe.skipIf(process.platform !== "darwin")("managed browser process recovery", () => {
  // Regression: KR-PERM-002 — a fresh Node process lost a still-running managed Chrome.
  // Protects same-profile reconnect without launch or navigation. Actual Chrome, separate Node processes.
  it("reconnects to the same authenticated browser after the owning Node process closes", async () => {
    const test = await fixture();
    const first = test.launch("start");
    const ready = await message(first);
    expect(ready.state).toBe("ready");
    test.trackChrome(ready.pid as number);
    const closing = message(first);
    first.send("close");
    expect((await closing).state).toBe("closed");
    expect(await exited(first)).toBe(0);
    expect(alive(ready.pid as number)).toBe(true);
    const readsBeforeResume = test.counts.reads;
    const second = test.launch("observe");
    const result = await message(second);
    expect(await exited(second)).toBe(0);
    expect(result).toEqual({ state: "observed", marker: true, pid: ready.pid });
    expect(alive(ready.pid as number)).toBe(false);
    expect(test.counts).toEqual({ reads: readsBeforeResume, writes: 0 });
    await expect(readFile(path.join(test.profile, ".kora-managed-endpoint.json"))).rejects.toMatchObject({code:"ENOENT"});
  }, 45_000);
  it.each([
    ["different process", (record: Record<string, unknown>) => { record.pid = process.pid; }],
    ["reused start time", (record: Record<string, unknown>) => { record.startedAt = "Mon Jan  1 00:00:00 2001"; }],
    ["changed DevTools identity", (record: Record<string, unknown>) => { record.browserId = "00000000-0000-0000-0000-000000000000"; }],
    ["untrusted executable", (record: Record<string, unknown>) => { record.executable = process.execPath; }],
    ["out of range port", (record: Record<string, unknown>) => { record.port = 0; }],
  ] as const)("rejects a saved endpoint with %s", async (_name, change) => {
    const test = await fixture();
    const browser = new PlaywrightBrowserAdapter(test.profile);
    await browser.start();
    test.trackChrome(browser.managedPid()!);
    const file = path.join(test.profile, ".kora-managed-endpoint.json");
    const original = await readFile(file, "utf8");
    const record = JSON.parse(original) as Record<string, unknown>;
    change(record);
    try {
      await writeFile(file, JSON.stringify(record), { mode: 0o600 });
      const next = new PlaywrightBrowserAdapter(test.profile);
      await expect(next.listTabs()).rejects.toMatchObject({ code: "CDP_UNAVAILABLE" });
      expect(alive(browser.managedPid()!)).toBe(true);
      expect(test.counts.writes).toBe(0);
    } finally {
      await writeFile(file, original, { mode: 0o600 });
      await browser.stop(true);
    }
  }, 45_000);

  it("rejects a foreign profile and substituted local port before contacting it", async () => {
    const test = await fixture();
    const browser = new PlaywrightBrowserAdapter(test.profile);
    await browser.start();
    test.trackChrome(browser.managedPid()!);
    const file = path.join(test.profile, ".kora-managed-endpoint.json");
    const original = await readFile(file, "utf8");
    const foreign = path.join(test.directory, "foreign");
    await mkdir(foreign, { mode: 0o700 });
    await writeFile(path.join(foreign, ".kora-managed-endpoint.json"), original, { mode: 0o600 });
    try {
      await expect(new PlaywrightBrowserAdapter(foreign).start()).rejects.toMatchObject({ code: "CDP_UNAVAILABLE" });
      const record = JSON.parse(original);
      const address = test.server.address();
      if (!address || typeof address === "string") throw Error("No fixture port");
      record.port = address.port;
      await writeFile(file, JSON.stringify(record), { mode: 0o600 });
      await expect(new PlaywrightBrowserAdapter(test.profile).listTabs()).rejects.toMatchObject({ code: "CDP_UNAVAILABLE" });
      await expect(browser.stop(true)).rejects.toMatchObject({ code: "CDP_UNAVAILABLE" });
      expect(alive(browser.managedPid()!)).toBe(true);
      expect(test.counts).toEqual({ reads: 0, writes: 0 });
    } finally {
      await writeFile(file, original, { mode: 0o600 });
      await browser.stop(true);
    }
  }, 45_000);

  it("rejects symbolic links, hard links and broad descriptor permissions", async () => {
    const test = await fixture();
    const browser = new PlaywrightBrowserAdapter(test.profile);
    await browser.start();
    test.trackChrome(browser.managedPid()!);
    const file = path.join(test.profile, ".kora-managed-endpoint.json");
    const backup = file + ".backup";
    try {
      await rename(file, backup);
      await symlink(backup, file);
      await expect(new PlaywrightBrowserAdapter(test.profile).listTabs()).rejects.toMatchObject({ code: "CDP_UNAVAILABLE" });
      await rm(file);
      await rename(backup, file);
      await link(file, backup);
      await expect(new PlaywrightBrowserAdapter(test.profile).listTabs()).rejects.toMatchObject({ code: "CDP_UNAVAILABLE" });
      await rm(backup);
      await chmod(file, 0o644);
      await expect(new PlaywrightBrowserAdapter(test.profile).listTabs()).rejects.toMatchObject({ code: "CDP_UNAVAILABLE" });
    } finally {
      await chmod(file, 0o600);
      await browser.stop(true);
    }
  }, 45_000);

  it("refuses a dead process record without sending a request or discarding evidence", async () => {
    const test = await fixture();
    const browser = new PlaywrightBrowserAdapter(test.profile);
    await browser.start();
    test.trackChrome(browser.managedPid()!);
    const file = path.join(test.profile, ".kora-managed-endpoint.json");
    const original = await readFile(file, "utf8");
    const gone = spawnSync(process.execPath, ["-e", ""], { timeout: 2000 });
    expect(gone.status).toBe(0);
    const record = JSON.parse(original);
    record.pid = gone.pid;
    const stale = JSON.stringify(record);
    try {
      await writeFile(file, stale, { mode: 0o600 });
      await expect(new PlaywrightBrowserAdapter(test.profile).listTabs()).rejects.toMatchObject({ code: "BROWSER_NOT_RUNNING" });
      expect(await readFile(file, "utf8")).toBe(stale);
      expect(test.counts).toEqual({ reads: 0, writes: 0 });
    } finally {
      await writeFile(file, original, { mode: 0o600 });
      await browser.stop(true);
    }
  }, 45_000);

  it("can explicitly stop its saved browser before taking a new snapshot", async () => {
    const test = await fixture();
    const browser = new PlaywrightBrowserAdapter(test.profile);
    await browser.start();
    const pid = browser.managedPid()!;
    test.trackChrome(pid);
    await browser.close();
    const after = await new PlaywrightBrowserAdapter(test.profile).stop(true);
    expect(after).toMatchObject({ connected: false, running: false, managed: false });
    expect(alive(pid)).toBe(false);
    await expect(readFile(path.join(test.profile, ".kora-managed-endpoint.json"))).rejects.toMatchObject({code:"ENOENT"});
  }, 45_000);

  it("releases the start reservation after a process dies and ignores old empty lock directories", async () => {
    const test = await fixture();
    await mkdir(test.profile, { mode: 0o700 });
    await mkdir(path.join(test.profile, ".kora-managed-start"), { mode: 0o700 });
    const worker = path.join(test.directory, "reserve.mjs");
    const reservationModule = fileURLToPath(new URL("../src/goal-checkpoint-writer.ts", import.meta.url));
    await writeFile(worker, `
import { withGoalWriter } from ${JSON.stringify(reservationModule)};
await withGoalWriter(process.argv[2], async () => {
  process.send({state:"reserved"});
  await new Promise(() => { setInterval(() => {}, 1000); });
});
`, { mode: 0o600 });
    const child = fork(worker, [test.profile], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), execArgv: ["--import", "tsx"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    test.processes.push(child);
    expect((await message(child)).state).toBe("reserved");
    const completed = exited(child);
    child.kill("SIGKILL");
    await completed;
    const browser = new PlaywrightBrowserAdapter(test.profile);
    await browser.start();
    test.trackChrome(browser.managedPid()!);
    expect((await browser.status()).connected).toBe(true);
    await browser.stop(true);
  }, 45_000);

});
