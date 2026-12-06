import { REACH_HTTP_CONTRACT_VERSION, REACH_NODE_PACKAGE_VERSION } from "./runtime-versions.js";
import { readReachBuildIdentity } from "./reach-build-identity.js";
import { boundedReadOnlyProbe } from "./read-only-probe.js";
import { ReachRequestAdmissionFence } from "./reach-request-admission.js";
import { BrowserTakeoverController, assertBrowserTakeoverDisabledIsSafe } from "./browser-takeover-controller.js";
import { browserOwnerBinding, browserOwnerRouter } from "./browser-owner-http.js";
import { dispatchBrowserAgentRequest, fenceBrowserAgentResponse, mcpRequestMayHaveEffects, runBrowserAgentRequest } from "./browser-agent-request.js";
import { inspectDurableControlEffects } from "./reach-maintenance-evidence.js";
import { closeTaskAccessProbes, openTaskAccessProbes, taskAccessProbeStatus } from "./task-access-isolation.js";
import { registerControlWorkflow } from "./control-workflow.js";
import { randomUUID } from "node:crypto";
import type { Server as HttpServer } from "node:http";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createOAuthMetadata,
  mcpAuthRouter,
  type AuthRouterOptions,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import express, { type Request, type Response } from "express";

import { createBearerAuth, createHostValidation } from "./auth.js";
import { reachCapabilityProfile, type AppConfig } from "./config.js";
import { errorMessage } from "./errors.js";
import { createMcpServer, type McpServices } from "./mcp-server.js";
import { oauthRequestId } from "./oauth-storage.js";
import { OAUTH_SCOPES, ReachOAuthProvider } from "./oauth.js";
import { ReachPreviewSessions, reachConsoleApi, reachConsoleStatic, reachPreviewApi } from "./reach-console.js";
import { ReachJobManager } from "./reach-job-manager.js";
import { ReachGoalStore } from "./reach-goals.js";
import { ReachNodeRegistry } from "./reach-node-registry.js";

interface ActiveRequest {
  server: ReturnType<typeof createMcpServer>;
}

export interface RunningHttpServer {
  httpServer: HttpServer;
  close: () => Promise<void>;
  /** In-process test inspection only; NOT permission to activate a live service switch. */
  admission: ReachRequestAdmissionFence;
  /** Optional owner-only source preview; no owner transitions through MCP. */
  takeover?: BrowserTakeoverController;
}

function rpcError(response: Response, status: number, message: string): void {
  response.status(status).json({
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  });
}

function rpcMethod(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }
  const method = (body as { method?: unknown }).method;
  return typeof method === "string" ? method : undefined;
}

function rpcToolName(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }
  const params = (body as { params?: unknown }).params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return undefined;
  }
  const name = (params as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

export async function startHttpServer(
  config: AppConfig,
  services: McpServices,
): Promise<RunningHttpServer> {
  if (!config.browserTakeoverEnabled) await assertBrowserTakeoverDisabledIsSafe(config.reachStateDirectory);
  if (config.browserTakeoverEnabled && (!config.oauthApprovalKey || !services.browser || !services.computer)) {
    throw new Error("Browser takeover requires desktop capabilities and a device owner approval key");
  }
  // Inspect the actual running package once. Unsigned BUILD.json is only
  // provenance evidence, never an assertion that deployment is certified.
  const runtimeBuild = await readReachBuildIdentity();
  openTaskAccessProbes(services.fileService);
  const app = express();
  let takeover: BrowserTakeoverController | undefined;
  // Installed only after the live services are initialized. The fixture gate
  // fails closed until the server owns its own idle inspection.
  let trustedFixtureIdleProbe: (() => Promise<boolean>) | undefined;
  const admission = new ReachRequestAdmissionFence(
    async () => await trustedFixtureIdleProbe?.() === true,
  );
  app.disable("x-powered-by");
  if (config.trustProxyHops > 0) {
    app.set("trust proxy", config.trustProxyHops);
  }
  app.use((request, response, next) => {
    const isTokenRequest = config.oauthEnabled && request.method === "POST" && request.path === "/token";
    if (!isTokenRequest && request.path !== config.endpoint) {
      next();
      return;
    }
    const requestId = randomUUID();
    const startedAt = performance.now();
    const event = isTokenRequest ? "oauth_token_request" : "mcp_request";
    if (isTokenRequest) console.info(JSON.stringify({ event, requestId, at: new Date().toISOString(), outcome: "start" }));
    let logged = false;
    response.set("X-Request-Id", requestId);
    const logCompletion = (outcome: "completed" | "aborted") => {
      if (logged) {
        return;
      }
      logged = true;
      console.log(
        JSON.stringify({
          event,
          at: new Date().toISOString(),
          requestId,
          httpMethod: request.method,
          rpcMethod: isTokenRequest ? undefined : rpcMethod(request.body),
          toolName: isTokenRequest ? undefined : rpcToolName(request.body),
          status: response.statusCode,
          outcome,
          durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
        }),
      );
    };
    response.once("finish", () => logCompletion("completed"));
    response.once("close", () => {
      if (!response.writableEnded) {
        logCompletion("aborted");
      }
    });
    oauthRequestId.run(requestId, next);
  });
  app.use(createHostValidation(config));
  // Count the whole agent response, including auth, serialization, file/exec and
  // direct native/OCU handlers. Only separately authenticated owner routes bypass
  // this fence. A tool wrapper alone cannot establish a private login interval.
  app.use((request, response, next) => {
    if (!takeover || request.path === "/health" || request.path === "/health/auth" ||
      request.path === "/owner/browser" || request.path.startsWith("/owner/browser/")) { next(); return; }
    if (!fenceBrowserAgentResponse(takeover, request, response)) {
      response.set("Cache-Control", "no-store").set("Retry-After", "2").status(423)
        .json({ error: "BROWSER_OWNER_CONTROL", message: "The owner controls the browser. Resume the same task after verification; do not repeat effects." });
      return;
    }
    next();
  });
  // The same synchronous fence covers MCP, Console, OAuth and public routes.
  // Health remains readable during a fixture maintenance inspection. This is
  // NOT an OS-wide service-switch lock or proof that detached runners are idle.
  app.use((request, response, next) => {
    if (request.path === "/health" || request.path === "/health/auth") {
      next();
      return;
    }
    const release = admission.enter();
    if (!release) {
      response.set("Retry-After", "1").set("Cache-Control", "no-store")
        .status(503).json({ error: "Reach maintenance admission closed" });
      return;
    }
    response.once("finish", release);
    response.once("close", () => {
      if (!response.writableEnded) admission.noteUncertainDisconnect();
      release();
    });
    next();
  });

  const activeRequests = new Set<ActiveRequest>();
  let activeMcpRequests = 0;
  let pendingResume: Promise<void> | undefined;
  const oauthProvider = config.oauthEnabled ? new ReachOAuthProvider(config, services.fileService.policy) : undefined;
  if (oauthProvider) {
    app.get("/.well-known/oauth-protected-resource", (_request, response) => {
      response.set("Access-Control-Allow-Origin", "*").json({
        resource: oauthProvider.resourceUrl.href,
        authorization_servers: [oauthProvider.issuerUrl.href],
        scopes_supported: [...OAUTH_SCOPES],
        bearer_methods_supported: ["header"],
        resource_name: "KRAKO Reach",
      });
    });
    const oauthRouterOptions = {
      provider: oauthProvider,
      issuerUrl: oauthProvider.issuerUrl,
      resourceServerUrl: oauthProvider.resourceUrl,
      scopesSupported: [...OAUTH_SCOPES],
      resourceName: "KRAKO Reach",
    } satisfies AuthRouterOptions;
    const oauthMetadata = {
      ...createOAuthMetadata(oauthRouterOptions),
      revocation_endpoint_auth_methods_supported: ["client_secret_post", "none"],
    };
    const issuerPath = oauthProvider.issuerUrl.pathname.replace(/\/$/, "");
    const oauthMetadataPath = `/.well-known/oauth-authorization-server${issuerPath}`;
    app.use((request, response, next) => {
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        request.path === oauthMetadataPath
      ) {
        response.set("Access-Control-Allow-Origin", "*").json(oauthMetadata);
        return;
      }
      next();
    });
    app.use(mcpAuthRouter(oauthRouterOptions));
  }
  const verifyBearer = createBearerAuth(config, oauthProvider);
  const authenticate: express.RequestHandler = (request, response, next) => verifyBearer(request, response, error => {
    if (error) { next(error); return; }
    if (dispatchBrowserAgentRequest(request, response, false)) next();
  });
  const parseMcpJson = express.json({ limit: config.maxRequestBody });

  const serverProfile = reachCapabilityProfile(config) === "server";
  const persistentServicesEnabled = config.reachConsoleEnabled || serverProfile;
  const reachJobs = (persistentServicesEnabled || process.env.KORA_CONTROL_REPAIR_WORKSPACE)
    ? await ReachJobManager.open(config, services.processManager, services.fileService)
    : undefined;
  services.repairJobs = reachJobs;
  const reachNodes = (persistentServicesEnabled || config.oauthEnabled)
    ? await ReachNodeRegistry.open(config).catch(async error => { await reachJobs?.close(); throw error; })
    : undefined;
  // Remote OAuth clients also need a stable device ID when the local console is disabled.
  // Do not generate temporary IDs for preflight requests.
  services.nodeIdentity = reachNodes?.identity();
  const reachGoals = reachJobs && reachNodes ? new ReachGoalStore(config.reachStateDirectory, reachJobs, reachNodes.identity()) : undefined;
  services.goals = reachGoals;
  if (config.browserTakeoverEnabled) {
    // The callbacks receive original ports. Only this owner router can return a
    // private frame/input result, and it never logs or records entered values.
    const binding = browserOwnerBinding(config, services);
    takeover = await BrowserTakeoverController.open(config.reachStateDirectory, {
      inspectIdle: async () => {
        if (!reachJobs || pendingResume || activeMcpRequests > 0) return false;
        const probes = taskAccessProbeStatus(services.fileService);
        if (probes.active || probes.queued || probes.unreaped || services.processManager.list().some(p => p.running)) return false;
        if (reachJobs.list().some(job => job.status === "running" || job.status === "interrupted" || job.recovery === "unverified")) return false;
        return await boundedReadOnlyProbe(() => inspectDurableControlEffects(config.reachStateDirectory)) === "idle";
      },
      inspectBinding: binding.inspect,
      verifyAuthenticated: binding.verified,
    });
    app.use("/owner/browser", browserOwnerRouter(config, takeover, binding));
  }
  trustedFixtureIdleProbe = async () => {
    // This check is for disposable Vitest Node instances only. It is NOT a
    // cross-process lease, and cannot authorize an operational update.
    if (!reachJobs || pendingResume || activeMcpRequests > 0) return false;
    const probes = taskAccessProbeStatus(services.fileService);
    if (probes.active || probes.queued || probes.unreaped) return false;
    if ((await boundedReadOnlyProbe(() => inspectDurableControlEffects(config.reachStateDirectory))) !== "idle") return false;
    try {
      if (reachJobs.list().some(job =>
        job.status === "running" || job.status === "interrupted" || job.recovery === "unverified"
      )) return false;
      if (services.processManager.list().some(process => process.running)) return false;
      const [managed, attached] = await Promise.all([
        services.browser
          ? boundedReadOnlyProbe(() => services.browser!.status())
          : Promise.resolve(undefined),
        services.existingChrome
          ? boundedReadOnlyProbe(() => services.existingChrome!.status())
          : Promise.resolve(undefined),
      ]);
      if (services.browser && (!managed || managed.running || managed.connected)) return false;
      if (services.existingChrome && (!attached || attached.running || attached.connected)) return false;
      return true;
    } catch {
      return false;
    }
  };
  try {
    services.fileService.audit.startup(
      services.fileService.policy?.digest,
      services.fileService.policy?.allowExecution ?? true,
      services.fileService.policy?.mode ?? "legacy-unrestricted",
    );
  } catch (error) { await reachJobs?.close(); throw error; }
  app.get("/api/reach/restart-impact", authenticate, (request, response, next) => {
    void runBrowserAgentRequest(request, response, async () => {
      response.set("Cache-Control", "no-store");
      // A snapshot is diagnostic evidence, NOT an exclusive service-idle lock.
      // Never silently hide a browser probe failure or an active job that lacks a
      // durable runner ID: either condition must block unattended activation.
      const browser = services.browser ? await boundedReadOnlyProbe(() => services.browser!.status()) : undefined;
      const jobs = reachJobs?.list();
      const durableControlEffects = await boundedReadOnlyProbe(
        () => inspectDurableControlEffects(config.reachStateDirectory),
      ) ?? "unavailable";
      response.json({
        observedAt: new Date().toISOString(),
        atomicSnapshot: false,
        idleConfirmed: false,
        activeMcpRequests,
        backgroundReconciliationActive: Boolean(pendingResume),
        taskAccessProbes: taskAccessProbeStatus(services.fileService),
        jobInspectionAvailable: Boolean(jobs),
        // Status only. Never expose a job path, claim body, or an account identifier.
        durableControlEffects,
        browserInspectionAvailable: !services.browser || Boolean(browser),
        browserConfigured: Boolean(services.browser),
        managedProcesses: services.processManager.list().filter(p => p.running)
          .map(({ sessionId, pid, startedAt }) => ({ sessionId, pid, startedAt })),
        managedBrowser: !services.browser ? false : browser ? browser.managed && browser.running : null,
        durableJobs: (jobs ?? []).filter(job => job.status === "running")
          .map(job => ({ id: job.id, runId: job.runId ?? null })),
      });
    }, false).catch(next);
  });

  if (reachJobs && reachNodes) {
    const reachPreviews = new ReachPreviewSessions();
    app.use("/api/reach/preview", reachPreviewApi(reachJobs, reachNodes, reachPreviews));
    app.use("/api/reach", authenticate, reachConsoleApi(reachJobs, reachNodes, reachPreviews, reachGoals));
    if (config.reachConsoleEnabled) {
      app.use(config.reachConsolePath, reachConsoleStatic());
      app.get("/", (_request, response) => response.redirect(config.reachConsolePath));
    }
  }

  let lastAuthReady: boolean | undefined;
  const checkAuth = async () => {
    let ready = true;
    try {
      await oauthProvider!.clientsStore.getClient("reach-readiness-probe");
    } catch {
      ready = false;
    }
    if (ready !== lastAuthReady) {
      console.info(JSON.stringify({ event: "oauth_readiness", at: new Date().toISOString(), ready }));
      lastAuthReady = ready;
    }
    return ready;
  };
  if (oauthProvider) {
    app.get("/health/auth", async (_request, response) => {
      const ready = await checkAuth();
      response.set("Cache-Control", "no-store").status(ready ? 200 : 503)
        .json({ status: ready ? "ok" : "unavailable" });
    });
  }

  app.get("/health", (_request, response) => {
    const processes = services.processManager.list();
    response.json({
      status: "ok",
      service: "kora-reach",
      version: REACH_HTTP_CONTRACT_VERSION,
      nodePackageVersion: REACH_NODE_PACKAGE_VERSION,
      runtimeBuild,
      transportMode: "stateless-json",
      activeMcpSessions: 0,
      activeMcpRequests,
      managedProcesses: processes.length,
      activeManagedProcesses: processes.filter(p => p.running).length,
      accessMode: services.fileService.policy?.mode ?? "legacy-unrestricted",
      fullComputerAccess: services.fileService.policy?.fullComputerAccess ?? false,
      unrestrictedHostAccess: services.fileService.policy?.unrestrictedHostAccess ?? true,
      workspacePolicyEnabled: services.fileService.policy?.enabled ?? false,
      policyCurrent: services.fileService.policy?.policyCurrent ?? true,
      workspaceRestricted: services.fileService.policy?.restricted ?? false,
      executionAllowed: services.fileService.policy?.allowExecution ?? true,
      executionSandboxed: false,
      // Runtime effective policy, never infer it from the disk file alone.
      accessDiagnosticsVersion: 1,
      workspacePolicyDiagnosticsVersion: 1,
      elevatedExecutionRisk: (services.fileService.policy?.restricted ?? false) &&
        (services.fileService.policy?.allowExecution ?? false),
      oauthEnabled: config.oauthEnabled,
      capabilityProfile: reachCapabilityProfile(config),
      consoleEnabled: config.reachConsoleEnabled,
      consolePath: config.reachConsolePath,
      // The public liveness endpoint must not expose persistent Mac identity.
      // Authenticated reach_preflight and Console APIs own that information.
      reachProtocolVersion: reachNodes?.identity().protocolVersion,
    });
  });

  const postHandler = async (request: Request, response: Response): Promise<void> => {
    if (!dispatchBrowserAgentRequest(request, response, false)) return;
    // ChatGPT sends the 2026-07-28 protocol header, newer than this SDK's
    // current HTTP transport allowlist. Normalize only this known version to
    // a supported transport version; the SDK still negotiates its actual
    // supported protocol in initialize results. Do not relax other versions.
    if (request.headers["mcp-protocol-version"] === "2026-07-28") {
      request.headers["mcp-protocol-version"] = "2025-11-25";
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const requestedTool = rpcMethod(request.body) === "tools/call" ? rpcToolName(request.body) : undefined;
    const server = createMcpServer(config, services, requestedTool, response.locals.reachAuth);
    const activeRequest = { server };
    activeRequests.add(activeRequest);
    activeMcpRequests += 1;
    let closed = false;
    const closeRequest = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      activeRequests.delete(activeRequest);
      activeMcpRequests = Math.max(0, activeMcpRequests - 1);
      await server.close().catch((error) => {
        console.error("Failed to close MCP request:", errorMessage(error));
      });
    };
    response.once("finish", () => void closeRequest());
    response.once("close", () => void closeRequest());
    try {
      transport.onerror = (error) => {
        console.error("MCP transport error:", errorMessage(error));
      };
      await server.connect(transport);
      if (!dispatchBrowserAgentRequest(request, response, mcpRequestMayHaveEffects(request.body))) {
        await closeRequest();
        return;
      }
      // SDK close aborts its signal, not the underlying tool promise. Preserve
      // the uncertain-effect hold on disconnect even if transport work returns.
      await transport.handleRequest(request, response, request.body);
    } catch (error) {
      console.error("MCP POST failed:", errorMessage(error));
      if (!response.headersSent) {
        rpcError(response, 500, "Internal MCP server error");
      }
      await closeRequest();
    }
  };

  const methodNotAllowed = (_request: Request, response: Response): void => {
    response.set("Allow", "POST");
    rpcError(response, 405, "Stateless MCP accepts POST requests only");
  };

  app.post(
    config.endpoint,
    authenticate,
    parseMcpJson,
    (request, response) => {
      void postHandler(request, response);
    },
  );
  app.get(config.endpoint, authenticate, methodNotAllowed);
  app.delete(config.endpoint, authenticate, methodNotAllowed);

  app.use(
    (
      error: unknown,
      _request: Request,
      response: Response,
      _next: express.NextFunction,
    ) => {
      if (!response.headersSent) {
        rpcError(response, 400, `Invalid request body: ${errorMessage(error)}`);
      }
    },
  );

  const cleanupInterval = setInterval(() => {
    services.processManager.prune();
  }, Math.min(config.processRetentionMs, 60_000));
  cleanupInterval.unref();

  const httpServer = await new Promise<HttpServer>((resolve, reject) => {
    const listeningServer = app.listen(config.port, config.host, () => resolve(listeningServer));
    listeningServer.once("error", error => {
      clearInterval(cleanupInterval);
      void reachJobs?.close().finally(() => reject(error));
      if (!reachJobs) reject(error);
    });
  });

  const resume = registerControlWorkflow(undefined, config, services);
  const resumeInterval = !serverProfile ? setInterval(() => {
    if (pendingResume) return;
    const release = admission.enter();
    if (!release) return;
    const releaseTakeover = takeover?.enterAgentRequest();
    if (takeover && !releaseTakeover) { release(); return; }
    pendingResume = Promise.resolve().then(resume)
      .catch(() => console.error("Control repair reconciliation failed"))
      .finally(() => { pendingResume = undefined; releaseTakeover?.(); release(); });
  }, 2000).unref() : undefined;
  // Opt-in P2 receipt observation is bounded by the same admission fence as
  // MCP/Console requests. It does not dispatch jobs or use the model.
  reachGoals?.startAuthorizedContinuation(() => {
    const release = admission.enter();
    if (!release) return;
    const releaseTakeover = takeover?.enterAgentRequest();
    if (takeover && !releaseTakeover) { release(); return; }
    return () => { releaseTakeover?.(); release(); };
  });
  const authCheckInterval = oauthProvider ? setInterval(checkAuth, 30_000).unref() : undefined;
  const close = async (): Promise<void> => {
    clearInterval(resumeInterval);
    const probes = await closeTaskAccessProbes(services.fileService);
    if (probes.active || probes.unreaped) console.error("Task access probe cleanup remains unverified");
    await pendingResume;
    clearInterval(authCheckInterval);
    clearInterval(cleanupInterval);
    const requests = [...activeRequests];
    activeRequests.clear();
    activeMcpRequests = 0;
    await Promise.allSettled(requests.map((request) => request.server.close()));
    await reachGoals?.stopAuthorizedContinuation();
    await reachJobs?.close();
    await services.browser?.close();
    await services.existingChrome?.close();
    await services.processManager.shutdown();
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    await takeover?.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  return { httpServer, close, admission, ...(takeover ? { takeover } : {}) };
}
