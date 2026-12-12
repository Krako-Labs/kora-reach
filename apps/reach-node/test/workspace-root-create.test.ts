import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { WorkspacePolicy } from "../src/workspace-policy.js";
import { manageWorkspacePolicy } from "../src/workspace-policy-management.js";
import { captureRootIdentity, policyHistoryDirectory, policyRevision } from "../src/workspace-policy-storage.js";
import { createRootDirectory, inspectRootCreation, prepareRootCreation } from "../src/workspace-root-create.js";

const temporary: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of temporary.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "reach-create-root-"))); temporary.push(root);
  const state = path.join(root, "state"), workspace = path.join(root, "workspace"), parent = path.join(root, "projects");
  for (const directory of [state, workspace, parent]) await mkdir(directory, { mode: 0o700 });
  const file = path.join(state, "policy.json"), target = path.join(parent, "exact new project");
  await writeFile(file, JSON.stringify({ version: 2, mode: "restricted", roots: [workspace], allowExecution: false }), { mode: 0o600 });
  const config = loadConfig({ MCP_AUTH_TOKEN: "fixture-only", MCP_DEFAULT_CWD: workspace,
    KRAKO_REACH_POLICY_FILE: file, KRAKO_REACH_STATE_DIR: path.join(state, "runtime") }, root);
  return { root, state, workspace, parent, file, target, config };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
const revision = async (f: Fixture) => policyRevision(await readFile(f.file, "utf8"));
async function grant(f: Fixture, extra: Record<string, unknown> = {}) {
  return manageWorkspacePolicy({ action: "grant", policyFile: f.file, approvePath: f.target,
    expectedRevision: await revision(f), createRoot: true, ...extra });
}
async function absent(target: string) { await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" }); }

describe.skipIf(!["darwin", "linux"].includes(process.platform))("exact owner-authorized project creation", () => {
  it("creates and persists the exact root without a parent grant or execution escalation", async () => {
    const f = await setup(), policy = new WorkspacePolicy(f.config);
    expect(() => policy.path(f.target, true)).toThrow();
    const result = await grant(f);
    expect(result).toMatchObject({ operation: "grant", executionPermissionChanged: false,
      allowExecution: false, rootCreation: { recordedPhase: "registered", rootState: "ready" } });
    expect(policy.path(f.target)).toBe(f.target);
    expect(() => policy.path(f.parent)).toThrow();
    expect(() => policy.path(path.join(f.parent, "another-project"), true)).toThrow();
    expect(policy.allowExecution).toBe(false);
    const marker = policy.path(path.join(f.target, "probe.txt"), true);
    await writeFile(marker, "same approved root");
    const restarted = new WorkspacePolicy(f.config);
    expect(await readFile(restarted.path(marker), "utf8")).toBe("same approved root");
    const inode = (await stat(f.target)).ino, originalRevision = await revision(f);
    expect(await grant(f)).toMatchObject({ operation: "unchanged" });
    expect((await stat(f.target)).ino).toBe(inode);
    expect(await revision(f)).toBe(originalRevision);
    expect(JSON.parse(await readFile(f.file, "utf8")).roots).toEqual([f.workspace, f.target]);
    expect((await stat(f.target)).mode & 0o777).toBe(0o700);
  });

  it("plans an absent root without filesystem or policy effects", async () => {
    const f = await setup(), raw = await readFile(f.file, "utf8");
    expect(await grant(f, { dryRun: true })).toMatchObject({ operation: "create_and_grant_planned",
      rootCreation: { recordedPhase: "planned", filesystemChanged: false } });
    await absent(f.target); await absent(policyHistoryDirectory(f.file));
    expect(await readFile(f.file, "utf8")).toBe(raw);
  });

  it("does not create missing ancestors, follow an existing leaf symlink, or normalize traversal", async () => {
    const f = await setup(), raw = await readFile(f.file, "utf8");
    await expect(grant(f, { approvePath: path.join(f.parent, "missing-parent", "project") })).rejects.toMatchObject({ code: "ENOENT" });
    await absent(path.join(f.parent, "missing-parent"));
    await symlink(f.workspace, f.target);
    await expect(grant(f)).rejects.toMatchObject({ code: "ROOT_CREATE_ALREADY_EXISTS" });
    await expect(grant(f, { approvePath: f.parent + "/child/../project" })).rejects.toThrow("exact normalized");
    expect(await readFile(f.file, "utf8")).toBe(raw);
    await absent(policyHistoryDirectory(f.file));
  });

  it("rejects a changed parent before the native helper creates anything", async () => {
    const f = await setup(), pinned = captureRootIdentity(f.parent, true);
    const displaced = f.parent + "-original";
    await rename(f.parent, displaced); await symlink(f.workspace, f.parent);
    expect(() => createRootDirectory(pinned, f.target)).toThrow("verified receipt");
    await absent(path.join(displaced, path.basename(f.target)));
    await absent(path.join(f.workspace, path.basename(f.target)));
  });

  it("rejects stale revisions before creation and retains another owner's grant", async () => {
    const f = await setup(), stale = await revision(f), other = path.join(f.parent, "other"); await mkdir(other);
    await manageWorkspacePolicy({ action: "grant", policyFile: f.file, approvePath: other, expectedRevision: stale });
    const raw = await readFile(f.file, "utf8");
    await expect(grant(f, { expectedRevision: stale })).rejects.toThrow("revision changed");
    await absent(f.target); expect(await readFile(f.file, "utf8")).toBe(raw);
    expect(inspectRootCreation(f.file, f.target)).toBeNull();
  });

  it("resumes only registration after a verified create effect and preserves intervening grants", async () => {
    const f = await setup();
    await prepareRootCreation(f.file, f.target, await revision(f));
    const inode = (await stat(f.target)).ino;
    await writeFile(path.join(f.target, "keep.txt"), "preserved");
    expect(new WorkspacePolicy(f.config).diagnostics().roots.map(root => root.path)).toEqual([f.workspace]);
    const other = path.join(f.parent, "another approved root"); await mkdir(other);
    await manageWorkspacePolicy({ action: "grant", policyFile: f.file, approvePath: other, expectedRevision: await revision(f) });
    expect(await grant(f)).toMatchObject({ operation: "grant", rootCreation: { recordedPhase: "registered" } });
    expect((await stat(f.target)).ino).toBe(inode);
    expect(await readFile(path.join(f.target, "keep.txt"), "utf8")).toBe("preserved");
    expect(JSON.parse(await readFile(f.file, "utf8")).roots).toEqual([f.workspace, other, f.target]);
  });

  it("never retries or deletes a create effect whose result was not saved", async () => {
    const f = await setup(), raw = await readFile(f.file, "utf8");
    await prepareRootCreation(f.file, f.target, await revision(f));
    const receipt = path.join(policyHistoryDirectory(f.file), "create-root-" + createHash("sha256").update(f.target).digest("hex") + ".json");
    const journal = JSON.parse(await readFile(receipt, "utf8"));
    await writeFile(receipt, JSON.stringify({ ...journal, phase: "prepared", root: null }));
    const inode = (await stat(f.target)).ino;
    await writeFile(path.join(f.target, "do-not-remove.txt"), "survives uncertain outcome");
    await expect(grant(f)).rejects.toMatchObject({ code: "ROOT_CREATE_OUTCOME_UNVERIFIED" });
    expect((await stat(f.target)).ino).toBe(inode);
    expect(await readFile(path.join(f.target, "do-not-remove.txt"), "utf8")).toBe("survives uncertain outcome");
    expect(await readFile(f.file, "utf8")).toBe(raw);
    const status = await manageWorkspacePolicy({ action: "status", policyFile: f.file, approvePath: f.target });
    expect(status).toMatchObject({ rootCreation: { recordedPhase: "prepared", rootState: "unverified", automaticFilesystemRetryAllowed: false } });
  });

  it("refuses a replacement directory when resuming a created-but-ungranted root", async () => {
    const f = await setup(), raw = await readFile(f.file, "utf8");
    await prepareRootCreation(f.file, f.target, await revision(f));
    await rename(f.target, f.target + "-original"); await mkdir(f.target);
    await expect(grant(f)).rejects.toMatchObject({ code: "ROOT_CREATE_IDENTITY_CHANGED" });
    expect(await readFile(f.file, "utf8")).toBe(raw);
  });

  it("does not use a completed creation receipt to undo revocation", async () => {
    const f = await setup(); await grant(f);
    await writeFile(path.join(f.target, "keep.txt"), "owned data");
    await manageWorkspacePolicy({ action: "revoke", policyFile: f.file, approvePath: f.target, expectedRevision: await revision(f) });
    const raw = await readFile(f.file, "utf8");
    await expect(grant(f)).rejects.toMatchObject({ code: "ROOT_CREATE_PREVIOUSLY_REGISTERED" });
    expect(await readFile(f.file, "utf8")).toBe(raw);
    expect(await readFile(path.join(f.target, "keep.txt"), "utf8")).toBe("owned data");
    expect(() => new WorkspacePolicy(f.config).path(f.target)).toThrow();
  });

  it("honors revocation when a crash left the creation receipt behind the policy history", async () => {
    const f = await setup();
    await prepareRootCreation(f.file, f.target, await revision(f));
    // The policy commit succeeded, but the creation receipt was never finalized.
    await grant(f, { createRoot: false });
    expect(inspectRootCreation(f.file, f.target)?.recordedPhase).toBe("created");
    await manageWorkspacePolicy({ action: "revoke", policyFile: f.file, approvePath: f.target, expectedRevision: await revision(f) });
    const raw = await readFile(f.file, "utf8");
    await expect(grant(f)).rejects.toMatchObject({ code: "ROOT_CREATE_PREVIOUSLY_REGISTERED" });
    expect(await readFile(f.file, "utf8")).toBe(raw);
  });

  it("fails before journaling when Python is unavailable and rejects create flags on other actions", async () => {
    const f = await setup(), raw = await readFile(f.file, "utf8");
    vi.stubEnv("PATH", path.join(f.root, "missing-executables"));
    await expect(grant(f)).rejects.toMatchObject({ code: "ROOT_CREATE_HELPER_UNAVAILABLE" });
    await absent(f.target); await absent(policyHistoryDirectory(f.file));
    expect(await readFile(f.file, "utf8")).toBe(raw);
    await expect(manageWorkspacePolicy({ action: "status", policyFile: f.file, createRoot: true })).rejects.toThrow("only valid");
  });
});
