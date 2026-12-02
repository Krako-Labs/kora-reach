import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { VerifiedRequestAuth } from "./auth.js";
import { AuthPreflight } from "./auth-preflight.js";
import type { AppConfig } from "./config.js";
import type { McpServices } from "./mcp-server.js";
import { runAuditedTool } from "./tool-result.js";
import { PolicyDenied } from "./workspace-policy.js";

export function registerAuthTools(server: McpServer, config: AppConfig, services: McpServices,
  requestAuth?: VerifiedRequestAuth, exposeHostExecution = true): void {
  if (!exposeHostExecution) return;
  const preflight = new AuthPreflight({ fileService: services.fileService, stateDirectory: config.reachStateDirectory,
    nodeIdentity: services.nodeIdentity, requestAuth });
  server.registerTool("reach_auth_preflight", {
    title: "KORA Reach noninteractive Git authentication preflight",
    description: "Inspect one approved Git project and perform a bounded, read-only GitHub access probe without credential helpers, Keychain, SSH agent, or browser login. Requires host-account execution permission. Only a plain origin GitHub URL is supported. A public HTTPS check may try existing ordinary SSH keys for the same repository after AUTH_REQUIRED; it never switches routes after a denial. Checks and failure state persist across requests and process restarts. Read success never proves write permission. Explicit denials require a revision-checked local owner resume; this tool cannot grant or clear authorization. Windows ACL validation and other provider profiles are not yet supported. Continue independent work when authentication is blocked.",
    inputSchema: {
      projectPath: z.string().min(1).max(4096),
      requestedCapability: z.enum(["read", "write"]).default("read"),
      taskId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, input => runAuditedTool(services.fileService.audit, "reach_auth_preflight", async () => {
    try { return await preflight.inspect(input); }
    catch (error) {
      if (error instanceof PolicyDenied) throw error;
      // Filesystem/Git errors can contain a credential-bearing metadata path.
      return { status: "blocked", code: "AUTH_UNKNOWN", readAccess: "unverified", writeAccess: "unverified",
        evidence: ["authentication_state_or_git_metadata_unavailable"],
        nextAction: "Inspect the local authentication state and approved Git metadata. No access or completion claim was verified.",
        independentWorkMayContinue: true };
    }
  }));
}
