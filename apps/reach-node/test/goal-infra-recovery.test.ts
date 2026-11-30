import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { infraActionSchema, inspectInfraGoal } from "../src/goal-infra-recovery.js";
import { WorkspacePolicy } from "../src/workspace-policy.js";
import type { McpServices } from "../src/mcp-server.js";
import type { z } from "zod";

const execute = promisify(execFile);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture(config: Record<string, unknown>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "goal-infra-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const state = path.join(dir, "private state");
  const workspace = path.join(dir, "workspace");
  await mkdir(state, { mode: 0o700 }); await mkdir(workspace);
  const settings = path.join(dir, "policy.json");
  const allow = async (value: boolean) => writeFile(settings, JSON.stringify({ version: 2, mode: "restricted", roots: [workspace], allowExecution: value }));
  await allow(true);
  const policy = new WorkspacePolicy(loadConfig({ MCP_AUTH_TOKEN: randomUUID(), KRAKO_REACH_POLICY_FILE: settings, KRAKO_REACH_STATE_DIR: state }, dir));
  const registry = path.join(state, "goal-targets.json");
  const register = (entry: Record<string, unknown>) => writeFile(registry,
    JSON.stringify({ version: 1, targets: { example: entry } }), { mode: 0o600 });
  await register(config);
  const inspect = (kind: z.infer<typeof infraActionSchema>["kind"], run?: Parameters<typeof inspectInfraGoal>[4]) =>
    inspectInfraGoal({ kind, target: "example" }, {} as McpServices, policy, state, run);
  return { dir, state, allow, register, registry, inspect };
}

async function httpFixture(initial: string) {
  let service = initial;
  let status = 200;
  let health = "ok";
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url!);
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ status: health, service }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const close = async () => { if (server.listening) { server.close(); await once(server, "close"); } };
  cleanup.push(close);
  return { port, requests, close, reply: (code: number, state = "ok") => { status = code; health = state; }, identify: (id: string) => { service = id; } };
}

it("T08 verifies the registered port and service identity despite an unrelated successful listener", async () => {
  const unrelated = await httpFixture("unrelated");
  const intended = await httpFixture("wrong-app");
  const f = await fixture({ origin: { port: intended.port, path: "/health", service: "expected-app" } });
  expect(await f.inspect("infra_origin_health")).toEqual({ state: "failed", code: "origin_identity_mismatch" });
  intended.identify("expected-app");
  expect(await f.inspect("infra_origin_health")).toEqual({ state: "verified", code: "origin_health_verified" });
  await intended.close();
  expect((await fetch("http://127.0.0.1:" + unrelated.port + "/health")).status).toBe(200);
  expect(await f.inspect("infra_origin_health")).toEqual({ state: "pending", code: "origin_unavailable" });
  expect(unrelated.requests).toEqual(["/health"]);
  expect(intended.requests).toEqual(["/health", "/health"]);
});

it("classifies transient health, explicit refusal and an incorrect registered endpoint separately", async () => {
  const live = await httpFixture("expected-app");
  const f = await fixture({ origin: { port: live.port, path: "/health", service: "expected-app" } });
  for (const code of [408, 429, 503]) {
    live.reply(code);
    expect(await f.inspect("infra_origin_health")).toEqual({ state: "pending", code: "origin_unavailable" });
  }
  live.reply(200, "starting");
  expect(await f.inspect("infra_origin_health")).toEqual({ state: "pending", code: "origin_unavailable" });
  for (const code of [401, 403]) {
    live.reply(code);
    expect(await f.inspect("infra_origin_health")).toEqual({ state: "blocked", code: "origin_access_denied" });
  }
  for (const code of [302, 404]) {
    live.reply(code);
    expect(await f.inspect("infra_origin_health")).toEqual({ state: "failed", code: "origin_endpoint_unexpected_status" });
  }
  live.reply(200);
  expect(await f.inspect("infra_origin_health")).toEqual({ state: "verified", code: "origin_health_verified" });
  expect(live.requests).toHaveLength(9);
});

it("T07 verifies a tunnel's registration independently from active connections and origin health", async () => {
  const id = randomUUID();
  const origin = await httpFixture("expected-app");
  await origin.close();
  const f = await fixture({ tunnel: id, origin: { port: origin.port, path: "/health", service: "expected-app" } });
  let record = { id, deleted_at: "0001-01-01T00:00:00Z", connections: [] as { id: string; is_pending_reconnect: boolean }[] };
  const list = async (tool: string, args: string[]) => {
    expect(tool).toBe("cloudflared");
    expect(args).toEqual(["tunnel", "list", "--id", id, "--output", "json"]);
    return { ok: true, stdout: JSON.stringify([record]), stderr: "" };
  };
  expect((await f.inspect("infra_tunnel_created", list)).state).toBe("verified");
  expect(await f.inspect("infra_tunnel_connected", list)).toEqual({ state: "pending", code: "tunnel_no_active_connector" });
  expect((await f.inspect("infra_origin_health")).state).toBe("pending");
  record.connections = [{ id: randomUUID(), is_pending_reconnect: true }];
  expect((await f.inspect("infra_tunnel_connected", list)).state).toBe("pending");
  record.connections[0]!.is_pending_reconnect = false;
  expect((await f.inspect("infra_tunnel_connected", list)).state).toBe("verified");
  record = { ...record, id: randomUUID() };
  expect((await f.inspect("infra_tunnel_created", list)).state).toBe("failed");
});

it("T05 only trusts independently pinned OpenSSH hosts and sends no credential or remote command", async ctx => {
  const f = await fixture({});
  const listen = await httpFixture("port-reservation");
  await listen.close();
  const port = listen.port;
  await f.register({ ssh: { address: "127.0.0.1", port } });
  const file = path.join(f.state, "goal-ssh-known_hosts");
  let invoked = false;
  const unread = async () => { invoked = true; throw new Error("not expected"); };
  expect((await f.inspect("infra_ssh_trust", unread)).code).toBe("ssh_pin_required");
  expect(invoked).toBe(false);
  const key = path.join(f.dir, "host");
  const bad = path.join(f.dir, "different");
  const config = path.join(f.dir, "sshd_config");
  await execute("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  await execute("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", bad]);
  await writeFile(config, [
    "ListenAddress 127.0.0.1", "Port " + port, "HostKey " + key, "PidFile " + path.join(f.dir, "sshd.pid"),
    "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no", "AuthorizedKeysFile none", "",
  ].join("\n"));
  try { await execute("/usr/sbin/sshd", ["-t", "-f", config]); }
  catch (error) {
    if (process.env.GITHUB_ACTIONS === "true" && process.platform === "linux") throw error;
    ctx.skip("A local OpenSSH server suitable for a nonprivileged test is unavailable");
    return;
  }
  const daemon = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", config], { stdio: ["ignore", "ignore", "pipe"] });
  const closed = once(daemon, "exit");
  cleanup.push(async () => { daemon.kill(); await closed; });
  await Promise.race([once(daemon.stderr, "data"), closed]);
  const pin = async (pubkey: string) => writeFile(file, "[127.0.0.1]:" + port + " " + await readFile(pubkey + ".pub", "utf8"), { mode: 0o600 });
  await pin(bad);
  expect(await f.inspect("infra_ssh_trust")).toEqual({ state: "needs_user", code: "ssh_pin_mismatch" });
  await pin(key);
  expect(await f.inspect("infra_ssh_trust")).toEqual({ state: "verified", code: "ssh_host_key_verified" });
  await writeFile(file, "", { mode: 0o600 });
  expect((await f.inspect("infra_ssh_trust")).state).toBe("needs_user");
  expect(await readFile(file, "utf8")).toBe("");
  await chmod(file, 0o644);
  expect(await f.inspect("infra_ssh_trust")).toEqual({ state: "blocked", code: "ssh_pin_store_unavailable" });
});

async function dnsServer(initial: string[], authoritative: boolean) {
  const server = createSocket("udp4");
  let names = initial;
  let flags = authoritative ? 0x8000 : 0x8180;
  let authoritySection = authoritative;
  let count = 0;
  const name = (value: string) => Buffer.concat([...value.split(".").map(x => Buffer.from(String.fromCharCode(x.length) + x)), Buffer.from([0])]);
  server.on("message", (query, client) => {
    count++;
    let offset = 12;
    while (query[offset]) offset += query[offset]! + 1;
    const question = query.subarray(12, offset + 5);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(query.readUInt16BE(0), 0);
    header.writeUInt16BE(flags, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(names.length, authoritySection ? 8 : 6);
    const records = names.map(value => {
      const target = name(value);
      const rr = Buffer.from([0xc0,12,0,2,0,1,0,0,0,30,0,target.length]);
      return Buffer.concat([rr,target]);
    });
    server.send(Buffer.concat([header, question, ...records]), client.port, client.address);
  });
  server.bind(0, "127.0.0.1"); await once(server, "listening");
  cleanup.push(async () => { server.close(); await once(server, "close"); });
  return { address: { address: "127.0.0.1", port: server.address().port },
    set: (next: string[]) => { names = next; }, mode: (value: number, authority: boolean) => { flags = value; authoritySection = authority; }, count: () => count };
}

it("T12 distinguishes parent misdelegation, recursive propagation, and agreement using separate DNS servers", async () => {
  const expected = ["one.example.test", "two.example.test"];
  const parent = await dnsServer(expected, true);
  const resolver = await dnsServer(["old.example.test"], false);
  const f = await fixture({ dns: { zone: "app.example.test", expected, parent: parent.address, recursive: [resolver.address] } });
  expect(await f.inspect("infra_dns_delegation")).toEqual({ state: "pending", code: "dns_propagating" });
  resolver.set([...expected].reverse());
  expect(await f.inspect("infra_dns_delegation")).toEqual({ state: "verified", code: "dns_delegation_verified" });
  parent.set(["wrong.example.test"]);
  expect(await f.inspect("infra_dns_delegation")).toEqual({ state: "failed", code: "dns_delegation_mismatch" });
  expect(parent.count()).toBe(3);
  expect(resolver.count()).toBe(2);
  parent.set(expected);
  resolver.mode(0x8100, false); // No recursion available.
  expect((await f.inspect("infra_dns_delegation")).code).toBe("dns_resolver_unavailable");
  resolver.mode(0x8183, false); resolver.set([]); // Negative response cached at a recursor.
  expect((await f.inspect("infra_dns_delegation")).code).toBe("dns_recursive_not_visible");
  parent.mode(0x8000, false); // A non-authoritative answer cannot establish parent delegation.
  expect((await f.inspect("infra_dns_delegation")).code).toBe("dns_parent_unavailable");
  parent.mode(0x8403, true); parent.set([]); // Authoritative NXDOMAIN.
  expect((await f.inspect("infra_dns_delegation")).code).toBe("dns_delegation_missing");
});

it("refuses caller addresses, revoked policy and unsafe operator files before any request", async () => {
  const live = await httpFixture("service");
  const f = await fixture({ origin: { port: live.port, path: "/health", service: "service" } });
  expect(infraActionSchema.safeParse({ kind: "infra_origin_health", target: "example", url: "http://elsewhere" }).success).toBe(false);
  await chmod(f.registry, 0o644);
  expect((await f.inspect("infra_origin_health")).state).toBe("blocked");
  await chmod(f.registry, 0o600);
  await f.allow(false);
  expect((await f.inspect("infra_origin_health")).code).toBe("host_probe_policy_denied");
  expect(live.requests).toEqual([]);
});
