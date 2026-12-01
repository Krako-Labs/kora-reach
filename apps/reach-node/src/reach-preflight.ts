import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { reachCapabilityProfile, type AppConfig } from "./config.js";
import type { McpServices } from "./mcp-server.js";
import { runAuditedTool, successResult } from "./tool-result.js";
import { WorkspacePolicy } from "./workspace-policy.js";
import { readReachBuildIdentity } from "./reach-build-identity.js";
import { REACH_HTTP_CONTRACT_VERSION, REACH_NODE_PACKAGE_VERSION } from "./runtime-versions.js";
import { boundedReadOnlyProbe } from "./read-only-probe.js";
import { inspectReachInstalledServices } from "./reach-installed-service-preflight.js";

import type { VerifiedRequestAuth } from "./auth.js";
import { taskAccessSchema, inspectTaskAccess, probeWorkspaceWrite } from "./task-access.js";

const macPermissions = z.object({
  platform: z.enum(["darwin", "linux", "win32"]),
  screenRecording: z.enum(["granted", "denied", "unavailable"]),
  accessibility: z.enum(["granted", "denied", "unavailable"]),
}).strip();


// A read-only MCP entry point. Listener health does not prove access to every
// file, logged-in browser session, or an unlocked macOS GUI. Never launch apps,
// perform effects, read credentials, or change the active access policy here.
export function registerReachPreflight(server: McpServer, config: AppConfig, services: McpServices, requestAuth?: VerifiedRequestAuth): void {
  const profile = reachCapabilityProfile(config);
  const policy = services.fileService.policy ?? new WorkspacePolicy(config);
  server.registerTool("reach_preflight", {
    title: "KORA Reach capability and access preflight",
    description: "Inspect the connected computer or server before reporting an access blocker. This read-only tool checks effective file/shell policy and configured capabilities. On desktop profiles, use this read-only tool to inspect effective file/shell policy, Chrome connection, and optional macOS permission grants. Supply taskAccess to probe one requested operation or up to eight independent operations. Continue admitted items when a sibling is blocked. It can read one byte or one directory entry and never returns contents or writes a file. Set includeWorkspacePolicy to inspect approved roots and applied policy revision, or call reach_workspace_policy for detailed diagnosis. Chrome disconnected or GUI unprobed is not proof that Reach is unavailable.",
    inputSchema: { includeOsPermissions: z.boolean().default(false), includeInstalledServices: z.boolean().default(false), includeWorkspacePolicy: z.boolean().default(false), taskAccess: z.union([taskAccessSchema, z.array(taskAccessSchema).min(1).max(8)]).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ includeOsPermissions, includeInstalledServices, includeWorkspacePolicy, taskAccess }) => {
    const observedAt = new Date().toISOString();
    const buildIdentity = await readReachBuildIdentity();
    // Independent read-only probes run concurrently under one bounded deadline.
    // A stalled browser/CDP or native permission adapter cannot trap preflight.
    const inspect = async (item: z.infer<typeof taskAccessSchema>) =>
      await boundedReadOnlyProbe(() => inspectTaskAccess(services.fileService, item), 3_000) ?? {
        operation: item.operation, state: "unknown", reason: "probe_timeout_or_error",
        policy: "not_verified", observation: "not_verified", operationVerified: false,
      };
    const [managed, attached, rawPermissions, requestedAccess] = await Promise.all([
      services.browser ? boundedReadOnlyProbe(() => services.browser!.status()) : Promise.resolve(undefined),
      services.existingChrome
        ? boundedReadOnlyProbe(() => services.existingChrome!.status())
        : Promise.resolve(undefined),
      includeOsPermissions && services.computer
        ? boundedReadOnlyProbe(() => services.computer!.status())
        : Promise.resolve(undefined),
      Array.isArray(taskAccess) ? Promise.all(taskAccess.map(inspect)) : taskAccess && inspect(taskAccess),
    ]);
    // This opt-in read-only probe extracts only allowlisted launchd keys and
    // never treats observed idleness as permission to activate a new version.
    const installedServices = includeInstalledServices
      ? await boundedReadOnlyProbe(() => inspectReachInstalledServices(), 5_000)
      : undefined;
    // Never forward arbitrary native adapter properties into an MCP response.
    const osPermissions = rawPermissions ? macPermissions.safeParse(rawPermissions) : undefined;
    const authenticationMode = config.oauthEnabled
      ? config.authToken ? "oauth_or_static_bearer" : "oauth"
      : config.authToken ? "static_bearer" : config.allowNoAuth ? "upstream_or_disabled" : "unknown";

    // A policy grant does not prove the path, process, browser account, or
    // unlocked desktop is usable. These reasons are diagnostic, not grants.
    const permission = osPermissions?.success ? osPermissions.data : undefined;
    const guiCapability = (grant: "granted" | "denied" | "unavailable" | undefined) => {
      if (profile === "server") return { state: "unsupported", reason: "server_profile_has_no_gui" };
      if (!includeOsPermissions) return { state: "not_probed", reason: "os_permission_not_checked" };
      if (!permission) return { state: "unknown", reason: "os_permission_probe_failed" };
      if (grant === "denied") return { state: "blocked", reason: "os_permission_denied" };
      if (grant === "unavailable") return { state: "blocked", reason: "os_permission_unavailable" };
      return { state: "unknown", reason: "unlocked_gui_session_not_verified" };
    };
    const browserCapability = (present: boolean, status: typeof managed) => {
      if (!present) return { state: "not_configured", reason: "browser_not_configured" };
      if (!status) return { state: "unknown", reason: "browser_status_probe_failed" };
      if (!status.connected) return { state: "unknown", reason: "browser_not_connected" };
      return { state: "unknown", reason: "browser_session_identity_not_verified" };
    };

    // Use one validated policy observation for every summary field. An
    // incomplete managed transition or unavailable audit is not a disabled
    // execution setting, and restarting cannot repair either condition.
    const policySnapshot = policy.diagnostics();
    const restricted = policySnapshot.mode === "restricted";
    const shellAllowed = policySnapshot.execution.allowed;
    const blockedPolicy = policySnapshot.current ? null : {
      reload_unmanaged_policy: { state: "blocked_pending_policy_reload", reason: "policy_reload_required" },
      recover_pending_transition: { state: "blocked_pending_policy_recovery", reason: "policy_transition_incomplete" },
      repair_managed_state: { state: "blocked_by_policy_integrity", reason: "policy_integrity_unverified" },
      repair_audit_storage: { state: "blocked_by_audit_storage", reason: "audit_storage_unavailable" },
    }[policySnapshot.recoveryAction ?? "repair_managed_state"];

    return successResult({
      contractVersion: "reach-preflight/1",
      observedAt,
      observationFinishedAt: new Date().toISOString(),
      atomicSnapshot: false,
      ...(taskAccess ? {
        taskAccess: requestedAccess,
        serviceAccount: { effectiveUid: process.geteuid?.() ?? null, effectiveGid: process.getegid?.() ?? null },
      } : {}),
      authentication: {
        mode: authenticationMode,
        requestAdmitted: true, // The configured server accepted this MCP call.
        method: requestAuth?.method ?? "unverified",
        principalKind: requestAuth?.method === "oauth" ? "oauth_client" :
          requestAuth?.method === "static_bearer" ? "shared_bearer" : "unverified",
        principalVerified: requestAuth?.method === "oauth" && requestAuth.clientVerified,
        humanUserVerified: false,
        scopesVerified: requestAuth?.method === "oauth",
        ...(requestAuth?.method === "oauth" ? { checkedScope: "mcp:tools", expiresAtUnixSeconds: requestAuth.expiresAt } : {}),
        oauthReadiness: config.oauthEnabled ? "not_probed" : "not_enabled",
      },
      node: {
        name: config.reachNodeName,
        id: services.nodeIdentity?.id ?? null,
        stableIdentityVerified: Boolean(services.nodeIdentity),
      },
      runtime: {
        capabilityProfile: profile,
        platform: process.platform,
        nodePackageVersion: REACH_NODE_PACKAGE_VERSION,
        httpContractVersion: REACH_HTTP_CONTRACT_VERSION,
        buildIdentity,
        runtimeParity: "not_verified",
      },
      ...(includeWorkspacePolicy ? { workspacePolicy: policySnapshot } : {}),
      effectiveAccess: {
        mode: policySnapshot.mode,
        policyCurrent: policySnapshot.current,
        fileAccess: blockedPolicy?.state ??
          (restricted ? "restricted_to_approved_roots" : "unrestricted_by_reach_policy"),
        shellExecution: blockedPolicy?.state ?? (shellAllowed ? "allowed_by_reach_policy" : "disabled_by_reach_policy"),
        shellSandboxed: false,
        hostExecutionAuthority: blockedPolicy ? "not_admitted" : !shellAllowed ? "disabled" : policySnapshot.mode === "legacy-unrestricted"
          ? "legacy_host_account" : "operator_enabled_host_account",
        elevatedExecutionRisk: restricted && shellAllowed,
        recoveryAction: policySnapshot.recoveryAction,
        reloadRequired: policySnapshot.reloadRequired,
      },
      capabilities: {
        filesystem: blockedPolicy ? { state: "blocked", reason: blockedPolicy.reason } : {
          state: "unknown",
          reason: restricted ? "approved_roots_target_check_required" : "target_path_not_checked",
        },
        shell: blockedPolicy ? { state: "blocked", reason: blockedPolicy.reason } : shellAllowed
          ? { state: "unknown", reason: "execution_permitted_but_unsandboxed" }
          : { state: "blocked", reason: "execution_disabled_by_policy" },
        managedBrowser: browserCapability(Boolean(services.browser), managed),
        existingChrome: browserCapability(Boolean(services.existingChrome), attached),
        guiCapture: guiCapability(permission?.screenRecording),
        guiInput: guiCapability(permission?.accessibility),
      },
      browser: {
        managedChrome: !services.browser ? "not_configured" : !managed ? "status_unknown" : managed.connected ? "connected" : "not_connected",
        existingChrome: !services.existingChrome ? "not_configured" : !attached
          ? "status_unknown" : attached.connected ? "connected" : "configured_not_connected",
        sessionIdentityVerified: false,
        requiresTargetCheck: true,
      },
      macOS: {
        permissions: profile === "server" ? "not_applicable" : !includeOsPermissions ? "not_probed" : !osPermissions?.success ? "probe_failed" : osPermissions.data,
        unlockedGuiSessionVerified: false,
      },
      runtimeParity: "not_verified",
      installedServices: !includeInstalledServices ? { state: "not_probed", upgradeReady: false }
        : installedServices ?? { state: "not_verified", reason: "probe_failed", upgradeReady: false },
      restrictions: [
        "An authenticated MCP connection does not authorize every path or browser account.",
        ...(profile === "desktop" ? [
          "Chrome not connected is not proof that an authorized attach/start would fail.",
          "macOS permission preflight does not prove an unlocked, usable GUI session.",
        ] : [
          "Server profile does not provide desktop, browser or screen-control tools.",
          "A NAS filesystem path is not proof of NAS account, app or shared-folder management support.",
        ]),
        "Never bypass a deliberate policy denial or retry an uncertain side effect.",
        "Capability results are observed at different times; recheck authority and target before any effect.",
        "Request authentication evidence refers to this call. An OAuth client grant does not establish a human identity or the scope of a future job.",
      ],
    });
  });
  server.registerTool("reach_probe_workspace_write", {
    title: "Verify a disposable file write",
    description: "Explicitly verify write, reread and cleanup in an already authorized test directory. Creates one private, random temporary file. No existing file is written. The result covers only this directory at the time observed.",
    inputSchema: { directory: z.string().min(1).max(4096).refine(value => !value.includes("\\0")) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ directory }) => runAuditedTool(services.fileService.audit, "reach_probe_workspace_write",
    () => probeWorkspaceWrite(services.fileService, directory)));
}
