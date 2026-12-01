import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { VerifiedRequestAuth } from "./auth.js";
import { reachCapabilityProfile, type AppConfig } from "./config.js";
import type { McpServices } from "./mcp-server.js";
import { boundedReadOnlyProbe } from "./read-only-probe.js";
import { inspectTaskAccess, taskAccessSchema } from "./task-access.js";
import { successResult } from "./tool-result.js";
import { WorkspacePolicy } from "./workspace-policy.js";
import { readPolicyHistory } from "./workspace-policy-management.js";

/** A non-credential, node-local correlation ID. It cannot authorize a request. */
export function diagnosticPrincipal(auth?: VerifiedRequestAuth) {
  const receipt = auth?.uploadCheckpointScope;
  return {
    method: auth?.method ?? "unverified",
    kind: auth?.method === "oauth" ? "oauth_client" :
      auth?.method === "static_bearer" ? "shared_bearer" : "unverified",
    id: receipt ? createHash("sha256").update("kora-reach/diagnostic-principal/1:" + receipt).digest("hex").slice(0, 32) : null,
    humanUserVerified: false,
    ownerAdministrationGranted: false,
    ...(auth?.method === "oauth" ? { clientVerified: auth.clientVerified, checkedScope: "mcp:tools", expiresAtUnixSeconds: auth.expiresAt } : {}),
  };
}

export function registerWorkspaceDiagnostics(server: McpServer, config: AppConfig, services: McpServices, requestAuth?: VerifiedRequestAuth): void {
  const policy = services.fileService.policy ?? new WorkspacePolicy(config);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sourceRoot = path.resolve(here, path.basename(path.dirname(here)) === "dist" ? "../../../.." : "../../..");
  const ownerScript = path.join(sourceRoot, "scripts/workspace-policy.mjs");
  server.registerTool("reach_workspace_policy", {
    title: "Inspect workspace authorization",
    description: "Read the effective and stored workspace policy, approved roots and their availability, the connected node, and authentication evidence. Use this after a workspace denial before declaring the computer unavailable. Optionally check one action or up to eight independent actions. This never grants rights, changes settings, starts a browser, or reads file contents into the response. A normal MCP credential is not owner-administration approval. Continue independent admitted work; repeat a denied action only after the relevant state changes.",
    inputSchema: {
      includeHistory: z.boolean().default(false),
      historyLimit: z.number().int().min(1).max(20).default(5),
      taskAccess: z.union([taskAccessSchema, z.array(taskAccessSchema).min(1).max(8)]).optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ taskAccess, includeHistory, historyLimit }) => {
    const observedAt = new Date().toISOString();
    const inspect = async (item: z.infer<typeof taskAccessSchema>) =>
      await boundedReadOnlyProbe(() => inspectTaskAccess(services.fileService, item), 3_000) ?? {
        operation: item.operation, state: "unknown", reason: "probe_timeout_or_error",
        policy: "not_verified", observation: "not_verified", operationVerified: false,
      };
    const requestedAccess = Array.isArray(taskAccess) ? await Promise.all(taskAccess.map(inspect)) :
      taskAccess ? await inspect(taskAccess) : undefined;
    let history: Record<string, unknown> | undefined;
    if (includeHistory) {
      try { history = config.reachPolicyFile ? { status: "observed", ...readPolicyHistory(config.reachPolicyFile, historyLimit) }
        : { status: "not_configured", entries: [] }; }
      catch { history = { status: "unavailable", reason: "owner_history_unreadable" }; }
    }
    let username: string | null = null;
    try { username = userInfo().username; } catch { /* UID remains the OS evidence. */ }
    return successResult({
      contractVersion: "reach-workspace-policy/1",
      observedAt,
      observationFinishedAt: new Date().toISOString(),
      atomicSnapshot: false,
      policy: { ...policy.diagnostics(), scope: "all_admitted_clients_on_this_node", expiresAt: null,
        permissionLifetime: policy.enabled ? "until_owner_revocation" : "no_explicit_workspace_policy" },
      ...(includeHistory ? { history } : {}),
      node: { id: services.nodeIdentity?.id ?? null, name: config.reachNodeName, platform: process.platform },
      serviceAccount: { username, effectiveUid: process.geteuid?.() ?? null, effectiveGid: process.getegid?.() ?? null },
      connection: { profile: reachCapabilityProfile(config), transport: "stateless-json", requestAdmitted: true },
      principal: diagnosticPrincipal(requestAuth),
      ...(taskAccess ? { taskAccess: requestedAccess } : {}),
      ownerManagement: {
        interface: "local_owner_cli",
        executable: process.execPath,
        script: existsSync(ownerScript) ? ownerScript : null,
        installed: existsSync(ownerScript),
        statusArguments: config.reachPolicyFile ? [ownerScript, "status", "--policy-file", config.reachPolicyFile] : null,
        command: "node scripts/workspace-policy.mjs",
        requiresExplicitOwnerAuthorization: true,
        remoteGrantToolAvailable: false,
        note: "Reuse the owner's existing authorization for the exact project. Request new approval only when that scope is not already authorized. OS account ownership is not proof of human presence.",
      },
      recovery: {
        permanentDenial: "Do not repeat the same denied command or route around the policy. Inspect this diagnosis, then use the supported owner interface only within explicit authorization.",
        independentWork: "Continue separately admitted work and keep its result distinct from the blocked canonical target.",
        osPermissions: "An OS denial alone cannot distinguish POSIX permissions from macOS privacy controls. Confirm the layer before requesting an OS setting change.",
        completion: "Verify the actual target operation after a policy, volume, authentication or connection change.",
      },
    });
  });
}
