import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthFailureStore, authFailureKey } from "../src/auth-failure-store.js";

const script = fileURLToPath(new URL("../../../scripts/auth-state.mjs", import.meta.url));
const temporary: string[] = [];
afterEach(async () => { for (const root of temporary.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-auth-owner-")); temporary.push(root);
  await chmod(root, 0o700);
  const store = new AuthFailureStore(root), key = authFailureKey(["fixture-owner", "repo", "read"]);
  await store.run(key, async () => ({ code: "AUTH_REQUIRED", readVerified: false, cleanupVerified: true,
    observedAt: new Date().toISOString(), evidence: ["fixture_missing_authentication"] }));
  return { root, store, key, file: path.join(root, "auth-failures", key, "state.json") };
}
function cli(action: string, root: string, key: string, ...extra: string[]) {
  const result = spawnSync(process.execPath, [script, action, "--state-dir", root, "--failure-key", key, ...extra],
    { encoding: "utf8", timeout: 15000, maxBuffer: 65536 });
  expect(result.error).toBeUndefined();
  return { code: result.status, raw: result.stdout + result.stderr,
    data: JSON.parse(result.status === 0 ? result.stdout : result.stderr) };
}

describe.skipIf(process.platform === "win32")("local owner authentication state CLI", () => {
  it("preserves a denial across independent CLI processes and permits only an explicit current-revision resume", async () => {
    const f = await setup();
    const initial = cli("status", f.root, f.key);
    expect(initial.code).toBe(0);
    const denied = cli("deny", f.root, f.key, "--expected-revision", initial.data.revision);
    expect(denied.code).toBe(0); expect(denied.data.state.outcome.code).toBe("AUTH_DENIED");
    const persisted = cli("status", f.root, f.key);
    expect(persisted.data.revision).toBe(denied.data.revision);
    let dispatched = false;
    await new AuthFailureStore(f.root).run(f.key, async () => { dispatched = true; throw Error("must stay suppressed"); });
    expect(dispatched).toBe(false);
    const stale = cli("resume", f.root, f.key, "--expected-revision", initial.data.revision);
    expect(stale.code).toBe(1); expect(stale.data.error).toContain("state changed");
    expect(cli("status", f.root, f.key).data.revision).toBe(denied.data.revision);
    const resumed = cli("resume", f.root, f.key, "--expected-revision", persisted.data.revision);
    expect(resumed.code).toBe(0); expect(resumed.data.state.status).toBe("idle");
    expect(resumed.data.credentialAccessVerified).toBe(false);
    expect(resumed.data.workspaceAuthorizationChanged).toBe(false);
  });

  it("refuses missing owner revision without changing the recorded failure", async () => {
    const f = await setup(), before = await readFile(f.file, "utf8");
    const result = cli("resume", f.root, f.key);
    expect(result.code).toBe(1); expect(result.data.error).toContain("exact expected revision");
    expect(await readFile(f.file, "utf8")).toBe(before);
  });

  it("withholds corrupt private state and embedded secret field names from errors", async () => {
    const f = await setup(), secret = "SYNTHETIC-OWNER-SECRET-MUST-NOT-LEAK";
    await writeFile(f.file, JSON.stringify({ [secret]: secret }), { mode: 0o600 });
    const result = cli("status", f.root, f.key);
    expect(result.code).toBe(1); expect(result.raw).not.toContain(secret);
    expect(result.data.outcomeUnverified).toBe(true);
  });

  it("rejects a state directory readable by other users without changing it", async () => {
    const f = await setup(), before = await readFile(f.file, "utf8");
    await chmod(f.root, 0o755);
    const result = cli("resume", f.root, f.key, "--expected-revision", "a".repeat(64));
    expect(result.code).toBe(1); expect(await readFile(f.file, "utf8")).toBe(before);
  });
});
