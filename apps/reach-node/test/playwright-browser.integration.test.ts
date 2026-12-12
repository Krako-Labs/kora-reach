import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { chromium, type Browser, type Page, type CDPSession } from "playwright-core";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { createServices } from "../src/mcp-server.js";
import { startHttpServer } from "../src/http-server.js";
import { PlaywrightBrowserAdapter } from "../src/adapters/playwright-browser.js";
import { ControlError } from "../src/control-errors.js";

type DiagnosticObservation<T> = { status: "observed"; value: T } | { status: "timeout" | "failed"; errorName?: string };
async function diagnosticRead<T>(operation: () => Promise<T>, timeoutMs = 800): Promise<DiagnosticObservation<T>> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      Promise.resolve().then(operation).then(value => ({ status: "observed", value }) as DiagnosticObservation<T>,
        error => ({ status: "failed", errorName: error instanceof Error ? error.name : "Error" }) as DiagnosticObservation<T>),
      new Promise<DiagnosticObservation<T>>(resolve => { timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer!); }
}

// Evidence for hosted macOS browser failures. Observe only this disposable
// connection; do not retry input, bring a window forward, or change click options.
async function popupDiagnostics(owned: Browser | undefined, origin: string,
  fixtureRequests: () => Array<{ atMs: number; path: string }>,
  artifacts: { directory?: string; write?: typeof writeFile } = {}) {
  const started = performance.now(), events: Array<Record<string, unknown>> = [];
  const removers: Array<() => void> = [], sessions: CDPSession[] = [];
  let eventBytes = 0, droppedEvents = 0, popupCalls = 0;
  let lifecycle: "active" | "finishing" | "closed" = "active", setupPending = false;
  let listenerCleanupFailures = 0, lateDetachPending = 0;
  let detached: Array<DiagnosticObservation<void>> = [];
  const lateDetached: Array<DiagnosticObservation<void>> = [];
  const cleanupStatus = () => ({
    lifecycle, setupPending, listenerCleanupFailures, admittedSessions: sessions.length,
    detached: [...detached], lateDetachPending, lateDetached: [...lateDetached],
    complete: lifecycle === "closed" && !setupPending && !lateDetachPending && listenerCleanupFailures === 0
      && detached.length === sessions.length && [...detached, ...lateDetached].every(result => result.status === "observed"),
  });
  const admitSession = (session: CDPSession) => {
    if (lifecycle === "active") { sessions.push(session); return true; }
    lateDetachPending++;
    void diagnosticRead(() => session.detach(), 500).then(result => {
      lateDetached.push(result); lateDetachPending--;
      console.info(JSON.stringify({ event: "owned_browser_late_diagnostic_cleanup", status: result.status,
        cleanupComplete: cleanupStatus().complete }));
    });
    return false;
  };
  let browserCdp: CDPSession | undefined, pageCdp: CDPSession | undefined, targetId: string | undefined;
  const page = owned?.contexts().flatMap(context => context.pages()).find(candidate => candidate.url() === origin + "/");
  const ownUrl = (url: string) => { try { return new URL(url).origin === origin; } catch { return false; } };
  const safeUrl = (url: string) => ownUrl(url) ? new URL(url).pathname : url === "about:blank" ? url : "[outside-fixture]";
  const record = (event: string, value: unknown = {}) => {
    const entry = { atMs: Math.round((performance.now() - started) * 10) / 10, event, value };
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    if (events.length >= 160 || eventBytes + bytes > 48 * 1024) { droppedEvents++; return; }
    events.push(entry); eventBytes += bytes;
  };
  const watched = new WeakSet<Page>();
  const watchPage = (target: Page) => {
    if (lifecycle !== "active" || watched.has(target)) return;
    watched.add(target);
    const popup = (child: Page) => { record("playwright.popup", { url: safeUrl(child.url()) }); watchPage(child); };
    const close = () => record("playwright.page_closed", { url: safeUrl(target.url()) });
    const crash = () => record("playwright.page_crashed", { url: safeUrl(target.url()) });
    const dialog = (value: import("playwright-core").Dialog) => record("playwright.dialog", { type: value.type(), url: safeUrl(target.url()) });
    target.on("popup", popup); target.on("close", close); target.on("crash", crash); target.on("dialog", dialog);
    removers.push(() => target.off("popup", popup), () => target.off("close", close),
      () => target.off("crash", crash), () => target.off("dialog", dialog));
  };
  if (owned) {
    record("runtime", { chrome: owned.version(), playwright: createRequire(import.meta.url)("playwright-core/package.json").version,
      node: process.version, platform: process.platform, arch: process.arch, osRelease: os.release(), fixtureOnly: true });
    const disconnected = () => record("playwright.disconnected");
    owned.on("disconnected", disconnected); removers.push(() => owned.off("disconnected", disconnected));
    for (const context of owned.contexts()) {
      const created = (target: Page) => { record("playwright.context_page", { url: safeUrl(target.url()) }); watchPage(target); };
      context.on("page", created); removers.push(() => context.off("page", created));
      for (const target of context.pages()) watchPage(target);
    }
    setupPending = true;
    const setup = (async () => {
      const browserSession = await owned.newBrowserCDPSession();
      if (!admitSession(browserSession)) return { stopped: true };
      browserCdp = browserSession;
      if (!page) return { pageFound: false };
      const pageSession = await page.context().newCDPSession(page);
      if (!admitSession(pageSession)) return { stopped: true };
      pageCdp = pageSession;
      const target = await pageCdp.send("Target.getTargetInfo");
      if (lifecycle !== "active") return { stopped: true };
      targetId = target.targetInfo.targetId;
      const windowOpen = (event: { url: string; userGesture: boolean }) => record("cdp.Page.windowOpen", { url: safeUrl(event.url), userGesture: event.userGesture });
      const dialogOpen = (event: { type: string; url: string; hasBrowserHandler?: boolean }) => record("cdp.Page.javascriptDialogOpening", { type: event.type, url: safeUrl(event.url), hasBrowserHandler: event.hasBrowserHandler });
      const dialogClose = (event: { result: boolean }) => record("cdp.Page.javascriptDialogClosed", { result: event.result });
      const loadingStart = () => record("cdp.Page.frameStartedLoading"), loadingStop = () => record("cdp.Page.frameStoppedLoading");
      const navigated = (event: { frame: { url: string; loaderId: string; parentId?: string }; type?: string }) => {
        if (!event.frame.parentId) record("cdp.Page.frameNavigated", {
          type: event.type ?? "unreported", loaderId: event.frame.loaderId, url: safeUrl(event.frame.url),
        });
      };
      const crashed = () => record("cdp.Inspector.targetCrashed"), detached = () => record("cdp.Inspector.detached");
      pageCdp.on("Page.windowOpen", windowOpen); pageCdp.on("Page.javascriptDialogOpening", dialogOpen);
      pageCdp.on("Page.javascriptDialogClosed", dialogClose); pageCdp.on("Page.frameStartedLoading", loadingStart);
      pageCdp.on("Page.frameStoppedLoading", loadingStop); pageCdp.on("Page.frameNavigated", navigated);
      pageCdp.on("Inspector.targetCrashed", crashed);
      pageCdp.on("Inspector.detached", detached);
      removers.push(() => pageSession.off("Page.windowOpen", windowOpen), () => pageSession.off("Page.javascriptDialogOpening", dialogOpen),
        () => pageSession.off("Page.javascriptDialogClosed", dialogClose), () => pageSession.off("Page.frameStartedLoading", loadingStart),
        () => pageSession.off("Page.frameStoppedLoading", loadingStop), () => pageSession.off("Page.frameNavigated", navigated),
        () => pageSession.off("Inspector.targetCrashed", crashed),
        () => pageSession.off("Inspector.detached", detached));
      await pageCdp.send("Page.enable");
      return { pageFound: true };
    })().finally(() => { setupPending = false; });
    record("cdp_setup", await diagnosticRead(() => setup));
  } else record("connection_unavailable");

  const observe = async (phase: string) => {
    record("phase", phase);
    const [documentState, windowState, targets] = await Promise.all([
      page && ownUrl(page.url()) ? diagnosticRead(() => page.evaluate(fixtureOrigin => {
        if (location.origin !== fixtureOrigin) return { scope: "outside_fixture" };
        const popup = document.querySelector('a[target="_blank"]'), bounds = popup?.getBoundingClientRect();
        const hit = bounds ? document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2) : null;
        return { readyState: document.readyState, visibility: document.visibilityState, hasFocus: document.hasFocus(),
          activeTag: document.activeElement?.tagName, activeRole: document.activeElement?.getAttribute("role"),
          choice: document.querySelector<HTMLSelectElement>('select[aria-label="Choice"]')?.value,
          viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
          popupBounds: bounds ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } : null,
          centerHitsPopup: Boolean(hit && popup && (hit === popup || popup.contains(hit))),
          popupDomEvents: (Reflect.get(window, "__reachPopupEvents") ?? []).slice(0, 20) };
      }, origin)) : Promise.resolve({ status: "unavailable" }),
      browserCdp && targetId ? diagnosticRead(() => browserCdp!.send("Browser.getWindowForTarget", { targetId }))
        : Promise.resolve({ status: "unavailable" }),
      browserCdp ? diagnosticRead(async () => (await browserCdp!.send("Target.getTargets")).targetInfos
        .filter(target => target.type === "page" && (ownUrl(target.url) || target.url === "about:blank"))
        .slice(0, 20).map(target => ({ targetId: target.targetId, openerId: target.openerId,
          attached: target.attached, url: safeUrl(target.url) }))) : Promise.resolve({ status: "unavailable" }),
    ]);
    record("observations." + phase, { documentState, windowState, targets });
  };
  return {
    observe, cleanupStatus,
    phase(name: string) { record("test.phase", name); },
    popupCall() { popupCalls++; record("adapter.popup_click_requested", { calls: popupCalls }); },
    popupReturned(result: Record<string, unknown>) { record("adapter.popup_click_returned", { ok: result.ok, dialogPending: result.dialogPending === true }); },
    async finish(error: unknown) {
      lifecycle = "finishing"; // No new listeners or admitted sessions after this point.
      const directory = artifacts.directory ?? path.join(process.env.RUNNER_TEMP || os.tmpdir(), "kora-reach-browser-diagnostics");
      const write = artifacts.write ?? writeFile;
      const stem = "popup-" + Date.now() + "-" + randomUUID();
      let screenshot: Record<string, unknown> = { status: "not_requested" };
      let diagnosticFailure: { stage: string; errorName: string } | undefined;
      let stage = "final_observation";
      try {
        await observe(error ? "failure" : "completed");
        stage = "artifact_directory";
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if (error && page && ownUrl(page.url())) {
          stage = "failure_screenshot";
          // pregate-literal: timeout=1500 bounds diagnostic screenshot observation; the screenshot itself has a separate 1200 ms timeout.
          const result = await diagnosticRead(() => page.screenshot({ type: "png", timeout: 1200, fullPage: false }), 1500);
          if (result.status === "observed" && result.value.length <= 2 * 1024 * 1024) {
            const file = path.join(directory, stem + ".png");
            stage = "screenshot_write";
            await write(file, result.value, { mode: 0o600 });
            screenshot = { status: "saved", file: path.basename(file), bytes: result.value.length };
          } else screenshot = { status: result.status === "observed" ? "size_limit" : result.status };
        }
      } catch (captureError) {
        diagnosticFailure = { stage, errorName: captureError instanceof Error ? captureError.name : "Error" };
        if (stage === "failure_screenshot" || stage === "screenshot_write") screenshot = { status: "failed" };
      } finally {
        // Artifact and observer failures must not contaminate the next browser case.
        for (const remove of removers) {
          try { remove(); } catch { listenerCleanupFailures++; }
        }
        try { detached = await Promise.all(sessions.map(session => diagnosticRead(() => session.detach(), 500))); }
        finally { lifecycle = "closed"; }
      }
      const receipt = { schemaVersion: 1, fixtureOnly: true, elapsedMs: Math.round(performance.now() - started),
        originalTestFailed: Boolean(error), errorName: error instanceof Error ? error.name : null,
        errorCode: error instanceof ControlError ? error.code : null, popupAdapterCalls: popupCalls,
        inputRetriedByHarness: false, secondBrowserConnection: false, clickTimeoutChanged: false,
        fixtureRequests: fixtureRequests().slice(0, 32).map(event => ({ ...event, atMs: Math.round(event.atMs - started) })),
        events, droppedEvents, screenshot, diagnosticFailure, diagnosticDetach: detached, cleanup: cleanupStatus() };
      const file = path.join(directory, stem + ".json");
      const artifact = await diagnosticRead(() => write(file, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 }));
      console.info(JSON.stringify({ event: "owned_browser_popup_diagnostics", file, originalTestFailed: Boolean(error),
        popupAdapterCalls: popupCalls, eventCount: events.length, droppedEvents, screenshot: screenshot.status,
        artifactStatus: artifact.status, diagnosticFailure, cleanup: receipt.cleanup }));
      return { ...receipt, artifactStatus: artifact.status };
    },
  };
}

describe.sequential("Popup diagnostic lifecycle", () => {
  function fixture() {
    const origin = "http://127.0.0.1:32109";
    const browserSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => method === "Target.getTargets"
        ? { targetInfos: [] } : { windowId: 1, bounds: { windowState: "normal" } }),
      detach: vi.fn(async () => undefined),
    });
    const pageSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (_method: string) => ({ targetInfo: { targetId: "owned-fixture-target" } })),
      detach: vi.fn(async () => undefined),
    });
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      newCDPSession: vi.fn(async () => pageSession as unknown as CDPSession),
    });
    const page = Object.assign(new EventEmitter(), {
      url: () => origin + "/", context: () => context,
      evaluate: vi.fn(async () => ({ scope: "owned_mock_fixture" })),
      screenshot: vi.fn(async () => Buffer.from("owned-mock-image")),
    });
    const owned = Object.assign(new EventEmitter(), {
      contexts: () => [context], version: () => "owned-mock-Chrome",
      newBrowserCDPSession: vi.fn(async () => browserSession as unknown as CDPSession),
    });
    return { origin, browserSession, pageSession, context, page, owned };
  }

  it("preserves the original error and cleans every admitted observer after artifact-write failure", async () => {
    const f = fixture(), directory = await mkdtemp(path.join(os.tmpdir(), "reach-diagnostic-fault-"));
    const original = new Error("owned fixture input failure");
    const write = vi.fn<typeof writeFile>().mockRejectedValue(new Error("owned fixture artifact failure"));
    try {
      const diagnostics = await popupDiagnostics(f.owned as unknown as Browser, f.origin, () => [], { directory, write });
      let receipt: Awaited<ReturnType<typeof diagnostics.finish>> | undefined;
      await expect((async () => {
        try { throw original; } finally { receipt = await diagnostics.finish(original); }
      })()).rejects.toBe(original);
      expect(receipt).toMatchObject({ originalTestFailed: true, artifactStatus: "failed",
        diagnosticFailure: { stage: "screenshot_write" }, cleanup: { complete: true, lifecycle: "closed" } });
      expect(write).toHaveBeenCalledTimes(2);
      for (const emitter of [f.owned, f.context, f.page, f.pageSession]) expect(emitter.eventNames()).toEqual([]);
      expect(f.browserSession.detach).toHaveBeenCalledTimes(1);
      expect(f.pageSession.detach).toHaveBeenCalledTimes(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it.each(["browser_session", "page_session", "target_info"] as const)(
    "disposes %s setup that resolves after finish without adding late observers", async boundary => {
      const f = fixture(), directory = await mkdtemp(path.join(os.tmpdir(), "reach-diagnostic-late-"));
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      if (boundary === "browser_session") f.owned.newBrowserCDPSession.mockImplementation(async () => {
        await pending; return f.browserSession as unknown as CDPSession;
      });
      if (boundary === "page_session") f.context.newCDPSession.mockImplementation(async () => {
        await pending; return f.pageSession as unknown as CDPSession;
      });
      if (boundary === "target_info") f.pageSession.send.mockImplementation(async () => {
        await pending; return { targetInfo: { targetId: "owned-fixture-target" } };
      });
      try {
        const diagnostics = await popupDiagnostics(f.owned as unknown as Browser, f.origin, () => [], { directory });
        const receipt = await diagnostics.finish(undefined);
        expect(receipt.cleanup).toMatchObject({ complete: false, lifecycle: "closed", setupPending: true });
        for (const emitter of [f.owned, f.context, f.page, f.pageSession]) expect(emitter.eventNames()).toEqual([]);
        release();
        await vi.waitFor(() => expect(diagnostics.cleanupStatus()).toMatchObject({
          complete: true, setupPending: false, lateDetachPending: 0,
        }));
        expect(f.browserSession.detach).toHaveBeenCalledTimes(1);
        expect(f.pageSession.detach).toHaveBeenCalledTimes(boundary === "browser_session" ? 0 : 1);
        if (boundary === "browser_session") expect(f.context.newCDPSession).not.toHaveBeenCalled();
        expect(f.pageSession.send.mock.calls.some(([method]) => method === "Page.enable")).toBe(false);
        for (const emitter of [f.owned, f.context, f.page, f.pageSession]) expect(emitter.eventNames()).toEqual([]);
      } finally { release(); await rm(directory, { recursive: true, force: true }); }
    });
});

const suite = process.platform === "darwin" ? describe : describe.skip;

suite.sequential("Playwright managed Chrome adapter", () => {
  let root = ""; let origin = ""; let server: http.Server; let browser: PlaywrightBrowserAdapter; let tabId = "";
  let formPosts = 0;
  let ownedConnection: Browser | undefined;
  const fixtureRequests: Array<{ atMs: number; path: string }> = [];
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "reach-browser-profile-"));
    server = http.createServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.method === "POST") { formPosts++; response.end("fixture receipt"); return; }
      if (request.url?.startsWith("/draft/")) {
        response.end(`<!doctype html><title>Shared draft title</title><form method="post" action="/receipt">
          <select aria-label="Primary topic"><option value="A" selected>Topic A</option><option value="B">Topic B</option></select>
          <input id="attachment" type="file" aria-label="Attachment"><label for="attachment">Choose source</label>
          <input id="changing" type="text" aria-label="Changing control"><button type="button" aria-label="Retype"
            onclick="document.getElementById('changing').type='file'">Retype</button><output role="status" aria-label="Picker events">0</output>
          <script>for (const kind of ['click','keydown','input','change']) document.addEventListener(kind,e=>{
            if(e.target.matches('input[type=file],label[for=attachment]')) {const o=document.querySelector('output');o.textContent=String(Number(o.textContent)+1);}
          },true)</script></form>`);
        return;
      }
      if (request.url === "/next") { if (fixtureRequests.length < 32) fixtureRequests.push({ atMs: performance.now(), path: "/next" }); response.end("<title>Next</title><button id='done'>Done</button>"); return; }
      response.end(`<!doctype html><title>Control test</title><input aria-label="Name"><input type="password" value="do-not-expose"><select aria-label="Choice"><option>A</option><option>B</option></select><button id="mutate" onclick="document.body.dataset.changed='yes'">Mutate</button><button id="dialog" onclick="alert('hello')">Dialog</button><a href="/next">Next</a><a href="/next" target="_blank">Popup</a><script>
        window.__reachPopupEvents=[];
        for(const type of ['pointerdown','mousedown','pointerup','mouseup','click']) document.addEventListener(type,event=>{
          if(!(event.target instanceof Element)||!event.target.closest('a[target="_blank"]')) return;
          if(window.__reachPopupEvents.length<20) window.__reachPopupEvents.push({type,isTrusted:event.isTrusted,
            button:event.button,x:event.clientX,y:event.clientY,visibility:document.visibilityState,focused:document.hasFocus()});
        },{capture:true,passive:true});
      </script>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    browser = new PlaywrightBrowserAdapter(root);
    const connect = chromium.connectOverCDP.bind(chromium);
    const observeConnection = vi.spyOn(chromium, "connectOverCDP").mockImplementation(async (...args) => {
      const connected = await connect(...args); ownedConnection = connected; return connected;
    });
    try { await browser.start(); } finally { observeConnection.mockRestore(); }
    tabId = (await browser.listTabs())[0]!.id; await browser.navigate(tabId, origin);
  }, 45_000);

  afterAll(async () => {
    await browser?.stop(true).catch(() => undefined);
    await new Promise<void>(resolve => server?.close(() => resolve()));
    // Chrome can finish writing disposable profile files just after its owned
    // child exits. Retry only this test fixture cleanup, with a finite bound.
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  });

  it("supports snapshots, form actions, popups, dialogs, navigation, and image screenshots", async () => {
    const diagnostics = await popupDiagnostics(ownedConnection, origin, () => fixtureRequests);
    let failure: unknown;
    try {
      let snapshot = await browser.snapshot(tabId, 50);
      expect(snapshot.elements.some(element => element.name === "[REDACTED]")).toBe(true);
      const byName = (name: string) => snapshot.elements.find(element => element.name === name)!.ref;
      await browser.act(tabId, byName("Name"), "fill", "Ada");
      snapshot = await browser.snapshot(tabId, 50);
      await browser.act(tabId, snapshot.elements.find(element => element.name === "Choice")!.ref, "select", "B");
      snapshot = await browser.snapshot(tabId, 50);
      await diagnostics.observe("before_popup");
      diagnostics.popupCall();
      const popupResult = await browser.act(tabId, snapshot.elements.find(element => element.name === "Popup")!.ref, "click");
      diagnostics.popupReturned(popupResult);
      diagnostics.phase("post_popup_mutate_visibility");
      await browser.waitFor(tabId, { text: "Mutate", state: "visible", timeoutMs: 2000 });
      diagnostics.phase("popup_tab_assertion");
      let tabs = await browser.listTabs();
      for (let attempt = 0; attempt < 20 && tabs.length < 2; attempt += 1) { await new Promise(resolve => setTimeout(resolve, 25)); tabs = await browser.listTabs(); }
      expect(tabs.length).toBeGreaterThanOrEqual(2);
      diagnostics.phase("dialog_screenshot_navigation");
      snapshot = await browser.snapshot(tabId, 50);
      await browser.act(tabId, snapshot.elements.find(element => element.name === "Dialog")!.ref, "click");
      await browser.dialog(tabId, "accept");
      const image = await browser.screenshot(tabId); expect(image.mimeType).toBe("image/png"); expect(Buffer.from(image.data, "base64").subarray(1, 4).toString()).toBe("PNG");
      snapshot = await browser.snapshot(tabId, 50); const next = snapshot.elements.find(element => element.name === "Next")!.ref;
      await browser.act(tabId, next, "click"); await browser.waitFor(tabId, { text: "Done", timeoutMs: 3000 });
      await expect(browser.act(tabId, next, "click")).rejects.toMatchObject({ code: "STALE_ELEMENT" });
      diagnostics.phase("history_back"); await browser.history(tabId, "back");
      diagnostics.phase("history_forward"); await browser.history(tabId, "forward");
      diagnostics.phase("history_reload"); await browser.history(tabId, "reload");
    } catch (error) { failure = error; throw error; }
    finally {
      // Diagnostic failure must never replace the original click/assertion failure.
      await diagnostics.finish(failure).catch(error => console.error(JSON.stringify({
        event: "owned_browser_diagnostics_failed", errorName: error instanceof Error ? error.name : "Error",
      })));
    }
  }, 45_000);

  it("recovers a read over authenticated MCP and verifies the exact control in real Chrome", async () => {
    await browser.navigate(tabId, origin);
    const config = loadConfig({
      KRAKO_REACH_PROFILE: "desktop", MCP_AUTH_TOKEN: "fixture", MCP_DEFAULT_CWD: root,
      KRAKO_REACH_STATE_DIR: path.join(root, "mcp-state"), KRAKO_REACH_CONSOLE_ENABLED: "false",
    }, root);
    config.port = 0;
    const services = createServices(config);
    // Feed the node the isolated browser used by this fixture. Discovery must never start a browser.
    vi.spyOn(services.browser!, "listTabs")
      .mockRejectedValueOnce(Object.assign(new Error("fixture reconnect"), { code: "ECONNRESET" }))
      .mockImplementation(() => browser.listTabs());
    vi.spyOn(services.browser!, "getTab").mockImplementation(id => browser.getTab(id));
    vi.spyOn(services.browser!, "snapshot").mockImplementation((id, limit) => browser.snapshot(id, limit));
    const launch = vi.spyOn(services.browser!, "start");
    const input = vi.spyOn(services.browser!, "act");
    const node = await startHttpServer(config, services);
    const client = new Client({ name: "read-recovery-fixture", version: "1" });
    try {
      const address = node.httpServer.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback port");
      const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + address.port + "/mcp"), {
        requestInit: { headers: { Authorization: "Bearer fixture" } },
      });
      await client.connect(transport);
      const target = { session: "managed", bundle: "com.google.Chrome", title: "Control test", origin, accountControl: "Name" };
      const check = (accountControl: string) => client.callTool({
        name: "control_observe", arguments: { target: { ...target, accountControl }, controlName: "Mutate" },
      });
      expect((await check("Name")).structuredContent).toMatchObject({ verified: true, route: "cdp", attempts: ["cdp_retry"] });
      expect((await check("Other fixture account")).structuredContent).toMatchObject({ verified: false, status: "account_unverified" });
      expect(launch).not.toHaveBeenCalled();
      expect(input).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await node.close();
      vi.restoreAllMocks();
    }
  }, 15_000);

  it("hands file inputs to the authorized host and verifies a category-only edit through MCP", async () => {
    const url = origin + "/draft/a";
    await browser.navigate(tabId, url);
    const config = loadConfig({ KRAKO_REACH_PROFILE: "desktop", MCP_AUTH_TOKEN: "fixture", MCP_DEFAULT_CWD: root,
      KRAKO_REACH_STATE_DIR: path.join(root, "picker-state"), KRAKO_REACH_CONSOLE_ENABLED: "false" }, root);
    config.port = 0;
    const services = createServices(config);
    // Bind the real adapter to the disposable profile used by this test suite.
    services.browser = browser;
    const node = await startHttpServer(config, services);
    const client = new Client({ name: "browser-picker-fixture", version: "1" });
    try {
      const address = node.httpServer.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback port");
      await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + address.port + "/mcp"), {
        requestInit: { headers: { Authorization: "Bearer fixture" } },
      }));
      const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })).structuredContent;
      const find = async (name: string) => {
        const snapshot = await call("browser_snapshot", { tabId });
        return (snapshot as { elements: { name: string; ref: string; filePicker?: true }[] }).elements.find(e => e.name === name)!;
      };
      const selection = (ref: string, expectedValue: string, expectedDocumentUrl = url) =>
        call("browser_check_selection", { tabId, ref, expectedValue, expectedDocumentUrl });
      const choice = await find("Primary topic");
      expect(await selection(choice.ref, "A")).toEqual({ status: "observed", matches: true });
      await call("browser_select", { tabId, ref: choice.ref, value: "B", expectedOrigin: origin });
      expect(await selection(choice.ref, "A")).toEqual({ status: "observed", matches: false });
      expect(await selection(choice.ref, "B")).toEqual({ status: "observed", matches: true });
      expect(await selection(choice.ref, "B", origin + "/draft/b")).toEqual({ status: "target_changed", matches: false });
      const handoff = { status: "external_upload_handoff", dispatched: false, uploadVerified: false };
      for (const name of ["Attachment", "Choose source"]) {
        const element = await find(name);
        expect(element.filePicker).toBe(true);
        for (const action of ["browser_click", "browser_press", "browser_fill", "browser_select"]) {
          expect(await call(action, { tabId, ref: element.ref, expectedOrigin: origin })).toMatchObject(handoff);
        }
      }
      const changed = await find("Changing control");
      const retype = await find("Retype");
      expect(await call("browser_click", { tabId, ref: retype.ref })).toMatchObject({ ok: true });
      expect(await call("browser_get_attribute", { tabId, ref: changed.ref, value: "type" })).toEqual({ value: "file" });
      expect(await call("browser_click", { tabId, ref: changed.ref })).toMatchObject(handoff);
      const target = { session: "managed", bundle: "com.google.Chrome", title: "Shared draft title", origin };
      expect(await call("control_observe", { target, controlName: "Choose source" })).toMatchObject({ verified: true });
      const jobId = randomUUID();
      await call("control_begin", { jobId, plan: { target, button: "Choose source",
        verify: { kind: "file", path: path.join(root, "unused-fixture-proof"), sha256: "a".repeat(64) } } });
      expect(await call("control_run", { jobId })).toMatchObject(handoff);
      expect(await call("control_run", { jobId })).toMatchObject(handoff);
      expect(await call("control_status", { jobId })).toMatchObject({ ...handoff, evidence: false });
      const counter = await find("Picker events");
      expect(await call("browser_get_text", { tabId, ref: counter.ref })).toEqual({ text: "0" });
      expect(formPosts).toBe(0);
    } finally {
      await client.close();
      await node.close();
      // Node close disconnects from the test profile. Rebind the suite's tab ref.
      tabId = (await browser.listTabs()).find(tab => tab.url === url)!.id;
    }
  }, 60_000);

  it("enforces expected origins and bounded wait timeouts", async () => {
    await expect(browser.navigate(tabId, `${origin}/next`, "https://example.com")).rejects.toMatchObject({ code: "UNEXPECTED_ORIGIN" });
    await expect(browser.waitFor(tabId, { text: "never-present", timeoutMs: 20 })).rejects.toSatisfy((error: unknown) => error instanceof ControlError && error.code === "ACTION_TIMEOUT");
  });
});
