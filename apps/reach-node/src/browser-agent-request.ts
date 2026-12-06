import type { IncomingMessage, ServerResponse } from "node:http";

import type { BrowserTakeoverController } from "./browser-takeover-controller.js";

type Controller = Pick<BrowserTakeoverController, "enterAgentRequest" | "noteUncertainDisconnect">;
interface RequestFence {
  closed: boolean;
  responseDone: boolean;
  effectsDispatched: boolean;
  pending: number;
  releaseIfDone(): void;
}
const fences = new WeakMap<IncomingMessage, RequestFence>();

/** Keep the entire HTTP response outside the owner's private browser interval. */
export function fenceBrowserAgentResponse(
  controller: Controller, request: IncomingMessage, response: ServerResponse,
): boolean {
  const release = controller.enterAgentRequest();
  if (!release) return false;
  let released = false;
  const fence: RequestFence = {
    closed: false, responseDone: false, effectsDispatched: false, pending: 0,
    releaseIfDone() {
      if (!released && fence.responseDone && fence.pending === 0) { released = true; release(); }
    },
  };
  fences.set(request, fence);
  response.once("finish", () => { fence.responseDone = true; fence.releaseIfDone(); });
  response.once("close", () => {
    fence.closed = true;
    fence.responseDone = true;
    // Auth/body parsing, static files and a 404 do not dispatch computer work.
    // A socket close after a possible effect is not proof that the work stopped.
    if (!response.writableEnded && fence.effectsDispatched) controller.noteUncertainDisconnect();
    fence.releaseIfDone();
  });
  return true;
}

/** Call after authentication/parsing and again after an awaited pre-dispatch step. */
export function dispatchBrowserAgentRequest(
  request: IncomingMessage, response: ServerResponse, mayHaveEffects: boolean,
): boolean {
  const fence = fences.get(request);
  // In particular, OAuth verification must not resume a dead request after its
  // response fence has been released and the owner has acquired the browser.
  if (request.aborted || response.destroyed || response.writableEnded || fence?.closed) return false;
  if (fence && mayHaveEffects) fence.effectsDispatched = true;
  return true;
}

/** Retain async read handlers until their actual callback/stream has settled. */
export async function runBrowserAgentRequest<T>(
  request: IncomingMessage, response: ServerResponse, operation: () => Promise<T>, mayHaveEffects: boolean,
): Promise<T | undefined> {
  if (!dispatchBrowserAgentRequest(request, response, mayHaveEffects)) return undefined;
  const fence = fences.get(request);
  if (fence) fence.pending++;
  try { return await operation(); }
  finally { if (fence) { fence.pending--; fence.releaseIfDone(); } }
}

/** Only protocol discovery is exempt; a tool's readOnlyHint is not a completion proof. */
export function mcpRequestMayHaveEffects(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return true;
  const method = (body as { method?: unknown }).method;
  return typeof method !== "string" || !["initialize", "ping", "tools/list", "notifications/initialized"].includes(method);
}
