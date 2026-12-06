import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, type ServerResponse } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { ControlError } from "../src/control-errors.js";
import { startHttpServer, type RunningHttpServer } from "../src/http-server.js";
import { createServices } from "../src/mcp-server.js";
import type { BrowserPort, BrowserTab } from "../src/ports/browser-port.js";

const ownerKey = "fixture-owner-key-independent";
const agentToken = "fixture-agent-token-separate";
const site = "https://takeover.example";
const accountMarker = "Account fixture-owner";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

/** Browser boundary doubles only. Real Chrome + owner UI acceptance is separate. */
function testBrowser(profileDirectory: string) {
  const state = { marker: accountMarker, matches: 1, truncated: false, title: "Fixture account", views: 0,
    inputs: 0, agentShots: 0, currentFrame: "", failure: "", identity: "a".repeat(64), identityReads: 0, managed: true,
    tabFailure: "TAB_OBSERVATION_FAILED", failureOrigin: site, pendingTabFailures: 0, afterInputTabFailures: 0 };
  const tab = (id = "tab-1"): BrowserTab => ({ id, title: state.title, url: site + "/account", origin: site });
  const status = async () => ({ running: true, connected: true, managed: state.managed, profileDirectory, tabs: 1 });
  const browser: BrowserPort = {
    start: status, status, stop: status, close: async () => {},
    listTabs: async () => [tab()], getTab: async id => {
      if (id !== "tab-1") throw Error("Unknown fixture tab");
      if (state.pendingTabFailures > 0) {
        state.pendingTabFailures--;
        throw new ControlError("TAB_UNAVAILABLE", "Fixture tab metadata unavailable", { tab: { id, origin: state.failureOrigin, code: state.tabFailure } });
      }
      return tab(id);
    },
    snapshot: async id => ({ tabId: id, generation: 1, origin: site, truncated: state.truncated,
      elements: Array.from({ length: state.matches }, (_, index) => ({ ref: "account-" + index, role: "button", name: state.marker, tag: "button" })) }),
    checkSelection: async () => ({}),
    screenshot: async () => { state.agentShots++; return { data: "agent-frame", mimeType: "image/png" }; },
    navigate: async id => tab(id), act: async () => ({}), waitFor: async () => ({}), history: async id => tab(id), dialog: async () => ({}),
    ownerIdentity: async id => { if (id !== "tab-1") throw Error("Unknown fixture tab"); state.identityReads++; return state.identity; },
    ownerView: async (id, origin) => {
      if (id !== "tab-1" || origin !== site) throw Error("Wrong owner scope");
      state.views++; state.currentFrame = randomUUID();
      return { data: "fixture-private-frame", mimeType: "image/png", width: 800, height: 600, frameId: state.currentFrame };
    },
    ownerInput: async (id, origin, input) => {
      if (id !== "tab-1" || origin !== site || input.frameId !== state.currentFrame || !state.currentFrame) throw Error("Stale frame; do not replay");
      state.currentFrame = "";
      state.inputs++;
      if (state.failure) throw Error(state.failure);
      state.pendingTabFailures = state.afterInputTabFailures;
    },
  };
  return { browser, state };
}

type OwnerSession = { cookie: string; csrf: string };
type Fixture = Awaited<ReturnType<typeof fixture>>;
const fixtures: Array<{ root: string; current: () => RunningHttpServer | undefined }> = [];

async function fixture(sessionType: "managed" | "existing" = "managed") {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-owner-http-"));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    KRAKO_REACH_PROFILE: "desktop", MCP_HOST: "127.0.0.1", MCP_PORT: String(port), MCP_PUBLIC_URL: base,
    MCP_AUTH_TOKEN: agentToken, MCP_OAUTH_ENABLED: "true", MCP_OAUTH_APPROVAL_KEY: ownerKey,
    MCP_OAUTH_STATE_FILE: path.join(root, "oauth.json"), MCP_DEFAULT_CWD: root,
    KRAKO_REACH_STATE_DIR: path.join(root, "state"), KRAKO_REACH_NODE_NAME: "isolated-owner-test",
    KRAKO_REACH_CONSOLE_ENABLED: "true", KRAKO_REACH_BROWSER_TAKEOVER_ENABLED: "true",
  }, root);
  const fake = testBrowser(path.join(root, "profile"));
  let services = createServices(config);
  services.browser = fake.browser;
  services.existingChrome = sessionType === "existing" ? fake.browser : undefined;
  services.computer!.status = async () => ({ platform: "darwin", screenRecording: "granted", accessibility: "granted" });
  services.computer!.screenshot = async () => { fake.state.agentShots++; return { data: "forbidden-agent-frame", mimeType: "image/png" }; };
  let running: RunningHttpServer | undefined = await startHttpServer(config, services);
  fixtures.push({ root, current: () => running });
  // Immutable control_begin-format fixture: no effect marker or scheduled work.
  const jobId = randomUUID();
  const directory = path.join(config.reachStateDirectory, "control-jobs", jobId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(path.join(directory, "plan.json"), JSON.stringify({ startInBackground: false, allowFocus: false,
    onCodeDefect: "return_to_chat", captureDownload: false,
    target: { session: sessionType, bundle: "com.google.Chrome", title: "Fixture account", origin: site, accountControl: accountMarker },
    button: "Continue fixture", verify: { kind: "control", name: "Fixture complete" },
  }), { mode: 0o600, flag: "wx" });
  return {
    root, base, config, jobId, fake,
    get services() { return services; }, get running() { if (!running) throw Error("Fixture is stopped"); return running; },
    async stop() { await running?.close(); running = undefined; },
    async restart() {
      await running?.close(); running = undefined;
      services = createServices(config); services.browser = fake.browser; services.existingChrome = sessionType === "existing" ? fake.browser : undefined;
      running = await startHttpServer(config, services);
    },
  };
}

afterEach(async () => {
  for (const item of fixtures.splice(0)) {
    await item.current()?.close();
    await rm(item.root, { recursive: true, force: true });
  }
});

async function ownerRequest(f: Fixture, endpoint: string, session?: OwnerSession, body?: unknown,
  headers: Record<string, string> = {}) {
  return fetch(f.base + "/owner/browser/" + endpoint, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...(body === undefined ? {} : { Origin: f.base }),
      ...(session ? { Cookie: session.cookie, "X-Reach-Owner-CSRF": session.csrf } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function login(f: Fixture): Promise<OwnerSession> {
  const response = await ownerRequest(f, "session", undefined, { key: ownerKey });
  expect(response.status).toBe(201);
  const setCookie = response.headers.get("set-cookie")!;
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Strict");
  expect(setCookie).toContain("Path=/owner/browser");
  const body = await response.json() as { csrf: string };
  return { cookie: setCookie.split(";")[0]!, csrf: body.csrf };
}

async function begin(f: Fixture, session: OwnerSession) {
  const response = await ownerRequest(f, "begin", session, { jobId: f.jobId, tabId: "tab-1", session: "managed" });
  expect(response.status).toBe(201);
  return await response.json() as { id: string; expiresAt: number };
}

describe("independent browser owner HTTP boundaries", () => {
  it("permits the first owner handoff after an authenticated incomplete MCP body is aborted before dispatch", async () => {
    const f = await fixture(), session = await login(f);
    const received = new Promise<ServerResponse>(resolve => f.running.httpServer.once("request", (_request, response) => resolve(response)));
    const partial = '{"jsonrpc":"2.0","id":71,"method":"tools/call","params":';
    const client = httpRequest(new URL(f.config.endpoint, f.base), { method: "POST", headers: {
      Authorization: "Bearer " + agentToken, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", "Content-Length": Buffer.byteLength(partial) + 1000,
    } });
    client.on("error", () => {});
    client.on("response", response => response.resume());
    try {
      // Do not end the body: authentication passes, then Express waits for JSON.
      client.write(partial);
      const response = await received;
      const closed = new Promise<void>(resolve => response.once("close", resolve));
      expect(f.running.takeover!.status().activeRequests).toBeGreaterThanOrEqual(1);
      client.destroy();
      await closed;
      expect(f.running.takeover!.status()).toMatchObject({ activeRequests: 0, uncertainRequests: 0 });
      expect(f.fake.state.views).toBe(0);
      await begin(f, session);
      expect(f.running.takeover!.status().state).toBe("owner_control");
    } finally { client.destroy(); }
  });

  it("retains uncertainty after a real SDK browser_snapshot request disconnects and its callback later settles", async () => {
    const f = await fixture(), session = await login(f);
    let release!: () => void, calls = 0;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const originalSnapshot = f.fake.browser.snapshot.bind(f.fake.browser);
    let callback: ReturnType<typeof originalSnapshot> | undefined;
    f.fake.browser.snapshot = (...args) => {
      calls++;
      callback = pending.then(() => originalSnapshot(...args));
      return callback;
    };
    const received = new Promise<ServerResponse>(resolve => f.running.httpServer.once("request", (_request, response) => resolve(response)));
    const body = JSON.stringify({ jsonrpc: "2.0", id: 72, method: "tools/call",
      params: { name: "browser_snapshot", arguments: { tabId: "tab-1", maxElements: 10 } } });
    const client = httpRequest(new URL(f.config.endpoint, f.base), { method: "POST", headers: {
      Authorization: "Bearer " + agentToken, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", "Content-Length": Buffer.byteLength(body),
      "MCP-Protocol-Version": "2025-11-25",
    } });
    client.on("error", () => {});
    client.on("response", response => response.resume());
    try {
      client.end(body);
      const response = await received;
      const closed = new Promise<void>(resolve => response.once("close", resolve));
      await expect.poll(() => calls, { timeout: 3000 }).toBe(1);
      expect(f.running.takeover!.status().activeRequests).toBeGreaterThanOrEqual(1);
      client.destroy();
      await closed;
      expect(f.running.takeover!.status()).toMatchObject({ activeRequests: 0, uncertainRequests: 1 });
      const target = { jobId: f.jobId, tabId: "tab-1", session: "managed" };
      expect((await ownerRequest(f, "begin", session, target)).status).toBe(409);
      release();
      await callback;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(calls).toBe(1);
      expect(f.running.takeover!.status()).toMatchObject({ activeRequests: 0, uncertainRequests: 1 });
      expect((await ownerRequest(f, "begin", session, target)).status).toBe(409);
      expect(f.fake.state.views).toBe(0);
    } finally {
      release(); client.destroy();
      await callback;
      f.fake.browser.snapshot = originalSnapshot;
    }
  });

  it("does not promote ordinary MCP authentication into a private owner session", async () => {
    const f = await fixture();
    const response = await ownerRequest(f, "session", undefined, { key: agentToken }, { Authorization: "Bearer " + agentToken });
    expect(response.status).toBe(401);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(await response.text()).not.toContain(ownerKey);
    expect((await ownerRequest(f, "state", undefined, undefined, { Authorization: "Bearer " + agentToken })).status).toBe(401);
    await login(f);
  });

  it("requires exact origin and the session-bound CSRF proof", async () => {
    const f = await fixture(), session = await login(f);
    const target = { jobId: f.jobId, tabId: "tab-1", session: "managed" };
    expect((await ownerRequest(f, "begin", session, target, { Origin: "https://unrelated.example" })).status).toBe(403);
    expect((await ownerRequest(f, "begin", session, target, { "X-Reach-Owner-CSRF": "wrong" })).status).toBe(403);
    expect((await ownerRequest(f, "state", session, undefined, { "X-Reach-Owner-CSRF": "wrong" })).status).toBe(403);
    expect((await ownerRequest(f, "session", undefined, { key: ownerKey }, { Origin: "https://unrelated.example" })).status).toBe(403);
    expect(f.fake.state.views).toBe(0);
    expect(f.running.takeover!.status().state).toBe("agent_control");
  });

  it("refuses existing Chrome owner takeover even when a configured path and adapter claim managed identity", async () => {
    const f = await fixture("existing"), session = await login(f);
    const response = await ownerRequest(f, "begin", session, { jobId: f.jobId, tabId: "tab-1", session: "existing" });
    expect(response.status).toBe(409);
    expect(f.fake.state.identityReads).toBe(0);
    expect(f.fake.state.views).toBe(0);
    expect(f.fake.state.inputs).toBe(0);
    expect(f.running.takeover!.status().state).toBe("agent_control");
    expect((await fetch(f.base + "/api/reach/node", { headers: { Authorization: "Bearer " + agentToken } })).status).toBe(200);
  });

  it.each(["missing attestation", "invalid attestation", "unmanaged status"])("requires managed identity evidence before private entry: %s", async failure => {
    const f = await fixture(), session = await login(f);
    if (failure === "missing attestation") delete f.fake.browser.ownerIdentity;
    if (failure === "invalid attestation") f.fake.state.identity = "unverified-profile-path";
    if (failure === "unmanaged status") f.fake.state.managed = false;
    expect((await ownerRequest(f, "begin", session, { jobId: f.jobId, tabId: "tab-1", session: "managed" })).status).toBe(409);
    expect(f.running.takeover!.status().state).toBe("agent_control");
    expect(f.fake.state.views).toBe(0);
    expect(f.fake.state.inputs).toBe(0);
  });

  it.each(["owner frame", "restart reconciliation"])("rejects a changed browser or CDP target identity during %s even when tab ID, site and account match", async phase => {
    const f = await fixture(), session = await login(f), handoff = await begin(f, session);
    const original = f.running.takeover!.currentScope();
    f.fake.state.identity = "b".repeat(64);
    f.fake.state.pendingTabFailures = 2;
    if (phase === "restart reconciliation") {
      await f.restart();
      const fresh = await login(f);
      expect((await ownerRequest(f, "reconcile", fresh, { id: handoff.id })).status).toBe(409);
    } else {
      expect((await ownerRequest(f, "frame", session)).status).toBe(409);
    }
    expect(f.running.takeover!.status().state).toBe("blocked");
    expect(f.running.takeover!.currentScope()).toEqual(original);
    expect(f.fake.state.views).toBe(0);
    expect(f.fake.state.inputs).toBe(0);
    expect(f.fake.state.pendingTabFailures).toBe(2);
    expect((await fetch(f.base + "/api/reach/node", { headers: { Authorization: "Bearer " + agentToken } })).status).toBe(423);
  });

  it("transfers only the owner transport binding on explicit reattach without extending the private lease", async () => {
    const f = await fixture(), first = await login(f), handoff = await begin(f, first), second = await login(f);
    expect((await ownerRequest(f, "frame", second)).status).toBe(409);
    expect((await ownerRequest(f, "finish", second, {})).status).toBe(409);
    const attached = await ownerRequest(f, "reattach", second, { id: handoff.id });
    expect(attached.status).toBe(200);
    expect(await attached.json()).toMatchObject({ id: handoff.id, expiresAt: handoff.expiresAt });
    expect((await ownerRequest(f, "frame", first)).status).toBe(409);
    expect((await ownerRequest(f, "frame", second)).status).toBe(200);
    expect(f.fake.state.inputs).toBe(0);
  });

  it("blocks all ordinary agent HTTP paths while owner control is active", async () => {
    const f = await fixture(), session = await login(f);
    await begin(f, session);
    for (const pathname of ["/api/reach/node", "/api/reach/jobs", "/console/"]) {
      const response = await fetch(f.base + pathname, { headers: { Authorization: "Bearer " + agentToken } });
      expect(response.status).toBe(423);
      expect(await response.text()).not.toContain("fixture-private-frame");
    }
    for (const name of ["computer_live_frame", "browser_snapshot", "background_app_state", "exec_command"]) {
      const response = await fetch(f.base + "/mcp", { method: "POST", headers: { Authorization: "Bearer " + agentToken, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) });
      expect(response.status).toBe(423);
    }
    expect(f.fake.state.agentShots).toBe(0);
    expect((await ownerRequest(f, "state", session)).status).toBe(200);
  });

  it.each(["wrong account", "ambiguous marker", "truncated snapshot", "wrong title"])("holds agent work on %s at return-control verification", async failure => {
    const f = await fixture(), session = await login(f), handoff = await begin(f, session);
    if (failure === "wrong account") f.fake.state.marker = "Account someone-else";
    if (failure === "ambiguous marker") f.fake.state.matches = 2;
    if (failure === "truncated snapshot") f.fake.state.truncated = true;
    if (failure === "wrong title") f.fake.state.title = "Unexpected page";
    expect((await ownerRequest(f, "finish", session, {})).status).toBe(409);
    expect(f.running.takeover!.status().state).toBe("blocked");
    expect((await fetch(f.base + "/api/reach/node", { headers: { Authorization: "Bearer " + agentToken } })).status).toBe(423);
    f.fake.state.marker = accountMarker; f.fake.state.matches = 1; f.fake.state.truncated = false; f.fake.state.title = "Fixture account";
    const recovery = await ownerRequest(f, "reconcile", session, { id: handoff.id });
    expect(recovery.status).toBe(200);
    expect(await recovery.json()).toMatchObject({ state: "agent_control", jobId: f.jobId, replayedEffects: 0 });
    expect(f.fake.state.inputs).toBe(0);
  });

  it("refuses private entry around an actual active child without stopping it or blocking independent work", async () => {
    const f = await fixture(), session = await login(f);
    const processId = f.services.processManager.start({ executable: "/bin/cat", args: [], commandForDisplay: "isolated takeover idle fixture", cwd: f.root });
    try {
      expect((await ownerRequest(f, "begin", session, { jobId: f.jobId, tabId: "tab-1", session: "managed" })).status).toBe(409);
      expect(f.running.takeover!.status().state).toBe("agent_control");
      expect(f.services.processManager.list().find(process => process.sessionId === processId)?.running).toBe(true);
      expect((await fetch(f.base + "/api/reach/node", { headers: { Authorization: "Bearer " + agentToken } })).status).toBe(200);
      expect(f.fake.state.views).toBe(0);
    } finally {
      await f.services.processManager.write(processId, "", true);
      await f.services.processManager.waitForExit(processId, 2000);
    }
    await begin(f, session);
  });

  it("keeps private state after node restart and requires fresh owner proof and trusted reconciliation", async () => {
    const f = await fixture(), oldSession = await login(f), handoff = await begin(f, oldSession);
    await f.restart();
    expect((await fetch(f.base + "/api/reach/node", { headers: { Authorization: "Bearer " + agentToken } })).status).toBe(423);
    expect((await ownerRequest(f, "frame", oldSession)).status).toBe(401);
    const currentSession = await login(f);
    expect((await ownerRequest(f, "reattach", currentSession, { id: handoff.id })).status).toBe(409);
    const response = await ownerRequest(f, "reconcile", currentSession, { id: handoff.id });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ state: "agent_control", jobId: f.jobId, replayedEffects: 0 });
    expect(f.fake.state.inputs).toBe(0);
    expect((await fetch(f.base + "/api/reach/node", { headers: { Authorization: "Bearer " + agentToken } })).status).toBe(200);
  });

  it("never returns backend errors containing private input or saves that input in takeover state", async () => {
    const f = await fixture(), session = await login(f);
    await begin(f, session);
    const frameResponse = await ownerRequest(f, "frame", session);
    const frame = await frameResponse.json() as { frameId: string };
    const entered = "synthetic-private-value-not-a-real-secret";
    f.fake.state.failure = "locator.fill(" + entered + ") rejected";
    const response = await ownerRequest(f, "input", session, { frameId: frame.frameId, action: "text", text: entered });
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain(entered);
    expect(await readFile(path.join(f.config.reachStateDirectory, "browser-takeover", "checkpoint.json"), "utf8")).not.toContain(entered);
  });

  it("does not duplicate an input when the client retries a consumed frame", async () => {
    const f = await fixture(), session = await login(f);
    await begin(f, session);
    const frameResponse = await ownerRequest(f, "frame", session);
    const frame = await frameResponse.json() as { frameId: string };
    const input = { frameId: frame.frameId, action: "click", x: 10, y: 10 };
    expect((await ownerRequest(f, "input", session, input)).status).toBe(200);
    expect((await ownerRequest(f, "input", session, input)).status).toBe(409);
    expect(f.fake.state.inputs).toBe(1);
    expect(f.running.takeover!.status().state).toBe("blocked");
  });

  it.each(["TAB_CHANGED", "TAB_OBSERVATION_FAILED"])("settles transient %s metadata after navigation without repeating owner input", async code => {
    const f = await fixture(), session = await login(f);
    await begin(f, session);
    const frame = await (await ownerRequest(f, "frame", session)).json() as { frameId: string };
    f.fake.state.tabFailure = code;
    f.fake.state.afterInputTabFailures = 2;
    expect((await ownerRequest(f, "input", session, { frameId: frame.frameId, action: "click", x: 10, y: 10 })).status).toBe(200);
    expect(f.fake.state.inputs).toBe(1);
    expect(f.fake.state.pendingTabFailures).toBe(0);
    expect(f.running.takeover!.status().state).toBe("owner_control");
    expect((await ownerRequest(f, "finish", session, {})).status).toBe(200);
    expect(f.fake.state.inputs).toBe(1);
  });

  it("keeps private control held after a bounded number of failed metadata reads and never repeats the input", async () => {
    const f = await fixture(), session = await login(f);
    await begin(f, session);
    const frame = await (await ownerRequest(f, "frame", session)).json() as { frameId: string };
    f.fake.state.afterInputTabFailures = 100;
    expect((await ownerRequest(f, "input", session, { frameId: frame.frameId, action: "click", x: 10, y: 10 })).status).toBe(409);
    expect(f.fake.state.inputs).toBe(1);
    expect(f.fake.state.pendingTabFailures).toBeGreaterThanOrEqual(97);
    expect(f.running.takeover!.status().state).toBe("blocked");
    expect((await fetch(f.base + "/api/reach/node", { headers: { Authorization: "Bearer " + agentToken } })).status).toBe(423);
  });

  it("does not retry a transient metadata error that already reports a different origin", async () => {
    const f = await fixture(), session = await login(f);
    await begin(f, session);
    const frame = await (await ownerRequest(f, "frame", session)).json() as { frameId: string };
    f.fake.state.tabFailure = "TAB_CHANGED";
    f.fake.state.failureOrigin = "https://different.example";
    f.fake.state.afterInputTabFailures = 2;
    expect((await ownerRequest(f, "input", session, { frameId: frame.frameId, action: "click", x: 10, y: 10 })).status).toBe(409);
    expect(f.fake.state.inputs).toBe(1);
    expect(f.fake.state.pendingTabFailures).toBe(1);
    expect(f.running.takeover!.status().state).toBe("blocked");
  });

  it.each(["active", "blocked", "corrupt"])("cannot disable the owner feature to bypass a %s private checkpoint on restart", async phase => {
    const f = await fixture(), session = await login(f);
    await begin(f, session);
    if (phase === "blocked") expect((await ownerRequest(f, "revoke", session, {})).status).toBe(200);
    await f.stop();
    if (phase === "corrupt") await writeFile(path.join(f.config.reachStateDirectory, "browser-takeover", "checkpoint.json"), "{incomplete\n");
    f.config.browserTakeoverEnabled = false;
    await expect(f.restart()).rejects.toThrow();
    // Refusal happens before a listener is published; no agent can reach a
    // temporarily open server while the private checkpoint is being checked.
    await expect(fetch(f.base + "/health", { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
  });

  it.each(["absent", "completed", "cancelled_before_owner"])("permits ordinary startup with takeover disabled and %s state", async phase => {
    const f = await fixture();
    if (phase !== "absent") {
      const session = await login(f);
      if (phase === "completed") {
        await begin(f, session);
        expect((await ownerRequest(f, "finish", session, {})).status).toBe(200);
      } else {
        const id = f.services.processManager.start({ executable: "/bin/cat", args: [], commandForDisplay: "isolated cancelled takeover fixture", cwd: f.root });
        try {
          expect((await ownerRequest(f, "begin", session, { jobId: f.jobId, tabId: "tab-1", session: "managed" })).status).toBe(409);
          const record = JSON.parse(await readFile(path.join(f.config.reachStateDirectory, "browser-takeover", "checkpoint.json"), "utf8"));
          expect(record.phase).toBe("cancelled_before_owner");
        } finally {
          await f.services.processManager.write(id, "", true);
          await f.services.processManager.waitForExit(id, 2000);
        }
      }
    }
    await f.stop();
    f.config.browserTakeoverEnabled = false;
    await f.restart();
    expect((await fetch(f.base + "/api/reach/node", { headers: { Authorization: "Bearer " + agentToken } })).status).toBe(200);
    expect(f.running.takeover).toBeUndefined();
  });
});
