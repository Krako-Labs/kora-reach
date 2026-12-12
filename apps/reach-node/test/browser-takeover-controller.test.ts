import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { BrowserTakeoverController, type BrowserTakeoverDependencies } from "../src/browser-takeover-controller.js";
import { TakeoverHeld, type TakeoverScope } from "../src/browser-takeover-gate.js";

const scope: TakeoverScope = {
  jobId: "approved-control-job", ownerId: "owner-grant", nodeId: "test-node",
  profileId: "test-profile", tabId: "tab-1", origin: "https://login.example", accountId: "expected-account-digest",
};
const directories: string[] = [];
const controllers: BrowserTakeoverController[] = [];

async function fixture(overrides: Partial<BrowserTakeoverDependencies> = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "reach-takeover-controller-"));
  directories.push(directory);
  const dependencies: BrowserTakeoverDependencies = {
    inspectIdle: async () => true,
    inspectBinding: async () => true,
    // Unit double only. HTTP/real-browser acceptance must supply independent account evidence.
    verifyAuthenticated: async expected => ({ ...expected }),
    ...overrides,
  };
  const controller = await BrowserTakeoverController.open(directory, dependencies);
  controllers.push(controller);
  return { controller, directory, dependencies,
    checkpoint: path.join(directory, "browser-takeover", "checkpoint.json") };
}

afterEach(async () => {
  for (const controller of controllers.splice(0)) await controller.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("browser takeover runtime controller", () => {
  it("persists private hold before owner work and resumes only the original job after verified evidence", async () => {
    let authenticated = false;
    const { controller, checkpoint } = await fixture({
      verifyAuthenticated: async expected => authenticated ? { ...expected } : undefined,
    });
    const handoff = await controller.begin(scope);
    expect(JSON.parse(await readFile(checkpoint, "utf8")).phase).toBe("owner_control");
    expect(controller.enterAgentRequest()).toBeUndefined();
    let agentCalls = 0;
    await expect(controller.agent("observation", async () => ++agentCalls)).rejects.toBeInstanceOf(TakeoverHeld);
    let ownerCalls = 0;
    await controller.owner(handoff.id, async observed => {
      expect(observed).toEqual(scope);
      ownerCalls++;
      authenticated = true;
    });
    expect(await controller.finish(handoff.id)).toEqual({ state: "agent_control", jobId: scope.jobId });
    expect(await controller.finish(handoff.id)).toEqual({ state: "agent_control", jobId: scope.jobId });
    expect(ownerCalls).toBe(1);
    expect(agentCalls).toBe(0);
    expect(JSON.parse(await readFile(checkpoint, "utf8")).phase).toBe("completed");
    expect(await controller.agent("observation", async () => "verified result")).toBe("verified result");
  });

  it("rejects takeover while the complete agent HTTP response is outstanding", async () => {
    const { controller } = await fixture();
    const release = controller.enterAgentRequest()!;
    await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    release(); release();
    expect(controller.status().activeRequests).toBe(0);
    const handoff = await controller.begin(scope);
    await controller.revoke(handoff.id);
  });

  it("requires idle proof and does not treat an uncertain transport disconnect as drained", async () => {
    const { controller } = await fixture();
    const release = controller.enterAgentRequest()!;
    controller.noteUncertainDisconnect();
    release();
    await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    expect(controller.status().uncertainRequests).toBe(1);
  });

  it("closes new agent admissions before awaiting disk and idle inspection", async () => {
    let inspected!: () => void;
    let releaseInspection!: () => void;
    const entered = new Promise<void>(resolve => { inspected = resolve; });
    const pending = new Promise<void>(resolve => { releaseInspection = resolve; });
    const { controller } = await fixture({ inspectIdle: async () => { inspected(); await pending; return true; } });
    const begin = controller.begin(scope);
    await entered;
    expect(controller.enterAgentRequest()).toBeUndefined();
    await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    releaseInspection();
    await begin;
  });

  it("does not enter private mode while an admitted port operation remains active", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const { controller } = await fixture();
    const observation = controller.agent("observation", async () => { await pending; return "old frame"; });
    await expect(controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    finish();
    await expect(observation).resolves.toBe("old frame");
    await controller.begin(scope);
  });

  it("cancels before owner entry when existing jobs prevent idleness and keeps independent work available", async () => {
    const original = await fixture({ inspectIdle: async () => false });
    await expect(original.controller.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
    expect(original.controller.status().state).toBe("agent_control");
    expect(JSON.parse(await readFile(original.checkpoint, "utf8")).phase).toBe("cancelled_before_owner");
    expect(await original.controller.agent("observation", async () => "original work continues")).toBe("original work continues");
    const id = original.controller.status().id!;
    await expect(original.controller.owner(id, async () => "must not expose frame")).rejects.toBeInstanceOf(TakeoverHeld);
    await expect(original.controller.finish(id)).rejects.toBeInstanceOf(TakeoverHeld);
    await original.controller.close();
    const recovered = await BrowserTakeoverController.open(original.directory, original.dependencies);
    controllers.push(recovered);
    const release = recovered.enterAgentRequest();
    expect(release).toBeTypeOf("function");
    release!();
  });

  it("requires fresh exact binding before and after every owner operation", async () => {
    let matches = true;
    const { controller } = await fixture({ inspectBinding: async () => matches });
    const handoff = await controller.begin(scope);
    await expect(controller.owner(handoff.id, async () => {
      matches = false;
      return "frame from an unexpected site";
    })).rejects.toBeInstanceOf(TakeoverHeld);
    expect(controller.status().state).toBe("blocked");
  });

  it("never exposes input values through a backend exception or checkpoint", async () => {
    const enteredPassword = "test-only-password-must-not-escape";
    const { controller, checkpoint } = await fixture();
    const handoff = await controller.begin(scope);
    let caught: unknown;
    try { await controller.owner(handoff.id, async () => { throw Error("fill(" + enteredPassword + ") timed out"); }); }
    catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(TakeoverHeld);
    expect(String(caught)).not.toContain(enteredPassword);
    expect(await readFile(checkpoint, "utf8")).not.toContain(enteredPassword);
  });

  it("refuses wrong-account verification and leaves agent execution held", async () => {
    const { controller } = await fixture({ verifyAuthenticated: async expected => ({ ...expected, accountId: "different-account" }) });
    const handoff = await controller.begin(scope);
    await expect(controller.finish(handoff.id)).rejects.toBeInstanceOf(TakeoverHeld);
    expect(controller.enterAgentRequest()).toBeUndefined();
    expect(controller.status().state).toBe("blocked");
  });

  it("does not resume automatically after expiration", async () => {
    let now = 1_800_000_000_000;
    const { controller } = await fixture({ now: () => now, monotonicNow: () => now });
    const handoff = await controller.begin(scope, 1000);
    now += 1001;
    await expect(controller.owner(handoff.id, async () => "private frame")).rejects.toBeInstanceOf(TakeoverHeld);
    await expect(controller.finish(handoff.id)).rejects.toBeInstanceOf(TakeoverHeld);
    expect(controller.enterAgentRequest()).toBeUndefined();
    expect(controller.status().state).toBe("blocked");
  });

  it("does not lengthen an owner lease when the wall clock moves backward", async () => {
    let wall = 1_800_000_000_000;
    let monotonic = 100;
    const { controller } = await fixture({ now: () => wall, monotonicNow: () => monotonic });
    const handoff = await controller.begin(scope, 1000);
    wall -= 60_000;
    monotonic += 1001;
    await expect(controller.owner(handoff.id, async () => "private frame")).rejects.toBeInstanceOf(TakeoverHeld);
    expect(controller.enterAgentRequest()).toBeUndefined();
  });

  it("suppresses an in-flight owner result after revocation and refuses concurrent finish", async () => {
    const { controller } = await fixture();
    const handoff = await controller.begin(scope);
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const operation = controller.owner(handoff.id, async () => { entered(); await pending; return "private pixels"; });
    await started;
    await expect(controller.finish(handoff.id)).rejects.toBeInstanceOf(TakeoverHeld);
    await controller.revoke(handoff.id);
    finish();
    await expect(operation).rejects.toBeInstanceOf(TakeoverHeld);
    expect(controller.enterAgentRequest()).toBeUndefined();
  });

  it("restores a private hold after restart and reconciles without repeating any owner action", async () => {
    let verified = false;
    const original = await fixture({ verifyAuthenticated: async expected => verified ? { ...expected } : undefined });
    const handoff = await original.controller.begin(scope);
    await original.controller.close();
    const recovered = await BrowserTakeoverController.open(original.directory, original.dependencies);
    controllers.push(recovered);
    expect(recovered.status().recoveryRequired).toBe(true);
    expect(recovered.currentScope()).toEqual(scope);
    expect(recovered.enterAgentRequest()).toBeUndefined();
    await expect(recovered.owner(handoff.id, async () => "not an authenticated owner lease")).rejects.toBeInstanceOf(TakeoverHeld);
    await expect(recovered.reconcile(handoff.id)).rejects.toBeInstanceOf(TakeoverHeld);
    verified = true;
    expect(await recovered.reconcile(handoff.id)).toEqual({ state: "agent_control", jobId: scope.jobId });
  });

  it("reopens a completed checkpoint without repeating login or job execution", async () => {
    const original = await fixture();
    const handoff = await original.controller.begin(scope);
    await original.controller.finish(handoff.id);
    await original.controller.close();
    const recovered = await BrowserTakeoverController.open(original.directory, original.dependencies);
    controllers.push(recovered);
    const release = recovered.enterAgentRequest();
    expect(release).toBeTypeOf("function");
    release!();
  });

  it("holds corrupt or overly readable checkpoints instead of silently forgetting private mode", async () => {
    const original = await fixture();
    const handoff = await original.controller.begin(scope);
    await original.controller.close();
    await chmod(original.checkpoint, 0o644);
    const insecure = await BrowserTakeoverController.open(original.directory, original.dependencies);
    controllers.push(insecure);
    expect(insecure.status().state).toBe("blocked");
    await expect(insecure.reconcile(handoff.id)).rejects.toBeInstanceOf(TakeoverHeld);
    await insecure.close();
    await chmod(original.checkpoint, 0o600);
    await writeFile(original.checkpoint, "{incomplete\n");
    const corrupt = await BrowserTakeoverController.open(original.directory, original.dependencies);
    controllers.push(corrupt);
    expect(corrupt.enterAgentRequest()).toBeUndefined();
    await expect(corrupt.begin(scope)).rejects.toBeInstanceOf(TakeoverHeld);
  });

  it("excludes a second controller for the same private state", async () => {
    const original = await fixture();
    await expect(BrowserTakeoverController.open(original.directory, original.dependencies))
      .rejects.toMatchObject({ code: "REACH_STATE_WRITER_OCCUPIED" });
  });
});
