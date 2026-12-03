import http from "node:http";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { syncBuiltinESMExports } from "node:module";
import { fork, spawnSync, type ChildProcess } from "node:child_process";
import fs, { chmod, link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PlaywrightBrowserAdapter } from "../src/adapters/playwright-browser.js";

const source = fileURLToPath(new URL("../src/adapters/playwright-browser.ts", import.meta.url));
const owned: Array<{ directory: string; chromePid?: number; processes: ChildProcess[]; server: http.Server }> = [];
const launchAgents = new Set<string>();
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
import childProcess from "node:child_process";
import { realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const [mode, profile, origin] = process.argv.slice(2);
if (mode === "start-legacy") {
  // Build the previous launch recipe in this disposable worker only.
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, args, ...rest) => spawn(command,
    Array.isArray(args) && args.includes("--user-data-dir=" + realpathSync(profile))
      ? args.filter(arg => arg !== "--disable-back-forward-cache") : args, ...rest);
  syncBuiltinESMExports();
}
const browser = new PlaywrightBrowserAdapter(profile);
const answer = value => process.send(value, () => process.exit(0));
if (mode === "start" || mode === "start-legacy") {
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
  for (const target of launchAgents) spawnSync("/bin/launchctl", ["bootout", target], { timeout: 10_000 });
  launchAgents.clear();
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
    const command = spawnSync("/bin/ps", ["-ww", "-p", String(ready.pid), "-o", "command="], { encoding: "utf8", timeout: 2000 });
    expect(command.status).toBe(0);
    expect(command.stdout).toContain(" --disable-back-forward-cache ");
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

  // Value: protects=upgrades reconnect exact legacy argv without restarting or rewriting identity;
  // fails_when=current launch flags are required for an already running legacy browser;
  // why_new=restart fixtures otherwise use only the current launch recipe;
  // seam=owned-worker spawn; no_claim=legacy BFCache history is repaired.
  it("preserves a legacy managed browser and descriptor during reconnect", async () => {
    const test = await fixture();
    const first = test.launch("start-legacy"), ready = await message(first);
    expect(ready.state).toBe("ready"); test.trackChrome(ready.pid as number);
    const command = spawnSync("/bin/ps", ["-ww", "-p", String(ready.pid), "-o", "command="], { encoding: "utf8", timeout: 2000 });
    expect(command.status).toBe(0);
    expect(command.stdout).not.toContain("--disable-back-forward-cache");
    const file = path.join(test.profile, ".kora-managed-endpoint.json");
    const original = await readFile(file, "utf8");
    expect(JSON.parse(original).commandSha256).toBe(createHash("sha256").update(command.stdout.trim()).digest("hex"));
    const closing = message(first); first.send("close");
    expect((await closing).state).toBe("closed"); expect(await exited(first)).toBe(0);
    const before = { ...test.counts };
    const recovered = new PlaywrightBrowserAdapter(test.profile);
    try {
      const tabs = await recovered.listTabs();
      const target = tabs.find(tab => new URL(tab.url).pathname === "/page");
      expect(target).toBeDefined();
      expect((await recovered.snapshot(target!.id, 30)).elements.some(item => item.name === "Synthetic owner")).toBe(true);
      expect(recovered.managedPid()).toBe(ready.pid);
      expect(await readFile(file, "utf8")).toBe(original);
      await recovered.close();
      expect(alive(ready.pid as number)).toBe(true);
      expect(await readFile(file, "utf8")).toBe(original);
      expect(test.counts).toEqual(before);
    } finally { await recovered.stop(true); }
    expect(alive(ready.pid as number)).toBe(false);
  }, 45_000);

  it("preserves the same owned Chrome through actual launchd bootout", async () => {
    const test = await fixture();
    const uid = process.getuid!();
    const label = "xyz.krako.reach-browser-test." + path.basename(test.directory);
    const target = "gui/" + uid + "/" + label;
    const worker = path.join(test.directory, "launchd-worker.mjs");
    const readyFile = path.join(test.directory, "ready.json");
    const closedFile = path.join(test.directory, "closed.json");
    const plist = path.join(test.directory, label + ".plist");
    const qa = process.env.KORA_BROWSER_RESTART_QA_DIR;
    if (qa) await mkdir(qa, { recursive: true, mode: 0o700 });
    const screenshot = path.join(qa ?? test.directory, "owner-before-bootout.png");
    const address = test.server.address();
    if (!address || typeof address === "string") throw Error("No fixture port");
    const origin = "http://127.0.0.1:" + address.port;
    await writeFile(worker, [
      "import { PlaywrightBrowserAdapter } from " + JSON.stringify(source) + ";",
      "import { writeFile } from 'node:fs/promises';",
      "const [profile, origin, readyFile, closedFile, screenshot] = process.argv.slice(2);",
      "const browser = new PlaywrightBrowserAdapter(profile);",
      "const keepAlive = setInterval(() => {}, 1000);",
      "process.once('SIGTERM', () => { void (async () => {",
      "  clearInterval(keepAlive); await browser.close();",
      "  await writeFile(closedFile, JSON.stringify({closed:true}), {mode:0o600});",
      "  process.exitCode = 0;",
      "})().catch(() => { process.exitCode = 1; }); });",
      "await browser.start();",
      "const tab = (await browser.listTabs())[0];",
      "await browser.navigate(tab.id, origin + '/login');",
      "const snapshot = await browser.snapshot(tab.id, 30);",
      "await writeFile(screenshot, Buffer.from((await browser.screenshot(tab.id)).data, 'base64'), {mode:0o600});",
      "await writeFile(readyFile, JSON.stringify({state:'ready', nodePid:process.pid, pid:browser.managedPid(), marker:snapshot.elements.some(item => item.name === 'Synthetic owner')}), {mode:0o600});",
    ].join("\n"), { mode: 0o600 });
    const descriptor = {
      Label: label,
      ProgramArguments: [process.execPath, "--import", "tsx", worker, test.profile, origin, readyFile, closedFile, screenshot],
      WorkingDirectory: fileURLToPath(new URL("..", import.meta.url)),
      RunAtLoad: true,
      KeepAlive: false,
      ExitTimeOut: 3,
      StandardOutPath: path.join(test.directory, "launchd.stdout"),
      StandardErrorPath: path.join(test.directory, "launchd.stderr"),
    };
    const converted = spawnSync("/usr/bin/plutil", ["-convert", "xml1", "-o", plist, "-"], {
      input: JSON.stringify(descriptor), encoding: "utf8", timeout: 5000,
    });
    expect(converted.status, converted.stderr).toBe(0);
    await chmod(plist, 0o600);
    launchAgents.add(target);
    const started = spawnSync("/bin/launchctl", ["bootstrap", "gui/" + uid, plist], { encoding: "utf8", timeout: 10_000 });
    expect(started.status, started.stderr).toBe(0);
    let ready: { state: string; nodePid: number; pid: number; marker: boolean } | undefined;
    for (let attempt = 0; attempt < 150 && !ready; attempt++) {
      try { ready = JSON.parse(await readFile(readyFile, "utf8")); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    expect(ready, await readFile(path.join(test.directory, "launchd.stderr"), "utf8").catch(() => "")).toBeDefined();
    test.trackChrome(ready!.pid);
    expect(ready!.marker).toBe(true);
    const group = (pid: number) => Number(spawnSync("/bin/ps", ["-p", String(pid), "-o", "pgid="], {
      encoding: "utf8", timeout: 3000,
    }).stdout.trim());
    const nodeGroup = group(ready!.nodePid), chromeGroup = group(ready!.pid);
    const readsBefore = test.counts.reads;
    const stopped = spawnSync("/bin/launchctl", ["bootout", target], { encoding: "utf8", timeout: 10_000 });
    expect(stopped.status, stopped.stderr).toBe(0);
    launchAgents.delete(target);
    for (let attempt = 0; attempt < 80 && alive(ready!.nodePid); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
    await new Promise(resolve => setTimeout(resolve, 300));
    const survived = alive(ready!.pid);
    const evidence: Record<string, unknown> = {
      nodeExited: !alive(ready!.nodePid), chromeSurvived: survived,
      nodeGroup, chromeGroup, chromePid: ready!.pid,
      gracefulClose: JSON.parse(await readFile(closedFile, "utf8")).closed === true,
      newHttpReads: test.counts.reads - readsBefore, writes: test.counts.writes,
    };
    if (survived) {
      const second = test.launch("observe");
      evidence.freshNode = await message(second);
      expect(await exited(second)).toBe(0);
      evidence.explicitStopSucceeded = !alive(ready!.pid);
      evidence.newHttpReads = test.counts.reads - readsBefore;
    }
    console.info("MANAGED_LAUNCHD_QA " + JSON.stringify(evidence));
    if (qa) await writeFile(path.join(qa, "result.json"), JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600 });
    expect(evidence.nodeExited).toBe(true);
    expect(evidence.chromeSurvived).toBe(true);
    expect(chromeGroup).toBe(ready!.pid);
    expect(chromeGroup).not.toBe(nodeGroup);
    expect(evidence.freshNode).toEqual({ state: "observed", marker: true, pid: ready!.pid });
    expect(evidence.explicitStopSucceeded).toBe(true);
    expect(evidence.gracefulClose).toBe(true);
    expect(test.counts).toEqual({ reads: readsBefore, writes: 0 });
    await expect(readFile(path.join(test.profile, ".kora-managed-endpoint.json"))).rejects.toMatchObject({code:"ENOENT"});
  }, 45_000);

  it.each([
    ["different process", (record: Record<string, unknown>) => { record.pid = process.pid; }],
    ["reused start time", (record: Record<string, unknown>) => { record.startedAt = "Mon Jan  1 00:00:00 2001"; }],
    ["changed DevTools identity", (record: Record<string, unknown>) => { record.browserId = "00000000-0000-0000-0000-000000000000"; }],
    ["untrusted executable", (record: Record<string, unknown>) => { record.executable = process.execPath; }],
    ["a different known argv recipe", (record: Record<string, unknown>) => {
      const legacy = [record.executable, "--remote-debugging-port=" + record.port,
        "--remote-debugging-address=127.0.0.1", "--user-data-dir=" + record.profile,
        "--no-first-run", "--no-default-browser-check", "about:blank"].join(" ");
      record.commandSha256 = createHash("sha256").update(legacy).digest("hex");
    }],
    ["an unknown argv recipe", (record: Record<string, unknown>) => {
      record.commandSha256 = createHash("sha256").update("unapproved launch arguments").digest("hex");
    }],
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

  // Regression: KR-PERM-002 — exit cleanup unlinked the descriptor while stop held another fd.
  // Found by /qa on 2026-12-01. Actual Chrome and filesystem; barriers only control ordering.
  it.each([
    ["owning adapter", false, false, false],
    ["recovered adapter", true, false, false],
    ["recovered adapter through an aliased parent", true, true, false],
    ["recovered adapter with a replaced descriptor", true, false, true],
  ] as const)("coalesces owned endpoint cleanup for the %s", async (mode, recovered, alias, replace) => {
    const test = await fixture();
    const owner = new PlaywrightBrowserAdapter(test.profile);
    await owner.start();
    const pid = owner.managedPid()!;
    test.trackChrome(pid);
    const file = path.join(test.profile, ".kora-managed-endpoint.json");
    const original = await readFile(file, "utf8");
    let recoveryProfile = test.profile;
    if (alias) {
      const parentAlias = path.join(test.directory, "parent-alias");
      await symlink(test.directory, parentAlias);
      recoveryProfile = path.join(parentAlias, "profile");
    }
    const profiles = new Set([test.profile, recoveryProfile]);
    const files = new Set([...profiles].map(profile => path.join(profile, ".kora-managed-endpoint.json")));
    const stopper = recovered ? new PlaywrightBrowserAdapter(recoveryProfile) : owner;
    if (recovered) {
      await owner.close();
      await stopper.listTabs();
    }
    const scope = new AsyncLocalStorage<"stop">();
    const gate = () => {
      let release!: () => void;
      const promise = new Promise<void>(resolve => { release = resolve; });
      return { promise, release };
    };
    const firstRead = gate(), stopAfterExit = gate(), allowReads = gate(), opened = gate(), unlinked = gate();
    const actual = { lstat: fs.lstat, open: fs.open, rm: fs.rm, kill: process.kill };
    let armed = false, exitChecks = 0, cleanupReads = 0, expectedReaders = 0, handles = 0, removals = 0;
    const stats: Array<{ caller: string; before: number; after?: number }> = [];
    const probes = [
      vi.spyOn(fs, "lstat").mockImplementation(((...args: Parameters<typeof fs.lstat>) => {
        if (armed && profiles.has(String(args[0]))) {
          cleanupReads++;
          firstRead.release();
          return allowReads.promise.then(() => Reflect.apply(actual.lstat, fs, args));
        }
        return Reflect.apply(actual.lstat, fs, args);
      }) as typeof fs.lstat),
      vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await Reflect.apply(actual.open, fs, args);
        if (!armed || !files.has(String(args[0]))) return handle;
        const caller = scope.getStore() ?? "exit";
        const observed = { caller, before: (await handle.stat()).nlink } as typeof stats[number];
        stats.push(observed);
        const stat = handle.stat.bind(handle);
        if (caller === "stop" && expectedReaders > 1) {
          handle.stat = (async (...options: Parameters<typeof handle.stat>) => {
            await unlinked.promise;
            const info = await Reflect.apply(stat, handle, options);
            observed.after = Number(info.nlink);
            return info;
          }) as typeof handle.stat;
        }
        if (++handles === expectedReaders) opened.release();
        await opened.promise;
        return handle;
      }),
      vi.spyOn(fs, "rm").mockImplementation(async (...args: Parameters<typeof fs.rm>) => {
        await Reflect.apply(actual.rm, fs, args);
        if (armed && files.has(String(args[0]))) { removals++; unlinked.release(); }
      }),
      vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: string | number) => {
        if (target === pid && signal === "SIGTERM") armed = true;
        try { return actual.kill(target, signal); }
        catch (error) {
          if (armed && target === pid && signal === 0 && (error as NodeJS.ErrnoException).code === "ESRCH" &&
              ++exitChecks === 2) stopAfterExit.release();
          throw error;
        }
      }) as typeof process.kill),
    ];
    syncBuiltinESMExports();
    try {
      const stopped = scope.run("stop", () => stopper.stop(true)).then(
        value => ({ value, error: undefined }),
        error => ({ value: undefined, error: { code: error.code, message: error.message } }),
      );
      // Child exit runs its callback before the owner PID is reaped. After the second
      // ESRCH check, stop has synchronously entered its cleanup before this continuation.
      await Promise.all([firstRead.promise, stopAfterExit.promise]);
      expectedReaders = cleanupReads;
      const replacement = JSON.stringify({ ...JSON.parse(original), browserId: "00000000-0000-0000-0000-000000000000" });
      if (replace) {
        const temporary = path.join(test.profile, ".replacement-endpoint.json");
        await writeFile(temporary, replacement, { mode: 0o600 });
        await rename(temporary, file);
      }
      allowReads.release();
      const result = await stopped;
      console.info("MANAGED_CLEANUP_QA " + JSON.stringify({ mode, cleanupReads, handles, removals, stats, result }));
      expect(cleanupReads).toBe(1);
      expect(handles).toBe(1);
      if (replace) {
        expect(result.error).toMatchObject({ code: "CDP_UNAVAILABLE" });
        expect(result.value).toBeUndefined();
        expect(removals).toBe(0);
        expect(await readFile(file, "utf8")).toBe(replacement);
      } else {
        expect(result.error).toBeUndefined();
        expect(result.value).toMatchObject({ running: false, connected: false, managed: false });
        expect(removals).toBe(1);
        await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(test.counts.writes).toBe(0);
    } finally {
      allowReads.release(); opened.release(); unlinked.release();
      for (const probe of probes) probe.mockRestore();
      syncBuiltinESMExports();
    }
    if (!recovered || replace) {
      // Restore only our isolated dead-process record. A settled success or rejection
      // must not bypass or permanently poison stale cleanup on the next start.
      await writeFile(file, original, { mode: 0o600 });
      const next = new PlaywrightBrowserAdapter(test.profile);
      await next.start();
      const nextPid = next.managedPid()!;
      test.trackChrome(nextPid);
      expect(nextPid).not.toBe(pid);
      expect(JSON.parse(await readFile(file, "utf8")).pid).toBe(nextPid);
      expect(await next.stop(true)).toMatchObject({ running: false, connected: false, managed: false });
      await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(test.counts.writes).toBe(0);
      console.info("MANAGED_CLEANUP_RESTART_QA " + JSON.stringify({ mode, previousOutcome: replace ? "rejected" : "removed", freshGeneration: true, stopped: true }));
    }
  }, 45_000);

});
