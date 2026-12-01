import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readPrivateGoalFile } from "./goal-target-file.js";
import { get } from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import type { GoalObservation } from "./goal-observation.js";
import type { McpServices } from "./mcp-server.js";
import type { WorkspacePolicy } from "./workspace-policy.js";

const slug = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const port = z.number().int().min(1).max(65535);
const peer = z.object({ address: z.string().refine(value => isIP(value) !== 0), port }).strict();
const dnsName = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*\.?$/i);
const origin = z.object({
  port, path: z.string().max(200).regex(/^\/[a-zA-Z0-9_/-]*$/), service: slug,
}).strict();
const dns = z.object({
  zone: dnsName, expected: z.array(dnsName).min(1).max(16),
  parent: peer, recursive: z.array(peer).min(1).max(3),
}).strict().refine(config => !config.recursive.some(entry => entry.address === config.parent.address && entry.port === config.parent.port),
  "Use separate parent and recursive DNS sources.");
const target = z.object({
  ssh: peer.optional(), origin: origin.optional(), dns: dns.optional(), tunnel: z.uuid().optional(),
}).strict();
const registry = z.object({ version: z.literal(1), targets: z.record(slug, target) }).strict();

export const infraActionSchema = z.object({
  kind: z.enum(["infra_ssh_trust", "infra_origin_health", "infra_dns_delegation", "infra_tunnel_created", "infra_tunnel_connected"]),
  target: slug,
}).strict();

type Action = z.infer<typeof infraActionSchema>;
type CommandResult = { stdout: string; stderr: string; ok: boolean; missingTool?: boolean };
type Runner = (executable: string, args: string[]) => Promise<CommandResult>;
const observe = (state: GoalObservation["state"], code: string): GoalObservation => ({ state, code });
const runCommand: Runner = (file, args) => new Promise(resolve => {
  execFile(file, args, { encoding: "utf8", timeout: 4500, maxBuffer: 64 * 1024,
    env: { ...(file === "cloudflared" ? process.env : {}), PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" },
  }, (error, stdout, stderr) => resolve({ stdout, stderr, ok: !error, missingTool: (error as NodeJS.ErrnoException | null)?.code === "ENOENT" }));
});

async function inspectOrigin(reg: z.infer<typeof origin>): Promise<GoalObservation> {
  // A peer may lie about health. Bind the observation to the configured loopback endpoint AND service ID.
  return new Promise(resolve => {
    const request = get({ hostname: "127.0.0.1", port: reg.port, path: reg.path, agent: false,
      signal: AbortSignal.timeout(1800), headers: { Accept: "application/json" },
    }, response => {
      const invalid = () => resolve(observe("failed", "origin_identity_mismatch"));
      const status = response.statusCode ?? 0;
      if (status !== 200) {
        if (status === 401 || status === 403) resolve(observe("blocked", "origin_access_denied"));
        else if (status === 408 || status === 429 || status >= 500) resolve(observe("pending", "origin_unavailable"));
        else resolve(observe("failed", "origin_endpoint_unexpected_status"));
        response.destroy();
        return;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")) {
        invalid(); response.destroy(); return;
      }
      const data: Buffer[] = [];
      let length = 0;
      response.on("error", () => resolve(observe("pending", "origin_unavailable")));
      response.on("data", (bytes: Buffer) => {
        length += bytes.length;
        if (length > 8192) { invalid(); response.destroy(); return; }
        data.push(bytes);
      });
      response.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(data).toString("utf8"));
          if (body?.service !== reg.service || typeof body.status !== "string") invalid();
          else if (body.status === "ok") resolve(observe("verified", "origin_health_verified"));
          else resolve(observe("pending", "origin_unavailable"));
        } catch { invalid(); }
      });
    });
    request.once("error", () => resolve(observe("pending", "origin_unavailable")));
  });
}

async function inspectHost(reg: z.infer<typeof peer>, directory: string, run: Runner): Promise<GoalObservation> {
  const known = "goal-ssh-known_hosts";
  try { await readPrivateGoalFile(directory, known); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? observe("needs_user", "ssh_pin_required")
      : observe("blocked", "ssh_pin_store_unavailable");
  }
  const knownPath = path.join(directory, known);
  if (/["\\$\r\n]/.test(knownPath)) return observe("blocked", "ssh_pin_path_unsupported");
  // Reuse transfer's strict, batch-only transport policy. This probe never sends an identity or opens a shell.
  const args = ["-F", "/dev/null", "-vv", "-N", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "UpdateHostKeys=no", "-o", "GlobalKnownHostsFile=/dev/null", "-o", "IdentityAgent=none",
    "-o", 'UserKnownHostsFile="' + knownPath.replaceAll("%", "%%") + '"', "-o", "PreferredAuthentications=none",
    "-o", "IdentityFile=none", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ForwardAgent=no",
    "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=2", "-l", "reach-host-probe", "-p", String(reg.port), reg.address];
  const { stderr, missingTool } = await run("/usr/bin/ssh", args);
  if (missingTool) return observe("blocked", "ssh_probe_tool_missing");
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY/i.test(stderr)) return observe("needs_user", "ssh_pin_mismatch");
  if (/No [\w-]+ host key is known/i.test(stderr)) {
    return observe("needs_user", "ssh_pin_required");
  }
  // The second line follows verification of the peer's key-exchange signature. User login is outside this check.
  if (/^debug1: Host '[^'\n]+' is known and matches the [\w-]+ host key\.\r?$/m.test(stderr) &&
      /^debug1: SSH2_MSG_NEWKEYS received\r?$/m.test(stderr)) return observe("verified", "ssh_host_key_verified");
  return observe("pending", "ssh_handshake_unconfirmed");
}

const canonicalName = (name: string) => name.toLowerCase().replace(/\.$/, "");
async function inspectDns(reg: z.infer<typeof dns>, run: Runner): Promise<GoalObservation> {
  async function query(server: z.infer<typeof peer>, parent: boolean): Promise<string[] | "missing_tool" | undefined> {
    // The parent returns a delegation in the authority (referral) section. A recursor must return an answer.
    const args = ["@" + server.address, "-p", String(server.port), reg.zone, "NS",
      parent ? "+norecurse" : "+recurse", "+time=1", "+tries=1", "+noall", "+comments", "+question", "+answer", ...(parent ? ["+authority"] : [])];
    const result = await run("/usr/bin/dig", args);
    if (result.missingTool) return "missing_tool";
    const flags = /^;; flags: ([^;]*);/m.exec(result.stdout)?.[1]?.trim().split(/\s+/) ?? [];
    const question = /^;([^\s;]+)\s+IN\s+NS\s*$/mi.exec(result.stdout);
    if (!result.ok || !/status: (NOERROR|NXDOMAIN),/.test(result.stdout) || !flags.includes("qr") ||
        !question?.[1] || canonicalName(question[1]) !== canonicalName(reg.zone)) return;
    if (parent ? flags.includes("rd") : !(flags.includes("rd") && flags.includes("ra"))) return;
    let section = "";
    const names: string[] = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      if (line.startsWith(";; ")) { section = line.trim(); continue; }
      const authoritativeAnswer = section === ";; ANSWER SECTION:" && flags.includes("aa");
      const validSection = parent ? section === ";; AUTHORITY SECTION:" || authoritativeAnswer : section === ";; ANSWER SECTION:";
      if (!validSection) continue;
      const fields = line.trim().split(/\s+/);
      if (fields.length === 5 && canonicalName(fields[0]!) === canonicalName(reg.zone) &&
          fields[2] === "IN" && fields[3] === "NS" && dnsName.safeParse(fields[4]).success) {
        names.push(canonicalName(fields[4]!));
      }
    }
    if (parent && names.length === 0 && !flags.includes("aa")) return;
    return [...new Set(names)].sort();
  }
  const expected = [...new Set(reg.expected.map(canonicalName))].sort().join(",");
  const delegation = await query(reg.parent, true);
  if (delegation === "missing_tool") return observe("blocked", "dns_probe_tool_missing");
  if (!delegation) return observe("pending", "dns_parent_unavailable");
  if (delegation.length === 0) return observe("failed", "dns_delegation_missing");
  if (delegation.join(",") !== expected) return observe("failed", "dns_delegation_mismatch");
  const recursive = await Promise.all(reg.recursive.map(server => query(server, false)));
  if (recursive.includes("missing_tool")) return observe("blocked", "dns_probe_tool_missing");
  if (recursive.some(names => names === undefined)) return observe("pending", "dns_resolver_unavailable");
  if (recursive.some(names => Array.isArray(names) && names.length === 0)) return observe("pending", "dns_recursive_not_visible");
  return recursive.every(names => Array.isArray(names) && names.join(",") === expected)
    ? observe("verified", "dns_delegation_verified") : observe("pending", "dns_propagating");
}

async function inspectTunnel(id: string, connected: boolean, run: Runner): Promise<GoalObservation> {
  // Query the exact registered tunnel with the operator's existing cloudflared installation. No mutation or credential export.
  const result = await run("cloudflared", ["tunnel", "list", "--id", id, "--output", "json"]);
  if (result.missingTool) return observe("blocked", "tunnel_probe_tool_missing");
  if (!result.ok) return observe("pending", "tunnel_observation_unavailable");
  try {
    const output: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(output)) return observe("pending", "tunnel_observation_unavailable");
    const record = output.length === 1 ? output[0] : undefined;
    if (!record || record.id !== id || ![null, "0001-01-01T00:00:00Z"].includes(record.deleted_at)) {
      return observe("failed", "tunnel_identity_unconfirmed");
    }
    if (!connected) return observe("verified", "tunnel_registration_verified");
    if (record.connections === null || (Array.isArray(record.connections) && record.connections.length === 0)) {
      return observe("pending", "tunnel_no_active_connector");
    }
    if (!Array.isArray(record.connections)) return observe("pending", "tunnel_observation_unavailable");
    return record.connections.some((conn: { id?: string; is_pending_reconnect?: boolean } | null) =>
      conn && z.uuid().safeParse(conn.id).success && conn.is_pending_reconnect === false)
      ? observe("verified", "tunnel_connector_verified") : observe("pending", "tunnel_connector_unconfirmed");
  } catch { return observe("pending", "tunnel_observation_unavailable"); }
}

export async function inspectInfraGoal(action: Action, _services: McpServices, policy: WorkspacePolicy,
  stateDirectory: string, run: Runner = runCommand, bindTarget?: (digest: string) => Promise<boolean>): Promise<GoalObservation> {
  if (!policy.allowExecution) return observe("blocked", "host_probe_policy_denied");
  let config: z.infer<typeof target> | undefined;
  try {
    const entries = registry.parse(JSON.parse(await readPrivateGoalFile(stateDirectory, "goal-targets.json"))).targets;
    if (Object.hasOwn(entries, action.target)) config = entries[action.target];
  } catch { return observe("blocked", "infra_target_registry_unavailable"); }
  if (!config) return observe("blocked", "infra_target_unregistered");
  const spec = action.kind === "infra_ssh_trust" ? config.ssh : action.kind === "infra_origin_health" ? config.origin :
    action.kind === "infra_dns_delegation" ? config.dns : config.tunnel;
  if (!spec) return observe("blocked", "infra_probe_unregistered");
  if (bindTarget && !await bindTarget(createHash("sha256").update(JSON.stringify(spec)).digest("hex"))) {
    return observe("blocked", "infra_target_changed");
  }
  if (!policy.allowExecution) return observe("blocked", "host_probe_policy_denied");
  if (action.kind === "infra_origin_health" && config.origin) return inspectOrigin(config.origin);
  if (action.kind === "infra_ssh_trust" && config.ssh) return inspectHost(config.ssh, stateDirectory, run);
  if (action.kind === "infra_dns_delegation" && config.dns) return inspectDns(config.dns, run);
  if (config.tunnel && (action.kind === "infra_tunnel_created" || action.kind === "infra_tunnel_connected")) {
    return inspectTunnel(config.tunnel, action.kind === "infra_tunnel_connected", run);
  }
  return observe("blocked", "infra_probe_unregistered");
}
