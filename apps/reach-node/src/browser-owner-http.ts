import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import { z } from "zod";
import { tokensEqual } from "./auth.js";
import { ControlError } from "./control-errors.js";
import type { AppConfig } from "./config.js";
import type { McpServices } from "./mcp-server.js";
import type { BrowserTakeoverController } from "./browser-takeover-controller.js";
import type { TakeoverScope } from "./browser-takeover-gate.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const targetSchema = z.object({ jobId: z.uuid(), tabId: z.string().min(1).max(128), session: z.enum(["managed", "existing"]) }).strict();
const planSchema = z.object({ target: z.object({ session: z.enum(["managed", "existing"]), bundle: z.literal("com.google.Chrome"), title: z.string().min(1), origin: z.url(), accountControl: z.string().min(1).max(180) }) });
const inputSchema = z.object({ frameId: z.uuid(), action: z.enum(["click", "text", "key", "scroll"]), x: z.number().optional(), y: z.number().optional(), text: z.string().max(4096).optional(), key: z.string().max(20).optional(), deltaY: z.number().optional() }).strict();
const cookieName = "reach_browser_owner";
const assetDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), "console");

/** Bind takeover to an existing immutable control_begin plan, never a new UI claim. */
export function browserOwnerBinding(config: AppConfig, services: McpServices) {
  const ownerId = createHmac("sha256", config.oauthApprovalKey!).update("reach-owner/v1").digest("hex");
  const readPlan = async (jobId: string) => {
    z.uuid().parse(jobId);
    return planSchema.parse(JSON.parse(await readFile(path.join(config.reachStateDirectory, "control-jobs", jobId, "plan.json"), "utf8")));
  };
  const portFor = (session: "managed" | "existing") => session === "managed" ? services.browser : services.existingChrome;
  async function resolve(target: z.infer<typeof targetSchema>, expected?: TakeoverScope): Promise<TakeoverScope> {
    services.fileService.policy?.execution();
    // Existing Chrome's configured path is not proof of its actual profile.
    // Keep owner takeover unavailable there until the adapter can attest it.
    if (target.session !== "managed") throw new Error("Owner binding unavailable");
    const plan = await readPlan(target.jobId), port = portFor(target.session);
    if (plan.target.session !== target.session || !port?.ownerIdentity || !port.ownerView || !port.ownerInput || !services.nodeIdentity) throw new Error("Owner binding unavailable");
    // This read can reconnect only the recorded managed browser. It never
    // launches a browser when reconciling a private checkpoint after restart.
    const identity = await port.ownerIdentity(target.tabId);
    if (!/^[a-f0-9]{64}$/.test(identity)) throw new Error("Browser binding unavailable");
    const state = await port.status();
    if (!state.connected || !state.running || !state.managed || !state.profileDirectory) throw new Error("Browser binding unavailable");
    const scope: TakeoverScope = { jobId: target.jobId, ownerId, nodeId: services.nodeIdentity.id,
      // profileId binds the profile plus its live browser and exact target
      // generation, so reusing tab-N cannot silently rebind a durable scope.
      profileId: digest(target.session + "\0" + state.profileDirectory + "\0" + identity), tabId: target.tabId,
      origin: plan.target.origin, accountId: digest(plan.target.accountControl) };
    // A changed identity is final even if the replacement page's metadata is
    // temporarily unavailable. Never settle reads against a different target.
    if (expected && (Object.keys(scope) as Array<keyof TakeoverScope>).some(key => scope[key] !== expected[key])) throw new Error("Owner binding changed");
    const tab = await port.getTab(target.tabId);
    if (tab.id !== target.tabId || tab.origin !== plan.target.origin || new URL(plan.target.origin).origin !== plan.target.origin) throw new Error("Site binding changed");
    return scope;
  }
  async function inspect(scope: TakeoverScope): Promise<boolean> {
    const deadline = performance.now() + 750;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const plan = await readPlan(scope.jobId);
        await resolve({ jobId: scope.jobId, tabId: scope.tabId, session: plan.target.session }, scope);
        return true;
      } catch (error) {
        const tab = error instanceof ControlError && error.code === "TAB_UNAVAILABLE"
          ? error.details?.tab as { id?: unknown; code?: unknown; origin?: unknown } | undefined : undefined;
        const delay = [75, 150][attempt];
        if (!tab || tab.id !== scope.tabId || (tab.code !== "TAB_CHANGED" && tab.code !== "TAB_OBSERVATION_FAILED") ||
          (tab.origin !== undefined && tab.origin !== scope.origin) || delay === undefined || performance.now() + delay > deadline) return false;
        // Navigation can briefly destroy both title-reading contexts. Settle
        // only those reads; never repeat owner input or tolerate a wrong site.
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    return false;
  }
  async function verified(scope: TakeoverScope): Promise<TakeoverScope | undefined> {
    if (!await inspect(scope)) return;
    const plan = await readPlan(scope.jobId), port = portFor(plan.target.session)!;
    if ((await port.getTab(scope.tabId)).title !== plan.target.title) return;
    // Return only the approved scope, never the page text/account/cookies.
    const snapshot = await port.snapshot(scope.tabId, 500);
    if (snapshot.origin !== scope.origin || snapshot.truncated || snapshot.elements.filter(element => element.name === plan.target.accountControl).length !== 1) return;
    if ((await port.getTab(scope.tabId)).title !== plan.target.title) return;
    if (!await inspect(scope)) return;
    return scope;
  }
  async function port(scope: TakeoverScope) {
    if (!await inspect(scope)) throw new Error("Owner binding changed");
    return portFor((await readPlan(scope.jobId)).target.session)!;
  }
  return { resolve, inspect, verified, port };
}

/** Separate owner authentication. The normal MCP bearer cannot mint an owner session. */
export function browserOwnerRouter(config: AppConfig, controller: BrowserTakeoverController,
  binding: ReturnType<typeof browserOwnerBinding>) {
  const router = express.Router();
  const origin = new URL(config.publicUrl ?? `http://${config.host}:${config.port}`).origin;
  const url = new URL(origin);
  if (!config.oauthApprovalKey || config.oauthApprovalKey === config.authToken ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw new Error("Owner browser requires an independent owner key and HTTPS or loopback transport");
  }
  type Session = { csrf: string; expires: number; takeoverId?: string };
  const sessions = new Map<string, Session>();
  const attempts = new Map<string, { count: number; until: number }>();
  const secure = url.protocol === "https:";
  const cookie = (value: string, age = 900) => `${cookieName}=${value}; HttpOnly; SameSite=Strict; Path=/owner/browser; Max-Age=${age}${secure ? "; Secure" : ""}`;
  router.use((_request, response, next) => {
    response.set({ "Cache-Control": "no-store", "Pragma": "no-cache", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    next();
  });
  router.get("/", (_request, response) => response.sendFile(path.join(assetDirectory, "owner-browser.html")));
  router.get("/owner-browser.js", (_request, response) => response.sendFile(path.join(assetDirectory, "owner-browser.js")));
  router.use(express.json({ limit: "12kb" }));
  const sameOrigin = (request: Request) => request.header("origin") === origin;
  const fail = (response: Response, status = 409) => response.status(status).json({ error: "Owner request unavailable. Refresh status; never repeat an uncertain input." });
  router.post("/session", (request, response) => {
    if (!sameOrigin(request)) return fail(response, 403);
    const now = Date.now();
    for (const [key, value] of sessions) if (value.expires <= now) sessions.delete(key);
    for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key);
    const peer = request.ip ?? "unknown";
    const attempt = attempts.get(peer) ?? { count: 0, until: now + 60_000 };
    if (attempts.size >= 128 && !attempts.has(peer) || ++attempt.count > 8) return fail(response, 429);
    attempts.set(peer, attempt);
    if (typeof request.body?.key !== "string" || !tokensEqual(request.body.key, config.oauthApprovalKey!)) return fail(response, 401);
    if (sessions.size >= 8) return fail(response, 429);
    const token = randomBytes(32).toString("base64url"), csrf = randomBytes(32).toString("base64url");
    sessions.set(digest(token), { csrf, expires: now + 15 * 60_000 });
    response.set("Set-Cookie", cookie(token)).status(201).json({ csrf });
  });
  router.use((request, response, next) => {
    const raw = (request.header("cookie") ?? "").split(";").map(part => part.trim()).find(part => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
    const session = raw ? sessions.get(digest(raw)) : undefined;
    if (!session || session.expires <= Date.now()) { fail(response, 401); return; }
    if (!tokensEqual(request.header("x-reach-owner-csrf") ?? "", session.csrf) ||
      (request.method !== "GET" && !sameOrigin(request)) || (request.header("origin") && !sameOrigin(request))) { fail(response, 403); return; }
    response.locals.ownerSession = session;
    next();
  });
  router.get("/state", (_request, response) => {
    const state = controller.status(), scope = controller.currentScope();
    response.json({ ...state, ...(scope ? { jobId: scope.jobId, origin: scope.origin } : {}) });
  });
  router.post("/begin", async (request, response) => {
    try {
      const target = targetSchema.parse(request.body);
      const scope = await binding.resolve(target);
      const state = await controller.begin(scope, 5 * 60_000);
      (response.locals.ownerSession as Session).takeoverId = state.id;
      response.status(201).json({ id: state.id, jobId: scope.jobId, origin: scope.origin, expiresAt: state.expiresAt, state: state.state });
    } catch { fail(response); }
  });
  const owned = (response: Response) => {
    const id = (response.locals.ownerSession as Session).takeoverId;
    if (!id || controller.status().id !== id) throw new Error("Owner session does not hold this takeover");
    return id;
  };
  router.post("/reattach", async (request, response) => {
    try {
      const id = z.uuid().parse(request.body?.id);
      if (controller.status().id !== id || controller.status().state !== "owner_control") throw new Error("No active owner lease");
      await controller.owner(id, async () => undefined);
      // The same independently authenticated owner may reconnect. Transfer the
      // transport binding without extending the lease or replaying an input.
      for (const session of sessions.values()) if (session.takeoverId === id) session.takeoverId = undefined;
      (response.locals.ownerSession as Session).takeoverId = id;
      const scope = controller.currentScope()!;
      response.json({ id, jobId: scope.jobId, origin: scope.origin, expiresAt: controller.status().expiresAt });
    } catch { fail(response); }
  });
  router.get("/frame", async (_request, response) => {
    try {
      const result = await controller.owner(owned(response), async scope => (await binding.port(scope)).ownerView!(scope.tabId, scope.origin));
      response.json(result);
    } catch { fail(response); }
  });
  router.post("/input", async (request, response) => {
    try {
      const input = inputSchema.parse(request.body);
      await controller.owner(owned(response), async scope => (await binding.port(scope)).ownerInput!(scope.tabId, scope.origin, input));
      response.json({ accepted: true });
    } catch { fail(response); }
  });
  router.post("/finish", async (_request, response) => {
    try {
      const result = await controller.finish(owned(response));
      (response.locals.ownerSession as Session).takeoverId = undefined;
      response.json({ ...result, next: { tool: "control_run", jobId: result.jobId }, replayedEffects: 0 });
    } catch { fail(response); }
  });
  router.post("/revoke", async (_request, response) => {
    try { await controller.revoke(owned(response)); response.json({ state: "blocked" }); }
    catch { fail(response); }
  });
  router.post("/reconcile", async (request, response) => {
    try {
      const id = z.uuid().parse(request.body?.id);
      // A fresh owner session can reconcile after restart only through the trusted
      // site/account verifier. This never creates a new lease or replays input.
      const result = await controller.reconcile(id);
      response.json({ ...result, replayedEffects: 0 });
    } catch { fail(response); }
  });
  router.post("/logout", async (_request, response) => {
    const session = response.locals.ownerSession as Session;
    if (session.takeoverId) await controller.revoke(session.takeoverId).catch(() => {});
    for (const [key, value] of sessions) if (value === session) sessions.delete(key);
    response.set("Set-Cookie", cookie("", 0)).json({ loggedOut: true });
  });
  router.use((_error: unknown, _request: Request, response: Response, _next: express.NextFunction) => { fail(response, 400); });
  return router;
}
