import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BrowserTakeoverController } from "../src/browser-takeover-controller.js";
import { TakeoverHeld, type TakeoverScope } from "../src/browser-takeover-gate.js";
import { dispatchBrowserAgentRequest, fenceBrowserAgentResponse, mcpRequestMayHaveEffects,
  runBrowserAgentRequest } from "../src/browser-agent-request.js";

const scope: TakeoverScope = {
  jobId: "disconnect-test-job", ownerId: "fixture-owner", nodeId: "fixture-node",
  profileId: "fixture-profile", tabId: "fixture-tab", origin: "https://fixture.example", accountId: "fixture-account",
};
const fixtures: Array<{ directory: string; controller: BrowserTakeoverController }> = [];

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "reach-browser-disconnect-"));
  const controller = await BrowserTakeoverController.open(directory, {
    inspectIdle: async () => true, inspectBinding: async () => true,
    verifyAuthenticated: async expected => ({ ...expected }),
  });
  fixtures.push({ directory, controller });
  return controller;
}

/** Event/transport doubles; the real controller owns admission and durable state. */
function responsePair() {
  const request = Object.assign(new EventEmitter(), { aborted: false }) as IncomingMessage;
  const response = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false }) as ServerResponse;
  return {
    request, response,
    disconnect() { Object.assign(response, { destroyed: true }); response.emit("close"); },
    finish() { Object.assign(response, { writableEnded: true }); response.emit("finish"); response.emit("close"); },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(async () => {
  for (const { controller, directory } of fixtures.splice(0)) {
    await controller.close();
    await rm(directory, { recursive: true, force: true });
  }
});

describe("browser owner HTTP disconnect admission", () => {
  it("allows the first owner handoff after an aborted request that never dispatched computer work", async () => {
    const controller = await fixture(), pair = responsePair();
    expect(fenceBrowserAgentResponse(controller, pair.request, pair.response)).toBe(true);
    await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    // Covers authentication refusal, a static response, 404 and body parse failure.
    pair.disconnect();
    expect(controller.status()).toMatchObject({ activeRequests: 0, uncertainRequests: 0 });
    await expect(controller.begin(scope)).resolves.toMatchObject({ state: "owner_control" });
  });

  it("cannot dispatch a delayed authentication result after disconnect and owner acquisition", async () => {
    const controller = await fixture(), pair = responsePair();
    fenceBrowserAgentResponse(controller, pair.request, pair.response);
    pair.disconnect();
    await controller.begin(scope);
    let effects = 0;
    expect(dispatchBrowserAgentRequest(pair.request, pair.response, true)).toBe(false);
    await runBrowserAgentRequest(pair.request, pair.response, async () => ++effects, true);
    expect(effects).toBe(0);
    expect(controller.status()).toMatchObject({ state: "owner_control", activeRequests: 0, uncertainRequests: 0 });
  });

  it("keeps an aborted read callback fenced until it settles without leaving a permanent hold", async () => {
    const controller = await fixture(), pair = responsePair(), pending = deferred();
    fenceBrowserAgentResponse(controller, pair.request, pair.response);
    const work = runBrowserAgentRequest(pair.request, pair.response, async () => { await pending.promise; }, false);
    try {
      pair.disconnect();
      expect(controller.status()).toMatchObject({ activeRequests: 1, uncertainRequests: 0 });
      await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    } finally { pending.resolve(); await work; }
    expect(controller.status()).toMatchObject({ activeRequests: 0, uncertainRequests: 0 });
    await expect(controller.begin(scope)).resolves.toMatchObject({ state: "owner_control" });
  });

  it("holds the whole response after a read callback ends and releases only once", async () => {
    const controller = await fixture(), pair = responsePair();
    fenceBrowserAgentResponse(controller, pair.request, pair.response);
    await runBrowserAgentRequest(pair.request, pair.response, async () => "serialized later", false);
    expect(controller.status().activeRequests).toBe(1);
    await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    pair.finish(); pair.disconnect();
    expect(controller.status()).toMatchObject({ activeRequests: 0, uncertainRequests: 0 });
    await controller.begin(scope);
  });

  it("holds a callback that continues after a response finishes", async () => {
    const controller = await fixture(), pair = responsePair(), pending = deferred();
    fenceBrowserAgentResponse(controller, pair.request, pair.response);
    const work = runBrowserAgentRequest(pair.request, pair.response, async () => { await pending.promise; }, false);
    try {
      pair.finish();
      expect(controller.status().activeRequests).toBe(1);
      await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    } finally { pending.resolve(); await work; }
    expect(controller.status().activeRequests).toBe(0);
    await controller.begin(scope);
  });

  it("does not clear an uncertain effect when its socket closes or its handler later returns", async () => {
    const controller = await fixture(), pair = responsePair(), pending = deferred();
    fenceBrowserAgentResponse(controller, pair.request, pair.response);
    let effects = 0;
    const work = runBrowserAgentRequest(pair.request, pair.response, async () => { effects++; await pending.promise; }, true);
    try {
      pair.disconnect();
      expect(controller.status()).toMatchObject({ activeRequests: 1, uncertainRequests: 1 });
      await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    } finally { pending.resolve(); await work; }
    expect(effects).toBe(1);
    expect(controller.status()).toMatchObject({ activeRequests: 0, uncertainRequests: 1 });
    await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
  });

  it("retains the uncertain hold for detached MCP handlers even without an awaited callback", async () => {
    const controller = await fixture(), pair = responsePair();
    fenceBrowserAgentResponse(controller, pair.request, pair.response);
    expect(dispatchBrowserAgentRequest(pair.request, pair.response, true)).toBe(true);
    pair.disconnect();
    expect(controller.status()).toMatchObject({ activeRequests: 0, uncertainRequests: 1 });
    await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
  });

  it("does not count a successful completed effect as an uncertain disconnect", async () => {
    const controller = await fixture(), pair = responsePair();
    fenceBrowserAgentResponse(controller, pair.request, pair.response);
    expect(dispatchBrowserAgentRequest(pair.request, pair.response, true)).toBe(true);
    pair.finish();
    expect(controller.status()).toMatchObject({ activeRequests: 0, uncertainRequests: 0 });
    await controller.begin(scope);
  });

  it("exempts only known protocol discovery and never trusts a readOnlyHint on a tool", () => {
    for (const method of ["initialize", "ping", "tools/list", "notifications/initialized"]) {
      expect(mcpRequestMayHaveEffects({ jsonrpc: "2.0", id: 1, method })).toBe(false);
    }
    for (const body of [undefined, [], { method: "future/method" }, { method: "resources/read" },
      { method: "tools/call", params: { name: "browser_snapshot", readOnlyHint: true } }]) {
      expect(mcpRequestMayHaveEffects(body)).toBe(true);
    }
  });

  it("still rejects new HTTP responses while private owner control is active", async () => {
    const controller = await fixture(), pair = responsePair();
    await controller.begin(scope);
    expect(fenceBrowserAgentResponse(controller, pair.request, pair.response)).toBe(false);
    expect(controller.status().activeRequests).toBe(0);
  });
});
