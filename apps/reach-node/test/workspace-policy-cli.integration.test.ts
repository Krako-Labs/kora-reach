import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../../scripts/workspace-policy.mjs", import.meta.url));
const temporary: string[] = [];
afterEach(async () => { for (const root of temporary.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-policy-cli-")); temporary.push(root);
  const state = path.join(root, "state with spaces"), first = path.join(root, "first"), second = path.join(root, "approved project");
  await mkdir(state, { mode: 0o700 }); await mkdir(first); await mkdir(second);
  const file = path.join(state, "policy.json");
  await writeFile(file, JSON.stringify({ version: 2, mode: "restricted", roots: [first], allowExecution: true }), { mode: 0o600 });
  return { root, state, first, second, file };
}
function cli(...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 });
  expect(result.error).toBeUndefined();
  return { code: result.status, data: JSON.parse(result.status === 0 ? result.stdout : result.stderr) };
}

describe("compiled owner policy CLI", () => {
  it.skipIf(!["darwin", "linux"].includes(process.platform))("creates an exact absent project from one owner command without granting its parent", async () => {
    const f = await setup(), target = path.join(f.root, "new approved project");
    const dryRun = cli("grant", "--policy-file", f.file, "--approve-path", target, "--create-root", "--dry-run");
    expect(dryRun.code).toBe(0); expect(dryRun.data.operation).toBe("create_and_grant_planned");
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    const result = cli("grant", "--policy-file", f.file, "--approve-path", target, "--create-root");
    expect(result.code).toBe(0);
    expect(result.data).toMatchObject({ operation: "grant", rootCreation: { recordedPhase: "registered", rootState: "ready" } });
    expect(result.data.roots.map((root: { path: string }) => root.path)).toEqual([f.first, target]);
    const status = cli("status", "--policy-file", f.file, "--approve-path", target);
    expect(status.code).toBe(0); expect(status.data.rootCreation.recordedPhase).toBe("registered");
    expect(cli("grant", "--policy-file", f.file, "--approve-path", target, "--create-root").data.operation).toBe("unchanged");
    const traversal = cli("grant", "--policy-file", f.file, "--approve-path", f.root + "/child/../other", "--create-root");
    expect(traversal.code).toBe(1); expect(traversal.data.error).toContain("normalized");
  });

  it.each(["invalid_json", "invalid_schema"])("does not echo private policy contents for %s", async kind => {
    const f = await setup(), secret = "SYNTHETIC-PRIVATE-CONTENT-MUST-STAY-LOCAL";
    await writeFile(f.file, kind === "invalid_json" ? secret : JSON.stringify({
      version: 2, mode: "restricted", roots: [f.first], allowExecution: true, [secret]: secret,
    }));
    const result = cli("status", "--policy-file", f.file);
    expect(result.code).toBe(1);
    expect(JSON.stringify(result.data)).not.toContain("SYNTHETIC-");
    expect(result.data).toMatchObject({ phase: "owner_policy_management", action: "status", outcomeUnverified: true });
    expect(result.data.error).toMatch(/policy|history/);
    expect(result.data.error).not.toContain("Unexpected token");
  });

  it("runs through a filesystem alias instead of exiting successfully without a result", async () => {
    const f = await setup(), alias = path.join(f.root, "owner-policy.mjs");
    await symlink(script, alias);
    const result = spawnSync(process.execPath, [alias, "status", "--policy-file", f.file], {
      encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).not.toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "stored", policyFile: f.file });
  });

  it("supports one approval path without manually copying a revision or duplicate path", async () => {
    const f = await setup();
    const before = cli("status", "--state-dir", f.state);
    expect(before.code).toBe(0);
    const granted = cli("grant", "--policy-file", f.file, "--approve-path", f.second);
    expect(granted.code).toBe(0);
    expect(granted.data).toMatchObject({ operation: "grant", approvedPath: f.second, runtimeActivationVerified: false,
      executionAuthority: "host_account", requiresManagedPolicyRuntime: true, legacyBinaryRollbackAllowed: false });
    expect(granted.data.revision).not.toBe(before.data.revision);
    expect(granted.data.roots.map((root: { path: string }) => root.path)).toEqual([f.first, f.second]);
    const raw = await readFile(f.file, "utf8");
    const dryRun = cli("revoke", "--state-dir", f.state, "--approve-path", f.second, "--dry-run");
    expect(dryRun.code).toBe(0); expect(dryRun.data.operation).toBe("revoke_planned");
    expect(await readFile(f.file, "utf8")).toBe(raw);
    const repeated = cli("grant", "--state-dir", f.state, "--approve-path", f.second);
    expect(repeated.code).toBe(0); expect(repeated.data.operation).toBe("unchanged");
    const history = cli("history", "--state-dir", f.state, "--limit", "10");
    expect(history.code).toBe(0);
    expect(history.data.entries.map((row: { action: string }) => row.action)).toEqual(["grant", "adopt"]);
  });

  it("preserves explicit stale-CAS rejection and returns a concrete reconciliation command", async () => {
    const f = await setup(), before = cli("status", "--policy-file", f.file).data;
    expect(cli("grant", "--policy-file", f.file, "--approve-path", f.second).code).toBe(0);
    const raw = await readFile(f.file, "utf8");
    const stale = cli("revoke", "--policy-file", f.file, "--approve-path", f.second, "--expected-revision", before.revision);
    expect(stale.code).toBe(1); expect(stale.data.error).toContain("revision changed");
    expect(stale.data).toMatchObject({ code: "WORKSPACE_POLICY_COMMAND_FAILED", phase: "owner_policy_management",
      action: "revoke", outcomeUnverified: true, partialOutcomePossible: true });
    expect(stale.data.diagnosticId).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isFinite(Date.parse(stale.data.observedAt))).toBe(true);
    expect(stale.data.reconciliation.inspect[0]).toEqual(["node", "scripts/workspace-policy.mjs", "status", "--policy-file", f.file]);
    const mismatch = cli("revoke", "--policy-file", f.file, "--path", f.first, "--approve-path", f.second);
    expect(mismatch.code).toBe(1); expect(mismatch.data.error).toContain("same project");
    expect(await readFile(f.file, "utf8")).toBe(raw);
  });

  it("does not report recovery complete for a historical policy restored after revoke", async () => {
    const f = await setup();
    expect(cli("grant", "--state-dir", f.state, "--approve-path", f.second).code).toBe(0);
    const stale = await readFile(f.file, "utf8");
    const revoked = cli("revoke", "--state-dir", f.state, "--approve-path", f.second);
    expect(revoked.code).toBe(0);
    expect(revoked.data).toMatchObject({ targetStillCovered: false, coveringRoots: [] });
    await writeFile(f.file, stale);
    const recovery = cli("recover", "--policy-file", f.file, "--approve-path", f.second);
    expect(recovery.code).toBe(1); expect(recovery.data.error).toContain("active revision differs");
    expect(recovery.data.reconciliation.policyFile).toBe(f.file);
    expect(recovery.data.reconciliation.instruction).toContain("Do not restore an older policy");
  });
});
