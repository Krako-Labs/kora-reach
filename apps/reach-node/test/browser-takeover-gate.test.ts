import { describe, expect, it } from "vitest";
import { BrowserTakeoverGate, TakeoverHeld, type TakeoverScope } from "../src/browser-takeover-gate.js";
const scope: TakeoverScope = { jobId: "job1", ownerId: "owner1", nodeId: "node1", profileId: "profile1", tabId: "tab1", origin: "https://example.test", accountId: "account1" };
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((r,j) => { resolve=r; reject=j; }); return { promise, resolve, reject }; }
describe("browser takeover admission primitive", () => {
  it("preserves normal agent results and errors before takeover", async () => {
    const g = new BrowserTakeoverGate();
    await expect(g.agent("observation", async () => 42)).resolves.toBe(42);
    await expect(g.agent("observation", async () => { throw new Error("normal"); })).rejects.toThrow("normal");
    expect(g.status().agentInFlight).toBe(0);
  });
  it("drains outstanding observations and discards stale data before granting owner control", async () => {
    const g = new BrowserTakeoverGate();
    const d = deferred<string>();
    const p = g.agent("observation", () => d.promise);
    const assertion = expect(p).rejects.toBeInstanceOf(TakeoverHeld);
    const lease = g.request(scope, 1000);
    expect(g.status()).toMatchObject({state:"draining",agentInFlight:1});
    expect(() => g.beginOwner(lease)).toThrow(TakeoverHeld);
    let called = false;
    await expect(g.agent("observation", async () => { called = true; })).rejects.toBeInstanceOf(TakeoverHeld);
    expect(called).toBe(false);
    d.resolve("old frame");
    await assertion;
    g.beginOwner(lease);
    expect(g.status()).toMatchObject({state:"owner_control",agentInFlight:0});
  });
  it("discards a late observation error without replaying it", async () => {
    const g = new BrowserTakeoverGate(), d = deferred<void>();
    let reads=0;
    const p = g.agent("observation", async () => { reads++; return d.promise; });
    const assertion = expect(p).rejects.toBeInstanceOf(TakeoverHeld);
    const lease = g.request(scope, 1000);
    d.reject(new Error("private data"));
    await assertion;
    g.beginOwner(lease);
    expect(reads).toBe(1);
  });
  it("refuses takeover while a mutation awaits its normal result", async () => {
    const g = new BrowserTakeoverGate(), d = deferred<number>();
    const p = g.agent("effect", () => d.promise);
    expect(g.status().effectsInFlight).toBe(1);
    expect(() => g.request(scope, 1000)).toThrow(TakeoverHeld);
    expect(g.status().state).toBe("agent_control");
    d.resolve(1); await expect(p).resolves.toBe(1);
    const lease = g.request(scope, 1000); g.beginOwner(lease);
    expect(g.status().effectsInFlight).toBe(0);
  });
  it("keeps an expired draining lease held even after a read settles", async () => {
    let now = 0;
    const g = new BrowserTakeoverGate(() => now), d = deferred<number>();
    const p = g.agent("observation", () => d.promise);
    const assertion = expect(p).rejects.toBeInstanceOf(TakeoverHeld);
    const l = g.request(scope, 1000); now = 1001;
    d.resolve(1); await assertion;
    expect(() => g.beginOwner(l)).toThrow(TakeoverHeld);
    expect(g.status().state).toBe("blocked");
  });
  it("serializes owner operations and refuses finish until drained", async () => {
    const g = new BrowserTakeoverGate(), d = deferred<number>();
    const l = g.request(scope,1000);
    g.beginOwner(l);
    const p = g.owner(l,()=>d.promise);
    await expect(g.owner(l,async()=>2)).rejects.toBeInstanceOf(TakeoverHeld);
    expect(()=>g.finishOwner(l)).toThrow(TakeoverHeld);
    d.resolve(1); await expect(p).resolves.toBe(1);
    g.finishOwner(l);
    await expect(g.agent("observation", async()=>0)).rejects.toBeInstanceOf(TakeoverHeld);
    g.completeVerification(l,scope);
    await expect(g.agent("observation", async()=>3)).resolves.toBe(3);
  });
  it.each(["jobId","ownerId","nodeId","profileId","tabId","origin","accountId"] as const)("fails closed on different %s", async (field) => {
    const g = new BrowserTakeoverGate(), l = g.request(scope,1000);
    g.beginOwner(l); g.finishOwner(l);
    expect(()=>g.completeVerification(l,{...scope,[field]:"wrong"})).toThrow(TakeoverHeld);
    expect(g.status().state).toBe("blocked");
    await expect(g.agent("observation", async()=>0)).rejects.toBeInstanceOf(TakeoverHeld);
  });
  it("does not automatically return agent control at expiration", async () => {
    let now=0;
    const g=new BrowserTakeoverGate(()=>now), l=g.request(scope,1000);
    g.beginOwner(l); now=1000;
    await expect(g.owner(l,async()=>1)).rejects.toBeInstanceOf(TakeoverHeld);
    expect(g.status().state).toBe("blocked");
    await expect(g.agent("observation", async()=>1)).rejects.toBeInstanceOf(TakeoverHeld);
  });
  it("revocation rejects late owner result and prevents resume", async () => {
    const g=new BrowserTakeoverGate(), d=deferred<string>(), l=g.request(scope,1000);
    g.beginOwner(l); const p=g.owner(l,()=>d.promise);
    const assertion=expect(p).rejects.toBeInstanceOf(TakeoverHeld);
    g.revoke(l); d.resolve("late"); await assertion;
    expect(g.status()).toMatchObject({state:"blocked",ownerInFlight:0});
    expect(()=>g.finishOwner(l)).toThrow(TakeoverHeld);
  });
  it("rejects copied and stale lease objects, including after another handoff", () => {
    const g=new BrowserTakeoverGate(), l=g.request(scope,1000);
    expect(()=>g.beginOwner({...l})).toThrow(TakeoverHeld);
    g.beginOwner(l); g.finishOwner(l); g.completeVerification(l,scope);
    const next=g.request(scope,1000);
    expect(()=>g.revoke(l)).toThrow(TakeoverHeld);
    g.beginOwner(next);
  });
  it("snapshots the scope and excludes unrelated fields", () => {
    const g=new BrowserTakeoverGate(), input={...scope,unexpected:"ignore"};
    const l=g.request(input,1000); input.accountId="changed";
    expect(l.scope.accountId).toBe(scope.accountId);
    expect(l.scope).not.toHaveProperty("unexpected");
    expect(Object.isFrozen(l.scope)).toBe(true);
  });
  it("rejects unbounded TTL and non-origin URLs without opening a lease", () => {
    const g=new BrowserTakeoverGate();
    expect(()=>g.request(scope,Infinity)).toThrow(TakeoverHeld);
    expect(()=>g.request({...scope,origin:"invalid"},1000)).toThrow(TakeoverHeld);
    expect(()=>g.request({...scope,origin:"https://example.test/path"},1000)).toThrow(TakeoverHeld);
    expect(g.status().state).toBe("agent_control");
  });
});
