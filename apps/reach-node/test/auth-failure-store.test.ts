import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, chmod, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthFailureStore, authFailureKey, type AuthProbeOutcome } from "../src/auth-failure-store.js";
import { withGoalWriter } from "../src/goal-checkpoint-writer.js";

const roots: string[] = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-auth-store-")); roots.push(root);
  await chmod(root, 0o700);
  return { root, store: new AuthFailureStore(root), key: authFailureKey(["fixture-host", "fixture-principal", "repo", "read", "https-public"]) };
}
const outcome = (code: AuthProbeOutcome["code"]): AuthProbeOutcome => ({
  code, observedAt: new Date().toISOString(), readVerified: code === "READY", cleanupVerified: true,
  evidence: [code === "READY" ? "fixture_read_verified" : "fixture_failure"],
});

describe("persistent authentication failure coordination", () => {
  it("coalesces independent service instances and retains original evidence time", async () => {
    const { root, store, key } = await setup();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const run = vi.fn(async () => { await barrier; return outcome("READY"); });
    const first = store.run(key, run);
    const second = new AuthFailureStore(root).run(key, run);
    await new Promise(resolve => setTimeout(resolve, 20)); release();
    const results = await Promise.all([first, second]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(results.map(result => result.disposition).sort()).toEqual(["executed", "reused"]);
    expect(results[0]!.outcome.observedAt).toBe(results[1]!.outcome.observedAt);
  });

  it("keeps an explicit owner denial across new instances and elapsed time; stale resume fails", async () => {
    const { root, store, key } = await setup();
    await store.run(key, async () => outcome("AUTH_REQUIRED"));
    const old = await store.status(key);
    await store.recordDenial(key, old.revision);
    const denied = await store.status(key);
    expect(denied.revision).not.toBe(old.revision);
    await expect(store.resume(key, old.revision)).rejects.toThrow("state changed");
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + 7 * 86400000);
    const probe = vi.fn(async () => outcome("READY"));
    const result = await new AuthFailureStore(root).run(key, probe);
    expect(result).toMatchObject({ disposition: "suppressed", ownerResumeRequired: true, outcome: { code: "AUTH_DENIED" } });
    expect(probe).not.toHaveBeenCalled();
    await store.resume(key, denied.revision);
    expect((await store.run(key, probe)).outcome.code).toBe("READY");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("preserves append-only owner intent and applied receipts when resuming a denial", async () => {
    const { root, store, key } = await setup();
    await store.run(key, async () => outcome("AUTH_REQUIRED"));
    await store.recordDenial(key, (await store.status(key)).revision);
    const denied = await store.status(key);
    await store.resume(key, denied.revision);
    const directory = path.join(root, "auth-failures", key, "owner-actions");
    const files = await readdir(directory);
    expect(files).toHaveLength(4);
    const records = await Promise.all(files.map(async file => JSON.parse(await readFile(path.join(directory, file), "utf8"))));
    expect(records.filter(record => record.action === "deny" && record.status === "applied")).toHaveLength(1);
    expect(records.filter(record => record.action === "resume" && record.status === "applied")).toHaveLength(1);
    expect(records.find(record => record.action === "resume").previousRevision).toBe(denied.revision);
  });

  it("uses a fresh generation even for two otherwise identical owner denials", async () => {
    const { store, key } = await setup();
    await store.run(key, async () => outcome("AUTH_REQUIRED"));
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-03T00:00:00.000Z"));
    const first = await store.status(key);
    await store.recordDenial(key, first.revision);
    const second = await store.status(key);
    await store.recordDenial(key, second.revision);
    expect((await store.status(key)).revision).not.toBe(second.revision);
    await expect(store.resume(key, second.revision)).rejects.toThrow("state changed");
  });

  it("permits only three bounded network attempts with exponential backoff", async () => {
    const { store, key } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    const probe = vi.fn(async () => outcome("NETWORK_UNAVAILABLE"));
    const first = await store.run(key, probe);
    expect((await store.run(key, probe)).disposition).toBe("suppressed");
    vi.setSystemTime(new Date(first.retryAt!).getTime() + 1);
    const second = await store.run(key, probe);
    expect(new Date(second.retryAt!).getTime() - Date.now()).toBe(2000);
    vi.setSystemTime(new Date(second.retryAt!).getTime() + 1);
    expect(await store.run(key, probe)).toMatchObject({ ownerResumeRequired: true, outcome: { code: "NETWORK_UNAVAILABLE" } });
    vi.setSystemTime(Date.now() + 86400000);
    expect((await store.run(key, probe)).disposition).toBe("suppressed");
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("does not reuse a success from the future after a clock rollback", async () => {
    const { store, key } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    const probe = vi.fn(async () => outcome("READY"));
    await store.run(key, probe); vi.setSystemTime(Date.now() - 60000);
    await store.run(key, probe);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("refuses success without verified child cleanup and never persists thrown text", async () => {
    const { root, store, key } = await setup();
    expect((await store.run(key, async () => ({ ...outcome("READY"), cleanupVerified: false }))).outcome.code).toBe("AUTH_UNKNOWN");
    const revision = (await store.status(key)).revision;
    await store.resume(key, revision);
    await store.run(key, async () => { throw new Error("fixture-secret-never-persist"); });
    const persisted = await readFile(path.join(root, "auth-failures", key, "state.json"), "utf8");
    expect(persisted).not.toContain("fixture-secret-never-persist");
    expect(JSON.parse(persisted).outcome.code).toBe("AUTH_UNKNOWN");
  });

  it("suppresses a crash residue instead of dispatching again", async () => {
    const { root, store, key } = await setup();
    await store.run(key, async () => outcome("READY"));
    const file = path.join(root, "auth-failures", key, "state.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...state, status: "running" }), { mode: 0o600 });
    const probe = vi.fn(async () => outcome("READY"));
    expect(await store.run(key, probe)).toMatchObject({ disposition: "suppressed", ownerResumeRequired: true,
      outcome: { code: "AUTH_UNKNOWN", evidence: ["previous_probe_interrupted"] } });
    expect(probe).not.toHaveBeenCalled();
  });

  it("uses an OS-held writer reservation and does not execute while another writer owns it", async () => {
    const { root, store, key } = await setup();
    await store.run(key, async () => outcome("AUTH_REQUIRED"));
    const probe = vi.fn(async () => outcome("READY"));
    await withGoalWriter(path.join(root, "auth-failures", key), async () => {
      expect((await store.run(key, probe)).disposition).toBe("busy");
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it("fails closed for symlinked or readable-by-other-users private state", async () => {
    const { root, store, key } = await setup();
    await store.run(key, async () => outcome("AUTH_REQUIRED"));
    const file = path.join(root, "auth-failures", key, "state.json");
    const probe = vi.fn(async () => outcome("READY"));
    await chmod(file, 0o644);
    await expect(store.run(key, probe)).rejects.toThrow("unavailable or unsafe");
    await rm(file);
    const target = path.join(root, "decoy.json"); await writeFile(target, "{}", { mode: 0o600 });
    await symlink(target, file);
    await expect(store.run(key, probe)).rejects.toThrow("unavailable or unsafe");
    expect(probe).not.toHaveBeenCalled();
  });
});
