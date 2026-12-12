import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { manageWorkspacePolicy } from "../src/workspace-policy-management.js";
import { freePort, launchHost, stopHost } from "./helpers/restart-host.js";

type ToolData = Record<string, any>;
const data = (value: Awaited<ReturnType<Client["callTool"]>>): ToolData => value.structuredContent as ToolData;

async function enroll(base: string, approval: string, name: string) {
  const redirect = "https://example.test/owner-fixture/" + encodeURIComponent(name);
  const registration = await fetch(base + "/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      client_name: name, scope: "mcp:tools" }),
  });
  expect(registration.status).toBe(201);
  const client = await registration.json() as { client_id: string };
  const verifier = randomBytes(48).toString("base64url");
  const approved = await fetch(base + "/authorize", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, redirect: "manual",
    body: new URLSearchParams({
      client_id: client.client_id, redirect_uri: redirect, response_type: "code",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      scope: "mcp:tools", state: randomUUID(), resource: base + "/mcp", access_key: approval,
    }),
  });
  expect(approved.status).toBe(303);
  const callback = new URL(approved.headers.get("location")!);
  const response = await fetch(base + "/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: client.client_id,
      code: callback.searchParams.get("code")!, code_verifier: verifier, redirect_uri: redirect, resource: base + "/mcp" }),
  });
  expect(response.status).toBe(200);
  return { ...client, ...await response.json() as { access_token: string; refresh_token: string } };
}

it.each(["existing", "create"])("keeps exact owner grants (%s root) across real Node restart and independent OAuth clients, then enforces revocation", async rootMode => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-managed-policy-http-"));
  const workspace = path.join(root, "workspace"), project = path.join(root, "project");
  const outside = path.join(root, "other-project"), policyFile = path.join(root, "policy.json");
  for (const directory of [workspace, ...(rootMode === "existing" ? [project] : []), outside]) await mkdir(directory);
  if (rootMode === "existing") await writeFile(path.join(project, "original.txt"), "original-project-evidence");
  await writeFile(policyFile, JSON.stringify({ version: 2, mode: "restricted", roots: [workspace], allowExecution: true }), { mode: 0o600 });
  const port = await freePort(), token = randomUUID(), approval = randomUUID(), base = "http://127.0.0.1:" + port;
  const options = { port, token, environment: {
    KRAKO_REACH_PROFILE: "server", KRAKO_REACH_POLICY_FILE: policyFile,
    MCP_DEFAULT_CWD: workspace, MCP_OAUTH_ENABLED: "true", MCP_OAUTH_APPROVAL_KEY: approval,
    MCP_PUBLIC_URL: base, MCP_OAUTH_STATE_FILE: path.join(root, "oauth.json"),
  } };
  let host = await launchHost(root, options);
  const clients: Client[] = [];
  const connect = async (bearer: string, name: string) => {
    const client = new Client({ name, version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      requestInit: { headers: { Authorization: "Bearer " + bearer } },
    }));
    clients.push(client);
    return client;
  };
  const call = (client: Client, name: string, arguments_: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: arguments_ });
  const command = async (action: "grant" | "revoke", createRoot = false) => {
    const status = await manageWorkspacePolicy({ action: "status", policyFile }) as { revision: string };
    return manageWorkspacePolicy({ action, policyFile, path: project, approvePath: project, expectedRevision: status.revision, createRoot });
  };
  try {
    // These are real OAuth clients on an isolated server, not claims about hosted ChatGPT/Claude UI.
    const firstGrant = await enroll(base, approval, "conversation-fixture");
    const secondGrant = await enroll(base, approval, "scheduled-client-fixture");
    let first = await connect(firstGrant.access_token, "first-conversation");
    const second = await connect(secondGrant.access_token, "independent-client");
    expect((await call(first, "list_directory", { path: project })).isError).toBe(true);
    const before = data(await call(first, "reach_workspace_policy"));
    const otherPrincipal = data(await call(second, "reach_workspace_policy"));
    expect(before.principal.method).toBe("oauth");
    expect(otherPrincipal.principal.id).not.toBe(before.principal.id);
    const nodeId = before.node.id;
    const oauthBefore = JSON.parse(await readFile(path.join(root, "oauth.json"), "utf8"));

    await command("grant", rootMode === "create");
    expect(JSON.parse(await readFile(path.join(root, "oauth.json"), "utf8"))).toEqual(oauthBefore);
    const after = data(await call(first, "reach_workspace_policy", { includeHistory: true }));
    expect(after.policy.current).toBe(true);
    expect(after.policy.roots).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: project, identityPersistent: true, state: "ready" }),
    ]));
    expect(after.history.entries[0]).toMatchObject({ action: "grant", approvedPath: project });
    expect(after.principal.id).toBe(before.principal.id);
    if (rootMode === "create") {
      expect((await call(first, "write_file", { path: path.join(project, "original.txt"), content: "original-project-evidence" })).isError).not.toBe(true);
      expect((await call(first, "list_directory", { path: root })).isError).toBe(true);
    }
    expect((await call(first, "read_file", { path: path.join(project, "original.txt") })).isError).not.toBe(true);
    expect((await call(first, "write_file", { path: path.join(project, "probe.txt"), content: "verified-probe" })).isError).not.toBe(true);
    expect(await readFile(path.join(project, "probe.txt"), "utf8")).toBe("verified-probe");
    expect(data(await call(first, "exec_command", { cmd: "pwd", workdir: project, yieldTimeMs: 1000 }))).toMatchObject({ exitCode: 0 });
    expect((await call(first, "list_directory", { path: outside })).isError).toBe(true);
    expect((await call(second, "list_directory", { path: project })).isError).not.toBe(true);
    const reconnect = await connect(firstGrant.access_token, "new-conversation-connection");
    expect(data(await call(reconnect, "reach_workspace_policy")).node.id).toBe(nodeId);
    const newRevision = after.policy.revision;
    for (const client of clients.splice(0)) await client.close();

    // A different actual Node PID loads the existing policy, identity and OAuth state.
    const oldPid = host.child.pid;
    await stopHost(host.child, "SIGTERM");
    host = await launchHost(root, options);
    expect(host.child.pid).not.toBe(oldPid);
    first = await connect(firstGrant.access_token, "after-node-restart");
    const restarted = data(await call(first, "reach_workspace_policy"));
    expect(restarted.node.id).toBe(nodeId);
    expect(restarted.policy.revision).toBe(newRevision);
    expect(restarted.principal.id).toBe(before.principal.id);
    expect((await call(first, "read_file", { path: path.join(project, "probe.txt") })).isError).not.toBe(true);
    const schedule = await connect(secondGrant.access_token, "after-restart-scheduled-client");
    expect((await call(schedule, "list_directory", { path: project })).isError).not.toBe(true);

    await command("revoke");
    for (const name of ["list_directory", "read_file", "write_file", "exec_command"]) {
      const args = name === "exec_command" ? { cmd: "pwd", workdir: project } :
        name === "list_directory" ? { path: project } :
        { path: path.join(project, "probe.txt"), ...(name === "write_file" ? { content: "must-not-write" } : {}) };
      const denied = await call(first, name, args);
      expect(denied.isError, name).toBe(true);
      expect(data(denied).errorDetails).toMatchObject({ code: "WORKSPACE_DENIED", scopeReason: "outside_workspace" });
    }
    expect(await readFile(path.join(project, "probe.txt"), "utf8")).toBe("verified-probe");
    expect((await call(first, "list_directory", { path: workspace })).isError).not.toBe(true);
    expect((await call(first, "read_file", { path: policyFile })).isError).toBe(true);

    // File authorization cannot revive a revoked OAuth credential.
    const revoked = await fetch(base + "/revoke", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: firstGrant.client_id, token: firstGrant.access_token, token_type_hint: "access_token" }),
    });
    expect(revoked.status).toBe(200);
    await command("grant");
    const rejected = await fetch(base + "/mcp", {
      method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer " + firstGrant.access_token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(rejected.status).toBe(401);
    expect((await call(schedule, "list_directory", { path: project })).isError).not.toBe(true);
    const audit = (await readFile(path.join(root, "state", "audit.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(audit.filter(event => event.action === "policy_changed").length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(audit)).not.toContain(firstGrant.access_token);
  } finally {
    for (const client of clients) await client.close().catch(() => undefined);
    await stopHost(host.child, "SIGTERM");
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
