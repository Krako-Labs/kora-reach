import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { PlaywrightBrowserAdapter } from "../src/adapters/playwright-browser.js";
import { loadConfig } from "../src/config.js";
import * as infra from "../src/goal-infra-recovery.js";
import { startHttpServer } from "../src/http-server.js";
import { createServices } from "../src/mcp-server.js";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return (server.address() as AddressInfo).port;
}
async function close(server: Server) {
  if (!server.listening) return;
  await new Promise<void>(resolve => server.close(() => resolve()));
}

it.runIf(process.platform === "darwin")("T06/T07/T09 one authenticated request keeps the independent admin save going while proof-gated publication stays untouched", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "goal-mixed-"));
  const state = path.join(root, "state");
  const session = randomUUID(), grant = randomUUID(), tunnel = randomUUID();
  const saved = new Set<string>(), writes: string[] = [], providerCalls: string[] = [];
  const form = (field: string) => '<form action="/save-' + field + '" method="post"><select name="' + field +
    '"><option value="off">Off</option><option value="on"' + (saved.has(field) ? ' selected' : '') +
    '>On</option></select><button type="submit">Save</button></form>' +
    (saved.has(field) ? '<output role="status" aria-label="Saved ' + field + '">Saved</output>' : '');
  const ui = createServer((req, res) => {
    const url = req.url;
    if (url === "/fixture-login") {
      res.writeHead(303, { "Set-Cookie": "testid=" + session + "; Path=/; HttpOnly; SameSite=Strict", Location: "/console" });
      res.end(); return;
    }
    if (req.headers.cookie !== "testid=" + session) { res.writeHead(403); res.end(); return; }
    if (req.method === "GET" && url === "/console") {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      res.end('<button aria-label="Local fixture owner">Account</button>' + form("setting") + form("publish")); return;
    }
    if (req.method === "POST" && (url === "/save-setting" || url === "/save-publish")) {
      const field = url.slice("/save-".length);
      let bytes = ""; req.on("data", chunk => { bytes += chunk; });
      req.on("end", () => {
        if (bytes !== field + "=on") { res.writeHead(400); res.end(); return; }
        writes.push(field); saved.add(field);
        res.writeHead(303, { Location: "/console" }); res.end();
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  const reservation = createServer();
  const chrome = new PlaywrightBrowserAdapter(path.join(root, "browser"));
  let node: Awaited<ReturnType<typeof startHttpServer>> | undefined;
  try {
    const offline = await listen(reservation);
    await close(reservation);
    const origin = "http://127.0.0.1:" + await listen(ui);
    await mkdir(state, { mode: 0o700 });
    const policy = path.join(root, "policy.json");
    const workspace = path.join(root, "workspace"); await mkdir(workspace);
    await writeFile(policy, JSON.stringify({ version: 2, mode: "restricted", roots: [workspace], allowExecution: true }));
    const recipe = (field: string) => ({ kind: "browser_apply", session: "managed", sourceUrl: origin + "/console",
      accountControl: "Local fixture owner", expectedControl: "Saved " + field, fieldName: field,
      optionValue: "on", submitUrl: origin + "/save-" + field, saveLabel: "Save" });
    await writeFile(path.join(state, "goal-browser-targets.json"),
      JSON.stringify({ version: 1, targets: { admin: recipe("setting"), publish: recipe("publish") } }), { mode: 0o600 });
    await writeFile(path.join(state, "goal-targets.json"), JSON.stringify({ version: 1, targets: {
      route: { tunnel, origin: { port: offline, path: "/health", service: "local-app" } },
    } }), { mode: 0o600 });
    const inspect = infra.inspectInfraGoal;
    vi.spyOn(infra, "inspectInfraGoal").mockImplementation((action,services,access,directory,_run,bind) =>
      inspect(action, services, access, directory, async (file, args) => {
        expect(file).toBe("cloudflared");
        expect(args).toEqual(["tunnel", "list", "--id", tunnel, "--output", "json"]);
        providerCalls.push(action.kind);
        return { ok: true, stdout: JSON.stringify([{ id: tunnel, deleted_at: null, connections: [] }]), stderr: "" };
      }, bind));
    await chrome.start();
    const tabs = await chrome.listTabs();
    await chrome.navigate(tabs[0]!.id, origin + "/fixture-login");
    const config = loadConfig({ KRAKO_REACH_PROFILE: "desktop", MCP_HOST: "127.0.0.1", MCP_AUTH_TOKEN: grant,
      MCP_DEFAULT_CWD: workspace, KRAKO_REACH_STATE_DIR: state, KRAKO_REACH_POLICY_FILE: policy, KRAKO_REACH_CONSOLE_ENABLED: "true" }, root);
    config.port = 0;
    const services = createServices(config); services.browser = chrome; node = await startHttpServer(config, services);
    const url = "http://127.0.0.1:" + (node.httpServer.address() as AddressInfo).port + config.endpoint;
    const data = { goalId: randomUUID(), steps: [
      { id: "denied", required: false, action: { kind: "external_transfer", resourceId: "private-file" } },
      { id: "registered", action: { kind: "infra_tunnel_created", target: "route" } },
      { id: "connector", after: ["registered"], action: { kind: "infra_tunnel_connected", target: "route" } },
      { id: "origin", action: { kind: "infra_origin_health", target: "route" } },
      { id: "admin", action: { kind: "browser_apply", target: "admin" } },
      { id: "publish", after: ["connector", "origin", "admin"], action: { kind: "browser_apply", target: "publish" } },
    ], reportedDenials: [{ stepId: "denied", reason: "external_safety" }] };
    const reply = await fetch(url, { method: "POST", headers: {
      Authorization: "Bearer " + grant, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "reach_goal_reconcile", arguments: data } }) });
    expect(reply.status).toBe(200);
    const message = await reply.json();
    expect(message.result.isError).not.toBe(true);
    const report = message.result.structuredContent;
    expect(report).toMatchObject({ status: "incomplete", humanSteps: [], verifiedRequired: 2, totalRequired: 5 });
    expect(report.steps).toMatchObject([
      { id: "denied", state: "blocked", source: "host_report" }, { id: "registered", state: "verified" },
      { id: "connector", code: "tunnel_no_active_connector" }, { id: "origin", code: "origin_unavailable" },
      { id: "admin", code: "browser_saved_setting_verified" }, { id: "publish", code: "prerequisite_unverified", ledger: null },
    ]);
    expect(writes).toEqual(["setting"]); expect([...saved]).toEqual(["setting"]);
    expect(providerCalls).toContain("infra_tunnel_created"); expect(providerCalls).toContain("infra_tunnel_connected");
  } finally {
    vi.restoreAllMocks(); await node?.close(); await chrome.stop(true);
    await close(reservation); await close(ui); await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
}, 45000);
