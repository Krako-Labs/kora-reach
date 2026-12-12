import { mkdtemp, mkdir, writeFile, readFile, rm, rename, chmod, stat, symlink, link, realpath } from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { WorkspacePolicy, PolicyDenied } from "../src/workspace-policy.js";
import { AuditUnavailable } from "../src/reach-audit.js";
import { DEFAULT_MANAGED_BROWSER_PROFILE, MANAGED_BROWSER_ENDPOINT_NAME } from "../src/managed-browser-paths.js";
import { manageWorkspacePolicy, readPolicyHistory } from "../src/workspace-policy-management.js";
import {
  policyHistoryDirectory, policyRevision, policyRecordDigest, readManagedPolicyHead, readPolicyRecord, captureRootIdentity, inspectRootIdentity,
} from "../src/workspace-policy-storage.js";

const temporary: string[] = [];
afterEach(async () => { for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function setup(allowExecution = true) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "reach-owner-policy-")); temporary.push(directory);
  const state = path.join(directory, "owner-state"), first = path.join(directory, "original"), second = path.join(directory, "project");
  await mkdir(state, { mode: 0o700 }); await mkdir(first); await mkdir(second);
  const file = path.join(state, "policy.json");
  await writeFile(file, JSON.stringify({ version: 2, mode: "restricted", roots: [first], allowExecution }) + "\n", { mode: 0o600 });
  const config = loadConfig({ MCP_AUTH_TOKEN: "fixture-only",
    MCP_DEFAULT_CWD: first, KRAKO_REACH_POLICY_FILE: file, KRAKO_REACH_STATE_DIR: path.join(state, "node-state"),
    MCP_OAUTH_STATE_FILE: path.join(state, "oauth.json") }, directory);
  await writeFile(config.oauthStateFile, "fixture-session-preserved", { mode: 0o600 });
  return { directory, state, first, second, file, config };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
async function change(f: Fixture, action: "grant" | "revoke" | "rebind" | "recover", target = f.second) {
  return manageWorkspacePolicy({ action, policyFile: f.file, path: target, approvePath: target,
    expectedRevision: policyRevision(await readFile(f.file, "utf8")) });
}
function denied(policy: WorkspacePolicy, target: string, reason?: string) {
  try { policy.path(target); throw Error("Unexpectedly admitted."); }
  catch (error) {
    expect(error).toBeInstanceOf(PolicyDenied);
    if (reason) expect((error as PolicyDenied).scopeReason).toBe(reason);
  }
}

describe("owner workspace policy transactions", () => {
  it.skipIf(process.platform !== "darwin")("resolves a native macOS project subdirectory and /Users-compatible data volume to a UUID", async () => {
    const f = await setup();
    for (const directory of [f.second, fileURLToPath(new URL("../src", import.meta.url))]) {
      const root = captureRootIdentity(directory, true);
      expect(root.volumeId).toMatch(/^[a-f0-9-]{36}$/);
      expect(inspectRootIdentity(root)).toBe("ready");
    }
  });

  it("keeps status and dry-run read-only and requires exact owner scope and CAS", async () => {
    const f = await setup(), raw = await readFile(f.file, "utf8"), revision = policyRevision(raw);
    expect(await manageWorkspacePolicy({ action: "status", policyFile: f.file })).toMatchObject({
      status: "stored", managed: false, revision, runtimeActivationVerified: false, ownerUidIsHumanProof: false,
    });
    await expect(manageWorkspacePolicy({ action: "grant", policyFile: f.file, path: f.second, expectedRevision: revision }))
      .rejects.toThrow("approve-path");
    await expect(manageWorkspacePolicy({ action: "grant", policyFile: f.file, approvePath: f.second }))
      .rejects.toThrow("expected-revision");
    expect(await manageWorkspacePolicy({ action: "grant", policyFile: f.file, approvePath: f.second, expectedRevision: revision, dryRun: true }))
      .toMatchObject({ operation: "grant_planned", resultingRoots: [f.first, f.second], executionPermissionChanged: false });
    expect(await readFile(f.file, "utf8")).toBe(raw);
    await expect(stat(policyHistoryDirectory(f.file))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("activates a scoped grant in the same policy instance, preserves OAuth and execution, and persists across restart", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config);
    const transitions: unknown[] = []; policy.observeChanges(change => transitions.push(change));
    const originalRevision = policy.digest;
    denied(policy, f.second, "outside_workspace");
    expect(await change(f, "grant")).toMatchObject({ operation: "grant", allowExecution: true, shellSandboxed: false });
    expect(policy.path(f.second)).toBe(f.second);
    expect(policy.path(path.join(f.first, "next.txt"), true)).toBe(path.join(f.first, "next.txt"));
    expect(policy.digest).not.toBe(originalRevision);
    expect(transitions).toHaveLength(1);
    expect(policy.allowExecution).toBe(true);
    expect(new WorkspacePolicy(f.config).path(f.second)).toBe(f.second);
    expect(await readFile(f.config.oauthStateFile, "utf8")).toBe("fixture-session-preserved");
    expect(policy.diagnostics()).toMatchObject({ current: true, reloadRequired: false, recoveryAction: null,
      execution: { authority: "host_account", sandboxed: false } });
    expect((await stat(f.file)).mode & 0o777).toBe(0o600);
    expect((await stat(policyHistoryDirectory(f.file))).mode & 0o777).toBe(0o700);
  });

  it("does not grant host execution when the owner only adds a root", async () => {
    const f = await setup(false), policy = new WorkspacePolicy(f.config);
    await change(f, "grant");
    expect(policy.path(f.second)).toBe(f.second);
    expect(policy.allowExecution).toBe(false);
    expect(() => policy.execution()).toThrow("workspace policy");
  });

  it("revokes immediately, supports an empty scope, and prevents ABA revision reuse", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config);
    await change(f, "grant"); const firstGrant = policy.digest;
    await change(f, "revoke"); denied(policy, f.second, "outside_workspace");
    expect(policy.path(f.first)).toBe(f.first);
    await change(f, "revoke", f.first);
    denied(policy, f.first, "outside_workspace");
    expect(new WorkspacePolicy(f.config).diagnostics().roots).toEqual([]);
    await change(f, "grant");
    expect(policy.path(f.second)).toBe(f.second);
    expect(policy.digest).not.toBe(firstGrant);
    await expect(manageWorkspacePolicy({ action: "revoke", policyFile: f.file, approvePath: f.second, expectedRevision: firstGrant }))
      .rejects.toThrow("revision changed");
  });

  it("serializes concurrent owner edits and never loses or combines grants under a stale revision", async () => {
    const f = await setup(), third = path.join(f.directory, "other-project"); await mkdir(third);
    const expectedRevision = policyRevision(await readFile(f.file, "utf8"));
    const results = await Promise.allSettled([f.second, third].map(target => manageWorkspacePolicy({
      action: "grant", policyFile: f.file, approvePath: target, expectedRevision,
    })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect(String(rejected.reason)).toMatch(/revision changed|writer is busy/);
    const saved = JSON.parse(await readFile(f.file, "utf8"));
    expect(saved.roots).toHaveLength(2);
    expect(saved.roots[0]).toBe(f.first);
    expect([f.second, third]).toContain(saved.roots[1]);
  });

  it("keeps valid sibling roots usable when an approved root disappears and restores the same directory safely", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config);
    await change(f, "grant");
    await rename(f.second, f.second + "-disconnected");
    expect(policy.path(f.first)).toBe(f.first);
    denied(policy, f.second, "root_unavailable");
    const restarted = new WorkspacePolicy(f.config);
    expect(restarted.path(f.first)).toBe(f.first);
    denied(restarted, f.second, "root_unavailable");
    await rename(f.second + "-disconnected", f.second);
    expect(policy.path(f.second)).toBe(f.second);
    expect(restarted.path(f.second)).toBe(f.second);
  });

  it("never repins a replaced project implicitly; explicit rebind is required across restarts", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config);
    await change(f, "grant");
    await rename(f.second, f.second + "-original"); await mkdir(f.second);
    denied(policy, f.second, "root_identity_changed");
    denied(new WorkspacePolicy(f.config), f.second, "root_identity_changed");
    await expect(change(f, "grant")).rejects.toThrow("explicitly rebind");
    await change(f, "rebind");
    expect(policy.path(f.second)).toBe(f.second);
    expect(new WorkspacePolicy(f.config).path(f.second)).toBe(f.second);
  });

  it("does not let a nested replaced root inherit its broader parent grant", async () => {
    const f = await setup(), nested = path.join(f.first, "nested"); await mkdir(nested);
    await change(f, "grant", nested);
    const policy = new WorkspacePolicy(f.config);
    await rename(nested, nested + "-old"); await mkdir(nested);
    denied(policy, nested, "root_identity_changed");
    expect(policy.path(path.join(f.first, "other.txt"))).toBe(path.join(f.first, "other.txt"));
  });

  it("resolves a long parent alias before applying the stricter child identity", async () => {
    const f = await setup(), nested = path.join(f.first, "nested");
    await mkdir(nested);
    const parentAlias = path.join(f.directory, "very-long-parent-alias"), childAlias = path.join(f.directory, "c");
    await symlink(f.first, parentAlias); await symlink(nested, childAlias);
    await writeFile(f.file, JSON.stringify({ version: 2, mode: "restricted", roots: [parentAlias], allowExecution: true }));
    await change(f, "grant", childAlias);
    const policy = new WorkspacePolicy(f.config);
    await rename(nested, nested + "-old"); await mkdir(nested);
    for (const target of [path.join(parentAlias, "nested", "new.txt"), path.join(childAlias, "new.txt"), path.join(await realpath(nested), "new.txt")]) {
      denied(policy, target, "root_identity_changed");
    }
    expect(policy.path(path.join(parentAlias, "other.txt"))).toBe(path.join(parentAlias, "other.txt"));
  });

  it("does not redirect an approved alias into another approved project", async () => {
    const f = await setup(), alias = path.join(f.directory, "approved-alias");
    await symlink(f.first, alias);
    await writeFile(f.file, JSON.stringify({ version: 2, mode: "restricted", roots: [alias], allowExecution: true }));
    await change(f, "grant");
    const policy = new WorkspacePolicy(f.config);
    expect(policy.path(path.join(alias, "new.txt"), true)).toBe(path.join(alias, "new.txt"));
    await rm(alias); await symlink(f.second, alias);
    denied(policy, path.join(alias, "new.txt"), "root_identity_changed");
    expect(() => policy.path(path.join(alias, "new.txt"), true)).toThrow("workspace policy");
    expect(policy.path(path.join(f.second, "new.txt"), true)).toBe(path.join(f.second, "new.txt"));
  });

  it("reports remaining ancestor coverage after revoke, including aliases and no exact grant", async () => {
    const f = await setup(), nested = path.join(f.first, "nested"), alias = path.join(f.directory, "child-alias");
    await mkdir(nested); await symlink(nested, alias);
    await change(f, "grant", alias);
    expect(await change(f, "revoke", alias)).toMatchObject({
      operation: "revoke", targetStillCovered: true, coveringRoots: [f.first],
      coverageBasis: "configured_paths_only", actualAccessVerified: false,
    });
    const policy = new WorkspacePolicy(f.config);
    expect(policy.path(nested)).toBe(nested);
    expect(await change(f, "revoke", nested)).toMatchObject({
      operation: "no_exact_grant", targetStillCovered: true, coveringRoots: [f.first],
    });
    expect(await change(f, "revoke", f.second)).toMatchObject({
      operation: "no_exact_grant", targetStillCovered: false, coveringRoots: [],
    });
  });

  it("reports audit storage failure accurately and retries validated activation after repair", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config); let unavailable = true;
    policy.observeChanges(() => { if (unavailable) throw new AuditUnavailable(); });
    await change(f, "grant");
    expect(policy.policyCurrent).toBe(false);
    expect(policy.diagnostics()).toMatchObject({ recoveryAction: "repair_audit_storage", reloadRequired: false });
    try { policy.path(f.second); throw Error("Unexpectedly admitted."); }
    catch (error) { expect(error).toMatchObject({ code: "AUDIT_UNAVAILABLE" }); }
    unavailable = false;
    expect(policy.path(f.second)).toBe(f.second);
    expect(policy.diagnostics()).toMatchObject({ current: true, recoveryAction: null });
  });

  it("reports a disconnected legacy root without making other roots unusable", async () => {
    const f = await setup();
    await writeFile(f.file, JSON.stringify({ version: 1, roots: [f.first, f.second], allowExecution: true }));
    await rename(f.second, f.second + "-old");
    const policy = new WorkspacePolicy(f.config);
    expect(policy.path(f.first)).toBe(f.first);
    denied(policy, f.second, "root_unavailable");
    await rename(f.second + "-old", f.second);
    // A root absent at legacy startup has no trusted pin; an owner can enroll it.
    denied(policy, f.second, "root_identity_unverified");
    await change(f, "grant");
    expect(policy.path(f.second)).toBe(f.second);
  });

  it("rejects restored historical policy bytes after revoke and never reports false recovery", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config);
    await change(f, "grant"); expect(policy.path(f.second)).toBe(f.second);
    const granted = await readFile(f.file, "utf8");
    await change(f, "revoke"); denied(policy, f.second, "outside_workspace");
    await writeFile(f.file, granted);
    expect(policy.policyCurrent).toBe(false);
    expect(policy.diagnostics()).toMatchObject({ recoveryAction: "repair_managed_state", reloadRequired: false });
    expect(() => new WorkspacePolicy(f.config)).toThrow("startup refused");
    await expect(change(f, "recover")).rejects.toThrow("active revision differs");
  });

  it("binds complete current record metadata and root identity to the active head", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config);
    await change(f, "grant"); expect(policy.path(f.second)).toBe(f.second);
    const head = readManagedPolicyHead(f.file)!;
    const recordFile = path.join(policyHistoryDirectory(f.file), head.currentRevision + ".json");
    const original = await readFile(recordFile, "utf8");
    const record = JSON.parse(original); record.roots[1].inode = "1";
    await writeFile(recordFile, JSON.stringify(record));
    expect(policy.policyCurrent).toBe(false);
    expect(() => new WorkspacePolicy(f.config)).toThrow("startup refused");
    await expect(change(f, "rebind")).rejects.toThrow("integrity");
    await writeFile(recordFile, original);
    expect(policy.path(f.second)).toBe(f.second);
  });

  it("fails closed when managed state disappears, then recovers from its exact restored head", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config);
    await change(f, "grant"); expect(policy.path(f.second)).toBe(f.second);
    const marker = path.join(policyHistoryDirectory(f.file), "managed.json"), raw = await readFile(marker, "utf8");
    await rm(marker);
    expect(policy.policyCurrent).toBe(false);
    expect(() => new WorkspacePolicy(f.config)).toThrow("startup refused");
    await writeFile(marker, raw, { mode: 0o600 });
    expect(policy.path(f.second)).toBe(f.second);
  });

  it.each(["before_policy_replace", "after_policy_replace"])("recovers only the recorded pending transition: %s", async phase => {
    const f = await setup(), original = await readFile(f.file, "utf8");
    const policy = new WorkspacePolicy(f.config);
    await change(f, "grant");
    const committed = readManagedPolicyHead(f.file)!;
    const next = readPolicyRecord(f.file, committed.currentRevision, committed.currentRecordDigest);
    const pending = { version: 1, currentRevision: next.previousRevision!, currentRecordDigest: next.previousRecordDigest!,
      pendingRevision: next.revision, pendingRecordDigest: policyRecordDigest(next) };
    await writeFile(path.join(policyHistoryDirectory(f.file), "managed.json"), JSON.stringify(pending));
    if (phase === "before_policy_replace") await writeFile(f.file, original);
    expect(policy.policyCurrent).toBe(false);
    expect(policy.diagnostics()).toMatchObject({ recoveryAction: "recover_pending_transition", reloadRequired: false });
    await expect(manageWorkspacePolicy({ action: "recover", policyFile: f.file, approvePath: f.first,
      expectedRevision: policyRevision(await readFile(f.file, "utf8")) })).rejects.toThrow("approve-path");
    expect(await change(f, "recover")).toMatchObject({ operation: "recovered", status: "stored" });
    expect(policy.path(f.second)).toBe(f.second);
    expect(readManagedPolicyHead(f.file)!.pendingRevision).toBeNull();
  });

  it("rejects a corrupted pending record rather than completing recovery", async () => {
    const f = await setup(); await change(f, "grant");
    const head = readManagedPolicyHead(f.file)!, next = readPolicyRecord(f.file, head.currentRevision, head.currentRecordDigest);
    await writeFile(path.join(policyHistoryDirectory(f.file), "managed.json"), JSON.stringify({
      version: 1, currentRevision: next.previousRevision, currentRecordDigest: next.previousRecordDigest,
      pendingRevision: next.revision, pendingRecordDigest: policyRecordDigest(next),
    }));
    next.roots[1]!.inode = "999";
    await writeFile(path.join(policyHistoryDirectory(f.file), next.revision + ".json"), JSON.stringify(next));
    await expect(change(f, "recover")).rejects.toThrow("integrity");
  });

  it("keeps legacy manual edits fail-closed and distinguishes reload from managed recovery", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config);
    await writeFile(f.file, JSON.stringify({ version: 2, mode: "restricted", roots: [f.first, f.second], allowExecution: true }));
    expect(policy.policyCurrent).toBe(false);
    expect(policy.diagnostics()).toMatchObject({ reloadRequired: true, recoveryAction: "reload_unmanaged_policy" });
    expect(new WorkspacePolicy(f.config).path(f.second)).toBe(f.second);
  });

  it("protects control-state siblings and history in full mode while ordinary siblings still work", async () => {
    const f = await setup();
    await writeFile(f.file, JSON.stringify({ version: 2, mode: "full" }));
    const policy = new WorkspacePolicy(f.config);
    for (const name of ["mcp-token", "approval-key", "settings.json", "start.sh"]) {
      denied(policy, path.join(f.state, name), "control_state");
    }
    denied(policy, path.join(policyHistoryDirectory(f.file), "managed.json"), "control_state");
    const descriptor = path.join(DEFAULT_MANAGED_BROWSER_PROFILE, MANAGED_BROWSER_ENDPOINT_NAME);
    denied(policy, descriptor, "control_state");
    expect(() => policy.path(descriptor, true)).toThrow("workspace policy");
    expect(() => policy.path(DEFAULT_MANAGED_BROWSER_PROFILE, true)).toThrow("workspace policy");
    const ordinaryProfileFile = path.join(DEFAULT_MANAGED_BROWSER_PROFILE, "ordinary-profile-fixture.txt");
    expect(policy.path(ordinaryProfileFile, true)).toBe(ordinaryProfileFile);
    expect(policy.path(path.join(f.state, "ordinary-project.txt"))).toBe(path.join(f.state, "ordinary-project.txt"));
    await expect(change(f, "grant")).rejects.toThrow("Full access");
  });

  it("refuses nonprivate, symlinked and hardlinked owner policy files", async () => {
    const f = await setup(), raw = await readFile(f.file, "utf8");
    await chmod(f.file, 0o644);
    await expect(manageWorkspacePolicy({ action: "status", policyFile: f.file })).rejects.toThrow("private");
    await chmod(f.file, 0o600);
    const alternate = path.join(f.state, "alternate.json"); await rename(f.file, alternate); await symlink(alternate, f.file);
    await expect(manageWorkspacePolicy({ action: "status", policyFile: f.file })).rejects.toThrow();
    await rm(f.file); await link(alternate, f.file);
    await expect(manageWorkspacePolicy({ action: "status", policyFile: f.file })).rejects.toThrow("private");
    await rm(f.file); await writeFile(f.file, raw, { mode: 0o600 }); await chmod(f.state, 0o755);
    await expect(manageWorkspacePolicy({ action: "status", policyFile: f.file })).rejects.toThrow("directory");
  });

  it("keeps an auditable digest-bound chain without exposing raw policy or OAuth data", async () => {
    const f = await setup(); await change(f, "grant"); await change(f, "revoke");
    const history = readPolicyHistory(f.file);
    expect(history.entries.map(event => event.action)).toEqual(["revoke", "grant", "adopt"]);
    expect(JSON.stringify(history)).not.toContain("policyText");
    expect(JSON.stringify(history)).not.toContain("fixture-session-preserved");
    const head = readManagedPolicyHead(f.file)!, current = readPolicyRecord(f.file, head.currentRevision, head.currentRecordDigest);
    const olderFile = path.join(policyHistoryDirectory(f.file), current.previousRevision + ".json");
    const older = JSON.parse(await readFile(olderFile, "utf8")); older.actorUid += 1;
    await writeFile(olderFile, JSON.stringify(older));
    expect(() => readPolicyHistory(f.file)).toThrow("integrity");
  });
});
