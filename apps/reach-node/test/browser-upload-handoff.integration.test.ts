import { mkdtemp, mkdir, lstat, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { startHttpServer } from "../src/http-server.js";
import { createServices } from "../src/mcp-server.js";

const files = [
  { name: "synthetic-paper.pdf", sha256: "a".repeat(64) },
  { name: "synthetic-source.tex", sha256: "b".repeat(64) },
];
const intent = {
  destination: "https://files.example.test/submit/private-draft-12/addfiles",
  browserSession: "synthetic-profile-A", accountScope: "synthetic-site-account-A", files,
};
const statusTool = "browser_upload_status", handoff = "browser_upload_handoff";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const clean of cleanup.splice(0).reverse()) await clean(); });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-upload-handoff-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace"), state = path.join(root, "state"), policy = path.join(root, "policy.json");
  await mkdir(workspace);
  await writeFile(policy, JSON.stringify({ version: 2, mode: "restricted", roots: [workspace], allowExecution: false }), { mode: 0o600 });
  return { root, state, workspace, policy };
}

async function start(f: Awaited<ReturnType<typeof fixture>>, token = "synthetic-host-auth-A", profile = "desktop", consoleEnabled?: boolean) {
  const config = loadConfig({ KRAKO_REACH_PROFILE: profile, MCP_HOST: "127.0.0.1", MCP_AUTH_TOKEN: token,
    MCP_DEFAULT_CWD: f.workspace, KRAKO_REACH_POLICY_FILE: f.policy, KRAKO_REACH_STATE_DIR: f.state,
    MCP_OAUTH_STATE_FILE: path.join(f.root, "oauth.json"),
    ...(consoleEnabled === undefined ? {} : { KRAKO_REACH_CONSOLE_ENABLED: String(consoleEnabled) }) }, f.root);
  config.port = 0;
  const services = createServices(config);
  const browser = services.browser, browserStart = browser && vi.spyOn(browser, "start"), browserTabs = browser && vi.spyOn(browser, "listTabs");
  const server = await startHttpServer(config, services);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await server.close(); } };
  cleanup.push(close);
  const address = server.httpServer.address();
  if (!address || typeof address === "string") throw Error("Missing fixture listener");
  const endpoint = "http://127.0.0.1:" + address.port + config.endpoint;
  let requestId = 0;
  const rpc = async (method: string, params: Record<string, unknown>, authorized = true) => {
    const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(authorized ? { Authorization: "Bearer " + token } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }) });
    return { http: response.status, body: await response.json() };
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await rpc("tools/call", { name, arguments: args });
    expect(response.http).toBe(200);
    expect(response.body.error).toBeUndefined();
    expect(response.body.result.isError).not.toBe(true);
    return response.body.result.structuredContent as Record<string, unknown>;
  };
  return { close, rpc, call, browserStart, browserTabs, endpoint };
}

it("claims a host handoff only once across concurrent HTTP request IDs, reordered files and Node restarts", async () => {
  const f = await fixture(), node = await start(f);
  const listing = await node.rpc("tools/list", {});
  const listed = listing.body.result.tools as { name: string; annotations: { readOnlyHint: boolean; openWorldHint: boolean } }[];
  expect(listed.find(x => x.name === statusTool)?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
  expect(listed.find(x => x.name === handoff)?.annotations.readOnlyHint).toBe(false);
  expect((await node.rpc("tools/call", { name: handoff, arguments: { ...intent, mode: "claim" } }, false)).http).toBe(401);
  for (const anchor of ["#", "#attachments"]) {
    const invalid = await node.rpc("tools/call", { name: handoff, arguments: { ...intent, destination: intent.destination + anchor, mode: "claim" } });
    expect(Boolean(invalid.body.error || invalid.body.result?.isError)).toBe(true);
  }
  const initial = await node.call(statusTool, intent);
  expect(initial).toMatchObject({ status: "unclaimed", requestHostHandoff: false, uploadVerified: false });
  const store = path.join(f.state, "browser-uploads");
  await expect(lstat(store)).rejects.toHaveProperty("code", "ENOENT");

  const claims = await Promise.all(Array.from({ length: 8 }, (_, n) =>
    node.call(handoff, { ...intent, files: n % 2 ? [...files].reverse() : [...files, files[0]], mode: "claim" })));
  expect(claims.filter(x => x.requestHostHandoff)).toHaveLength(1);
  expect(claims.filter(x => x.status === "needs_external_request")).toHaveLength(1);
  expect(claims.filter(x => x.status === "awaiting_external_receipt")).toHaveLength(7);
  expect(new Set(claims.map(x => x.checkpointId))).toEqual(new Set([initial.checkpointId]));
  expect(claims.every(x => x.uploadVerified === false)).toBe(true);
  expect(node.browserStart).not.toHaveBeenCalled();
  expect(node.browserTabs).not.toHaveBeenCalled();
  await node.close();

  const reopened = await start(f);
  const state = await reopened.call(statusTool, intent);
  expect(state).toMatchObject({ checkpointId: initial.checkpointId, status: "awaiting_external_receipt", requestHostHandoff: false });
  expect((await reopened.call(handoff, { ...intent, mode: "claim" })).requestHostHandoff).toBe(false);
  const [marker] = await readdir(store);
  expect(marker).toBe(String(initial.checkpointId) + ".claimed");
  expect((await lstat(store)).mode & 0o777).toBe(0o700);
  expect((await lstat(path.join(store, marker!))).mode & 0o777).toBe(0o600);
  const persisted = marker + await readFile(path.join(store, marker!), "utf8") + await readFile(path.join(f.state, "audit.jsonl"), "utf8");
  for (const privateData of [intent.destination, "private-draft-12", intent.browserSession, intent.accountScope, files[0]!.sha256, files[0]!.name, "synthetic-host-auth-A"])
    expect(persisted).not.toContain(privateData);
  expect(reopened.browserStart).not.toHaveBeenCalled();
});

it("recognizes a prior/uncertain request and preserves a denial without accepting a caller's receipt", async () => {
  const f = await fixture(), node = await start(f);
  expect(await node.call(handoff, { ...intent, mode: "record_pending" })).toMatchObject({
    status: "awaiting_external_receipt", requestHostHandoff: false, uploadVerified: false,
  });
  const claimedSuccess = await node.rpc("tools/call", { name: handoff, arguments: { ...intent, mode: "claim", uploadVerified: true } });
  expect(Boolean(claimedSuccess.body.error || claimedSuccess.body.result?.isError)).toBe(true);
  const deny = await node.call(handoff, { ...intent, mode: "record_denial" });
  expect(deny).toMatchObject({ status: "external_denial_reported", requestHostHandoff: false, uploadVerified: false });
  await node.close();
  const reopened = await start(f);
  for (const mode of ["claim", "record_pending", "record_denial"]) {
    expect(await reopened.call(handoff, { ...intent, mode })).toMatchObject({ checkpointId: deny.checkpointId, status: "external_denial_reported", requestHostHandoff: false });
  }
  expect(await reopened.call(statusTool, intent)).toMatchObject({ status: "external_denial_reported", uploadVerified: false });
});

it("isolates destination paths, browser/account scope, selected names/bytes and admitted credential", async () => {
  const f = await fixture(), node = await start(f);
  const seen = new Set<unknown>();
  for (const variant of [intent, { ...intent, destination: intent.destination.replace("12", "13") },
    { ...intent, destination: intent.destination + "?draftRevision=2" },
    { ...intent, destination: "https://localhost:8443/draft/one/attach" },
    { ...intent, browserSession: "other-profile" }, { ...intent, accountScope: "other-account" },
    { ...intent, files: [{ ...files[0]!, sha256: "c".repeat(64) }, files[1]!] },
    { ...intent, files: [{ ...files[0]!, name: "different.pdf" }, files[1]!] }]) {
    const result = await node.call(handoff, { ...variant, mode: "claim" });
    expect(result.requestHostHandoff).toBe(true);
    expect(seen.has(result.checkpointId)).toBe(false);
    seen.add(result.checkpointId);
  }
  await node.close();
  const rotated = await start(f, "synthetic-host-auth-B");
  expect(await rotated.call(statusTool, intent)).toMatchObject({ status: "unclaimed", requestHostHandoff: false });
  const next = await rotated.call(handoff, { ...intent, mode: "claim" });
  expect(next.requestHostHandoff).toBe(true);
  expect(seen.has(next.checkpointId)).toBe(false);
  await rotated.close();
  const serverProfile = await start(f, "synthetic-host-auth-B", "server");
  const inventory = (await serverProfile.rpc("tools/list", {})).body.result.tools.map((x: { name: string }) => x.name);
  expect(inventory).not.toContain(handoff);
  expect(inventory).not.toContain(statusTool);
});

it("retains uncertainty after a caller loses the winning HTTP response and never reopens the host request", async () => {
  const f = await fixture(), token = "synthetic-lost-reply", node = await start(f, token);
  // Discard the response body at the transport: no host consumed a permission decision.
  const httpStatus = await new Promise<number | undefined>((resolve, reject) => {
    const sent = request(node.endpoint, { method: "POST", headers: { "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", Authorization: "Bearer " + token } }, response => {
      response.destroy();
      resolve(response.statusCode);
    });
    sent.on("error", reject);
    sent.end(JSON.stringify({ jsonrpc: "2.0", id: "lost-reply", method: "tools/call",
      params: { name: handoff, arguments: { ...intent, mode: "claim" } } }));
  });
  expect(httpStatus).toBe(200);
  await node.close();
  const reopened = await start(f, token);
  expect(await reopened.call(statusTool, intent)).toMatchObject({ status: "awaiting_external_receipt", requestHostHandoff: false });
  expect(await reopened.call(handoff, { ...intent, mode: "claim" })).toMatchObject({ status: "awaiting_external_receipt", requestHostHandoff: false, uploadVerified: false });
  expect(reopened.browserTabs).not.toHaveBeenCalled();
});

it("never requests a handoff without persistent device identity or after policy withdrawal", async () => {
  const f = await fixture(), noIdentity = await start(f, "synthetic-host-auth-A", "desktop", false);
  expect(await noIdentity.call(handoff, { ...intent, mode: "claim" })).toMatchObject({
    status: "checkpoint_unavailable", requestHostHandoff: false, uploadVerified: false,
  });
  await expect(lstat(path.join(f.state, "browser-uploads"))).rejects.toHaveProperty("code", "ENOENT");
  await noIdentity.close();
  const node = await start(f);
  const input = { ...intent, mode: "claim" };
  await writeFile(f.policy, JSON.stringify({ version: 2, mode: "full" }));
  for (const [tool, args] of [[statusTool, intent], [handoff, input]] as const) {
    const response = await node.rpc("tools/call", { name: tool, arguments: args });
    expect(response.body.result.isError).toBe(true);
    expect(response.body.result.structuredContent.errorDetails.code).toBe("POLICY_CHANGED");
  }
  await expect(lstat(path.join(f.state, "browser-uploads"))).rejects.toHaveProperty("code", "ENOENT");
});
