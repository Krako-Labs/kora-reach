import http, { type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { format } from "node:util";
import { chromium, type Browser, type Page } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PlaywrightBrowserAdapter } from "../src/adapters/playwright-browser.js";
import { loadConfig } from "../src/config.js";
import { startHttpServer, type RunningHttpServer } from "../src/http-server.js";
import { createServices } from "../src/mcp-server.js";

const suite = process.platform === "darwin" ? describe : describe.skip;
const ownerKey = "test-only-owner-key";
const agentToken = "test-only-node-auth";
const fixturePassword = "test-only-password";
const ownerUiTimeoutMs = 8000;
const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No isolated fixture port");
  return `http://127.0.0.1:${address.port}`;
};
const close = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));

async function ownerAction(ui: Page, endpoint: "session" | "begin", action: () => Promise<unknown>) {
  const [response] = await Promise.all([
    ui.waitForResponse(reply => reply.request().method() === "POST" && new URL(reply.url()).pathname === "/owner/browser/" + endpoint),
    action(),
  ]);
  expect(response.status(), "Owner HTTP " + endpoint).toBe(201);
}

async function textFiles(directory: string): Promise<string> {
  let result = "";
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, item.name);
    if (item.isDirectory()) result += await textFiles(filename);
    else if (item.isFile() && /\.(json|jsonl|log|txt)$/.test(item.name)) result += await readFile(filename, "utf8");
  }
  return result;
}

// Drive only the real owner UI. Coordinates refer to the synthetic page's
// fixed layout, scaled through the image displayed on desktop/mobile widths.
async function imageClick(ui: Page, x: number, y: number, viewport: { width: number; height: number }, diagnostics: string[]) {
  const image = ui.locator("#frame");
  await ui.waitForFunction(() => { const image = document.querySelector("#frame") as HTMLImageElement; return image.complete && image.naturalWidth > 0; });
  const box = await image.boundingBox();
  if (!box) throw Error("Owner view unavailable");
  const response = ui.waitForResponse(response => response.url().endsWith("/owner/browser/input"));
  // Attached Retina Chrome may still produce a device-pixel PNG. The owner
  // endpoint's viewport dimensions describe input CSS pixels, not PNG pixels.
  await image.click({ position: { x: x * box.width / viewport.width, y: y * box.height / viewport.height } });
  expect((await response).status(), diagnostics.join("\n")).toBe(200);
  await ui.waitForFunction(() => !(document.querySelector("#refresh") as HTMLButtonElement).disabled);
}

suite.sequential("real Chrome browser owner acceptance", () => {
  // A failed or timed-out teardown must not admit another browser fixture.
  let previousFixtureRetired = true;
  it.for([{ label: "desktop", width: 1100, height: 1000, restart: false }, { label: "mobile viewport after node restart", width: 390, height: 844, restart: true }])(
    "$label: signs in privately and resumes the exact task without replay", { timeout: 60000 }, async (viewport, { signal }) => {
      expect(previousFixtureRetired, "Previous owner Chrome fixture retirement is unverified").toBe(true);
      previousFixtureRetired = false;
      let ownedRoot: string | undefined;
      let fixture: Server | undefined, node: RunningHttpServer | undefined;
      let chrome: PlaywrightBrowserAdapter | undefined, ownerBrowser: Browser | undefined, client: Client | undefined;
      let stage = "setup", failed = false, bodySettled = false;
      let settleBody!: () => void;
      const bodyFinished = new Promise<void>(resolve => { settleBody = resolve; });
      const ownerResponses: string[] = [];
      const logs: string[] = [];
      const loggers = (["info", "log", "warn", "error"] as const).map(method =>
        vi.spyOn(console, method).mockImplementation((...items) => { logs.push(format(...items)); }));
      let loginPosts = 0, savePosts = 0, saved = false;
      const progress = (next: string) => {
        stage = next;
        const state = node?.takeover?.status();
        // Fixed stage names, counters and HTTP statuses only. Never emit page
        // bodies, request bodies, keys, cookies, screenshot data or raw errors.
        process.stderr.write(JSON.stringify({ fixture: "owner-chrome", viewport: viewport.label, stage,
          control: state?.state, active: state?.activeRequests, uncertain: state?.uncertainRequests,
          ownerInFlight: state?.ownerInFlight, loginPosts, savePosts, ownerResponses }) + "\n");
      };
      const functionalProgress = (next: string) => {
        signal.throwIfAborted();
        progress(next);
      };
      // Keep the existing 60s functional deadline. Teardown has a separate,
      // bounded deadline. Do not admit a new fixture after an unsettled body
      // or unverified teardown, including a hook that exceeded its deadline.
      onTestFinished(async () => {
        const cleanupStartedAt = performance.now();
        const settledAtCleanupStart = bodySettled;
        const cleanupFailures: string[] = [];
        try {
          // A test timeout rejects Vitest's wrapper, not the underlying async
          // body. Wait briefly for pending acquisitions to settle before
          // enumerating handles; never close resources concurrently with setup.
          if (!settledAtCleanupStart) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([bodyFinished, new Promise<void>(resolve => { timer = setTimeout(resolve, 10_000); })]);
            } finally { if (timer) clearTimeout(timer); }
          }
          if (!bodySettled) throw Error("Functional body unsettled; fixture preserved");
          for (const [name, operation] of [
            ["owner browser", () => ownerBrowser?.close()], ["MCP client", () => client?.close()],
            ["Reach node", () => node?.close()], ["managed Chrome", async () => {
              if (!chrome) return;
              const status = await chrome.stop(true);
              expect(status, "Managed Chrome retirement is unverified").toMatchObject({
                running: false, managed: false, connected: false,
              });
            }],
            ["fixture server", () => fixture ? close(fixture) : undefined],
          ] as const) {
            progress("cleanup " + name);
            try { await operation(); } catch { cleanupFailures.push(name); }
          }
          // Preserve the owned directory when resource shutdown is unverified.
          if (!cleanupFailures.length && ownedRoot) {
            progress("cleanup fixture directory");
            try { await rm(ownedRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }); }
            catch { cleanupFailures.push("fixture directory"); }
          }
        } finally { for (const logger of loggers) logger.mockRestore(); }
        if (performance.now() - cleanupStartedAt >= 60_000) cleanupFailures.push("cleanup deadline exceeded");
        if (!cleanupFailures.length && settledAtCleanupStart) {
          previousFixtureRetired = true;
          progress("cleanup completed");
        }
        if (cleanupFailures.length) {
          process.stderr.write(JSON.stringify({ fixture: "owner-chrome", viewport: viewport.label, cleanupFailures }) + "\n");
          if (!failed) throw Error("Owner Chrome fixture cleanup failed: " + cleanupFailures.join(", "));
        }
      }, 60_000);
      try {
        functionalProgress("fixture setup");
        const root = ownedRoot = await mkdtemp(path.join(os.tmpdir(), "reach-owner-chrome-"));
        signal.throwIfAborted();
        fixture = http.createServer((request, response) => {
          response.setHeader("Cache-Control", "no-store");
          const authenticated = (request.headers.cookie ?? "").includes("fixture-owner=yes");
          if (request.method === "POST" && request.url === "/login") {
            loginPosts++; let body = "";
            request.on("data", chunk => { body += chunk; });
            request.on("end", () => {
              if (new URLSearchParams(body).get("password") !== fixturePassword) { response.writeHead(403); response.end(); return; }
              response.setHeader("Set-Cookie", "fixture-owner=yes; HttpOnly; SameSite=Strict; Path=/");
              response.writeHead(303, { Location: "/account" }); response.end();
            });
            return;
          }
          if (request.method === "POST" && request.url === "/save") {
            if (!authenticated) { response.writeHead(403); response.end(); return; }
            savePosts++; saved = true;
            response.writeHead(303, { Location: "/account" }); response.end(); return;
          }
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end('<!doctype html><meta name="viewport" content="width=device-width"><title>' + (authenticated ? "Fixture account" : "Fixture login") + '</title>' +
            '<style>body{margin:0;font:20px sans-serif}h1{position:absolute;left:40px;top:10px}input{position:absolute;left:40px;top:100px;width:260px;height:40px;box-sizing:border-box}button[type=submit]{position:absolute;left:40px;top:170px;width:260px;height:40px}</style>' +
            (authenticated ? '<h1>Fixture account</h1><button aria-label="Fixture approved owner">Account</button><form action="/save" method="post"><button type="submit">Save once</button></form>' +
              (saved ? '<output role="status" aria-label="Fixture saved">Saved</output>' : "") :
              '<h1>Fixture login</h1><form action="/login" method="post"><input name="password" aria-label="Fixture password" type="password" autocomplete="off"><button type="submit">Sign in</button></form>'));
        });
        const site = await listen(fixture);
        const state = path.join(root, "state"), workspace = path.join(root, "workspace");
        await mkdir(state, { mode: 0o700 }); await mkdir(workspace);
        const policy = path.join(root, "policy.json");
        await writeFile(policy, JSON.stringify({ version: 2, mode: "restricted", roots: [workspace], allowExecution: true }), { mode: 0o600 });
        const reserve = http.createServer(), nodeBase = await listen(reserve);
        const nodePort = Number(new URL(nodeBase).port); await close(reserve);
        const config = loadConfig({ KRAKO_REACH_PROFILE: "desktop", MCP_HOST: "127.0.0.1", MCP_PORT: String(nodePort), MCP_PUBLIC_URL: nodeBase,
          MCP_AUTH_TOKEN: agentToken, MCP_OAUTH_ENABLED: "true", MCP_OAUTH_APPROVAL_KEY: ownerKey, MCP_OAUTH_STATE_FILE: path.join(root, "oauth.json"),
          MCP_DEFAULT_CWD: workspace, KRAKO_REACH_POLICY_FILE: policy, KRAKO_REACH_STATE_DIR: state,
          KRAKO_REACH_CONSOLE_ENABLED: "true", KRAKO_REACH_BROWSER_TAKEOVER_ENABLED: "true" }, root);
        chrome = new PlaywrightBrowserAdapter(path.join(root, "managed-chrome"));
        const diagnostics: string[] = [];
        const originalInput = chrome.ownerInput.bind(chrome), originalTab = chrome.getTab.bind(chrome);
        chrome.ownerInput = async (...arguments_) => { try { return await originalInput(...arguments_); }
          catch (error) { diagnostics.push("input: " + String(error)); throw error; } };
        chrome.getTab = async (...arguments_) => { try { return await originalTab(...arguments_); }
          catch (error) { diagnostics.push("tab: " + String(error) + " " + JSON.stringify((error as { details?: unknown }).details)); throw error; } };
        const ownerView = chrome.ownerView.bind(chrome);
        let inputViewport = { width: 0, height: 0 };
        chrome.ownerView = async (...arguments_) => {
          const result = await ownerView(...arguments_);
          inputViewport = { width: result.width, height: result.height };
          return result;
        };
        functionalProgress("managed Chrome start");
        await chrome.start();
        functionalProgress("managed Chrome navigation");
        const tabId = (await chrome.listTabs())[0]!.id;
        await chrome.navigate(tabId, site + "/account");
        const services = createServices(config); services.browser = chrome; services.existingChrome = undefined;
        functionalProgress("Reach node start");
        node = await startHttpServer(config, services);
        client = new Client({ name: "owner-chrome-fixture", version: "1" });
        functionalProgress("MCP connect");
        await client.connect(new StreamableHTTPClientTransport(new URL(config.endpoint, nodeBase), { requestInit: { headers: { Authorization: "Bearer " + agentToken } } }));
        const jobId = randomUUID();
        functionalProgress("prepare control task");
        const begin = await client.callTool({ name: "control_begin", arguments: { jobId, plan: {
          target: { session: "managed", bundle: "com.google.Chrome", title: "Fixture account", origin: site, accountControl: "Fixture approved owner" },
          button: "Save once", verify: { kind: "control", name: "Fixture saved" },
        } } });
        expect(begin.isError, JSON.stringify(begin.content)).not.toBe(true);
        functionalProgress("prepare owner link");
        const linked = await client.callTool({ name: "browser_owner_link", arguments: { jobId, tabId, session: "managed" } });
        expect(linked.isError, JSON.stringify(linked.content)).not.toBe(true);
        const link = linked.structuredContent as { ownerUrl: string; controlGranted: boolean };
        expect(link.controlGranted).toBe(false);
        expect(link.ownerUrl).not.toContain(ownerKey);
        expect(node.takeover!.status().state).toBe("agent_control");

        functionalProgress("owner Chrome launch");
        ownerBrowser = await chromium.launch({ channel: "chrome", headless: true });
        const ui = await ownerBrowser.newPage({ viewport: { width: viewport.width, height: viewport.height } });
        // Bound fixture waits before Vitest's outer deadline; this does not
        // change production deadlines or retry any owner action.
        ui.setDefaultTimeout(ownerUiTimeoutMs);
        ui.setDefaultNavigationTimeout(ownerUiTimeoutMs);
        ui.on("response", response => {
          const url = new URL(response.url()), endpoint = url.pathname.slice("/owner/browser/".length);
          if (url.origin === nodeBase && url.pathname.startsWith("/owner/browser/") &&
            ["session", "state", "begin", "frame", "input", "finish", "reconcile"].includes(endpoint)) {
            ownerResponses.push(endpoint + ":" + response.status());
            if (ownerResponses.length > 12) ownerResponses.shift();
          }
        });
        functionalProgress("owner UI navigation");
        await ui.goto(link.ownerUrl);
        functionalProgress("owner authentication");
        await ui.locator("#key").fill(ownerKey);
        await ownerAction(ui, "session", () => ui.getByRole("button", { name: "Connect as owner" }).click());
        await ui.waitForFunction(() => !(document.querySelector("#target") as HTMLElement).hidden && !(document.querySelector("#begin") as HTMLButtonElement).disabled);
        expect(await ui.locator("#key").inputValue()).toBe("");
        functionalProgress("begin owner control");
        await ownerAction(ui, "begin", () => ui.locator("#begin").click());
        await ui.waitForFunction(() => !(document.querySelector("#viewer") as HTMLElement).hidden && !(document.querySelector("#refresh") as HTMLButtonElement).disabled);
        expect(node.takeover!.status().state).toBe("owner_control");
        if (process.env.KORA_OWNER_QC_DIR) {
          // Optional visual evidence contains only this synthetic signed-out
          // fixture, after the owner key was cleared and before password input.
          await mkdir(process.env.KORA_OWNER_QC_DIR, { recursive: true, mode: 0o700 });
          await ui.screenshot({ path: path.join(process.env.KORA_OWNER_QC_DIR, viewport.restart ? "owner-browser-mobile.png" : "owner-browser-desktop.png"), fullPage: true });
        }
        functionalProgress("verify agent hold");
        for (const name of ["browser_snapshot", "computer_live_frame", "exec_command"]) {
          const blocked = await fetch(new URL(config.endpoint, nodeBase), { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + agentToken },
            body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: {} } }) });
          expect(blocked.status).toBe(423);
        }
        functionalProgress("focus fixture password field");
        await imageClick(ui, 100, 120, inputViewport, diagnostics);
        functionalProgress("enter fixture password");
        await ui.locator("#text").fill(fixturePassword);
        const textReply = ui.waitForResponse(response => response.url().endsWith("/owner/browser/input"));
        await ui.locator("#send").click(); expect((await textReply).status()).toBe(200);
        await ui.waitForFunction(() => !(document.querySelector("#refresh") as HTMLButtonElement).disabled);
        expect(await ui.locator("#text").inputValue()).toBe("");
        functionalProgress("submit fixture sign-in");
        await imageClick(ui, 100, 190, inputViewport, diagnostics);
        expect(loginPosts).toBe(1); expect(savePosts).toBe(0);
        if (viewport.restart) {
          functionalProgress("restart client close");
          const originalScope = node.takeover!.currentScope(), originalPid = chrome.managedPid();
          await client.close(); client = undefined;
          functionalProgress("restart node close");
          await node.close(); node = undefined;
          chrome = new PlaywrightBrowserAdapter(path.join(root, "managed-chrome"));
          const recovered = createServices(config); recovered.browser = chrome; recovered.existingChrome = undefined;
          functionalProgress("restart node start");
          node = await startHttpServer(config, recovered);
          expect(node.takeover!.status()).toMatchObject({ state: "blocked", recoveryRequired: true });
          expect((await fetch(nodeBase + "/api/reach/node", { headers: { Authorization: "Bearer " + agentToken } })).status).toBe(423);
          functionalProgress("fresh owner authentication");
          await ui.reload();
          await ui.locator("#key").fill(ownerKey);
          await ownerAction(ui, "session", () => ui.getByRole("button", { name: "Connect as owner" }).click());
          await ui.waitForFunction(() => !(document.querySelector("#recover") as HTMLElement).hidden && !(document.querySelector("#recover") as HTMLButtonElement).disabled);
          functionalProgress("reconcile original scope");
          const returned = ui.waitForResponse(response => response.url().endsWith("/owner/browser/reconcile"));
          await ui.locator("#recover").click();
          const result = await returned; expect(result.status(), await result.text()).toBe(200);
          expect(chrome.managedPid()).toBe(originalPid);
          expect(node.takeover!.currentScope()).toEqual(originalScope);
          client = new Client({ name: "owner-chrome-reconnected-fixture", version: "1" });
          await client.connect(new StreamableHTTPClientTransport(new URL(config.endpoint, nodeBase), { requestInit: { headers: { Authorization: "Bearer " + agentToken } } }));
        } else {
          functionalProgress("finish owner control");
          const returned = ui.waitForResponse(response => response.url().endsWith("/owner/browser/finish"));
          await ui.locator("#finish").click();
          const finish = await returned; expect(finish.status(), await finish.text()).toBe(200);
        }
        expect(node.takeover!.status().state).toBe("agent_control");
        expect(await ui.locator("#frame").getAttribute("src")).toBeNull();
        expect((await chrome.getTab(tabId)).url).toBe(site + "/account");
        functionalProgress("resume original task");
        const resumed = await client.callTool({ name: "control_run", arguments: { jobId } });
        expect(resumed.isError, JSON.stringify(resumed.content)).not.toBe(true);
        // Reconciliation may be repeated; the saved effect must never be replayed.
        functionalProgress("verify repeated task call");
        const repeated = await client.callTool({ name: "control_run", arguments: { jobId } });
        expect(repeated.structuredContent).toMatchObject({ jobId, status: "verified" });
        expect(savePosts).toBe(1); expect(loginPosts).toBe(1);
        expect(await chrome.listTabs()).toHaveLength(1);
        functionalProgress("verify privacy and receipts");
        const durable = await textFiles(state);
        expect(logs.some(line => line.includes("mcp_request"))).toBe(true);
        for (const secret of [fixturePassword, ownerKey, "fixture-owner=yes"]) {
          expect(durable).not.toContain(secret); expect(logs.join("\n")).not.toContain(secret);
          expect(JSON.stringify([begin, linked, resumed, repeated])).not.toContain(secret);
        }
        expect(await ui.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        functionalProgress("functional assertions completed");
      } catch (error) {
        failed = true;
        const stoppedAt = stage;
        progress("failed at " + stoppedAt);
        throw new Error("Owner Chrome fixture failed at " + stoppedAt, { cause: error });
      } finally {
        bodySettled = true;
        settleBody();
      }
    });
});
