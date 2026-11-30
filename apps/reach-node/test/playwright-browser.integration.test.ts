import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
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

const suite = process.platform === "darwin" ? describe : describe.skip;

suite.sequential("Playwright managed Chrome adapter", () => {
  let root = ""; let origin = ""; let server: http.Server; let browser: PlaywrightBrowserAdapter; let tabId = "";
  let formPosts = 0;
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
      if (request.url === "/next") { response.end("<title>Next</title><button id='done'>Done</button>"); return; }
      response.end(`<!doctype html><title>Control test</title><input aria-label="Name"><input type="password" value="do-not-expose"><select aria-label="Choice"><option>A</option><option>B</option></select><button id="mutate" onclick="document.body.dataset.changed='yes'">Mutate</button><button id="dialog" onclick="alert('hello')">Dialog</button><a href="/next">Next</a><a href="/next" target="_blank">Popup</a>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    browser = new PlaywrightBrowserAdapter(root); await browser.start();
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
    let snapshot = await browser.snapshot(tabId, 50);
    expect(snapshot.elements.some(element => element.name === "[REDACTED]")).toBe(true);
    const byName = (name: string) => snapshot.elements.find(element => element.name === name)!.ref;
    await browser.act(tabId, byName("Name"), "fill", "Ada");
    snapshot = await browser.snapshot(tabId, 50);
    await browser.act(tabId, snapshot.elements.find(element => element.name === "Choice")!.ref, "select", "B");
    snapshot = await browser.snapshot(tabId, 50);
    await browser.act(tabId, snapshot.elements.find(element => element.name === "Popup")!.ref, "click");
    await browser.waitFor(tabId, { text: "Mutate", state: "visible", timeoutMs: 2000 });
    let tabs = await browser.listTabs();
    for (let attempt = 0; attempt < 20 && tabs.length < 2; attempt += 1) { await new Promise(resolve => setTimeout(resolve, 25)); tabs = await browser.listTabs(); }
    expect(tabs.length).toBeGreaterThanOrEqual(2);
    snapshot = await browser.snapshot(tabId, 50);
    await browser.act(tabId, snapshot.elements.find(element => element.name === "Dialog")!.ref, "click");
    await browser.dialog(tabId, "accept");
    const image = await browser.screenshot(tabId); expect(image.mimeType).toBe("image/png"); expect(Buffer.from(image.data, "base64").subarray(1, 4).toString()).toBe("PNG");
    snapshot = await browser.snapshot(tabId, 50); const next = snapshot.elements.find(element => element.name === "Next")!.ref;
    await browser.act(tabId, next, "click"); await browser.waitFor(tabId, { text: "Done", timeoutMs: 3000 });
    await expect(browser.act(tabId, next, "click")).rejects.toMatchObject({ code: "STALE_ELEMENT" });
    await browser.history(tabId, "back"); await browser.history(tabId, "forward"); await browser.history(tabId, "reload");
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
