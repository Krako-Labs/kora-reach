import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { browserOwnerBinding } from "./browser-owner-http.js";
import { runAuditedTool } from "./tool-result.js";

import type { VerifiedRequestAuth } from "./auth.js";
import { WorkspacePolicy, hostExecutionTools } from "./workspace-policy.js";
import { ReachAudit } from "./reach-audit.js";
import { reachCapabilityProfile, type AppConfig } from "./config.js";
import { registerExecTools } from "./exec-tools.js";
import { FileService } from "./file-service.js";
import { registerFileTools } from "./file-tools.js";
import { ProcessManager } from "./process-manager.js";
import { PlaywrightBrowserAdapter } from "./adapters/playwright-browser.js";
import { MacOSComputerAdapter } from "./adapters/macos-computer.js";
import type { BrowserPort } from "./ports/browser-port.js";
import type { ComputerPort } from "./ports/computer-port.js";
import { registerControlWorkflow } from "./control-workflow.js";
import { registerBrowserUploadHandoff } from "./browser-upload-handoff.js";
import { registerBrowserTools } from "./browser-tools.js";
import { registerComputerTools } from "./computer-tools.js";
import { registerKoraTools } from "./kora-tools.js";
import { registerLiveScreen } from "./live-screen-tools.js";
import { registerBackgroundComputerTools } from "./background-computer-tools.js";
import { registerReachPreflight } from "./reach-preflight.js";
import { registerWorkspaceDiagnostics } from "./workspace-diagnostics.js";
import { registerAuthTools } from "./auth-tools.js";
import { registerGoalReconciliation } from "./goal-reconcile.js";
import { registerReachGoalTools } from "./reach-goal-tools.js";
import { registerReachJobTools } from "./reach-job-tools.js";
import { registerMailTools } from "./mail-tools.js";
import type { ReachNodeIdentity } from "./reach-node-registry.js";
import { REACH_NODE_PACKAGE_VERSION } from "./runtime-versions.js";

export interface McpServices {
  processManager: ProcessManager;
  fileService: FileService;
  browser?: BrowserPort;
  repairJobs?: import("./reach-job-manager.js").ReachJobManager;
  goals?: import("./reach-goals.js").ReachGoalStore;
  nodeIdentity?: ReachNodeIdentity;
  existingChrome?: BrowserPort;
  computer?: ComputerPort;
}

export function createServices(config: AppConfig): McpServices {
  const profile = reachCapabilityProfile(config);
  const policy = new WorkspacePolicy(config);
  const audit = new ReachAudit(config.reachStateDirectory, policy.enabled);
  policy.observeChanges(change => audit.policyChanged(change.previousRevision, change.revision, change.allowExecution, change.mode));
  return {
    processManager: new ProcessManager({
      maxRetainedOutputBytes: config.maxRetainedProcessOutputBytes,
      processRetentionMs: config.processRetentionMs,
      maxProcesses: config.maxProcesses,
      defaultMaxOutputBytes: config.maxOutputBytes,
    }),
    fileService: new FileService({
      policy, audit,
      defaultCwd: config.defaultCwd,
      maxChunkBytes: config.maxFileChunkBytes,
      maxEditFileBytes: config.maxEditFileBytes,
      maxOutputBytes: config.maxOutputBytes,
    }),
    ...(profile === "desktop" ? {
      browser: new PlaywrightBrowserAdapter(),
      existingChrome: process.env.KORA_EXISTING_CHROME_PORT
        ? new PlaywrightBrowserAdapter(undefined, Number(process.env.KORA_EXISTING_CHROME_PORT)) : undefined,
      computer: new MacOSComputerAdapter(),
    } : {}),
  };
}

export function createMcpServer(config: AppConfig, services: McpServices, requestedTool?: string, requestAuth?: VerifiedRequestAuth): McpServer {
  if (config.reachPolicyFile && !services.fileService.policy) throw new Error("Configured workspace policy missing from the file service");
  const policy = services.fileService.policy ?? new WorkspacePolicy(config);
  // The stateless HTTP server handles one request per instance. A named direct
  // call uses the real guarded handler so cached clients get an audited denial.
  const exposeHostExecution = policy.allowExecution || hostExecutionTools.has(requestedTool ?? "");
  const server = new McpServer(
    {
      name: "kora-reach",
      version: REACH_NODE_PACKAGE_VERSION,
      ...(config.publicUrl ? { websiteUrl: config.publicUrl } : {}),
    },
    {
      instructions: reachCapabilityProfile(config) === "server"
        ? "KORA Reach connects your existing AI conversation to your Linux server or NAS. Call reach_preflight when access is unclear. For a workspace denial call reach_workspace_policy to inspect effective roots and the exact recovery action. Use the local owner CLI only within existing explicit owner authorization; never grant yourself access from an ordinary MCP credential. Do not repeat a permanent denial without a relevant policy or path state change. Use authenticated file, command and process tools within the approved workspace and service account permissions. If a new output cannot be written at its requested destination, call stage_new_file with the available content and report the actual path and pending delivery. When the destination is authorized, call deliver_staged_file and verify its receipt. For a supported multi-step goal, call reach_goal_reconcile before requesting intervention. Keep the returned resume descriptor with this host connector and call its named tool on the original node. Use reach_goal_check for read-only scoped goals and reach_goal_status for local job goals. Continue independent work. No desktop, browser, screen capture or local model is required. Ordinary exec_command processes are session jobs; use reach_job_start/status for durable work that must survive a Node restart. Verify actual output before reporting completion. Never replay an uncertain side effect or bypass authentication. Shell execution is not an OS sandbox. Autonomous child processes use noninteractive Git authentication defaults. Before GitHub authentication, call reach_auth_preflight for the approved project. Reuse its sanitized evidence and distinguish read access from unverified write access. Do not invoke unknown credential helpers, interactive gh authentication, or confirm-constrained SSH agents to discover whether they show UI. Never repeat an explicit authentication denial or change Keychain or host trust. An inherited environment guard is not an OS sandbox and cannot prevent explicit commands from opening UI. Never treat local action counts as model token savings."
        : "KORA Reach connects ChatGPT and other MCP hosts to the user's own Mac. First call reach_preflight for Mac tasks when access or capability is unclear; it never changes settings. For a workspace denial call reach_workspace_policy to inspect effective roots and the exact recovery action. Use the local owner CLI only within existing explicit owner authorization; never grant yourself access from an ordinary MCP credential. Do not repeat a permanent denial without a relevant policy or path state change. Prefer kora_local_task for known deterministic tests/files/verification without extra model inference. Use authenticated exec_command, filesystem, browser, computer, and process tools for tasks that genuinely require reasoning. For existing browser tabs and Mac windows use control_begin, control_run and control_status. For an authorized website file upload, inspect existing attachments and pending host prompts first. Use browser_upload_handoff with the exact destination, account, browser session and file hashes before asking the browser host once. Record an existing or uncertain prompt as pending, respect a denial, use read-only browser_upload_status to reconcile, and verify acceptance at the site. Complete authorized routine diagnostics, safe recovery and verification directly with available tools before asking the user to act. For a supported multi-step goal, call reach_goal_reconcile before requesting intervention. Keep the returned resume descriptor with this host connector and call its named tool on the original node. Use reach_goal_check for read-only scoped goals and reach_goal_status for local job goals. Continue independent work during external transfer denials. For a repeated read, use control_observe on the exact authorized tab and account. Reuse its route hint only after verifying fresh content. Use control_discover to find scoped tabs when native window inspection fails. If a new output cannot be written at its requested destination, call stage_new_file with the available content and report the actual path and pending delivery. When the destination is authorized, call deliver_staged_file and verify its receipt. For authorized background UI work set startInBackground; a locked session is retained for bounded automatic resumption after unlock. Never bypass authentication or replay an uncertain action. If semantic controls are unavailable and the session permits capture, use control_frame before reporting failure. Autonomous child processes use noninteractive Git authentication defaults. Before GitHub authentication, call reach_auth_preflight for the approved project. Reuse its sanitized evidence and distinguish read access from unverified write access. Do not invoke unknown credential helpers, interactive gh authentication, or confirm-constrained SSH agents to discover whether they show UI. Never repeat an explicit authentication denial or change Keychain or host trust. An inherited environment guard is not an OS sandbox and cannot prevent explicit commands from opening UI. Never treat local action counts as model token savings; respect local access policy and approvals.",
      capabilities: { logging: {} },
    },
  );

  registerReachPreflight(server, config, services, requestAuth);
  registerWorkspaceDiagnostics(server, config, services, requestAuth);
  if (config.browserTakeoverEnabled) {
    server.registerTool("browser_owner_link", {
      description: "Prepare a credential-free owner-browser link for an existing control_begin task and exact managed Chrome tab. The immutable plan must include the expected post-login title and a unique accountControl marker. The owner signs in directly with the device approval key; never put that key, passwords, or OTPs in chat. This tool does not grant owner control or perform login. After the owner returns control, resume the same jobId with control_run; do not repeat completed effects. Existing personal browser attachments and cross-origin sign-in are not supported in this preview.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: { jobId: z.uuid(), tabId: z.string().min(1).max(128), session: z.literal("managed") },
    }, target => runAuditedTool(services.fileService.audit, "browser_owner_link", async () => {
      const scope = await browserOwnerBinding(config, services).resolve(target);
      const url = new URL("/owner/browser/", config.publicUrl ?? `http://${config.host}:${config.port}`);
      url.search = new URLSearchParams({ job: target.jobId, tab: target.tabId, session: target.session }).toString();
      return { ownerUrl: url.href, jobId: scope.jobId, origin: scope.origin, localOnly: !config.publicUrl, controlGranted: false };
    }));
  }
  registerAuthTools(server, config, services, requestAuth, exposeHostExecution);
  registerGoalReconciliation(server, config, services, policy, requestAuth);
  if (services.goals) registerReachGoalTools(server, services.goals);
  if (services.repairJobs) registerReachJobTools(server, services.repairJobs, exposeHostExecution);
  registerMailTools(server, config, services.fileService);
  registerExecTools(
    server,
    config,
    services.processManager,
    services.fileService,
    exposeHostExecution,
  );
  registerFileTools(server, config, services.fileService);
  if (exposeHostExecution) registerKoraTools(server, config, services.processManager, services.fileService);
  if (reachCapabilityProfile(config) === "desktop" && services.browser && services.computer) {
    registerControlWorkflow(server, config, services);
    registerBrowserUploadHandoff(server, config, services, policy, requestAuth);
    registerBrowserTools(server, services.browser, policy, services.fileService.audit, config.reachNodeName);
    registerComputerTools(server, services.computer, policy, services.fileService.audit, config.reachNodeName);
    registerLiveScreen(server, services.computer, policy, services.fileService.audit);
    registerBackgroundComputerTools(server, policy, services.fileService.audit);
  }
  return server;
}
