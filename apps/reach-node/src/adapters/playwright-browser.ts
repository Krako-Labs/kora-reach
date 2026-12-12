import { spawn, execFile, type ChildProcess } from "node:child_process";
import { withGoalWriter } from "../goal-checkpoint-writer.js";
import { DEFAULT_MANAGED_BROWSER_PROFILE as PROFILE, MANAGED_BROWSER_ENDPOINT_NAME as MANAGED_ENDPOINT } from "../managed-browser-paths.js";
import { observeGoalPage, reconcileGoalPage } from "./goal-page.js";
import type { GoalBrowserAction } from "../goal-browser-recovery.js";
import { FileEvidence } from "../file-evidence.js";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { promisify } from "node:util";
import { z } from "zod";
import { access, open, link, rm, lstat, mkdir, realpath } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { ControlError } from "../control-errors.js";
import { BrowserTabEnumerationError } from "../browser-tab-observation.js";
import { redactValue, sanitizeOrigin, sanitizeUrl } from "../control-redaction.js";
import type { BrowserElement, BrowserPort, BrowserSnapshot, BrowserStatus, BrowserTab, BrowserTabFailureCode, UnavailableBrowserTab } from "../ports/browser-port.js";

interface RefRecipe { selector: string; role: string; name: string; filePicker?: true; }
// Reuse the same structural check when taking a snapshot and immediately before input.
function opensFilePicker(element: Element): boolean {
  return element.matches('input[type="file" i]') || element.closest("label")?.control?.matches('input[type="file" i]') === true;
}
type AriaRole = Parameters<Page["getByRole"]>[0];
interface RefState { generation: number; documentToken: string; selectors: Map<string, RefRecipe>; }
interface PendingDialog { type: string; message: string; accept: (text?: string) => Promise<void>; dismiss: () => Promise<void>; }

const TAB_TITLE_TIMEOUT_MS = 1500;
type TitleRead = { title: string; url?: string } | { error: unknown } | { timedOut: true } | { changed: true };
interface PendingTitleRead { revision: number; promise: Promise<TitleRead>; }
type TitleChannel = "utility" | "main";
type TabRead = { tab: BrowserTab } | { unavailable: UnavailableBrowserTab };

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
];

async function chromeExecutable(): Promise<string> {
  for (const candidate of CHROME_CANDIDATES) {
    try { await access(candidate); return candidate; } catch { /* continue */ }
  }
  throw new ControlError("CDP_UNAVAILABLE", "Google Chrome was not found in a standard macOS location");
}

async function loopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function tab(page: Page, id: string): BrowserTab {
  return { id, title: "", url: sanitizeUrl(page.url()), origin: sanitizeOrigin(page.url()) };
}

function timeoutError(error: unknown, navigation = false): never {
  const message = error instanceof Error ? error.message : String(error);
  if (/Timeout/i.test(message)) throw new ControlError(navigation ? "NAVIGATION_TIMEOUT" : "ACTION_TIMEOUT", message);
  throw error;
}

const managedEndpointSchema = z.strictObject({
  version: z.literal(1),
  pid: z.number().int().min(2),
  port: z.number().int().min(1025).max(65535),
  uid: z.number().int().nonnegative(),
  profile: z.string().min(1).max(4096),
  profileDevice: z.number().int().nonnegative(),
  profileInode: z.number().int().nonnegative(),
  executable: z.string().min(1).max(4096),
  startedAt: z.string().min(1).max(80),
  commandSha256: z.string().regex(/^[a-f0-9]{64}$/),
  browserId: z.string().regex(/^[a-f0-9-]{36}$/i),
});
type ManagedEndpoint = z.infer<typeof managedEndpointSchema>;
const runReadOnly = promisify(execFile);
const managedSessionError = () => new ControlError(
  "CDP_UNAVAILABLE", "The saved managed browser identity could not be verified",
);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const chromeArguments = (profile: string, port: number, legacy = false) => [
  `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1",
  `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
  // Match Playwright's launch default for newly owned Chrome processes.
  // Existing managed processes retain their exact recorded legacy arguments.
  ...(legacy ? [] : ["--disable-back-forward-cache"]), "about:blank",
];
const chromeCommands = (identity: Pick<ManagedEndpoint, "executable" | "profile" | "port">) =>
  [false, true].map(legacy => [identity.executable,
    ...chromeArguments(identity.profile, identity.port, legacy)].join(" "));

async function profileIdentity(directory: string, create = false) {
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.geteuid?.() || (info.mode & 0o022)) {
    throw managedSessionError();
  }
  return { profile: await realpath(directory), profileDevice: info.dev, profileInode: info.ino };
}

async function readManagedEndpoint(directory: string): Promise<ManagedEndpoint | undefined> {
  const file = path.join(directory, MANAGED_ENDPOINT);
  let handle;
  try {
    const profile = await profileIdentity(directory);
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid?.() ||
        (info.mode & 0o077) || info.size > 16_384) throw managedSessionError();
    const record = managedEndpointSchema.parse(JSON.parse(await handle.readFile("utf8")));
    if (record.profile !== profile.profile || record.profileDevice !== profile.profileDevice ||
        record.profileInode !== profile.profileInode || record.uid !== process.geteuid?.() ||
        !CHROME_CANDIDATES.includes(record.executable) ||
        !chromeCommands(record).some(command => record.commandSha256 === digest(command))) throw managedSessionError();
    const current = await lstat(file);
    if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size ||
        current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) throw managedSessionError();
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw managedSessionError();
  } finally { await handle?.close(); }
}

async function syncProfile(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function publishManagedEndpoint(directory: string, record: ManagedEndpoint): Promise<void> {
  const temporary = path.join(directory, ".kora-endpoint-" + randomUUID());
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(record) + "\n");
    await handle.sync();
    // Exclusive publication cannot overwrite another node's browser record.
    await link(temporary, path.join(directory, MANAGED_ENDPOINT));
  } finally { await handle.close(); await rm(temporary, { force: true }); }
  await syncProfile(directory);
}

const managedEndpointRemovals = new Map<string, Promise<void>>();

async function removeManagedEndpoint(directory: string, expected: ManagedEndpoint): Promise<void> {
  const normalized = managedEndpointSchema.parse(expected);
  const key = JSON.stringify(normalized);
  const existing = managedEndpointRemovals.get(key);
  if (existing) return existing;
  // Exit, explicit stop and stale-record recovery can share this generation.
  // Join only its active cleanup; never cache a settled result or ignore its error.
  const pending = (async () => {
    const current = await readManagedEndpoint(directory);
    if (!current) return;
    if (JSON.stringify(current) !== JSON.stringify(normalized)) throw managedSessionError();
    await rm(path.join(directory, MANAGED_ENDPOINT));
    await syncProfile(directory);
  })().finally(() => {
    if (managedEndpointRemovals.get(key) === pending) managedEndpointRemovals.delete(key);
  });
  managedEndpointRemovals.set(key, pending);
  return pending;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw managedSessionError();
  }
}

async function managedProcess(identity: Pick<ManagedEndpoint, "pid" | "port" | "profile" | "executable">) {
  if (!CHROME_CANDIDATES.includes(identity.executable)) throw managedSessionError();
  const options = { encoding: "utf8" as const, timeout: 2000, maxBuffer: 32_768,
    env: { ...process.env, LC_ALL: "C" } };
  const [metadata, executable, command, sockets] = await Promise.all([
    runReadOnly("/bin/ps", ["-p", String(identity.pid), "-o", "uid=", "-o", "lstart="], options),
    runReadOnly("/bin/ps", ["-p", String(identity.pid), "-o", "comm="], options),
    runReadOnly("/bin/ps", ["-ww", "-p", String(identity.pid), "-o", "command="], options),
    // Inspect only the recorded PID and port. Never discover other browsers.
    runReadOnly("/usr/sbin/lsof", ["-nP", "-a", "-p", String(identity.pid),
      "-iTCP:" + identity.port, "-sTCP:LISTEN", "-Fn"], options),
  ]);
  const fields = /^(\d+)\s+([^\r\n]+)$/.exec(metadata.stdout.trim());
  const expected = chromeCommands(identity).find(candidate => candidate === command.stdout.trim());
  if (!fields || !expected || Number(fields[1]) !== process.geteuid?.() || executable.stdout.trim() !== identity.executable ||
      !sockets.stdout.split("\n").includes("n127.0.0.1:" + identity.port)) throw managedSessionError();
  return { uid: Number(fields[1]), startedAt: fields[2]!, commandSha256: digest(expected) };
}

async function managedDebugger(port: number): Promise<{ browserId: string; socket: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
    redirect: "error", signal: AbortSignal.timeout(1500),
  });
  if (!response.ok) throw managedSessionError();
  const text = await response.text();
  if (text.length > 16_384) throw managedSessionError();
  const data = JSON.parse(text) as { webSocketDebuggerUrl?: string };
  const socket = new URL(data.webSocketDebuggerUrl ?? "");
  const match = /^\/devtools\/browser\/([a-f0-9-]{36})$/i.exec(socket.pathname);
  if (!match || socket.protocol !== "ws:" || socket.hostname !== "127.0.0.1" ||
      socket.port !== String(port) || socket.username || socket.password || socket.search || socket.hash) {
    throw managedSessionError();
  }
  return { browserId: match[1]!, socket: socket.href };
}

async function verifyManagedEndpoint(directory: string, record: ManagedEndpoint): Promise<string> {
  const profile = await profileIdentity(directory);
  if (record.profile !== profile.profile || record.profileDevice !== profile.profileDevice ||
      record.profileInode !== profile.profileInode) throw managedSessionError();
  const observed = await managedProcess(record);
  if (record.uid !== observed.uid || record.startedAt !== observed.startedAt ||
      record.commandSha256 !== observed.commandSha256) throw managedSessionError();
  const endpoint = await managedDebugger(record.port);
  if (endpoint.browserId !== record.browserId) throw managedSessionError();
  return endpoint.socket;
}

export class PlaywrightBrowserAdapter implements BrowserPort {
  readonly profileDirectory: string;
  #browser?: Browser;
  #child?: ChildProcess;
  #port?: number;
  #managed?: ManagedEndpoint;
  #starting?: Promise<BrowserStatus>;
  #tabs = new Map<string, Page>();
  #pageIds = new WeakMap<Page, string>();
  #refs = new Map<string, RefState>();
  #dialogs = new Map<string, PendingDialog>();
  #dialogWaiters = new Map<string, () => void>();
  #nextTab = 1;
  #crashedPages = new WeakSet<Page>();
  #titleReads = { utility: new WeakMap<Page, PendingTitleRead>(), main: new WeakMap<Page, PendingTitleRead>() };
  #pageRevisions = new WeakMap<Page, number>();
  #ownerFrames = new Map<string, { id: string; page: Page; url: string; revision: number; width: number; height: number; created: number }>();

  constructor(profileDirectory = PROFILE, private readonly attachPort?: number) {
    this.profileDirectory = profileDirectory;
    if (attachPort !== undefined && (!Number.isInteger(attachPort) || attachPort < 1 || attachPort > 65535)) {
      throw new Error("Expected an explicit local Chrome debugging port");
    }
  }

  managedPid(): number | undefined { return this.#child?.pid ?? this.#managed?.pid; }

  async start(): Promise<BrowserStatus> {
    if (this.#browser?.isConnected()) return this.status();
    if (this.attachPort !== undefined) return this.#attachExisting();
    this.#starting ??= this.#start().finally(() => { this.#starting = undefined; });
    return this.#starting;
  }

  async #connectManaged(record: ManagedEndpoint): Promise<void> {
    const socket = await verifyManagedEndpoint(this.profileDirectory, record);
    const browser = await chromium.connectOverCDP(socket, { timeout: 2000 });
    try {
      await verifyManagedEndpoint(this.profileDirectory, record);
    } catch (error) {
      await browser.close().catch(() => undefined);
      throw error;
    }
    this.#managed = record;
    this.#port = record.port;
    this.#browser = browser;
    browser.on("disconnected", () => { if (this.#browser === browser) void this.#disconnect(); });
    this.#rebuildTabs();
  }

  async #recoverManaged(allowStoppedCleanup = false): Promise<boolean> {
    const record = await readManagedEndpoint(this.profileDirectory);
    if (!record) return false;
    if (!processAlive(record.pid)) {
      if (allowStoppedCleanup) await removeManagedEndpoint(this.profileDirectory, record);
      return false;
    }
    await this.#connectManaged(record);
    return true;
  }

  async #start(): Promise<BrowserStatus> {
    if (await this.#recoverManaged()) return this.status();
    const profile = await profileIdentity(this.profileDirectory, true);
    return withGoalWriter(this.profileDirectory, async () => {
    let child: ChildProcess | undefined;
    try {
      if (await this.#recoverManaged(true)) return this.status();
      const executable = await chromeExecutable();
      const port = await loopbackPort();
      // launchd reaps the retiring service process group. Keep only our owned
      // Chrome in a separate group, and let Node exit after CDP disconnects.
      child = spawn(executable, chromeArguments(profile.profile, port), { stdio: "ignore", detached: true });
      child.unref();
      this.#child = child;
      this.#port = port;
      const ownedChild = child;
      child.once("exit", () => {
        if (this.#child !== ownedChild) return;
        this.#child = undefined;
        const record = this.#managed;
        this.#managed = undefined;
        if (record && record.pid === ownedChild.pid) void removeManagedEndpoint(this.profileDirectory, record).catch(() => {});
        void this.#disconnect();
      });
      const deadline = Date.now() + 30_000;
      let record: ManagedEndpoint | undefined;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        try {
          if (!child.pid) throw managedSessionError();
          const identity = { pid: child.pid, port, executable, ...profile };
          const process = await managedProcess(identity);
          const endpoint = await managedDebugger(port);
          record = { version: 1, ...identity, ...process, browserId: endpoint.browserId };
          await this.#connectManaged(record);
          break;
        } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
      }
      if (!record || !this.#browser?.isConnected()) throw managedSessionError();
      await publishManagedEndpoint(this.profileDirectory, record);
      return this.status();
    } catch (error) {
      child?.kill("SIGTERM");
      await this.#browser?.close().catch(() => undefined);
      this.#managed = undefined;
      await this.#disconnect();
      throw error instanceof ControlError ? error : managedSessionError();
    }
    }).catch(() => { throw managedSessionError(); });
  }

  async #disconnect(): Promise<void> { this.#browser = undefined; this.#tabs.clear(); this.#refs.clear(); this.#dialogs.clear(); this.#dialogWaiters.clear(); this.#titleReads = { utility: new WeakMap(), main: new WeakMap() }; }

  #rebuildTabs(): void {
    this.#tabs.clear();
    for (const context of this.#browser?.contexts() ?? []) for (const page of context.pages()) this.#admitPage(page);
    for (const context of this.#browser?.contexts() ?? []) context.on("page", page => this.#admitPage(page));
  }

  #admitPage(page: Page): string {
    let id = this.#pageIds.get(page);
    const admitted = id !== undefined;
    if (!id) { id = `tab-${this.#nextTab++}`; this.#pageIds.set(page, id); }
    this.#tabs.set(id, page);
    if (admitted) return id;
    const invalidate = () => { this.#refs.delete(id!); this.#dialogs.delete(id!); this.#dialogWaiters.delete(id!); };
    page.on("close", () => { this.#tabs.delete(id!); invalidate(); });
    page.on("crash", () => { this.#crashedPages.add(page); invalidate(); });
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame()) {
        this.#pageRevisions.set(page, (this.#pageRevisions.get(page) ?? 0) + 1);
        this.#crashedPages.delete(page); invalidate();
      }
    });
    page.on("dialog", dialog => {
      this.#dialogs.set(id!, { type: dialog.type(), message: dialog.message(), accept: text => dialog.accept(text), dismiss: () => dialog.dismiss() });
      this.#dialogWaiters.get(id!)?.(); this.#dialogWaiters.delete(id!);
    });
    return id;
  }

  async #attachExisting(): Promise<BrowserStatus> {
    const browser = await chromium.connectOverCDP("http://127.0.0.1:" + this.attachPort, { timeout: 1200 });
    this.#browser = browser;
    browser.on("disconnected", () => { if (this.#browser === browser) void this.#disconnect(); });
    this.#rebuildTabs();
    return this.status();
  }

  async #ensureConnected(): Promise<Browser> {
    if (this.#browser?.isConnected()) return this.#browser;
    if (this.attachPort !== undefined) {
      this.#starting ??= this.#attachExisting().finally(() => { this.#starting = undefined; });
      await this.#starting;
      if (!this.#browser) throw new ControlError("CDP_UNAVAILABLE", "Existing Chrome attachment failed");
      return this.#browser;
    }
    try {
      this.#starting ??= this.#recoverManaged().then(() => this.status())
        .finally(() => { this.#starting = undefined; });
      await this.#starting;
      if (this.#browser?.isConnected()) return this.#browser;
    } catch { throw managedSessionError(); }
    throw new ControlError("BROWSER_NOT_RUNNING", "Managed Chrome is not running");
  }

  async #page(tabId: string): Promise<Page> {
    await this.#ensureConnected();
    const page = this.#tabs.get(tabId);
    if (!page || page.isClosed()) throw new ControlError("TAB_NOT_FOUND", `Unknown browser tab: ${tabId}`);
    return page;
  }

  async status(): Promise<BrowserStatus> {
    const connected = Boolean(this.#browser?.isConnected());
    const managed = Boolean(this.#child || this.#managed);
    return { running: managed || connected, connected, managed, profileDirectory: this.profileDirectory, tabs: connected ? this.#tabs.size : 0, tabCountKind: "tracked" };
  }

  async stop(terminateManagedBrowser: boolean): Promise<BrowserStatus> {
    const record = this.#managed ?? (terminateManagedBrowser && this.attachPort === undefined
      ? await readManagedEndpoint(this.profileDirectory) : undefined);
    if (terminateManagedBrowser && record) {
      const current = await readManagedEndpoint(this.profileDirectory);
      if (current && JSON.stringify(current) !== JSON.stringify(managedEndpointSchema.parse(record))) throw managedSessionError();
      await verifyManagedEndpoint(this.profileDirectory, record);
      process.kill(record.pid, "SIGTERM");
      for (let attempt = 0; attempt < 30 && processAlive(record.pid); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (processAlive(record.pid)) throw managedSessionError();
      await removeManagedEndpoint(this.profileDirectory, record);
      this.#managed = undefined;
      this.#child = undefined;
    }
    // Closing a connectOverCDP transport preserves the browser process and its tabs.
    await this.#browser?.close().catch(() => undefined);
    await this.#disconnect();
    return this.status();
  }

  async close(): Promise<void> { await this.stop(false); }


  #readTitle(page: Page, revision: number, channel: TitleChannel, deadline: number): Promise<TitleRead> {
    const cache = this.#titleReads[channel];
    let pending = cache.get(page);
    if (!pending) {
      let complete!: (value: TitleRead) => void;
      pending = { revision, promise: new Promise<TitleRead>(resolve => { complete = resolve; }) };
      cache.set(page, pending);
      const current = pending;
      const timer = setTimeout(() => complete({ timedOut: true }), Math.max(0, deadline - performance.now()));
      // One actual request and one completion chain per page and channel.
      // A timed-out result stays cached until that underlying request settles.
      void Promise.resolve().then(async (): Promise<TitleRead> => {
        const observed = channel === "utility" ? { title: await page.title() } :
          await page.evaluate(() => ({ title: document.title, url: location.href }));
        if (!observed || typeof observed.title !== "string" ||
            (channel === "main" && (!("url" in observed) || typeof observed.url !== "string"))) {
          return { error: new Error("Invalid title observation") };
        }
        return observed;
      }).catch(error => ({ error })).then(result => {
        if ("error" in result && result.error instanceof Error && /target crashed|page crashed/i.test(result.error.message) &&
            revision === (this.#pageRevisions.get(page) ?? 0)) this.#crashedPages.add(page);
        clearTimeout(timer); complete(result);
        if (cache.get(page) === current) cache.delete(page);
      });
    }
    // An old unresolved channel cannot supply metadata for a new document, but
    // it must not block a different channel from observing that new document.
    return pending.revision === revision ? pending.promise : Promise.resolve({ changed: true });
  }

  async #readTab(page: Page, id: string, browser: Browser): Promise<TabRead> {
    let metadata: BrowserTab | undefined;
    const revision = this.#pageRevisions.get(page) ?? 0;
    const deadline = performance.now() + TAB_TITLE_TIMEOUT_MS;
    const unavailable = (code: BrowserTabFailureCode): TabRead => ({
      unavailable: { id, ...(metadata && code !== "TAB_CHANGED" && revision === (this.#pageRevisions.get(page) ?? 0) ? { origin: metadata.origin,
        ...(/^https?:/.test(metadata.url) ? { url: metadata.url.split(/[?#]/, 1)[0] } : {}) } : {}), code },
    });
    const state = (): BrowserTabFailureCode | undefined =>
      !browser.isConnected() || this.#browser !== browser ? "BROWSER_DISCONNECTED" :
      page.isClosed() ? "TAB_CLOSED" : this.#crashedPages.has(page) ? "TAB_CRASHED" : undefined;
    try {
      metadata = tab(page, id);
      const initial = state();
      if (initial) return unavailable(initial);
      const documentUrl = page.url();
      // Both read-only worlds share one deadline. A working channel may recover
      // metadata without another navigation, connection or mutation.
      const observations = (["utility", "main"] as const).map(channel =>
        this.#readTitle(page, revision, channel, deadline).then(read => {
          if ("title" in read) {
            if (read.url !== undefined && read.url !== documentUrl) throw { changed: true };
            return read;
          }
          throw read;
        }));
      let read: TitleRead;
      try { read = await Promise.any(observations); }
      catch (error) {
        const failures = error instanceof AggregateError ? error.errors as TitleRead[] : [{ error }];
        read = failures.find(failure => "changed" in failure) ??
          failures.find(failure => "timedOut" in failure) ?? failures[0]!;
      }
      const changed = state();
      if (changed) return unavailable(changed);
      if (revision !== (this.#pageRevisions.get(page) ?? 0)) return unavailable("TAB_CHANGED");
      if ("changed" in read) return unavailable("TAB_CHANGED");
      if ("timedOut" in read) return unavailable("TAB_TITLE_TIMEOUT");
      if ("error" in read) {
        // Raw Playwright errors can contain page URLs and user data. Publish only
        // fixed failure codes; never echo the exception into MCP or audit output.
        if (read.error instanceof Error && /target crashed|page crashed/i.test(read.error.message)) {
          this.#crashedPages.add(page);
          return unavailable("TAB_CRASHED");
        }
        return unavailable("TAB_OBSERVATION_FAILED");
      }
      return { tab: { ...tab(page, id), title: read.title } };
    } catch {
      return unavailable(state() ?? "TAB_OBSERVATION_FAILED");
    }
  }

  async listTabs(): Promise<BrowserTab[]> {
    const browser = await this.#ensureConnected();
    for (const context of browser.contexts()) for (const page of context.pages()) if (!this.#pageIds.has(page)) this.#admitPage(page);
    const entries = [...this.#tabs].map(([id, page]) => ({
      id, page, revision: this.#pageRevisions.get(page) ?? 0,
    }));
    const rows = await Promise.all(entries.map(({ id, page }) => this.#readTab(page, id, browser)));
    const connected = browser.isConnected() && this.#browser === browser;
    const tabs: BrowserTab[] = [];
    const unavailable: UnavailableBrowserTab[] = [];
    for (const [index, row] of rows.entries()) {
      const { id, page, revision } = entries[index]!;
      // An earlier row can change while another tab is still being observed.
      // Recheck local lifecycle state without another CDP request.
      if (revision !== (this.#pageRevisions.get(page) ?? 0)) {
        unavailable.push({ id, code: "TAB_CHANGED" });
      } else if ("unavailable" in row) {
        unavailable.push(row.unavailable);
      } else {
        const code = !connected ? "BROWSER_DISCONNECTED" : page.isClosed() ? "TAB_CLOSED" :
          this.#crashedPages.has(page) ? "TAB_CRASHED" : undefined;
        if (code) unavailable.push({ id, code });
        else tabs.push(row.tab);
      }
    }
    if (unavailable.length || !connected) throw new BrowserTabEnumerationError({
      tabs, unavailable, connected, complete: false, trackedTabs: entries.length, observedAt: new Date().toISOString(),
    });
    return tabs;
  }

  async observeGoalPage(tabId: string, action: GoalBrowserAction) {
    return observeGoalPage(await this.#page(tabId), action);
  }

  async reconcileGoalPage(tabId: string, action: GoalBrowserAction, claim: () => Promise<boolean>, authorize: (network?: boolean) => Promise<void>) {
    return reconcileGoalPage(await this.#page(tabId), action, claim, authorize);
  }

  async getTab(tabId: string): Promise<BrowserTab> {
    const page = await this.#page(tabId), browser = this.#browser;
    if (!browser) throw new ControlError("CDP_UNAVAILABLE", "The browser disconnected before the tab could be observed.");
    const result = await this.#readTab(page, tabId, browser);
    if ("unavailable" in result) throw new ControlError("TAB_UNAVAILABLE",
      "The tab could not be observed. Use a verified independent tab; do not repeat a mutation without checking its result.",
      { tab: result.unavailable });
    return result.tab;
  }

  async snapshot(tabId: string, maxElements: number): Promise<BrowserSnapshot> {
    const page = await this.#page(tabId);
    const snapshotScript = String.raw`(() => {
      const root = document.documentElement;
      if (!root.dataset.krakoDocumentToken) root.dataset.krakoDocumentToken = String(Date.now()) + "-" + String(Math.random());
      const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
      const isFilePicker = (${opensFilePicker.toString()});
      const interactive = 'a[href],button,input,select,textarea,label,[role],[contenteditable="true"],[tabindex]';
      const all = [...document.querySelectorAll(interactive)].filter(el =>
        visible(el) && (el.tagName !== "LABEL" || isFilePicker(el) || el.matches("[role],[tabindex],[contenteditable=true]")));
      return { token: String(root.dataset.krakoDocumentToken || ""), count: all.length, items: all.slice(0, __KRAKO_LIMIT__).map((el, i) => {
        el.setAttribute("data-krako-ref", String(i + 1));
        const h = el; const input = el;
        const role = el.getAttribute("role") || ({ A: "link", BUTTON: "button", INPUT: input.type || "textbox", SELECT: "combobox", TEXTAREA: "textbox" }[el.tagName] ?? el.tagName.toLowerCase());
        const sensitive = /password|otp|one.?time|token|secret/i.test(String(input.type || "") + " " + String(input.name || "") + " " + String(input.autocomplete || ""));
        const name = el.getAttribute("aria-label") || el.getAttribute("title") || (h.innerText || input.placeholder || input.name || "").trim().replace(/\s+/g, " ").slice(0, 160);
        return { selector: '[data-krako-ref="' + String(i + 1) + '"]', role, name: sensitive ? "[REDACTED]" : name, tag: el.tagName.toLowerCase(), filePicker: isFilePicker(el) || undefined, description: sensitive ? "sensitive input" : undefined };
      }) };
    })()`;
    const result = await page.evaluate(snapshotScript.replace("__KRAKO_LIMIT__", String(maxElements))) as { token: string; count: number; items: Array<{ selector: string; role: string; name: string; tag: string; filePicker?: true; description?: string }> };
    const previous = this.#refs.get(tabId); const generation = (previous?.generation ?? 0) + 1;
    const selectors = new Map<string, RefRecipe>();
    const elements: BrowserElement[] = result.items.map((item, index) => { const ref = `e${index + 1}`; selectors.set(ref, { selector: item.selector, role: item.role, name: item.name, filePicker: item.filePicker }); return { ref, ...(item.filePicker ? { filePicker: true as const } : {}), role: item.role, name: item.name, tag: item.tag, ...(item.description ? { description: item.description } : {}) }; });
    this.#refs.set(tabId, { generation, documentToken: result.token, selectors });
    return { tabId, generation, origin: sanitizeOrigin(page.url()), elements, truncated: result.count > result.items.length };
  }

  async #resolve(tabId: string, ref: string, expectedOrigin?: string, guard?: {title:string;name:string}) {
    const page = await this.#page(tabId);
    if (expectedOrigin && sanitizeOrigin(page.url()) !== sanitizeOrigin(expectedOrigin)) throw new ControlError("UNEXPECTED_ORIGIN", `Expected ${sanitizeOrigin(expectedOrigin)}, found ${sanitizeOrigin(page.url())}`);
    const state = this.#refs.get(tabId); if (!state) throw new ControlError("STALE_ELEMENT", "Take a new snapshot before using an element reference");
    const token = await page.evaluate(String.raw`(() => String(document.documentElement.dataset.krakoDocumentToken || ""))()`) as string;
    if (token !== state.documentToken) throw new ControlError("STALE_ELEMENT", "The document changed after this reference was created");
    const recipe = state.selectors.get(ref); if (!recipe) throw new ControlError("ELEMENT_NOT_FOUND", `Unknown element reference: ${ref}`);
    if (guard && (recipe.name !== guard.name || await page.title() !== guard.title)) throw new ControlError("STALE_ELEMENT","The window or named element changed");
    let locator = !recipe.filePicker && recipe.name && recipe.name !== "[REDACTED]" ? page.getByRole(recipe.role as AriaRole, { name: recipe.name, exact: true }) : page.locator(recipe.selector);
    if (!guard && await locator.count() !== 1) locator = page.locator(recipe.selector);
    if (await locator.count() !== 1) throw new ControlError("STALE_ELEMENT", "The referenced element no longer resolves uniquely");
    return { page, locator, recipe };
  }

  async checkSelection(tabId: string, ref: string, expectedValue: string, expectedOrigin?: string, expectedDocumentUrl?: string) {
    const { locator } = await this.#resolve(tabId, ref, expectedOrigin);
    return locator.evaluate((element, expected) => {
      if (expected.url && element.ownerDocument.location.href !== expected.url) return { status: "target_changed", matches: false };
      if (!(element instanceof HTMLSelectElement)) return { status: "not_a_select", matches: false };
      return { status: "observed", matches: element.selectedOptions.length === 1 && element.value === expected.value };
    }, { value: expectedValue, url: expectedDocumentUrl && new URL(expectedDocumentUrl).href });
  }

  async captureDownload(tabId: string, ref: string, origin: string, destination: string, sha256?: string, containsText?:string, guard?: {title:string;name:string}) {
    const page = await this.#page(tabId);
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 12000 }),
      this.act(tabId,ref,"click",undefined,origin,guard),
    ]);
    const source = await download.createReadStream();
    if (!source) throw new Error("Download stream unavailable");
    const temporary = path.join(path.dirname(destination), ".reach-" + randomUUID());
    const fd = await open(temporary,"wx",0o600);
    try {
      const evidence = new FileEvidence(sha256, containsText);
      for await (const chunk of source) {
        evidence.update(chunk);
        await fd.writeFile(chunk);
      }
      if (!evidence.matches()) throw new Error("Download did not match expected contents");
      await fd.sync();
      await link(temporary,destination);
    } finally {
      source.destroy(); await fd.close(); await rm(temporary,{force:true}); await download.delete().catch(()=>{});
    }
  }

  async screenshot(tabId: string) { const page = await this.#page(tabId); return { data: (await page.screenshot({ type: "png" })).toString("base64"), mimeType: "image/png" as const }; }

  async ownerIdentity(tabId: string): Promise<string> {
    // An explicit attach port alone does not attest its profile or process.
    if (this.attachPort !== undefined) throw managedSessionError();
    const page = await this.#page(tabId), browser = this.#browser, record = this.#managed;
    if (!browser?.isConnected() || !record || this.#crashedPages.has(page)) throw managedSessionError();
    const published = await readManagedEndpoint(this.profileDirectory);
    if (!published || JSON.stringify(published) !== JSON.stringify(managedEndpointSchema.parse(record))) throw managedSessionError();
    await verifyManagedEndpoint(this.profileDirectory, record);
    const session = await page.context().newCDPSession(page);
    let targetId: string;
    try {
      const { targetInfo } = await session.send("Target.getTargetInfo");
      if (targetInfo.type !== "page" || !/^[a-z0-9_-]{1,128}$/i.test(targetInfo.targetId)) throw managedSessionError();
      targetId = targetInfo.targetId;
    } catch { throw managedSessionError(); }
    finally { await session.detach().catch(() => undefined); }
    await verifyManagedEndpoint(this.profileDirectory, record);
    if (this.#browser !== browser || this.#managed !== record || !browser.isConnected() ||
      this.#tabs.get(tabId) !== page || page.isClosed() || this.#crashedPages.has(page)) throw managedSessionError();
    // tab-N is process-local and may refer to a different Page after restart.
    // CDP target IDs persist across reconnects to the same live browser. Keep
    // only this digest, never the target's URL, title or other page metadata.
    return digest(JSON.stringify(["reach-owner-target/v1", record.profile, record.profileDevice,
      record.profileInode, record.uid, record.pid, record.startedAt, record.commandSha256,
      record.browserId, targetId]));
  }

  async ownerView(tabId: string, expectedOrigin: string) {
    const page = await this.#page(tabId), url = page.url(), revision = this.#pageRevisions.get(page) ?? 0;
    if (sanitizeOrigin(url) !== expectedOrigin) throw new ControlError("UNEXPECTED_ORIGIN", "The approved tab changed site");
    const size = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const data = await page.screenshot({ type: "png", scale: "css", timeout: 8000 });
    if (page.url() !== url || (this.#pageRevisions.get(page) ?? 0) !== revision) throw new ControlError("STALE_ELEMENT", "The approved tab changed during capture");
    const frameId = randomUUID();
    this.#ownerFrames.set(tabId, { id: frameId, page, url, revision, ...size, created: performance.now() });
    return { data: data.toString("base64"), mimeType: "image/png" as const, ...size, frameId };
  }

  async ownerInput(tabId: string, expectedOrigin: string, input: { frameId: string; action: "click" | "text" | "key" | "scroll"; x?: number; y?: number; text?: string; key?: string; deltaY?: number }) {
    const frame = this.#ownerFrames.get(tabId), page = await this.#page(tabId);
    if (!frame || input.frameId !== frame.id || frame.page !== page || performance.now() - frame.created > 30_000 ||
      page.url() !== frame.url || sanitizeOrigin(page.url()) !== expectedOrigin || (this.#pageRevisions.get(page) ?? 0) !== frame.revision) {
      throw new ControlError("STALE_ELEMENT", "Refresh the owner view before input; previous inputs are never replayed");
    }
    // Consume before dispatch. A lost reply must never duplicate a click or text.
    this.#ownerFrames.delete(tabId);
    if (input.action === "click" && Number.isFinite(input.x) && Number.isFinite(input.y) &&
      input.x! >= 0 && input.x! < frame.width && input.y! >= 0 && input.y! < frame.height) {
      await page.mouse.click(input.x!, input.y!);
    } else if (input.action === "text" && typeof input.text === "string" && input.text.length <= 4096) {
      const editable = await page.evaluate(() => {
        const e = document.activeElement;
        return !!e && (e instanceof HTMLTextAreaElement || e instanceof HTMLInputElement && !["file", "hidden", "button", "submit", "checkbox", "radio"].includes(e.type) || e instanceof HTMLElement && e.isContentEditable);
      });
      if (!editable || this.#tabs.get(tabId) !== page || page.isClosed() || page.url() !== frame.url ||
          (this.#pageRevisions.get(page) ?? 0) !== frame.revision || performance.now() - frame.created > 30_000) {
        throw new ControlError("STALE_ELEMENT", "The selected field changed; refresh the owner view before input");
      }
      await page.keyboard.insertText(input.text);
    } else if (input.action === "key" && ["Enter", "Tab", "Backspace", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(input.key ?? "")) {
      await page.keyboard.press(input.key!);
    } else if (input.action === "scroll" && Number.isFinite(input.deltaY) && Math.abs(input.deltaY!) <= 1000) {
      await page.mouse.wheel(0, input.deltaY!);
    } else throw new Error("Unsupported owner input");
    if (sanitizeOrigin(page.url()) !== expectedOrigin) throw new ControlError("UNEXPECTED_ORIGIN", "The approved tab changed site; do not replay input");
  }

  async navigate(tabId: string, url: string, expectedOrigin?: string): Promise<BrowserTab> {
    const page = await this.#page(tabId); if (expectedOrigin && sanitizeOrigin(url) !== sanitizeOrigin(expectedOrigin)) throw new ControlError("UNEXPECTED_ORIGIN", "Navigation target does not match expected origin");
    try { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }); } catch (error) { timeoutError(error, true); }
    return this.getTab(tabId);
  }

  async act(tabId: string, ref: string, action: "click" | "fill" | "press" | "select" | "get_text" | "get_attribute", value?: string, expectedOrigin?: string, guard?: {title:string;name:string}): Promise<Record<string, unknown>> {
    const { locator, recipe } = await this.#resolve(tabId, ref, expectedOrigin, guard);
    const mutation = !action.startsWith("get_");
    const [visible, picker] = await Promise.all([
      locator.isVisible(), mutation && (recipe.filePicker || locator.evaluate(opensFilePicker)),
    ]);
    if (picker) throw new ControlError("EXTERNAL_UPLOAD_HANDOFF", "Use the authorized host's external upload flow.");
    if (!visible) throw new ControlError("ELEMENT_NOT_VISIBLE", "Referenced element is not visible");
    if (mutation && !(await locator.isEnabled())) throw new ControlError("ELEMENT_DISABLED", "Referenced element is disabled");
    try {
      if (action === "click") {
        let dialogOpened!: () => void;
        const opened = new Promise<void>(resolve => { dialogOpened = resolve; });
        this.#dialogWaiters.set(tabId, dialogOpened);
        const clicking = locator.click({ timeout: 10_000 });
        const outcome = await Promise.race([clicking.then(() => "clicked" as const), opened.then(() => "dialog" as const)]);
        this.#dialogWaiters.delete(tabId);
        if (outcome === "dialog") { void clicking.catch(() => undefined); return { ok: true, dialogPending: true }; }
      }
      else if (action === "fill") await locator.fill(value ?? "", { timeout: 10_000 });
      else if (action === "press") await locator.press(value ?? "Enter", { timeout: 10_000 });
      else if (action === "select") await locator.selectOption(value ?? "", { timeout: 10_000 });
      else if (action === "get_text") return { text: (await locator.innerText()).slice(0, 100_000) };
      else return { value: redactValue(value, await locator.getAttribute(value ?? "")) };
    } catch (error) { timeoutError(error); }
    return { ok: true };
  }

  async waitFor(tabId: string, options: { ref?: string; text?: string; state?: "visible" | "hidden"; timeoutMs: number }): Promise<Record<string, unknown>> {
    const page = await this.#page(tabId);
    try {
      if (options.ref) { const { locator } = await this.#resolve(tabId, options.ref); await locator.waitFor({ state: options.state ?? "visible", timeout: options.timeoutMs }); }
      else if (options.text) await page.getByText(options.text, { exact: false }).first().waitFor({ state: options.state ?? "visible", timeout: options.timeoutMs });
      else await page.waitForLoadState("domcontentloaded", { timeout: options.timeoutMs });
    } catch (error) { timeoutError(error); }
    return { ok: true };
  }

  async history(tabId: string, action: "back" | "forward" | "reload"): Promise<BrowserTab> {
    const page = await this.#page(tabId);
    // A committed navigation may still be parsing. Use its existing navigation
    // budget for document readiness before starting the bounded title read.
    try { if (action === "back") await page.goBack({ timeout: 15_000, waitUntil: "domcontentloaded" }); else if (action === "forward") await page.goForward({ timeout: 15_000, waitUntil: "domcontentloaded" }); else await page.reload({ timeout: 15_000, waitUntil: "domcontentloaded" }); } catch (error) { timeoutError(error, true); }
    return this.getTab(tabId);
  }

  async dialog(tabId: string, action: "accept" | "dismiss", promptText?: string): Promise<Record<string, unknown>> {
    await this.#page(tabId); const dialog = this.#dialogs.get(tabId); if (!dialog) throw new ControlError("ELEMENT_NOT_FOUND", "No pending dialog for this tab");
    this.#dialogs.delete(tabId); if (action === "accept") await dialog.accept(promptText); else await dialog.dismiss();
    return { ok: true, type: dialog.type, message: dialog.message.slice(0, 240) };
  }
}
