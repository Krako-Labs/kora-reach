import { spawn, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthPreflight, classifyAuthResult, normalizeGitHubRemote, resolveAuthGitExecutable, runAuthCommand } from "../src/auth-preflight.js";
import { buildNonInteractiveEnvironment } from "../src/auth-execution.js";
import { FileService } from "../src/file-service.js";
import { WorkspacePolicy } from "../src/workspace-policy.js";
import { ReachAudit } from "../src/reach-audit.js";
import { loadConfig } from "../src/config.js";
import type { VerifiedRequestAuth } from "../src/auth.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const actualChildProcess = await vi.importActual<typeof import("node:child_process")>("node:child_process");
const acceptance = await import(new URL("../../../scripts/auth-acceptance.mjs", import.meta.url).href);

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.mocked(spawn).mockReset(); vi.mocked(spawn).mockImplementation(actualChildProcess.spawn); vi.unstubAllEnvs(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup(remote = "https://github.com/Fixture/Example.git", mode = "ready") {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-auth-preflight-")); roots.push(root);
  const workspace = path.join(root, "project"), state = path.join(root, "state"), home = path.join(root, "home");
  await mkdir(workspace); await mkdir(state, { mode: 0o700 }); await mkdir(home);
  await mkdir(path.join(workspace, ".git"));
  await writeFile(path.join(workspace, ".git", "config"), '[remote "origin"]\nurl = ' + remote + "\n");
  const policyFile = path.join(root, "policy.json");
  await writeFile(policyFile, JSON.stringify({ version: 1, roots: [workspace], allowExecution: true }));
  const config = loadConfig({ MCP_AUTH_TOKEN: "fixture-only", MCP_DEFAULT_CWD: workspace,
    KRAKO_REACH_STATE_DIR: state, KRAKO_REACH_POLICY_FILE: policyFile }, root);
  const files = new FileService({ defaultCwd: workspace, maxChunkBytes: 4096, maxEditFileBytes: 4096,
    maxOutputBytes: 4096, policy: new WorkspacePolicy(config), audit: new ReachAudit(state, true) });
  const counter = path.join(root, "network-fixture.jsonl"), revoked = path.join(root, "revoked");
  const executable = path.join(root, "fixture-git.mjs");
  const realGit = await resolveAuthGitExecutable();
  if (!realGit) throw new Error("A trusted installed Git is required for local metadata fixtures");
  // Real Git parses the local repository config. Only transport is a labeled fixture.
  await writeFile(executable, "#!" + process.execPath + "\n" + [
    'import { spawnSync } from "node:child_process";',
    'import { appendFileSync, writeFileSync } from "node:fs";',
    'const args = process.argv.slice(2);',
    'if (!args.includes("ls-remote")) { const r = spawnSync(' + JSON.stringify(realGit) + ', args, { env: process.env, stdio: "inherit" }); process.exit(r.status ?? 1); }',
    'appendFileSync(' + JSON.stringify(counter) + ', JSON.stringify({ args, envKeys: Object.keys(process.env), ssh: process.env.GIT_SSH_COMMAND, home: process.env.HOME }) + "\\n");',
    'const url = args[args.indexOf("ls-remote") + 1]; const mode = ' + JSON.stringify(mode) + ';',
    'if (mode === "revoke") writeFileSync(' + JSON.stringify(revoked) + ', "revoked");',
    'if (mode === "permission") { console.error("fatal: The requested URL returned error: 403"); process.exit(128); }',
    'if (mode === "unknown") { console.error("fixture-secret-never-returned arbitrary failure"); process.exit(128); }',
    'if (mode === "password-unavailable-ssh-ready" && url.startsWith("https:")) { console.error("fatal: unable to get password from user"); process.exit(128); }',
    'if (mode === "required" || (mode === "ssh-ready" && url.startsWith("https:"))) { console.error("fatal: could not read Username: terminal prompts disabled"); process.exit(128); }',
    'console.log("0123456789012345678901234567890123456789\\tHEAD");',
  ].join("\n"), { mode: 0o700 });
  const user = os.userInfo(); vi.spyOn(os, "userInfo").mockReturnValue({ ...user, homedir: home });
  const auth: VerifiedRequestAuth = { method: "static_bearer", uploadCheckpointScope: "server-fixture-scope",
    checkCurrentGrant: async () => !existsSync(revoked) };
  const preflight = new AuthPreflight({ fileService: files, stateDirectory: state, requestAuth: auth, gitExecutable: executable });
  const request = { projectPath: workspace, taskId: "fixture-task", requestedCapability: "read" as const };
  const dispatches = async () => existsSync(counter) ? (await readFile(counter, "utf8")).trim().split("\n").map(line => JSON.parse(line)) : [];
  return { root, workspace, state, home, policyFile, files, executable, auth, preflight, request, revoked, dispatches };
}
async function ordinaryProfile(home: string) {
  await mkdir(path.join(home, ".ssh"));
  // These are inert fixture text. No private key is generated or copied.
  await writeFile(path.join(home, ".ssh", "id_ed25519"), "fixture-not-a-key", { mode: 0o600 });
  await writeFile(path.join(home, ".ssh", "known_hosts"), "fixture-known-host-not-used-by-transport-mock", { mode: 0o600 });
}

describe.skipIf(process.platform === "win32")("typed authentication preflight", () => {
  it("does not launch the macOS Git installer shim when trusted candidates are absent", async () => {
    const inspect = vi.fn(async (_file: string) => { throw new Error("fixture missing executable"); });
    expect(await resolveAuthGitExecutable("darwin", inspect)).toBeUndefined();
    expect(inspect.mock.calls.map(call => call[0])).toEqual([
      "/Library/Developer/CommandLineTools/usr/bin/git", "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
    ]);
    const ordinary = vi.fn(async (_file: string) => ({ isFile: () => true, mode: 0o100755, uid: 0 }));
    expect(await resolveAuthGitExecutable("darwin", ordinary)).toBe("/Library/Developer/CommandLineTools/usr/bin/git");
    const unsafe = vi.fn(async (_file: string) => ({ isFile: () => true, mode: 0o100777, uid: 0 }));
    expect(await resolveAuthGitExecutable("darwin", unsafe)).toBeUndefined();
  });

  it("uses the default-resolved Git executable for both metadata and the read probe", async () => {
    const fixture = await setup();
    const expectedGit = await resolveAuthGitExecutable();
    expect(expectedGit).toBeDefined();
    const launched: string[] = [];
    // Redirect both paths to the inert transport fixture. The buggy /usr/bin/git
    // fallback cannot contact GitHub or launch an installer while this test fails.
    vi.mocked(spawn).mockImplementation(((executable: string, args: readonly string[], options: SpawnOptions) => {
      launched.push(executable);
      if (executable !== expectedGit && executable !== "/usr/bin/git") throw new Error("Unexpected executable");
      return actualChildProcess.spawn(fixture.executable, [...args], options);
    }) as typeof spawn);
    const preflight = new AuthPreflight({ ...fixture.preflight.options, gitExecutable: undefined });
    expect(await preflight.inspect(fixture.request)).toMatchObject({ status: "verified", writeAccess: "unverified" });
    expect(launched).toEqual([expectedGit, expectedGit]);
    expect(await fixture.dispatches()).toHaveLength(1);
  });

  it("rejects credential-bearing URLs, remote helpers, extra hosts, and malformed paths", () => {
    for (const value of ["https://token@github.com/org/repo", "https://github.com/org/repo?token=secret",
      "https://github.com.evil.test/org/repo", "ext::unsafe", "git@github.com:../repo", "ssh://git@github.com:22/org/repo",
      "https://github.com/org/repo#fragment", "https://github.com/org/repo/"]) expect(normalizeGitHubRemote(value)).toBeUndefined();
    expect(normalizeGitHubRemote("git@github.com:Fixture/Example.git")).toEqual({ repository: "github.com/Fixture/Example", route: "ssh-file" });
  });

  it("verifies fixture read only, deduplicates a subsequent write request, and excludes ambient secrets", async () => {
    const fixture = await setup();
    vi.stubEnv("GITHUB_TOKEN", "fixture-ambient-secret");
    vi.stubEnv("GIT_PROXY_COMMAND", "fixture-command-must-not-run");
    vi.stubEnv("GIT_TRACE", "fixture-trace-must-not-be-inherited");
    const result = await fixture.preflight.inspect(fixture.request);
    expect(result).toMatchObject({ status: "verified", readAccess: "verified", writeAccess: "unverified" });
    const write = await fixture.preflight.inspect({ ...fixture.request, taskId: "another-task", requestedCapability: "write" });
    expect(write).toMatchObject({ status: "partially_verified", readAccess: "verified", writeAccess: "unverified" });
    const calls = await fixture.dispatches(); expect(calls).toHaveLength(1);
    for (const key of ["GITHUB_TOKEN", "GIT_PROXY_COMMAND", "GIT_TRACE", "SSH_AUTH_SOCK"]) expect(calls[0].envKeys).not.toContain(key);
    expect(calls[0].args).toContain("credential.helper=");
    const audit = await readFile(path.join(fixture.state, "audit.jsonl"), "utf8");
    expect(audit).not.toContain("fixture-ambient-secret");
    expect(audit).not.toContain("server-fixture-scope");
    expect(audit).toContain('"retryCount":0');
  });

  it("rechecks workspace execution admission before reusing a successful result", async () => {
    const fixture = await setup();
    await fixture.preflight.inspect(fixture.request);
    await writeFile(fixture.policyFile, JSON.stringify({ version: 1, roots: [fixture.workspace], allowExecution: false }));
    await expect(fixture.preflight.inspect(fixture.request)).rejects.toThrow("workspace policy");
    expect(await fixture.dispatches()).toHaveLength(1);
  });

  it("rejects a revoked current grant both before dispatch and after an in-flight result", async () => {
    const fixture = await setup("https://github.com/Fixture/Example.git", "revoke");
    await expect(fixture.preflight.inspect(fixture.request)).rejects.toThrow("grant is no longer valid");
    await expect(fixture.preflight.inspect(fixture.request)).rejects.toThrow("grant is no longer valid");
    expect(await fixture.dispatches()).toHaveLength(1);
  });

  it("tries same-repository strict file SSH only after missing no-helper HTTPS credentials", async () => {
    const fixture = await setup("https://github.com/Fixture/Example.git", "ssh-ready");
    await ordinaryProfile(fixture.home);
    const result = await fixture.preflight.inspect(fixture.request);
    expect(result).toMatchObject({ status: "verified", readAccess: "verified", writeAccess: "unverified" });
    const calls = await fixture.dispatches(); expect(calls).toHaveLength(2);
    expect(calls[0].args).toContain("https://github.com/Fixture/Example.git");
    expect(calls[1].args).toContain("git@github.com:Fixture/Example.git");
    for (const required of ["-F", "none", "IdentityAgent=none", "AddKeysToAgent=no", "UseKeychain=no",
      "StrictHostKeyChecking=yes", "SecurityKeyProvider=none", "PubkeyAcceptedKeyTypes=ssh-ed25519"])
      expect(calls[1].ssh).toContain(required);
    expect(calls[1].ssh).not.toContain("id_ed25519_sk");
  });

  it("routes the observed unable-to-get-password diagnostic to same-repository read-only SSH", async () => {
    const fixture = await setup("https://github.com/Fixture/Example.git", "password-unavailable-ssh-ready");
    await ordinaryProfile(fixture.home);
    const result = await fixture.preflight.inspect(fixture.request);
    expect(result).toMatchObject({ status: "verified", readAccess: "verified", writeAccess: "unverified" });
    const calls = await fixture.dispatches();
    expect(calls).toHaveLength(2);
    expect(calls[0].args).toContain("https://github.com/Fixture/Example.git");
    expect(calls[1].args).toContain("git@github.com:Fixture/Example.git");
    for (const call of calls) {
      expect(call.args).toContain("ls-remote");
      expect(call.args).not.toContain("push");
    }
  });

  it("does not switch routes after explicit access rejection or repeat it in a new service instance", async () => {
    const fixture = await setup("https://github.com/Fixture/Example.git", "permission");
    await ordinaryProfile(fixture.home);
    expect(await fixture.preflight.inspect(fixture.request)).toMatchObject({ status: "blocked", code: "AUTH_PERMISSION_DENIED" });
    const next = new AuthPreflight({ fileService: fixture.files, stateDirectory: fixture.state,
      requestAuth: fixture.auth, gitExecutable: fixture.executable });
    await next.inspect(fixture.request);
    expect(await fixture.dispatches()).toHaveLength(1);
  });

  it("keeps the same denial key when only GitHub owner or repository casing changes", async () => {
    const fixture = await setup("https://github.com/Fixture/Example.git", "permission");
    const first = await fixture.preflight.inspect(fixture.request);
    await writeFile(path.join(fixture.workspace, ".git", "config"),
      '[remote "origin"]\nurl = https://github.com/fIXTURE/eXAMPLE.git\n');
    const second = await fixture.preflight.inspect(fixture.request);
    expect(second.failureKey).toBe(first.failureKey);
    expect(second.code).toBe("AUTH_PERMISSION_DENIED");
    expect(await fixture.dispatches()).toHaveLength(1);
  });

  it("retains a denial across host renaming when the persisted Reach node ID is unchanged", async () => {
    const fixture = await setup("https://github.com/Fixture/Example.git", "permission");
    const hostname = vi.spyOn(os, "hostname").mockReturnValue("fixture-before.local");
    const preflight = new AuthPreflight({ ...fixture.preflight.options, nodeIdentity: {
      schemaVersion: 1, protocolVersion: "reach/1", id: "fixture-stable-node", name: "fixture",
      platform: process.platform, arch: process.arch, createdAt: new Date().toISOString(), lastStartedAt: new Date().toISOString(),
    } });
    const first = await preflight.inspect(fixture.request);
    hostname.mockReturnValue("fixture-after.local");
    const second = await preflight.inspect(fixture.request);
    expect(second.failureKey).toBe(first.failureKey);
    expect(second.host).toBe("fixture-after.local");
    expect(second.nodeIdentityEvidence).toBe("reach_node_id");
    expect(await fixture.dispatches()).toHaveLength(1);
  });

  it("never turns an unsupported SSH profile into a nonexistent scheduled retry", async () => {
    const fixture = await setup("git@github.com:Fixture/Example.git");
    const result = await fixture.preflight.inspect(fixture.request);
    expect(result).toMatchObject({ status: "blocked", readAccess: "unverified", ownerResumeRequired: false });
    expect(result.nextAction).toContain("No retry is scheduled");
    expect(await fixture.dispatches()).toHaveLength(0);
  });

  it("preserves an unknown failure without echoing raw subprocess output into receipts or audit", async () => {
    const fixture = await setup("https://github.com/Fixture/Example.git", "unknown");
    const result = await fixture.preflight.inspect(fixture.request);
    expect(result.code).toBe("AUTH_UNKNOWN");
    expect(JSON.stringify(result)).not.toContain("fixture-secret-never-returned");
    expect(await readFile(path.join(fixture.state, "audit.jsonl"), "utf8")).not.toContain("fixture-secret-never-returned");
  });

  it("does not misreport unverified metadata-process cleanup as an unsupported origin", async () => {
    const fixture = await setup();
    const originalKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, kind) =>
      pid < 0 && kind === 0 ? true : originalKill(pid, kind));
    await expect(fixture.preflight.inspect(fixture.request)).rejects.toThrow("origin inspection outcome is unverified");
    expect(await fixture.dispatches()).toHaveLength(0);
  });

  it("fails closed before dispatch when Git metadata escapes the workspace", async () => {
    const fixture = await setup();
    await rm(path.join(fixture.workspace, ".git"), { recursive: true });
    await writeFile(path.join(fixture.workspace, ".git"), "gitdir: ../outside\n");
    await expect(fixture.preflight.inspect(fixture.request)).rejects.toThrow("workspace policy");
    expect(await fixture.dispatches()).toHaveLength(0);
  });
});

describe("authentication evidence classification and actual bounded subprocess", () => {
  it.skipIf(process.platform === "win32")("classifies the actual installed Git's owned loopback 401 diagnostic without invoking a helper", async () => {
    const fixture = await acceptance.createAuthenticationFixture();
    try {
      const executable = await resolveAuthGitExecutable();
      expect(executable).toBeDefined();
      const env = buildNonInteractiveEnvironment(fixture.env);
      env.GIT_CONFIG_GLOBAL = "/dev/null";
      env.GIT_ALLOW_PROTOCOL = "http"; // Only this owned loopback fixture uses HTTP.
      const result = await runAuthCommand(executable!, ["-c", "credential.helper=", "-c", "credential.interactive=false",
        "-c", "core.askPass=", "-c", "http.proxy=", "-c", "http.followRedirects=false",
        "ls-remote", fixture.remote, "HEAD"], fixture.directory, env);
      expect(result.exitCode).toBe(128);
      expect(result.cleanupVerified).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.stderr).toMatch(/terminal prompts disabled|fatal: unable to get password from user/i);
      expect(classifyAuthResult(result)).toMatchObject({ code: "AUTH_REQUIRED", readVerified: false });
      expect(fixture.requests()).toBeGreaterThan(0);
      expect(await acceptance.fixtureFileExists(fixture.helperMarker)).toBe(false);
      expect(await acceptance.fixtureFileExists(fixture.askpassMarker)).toBe(false);
    } finally { await fixture.close(); }
  });

  it("does not invent expiry, user denial, or helper timeout from ambiguous errors", () => {
    for (const stderr of ["HTTP 401", "HTTP 403", "Repository not found", "fatal: arbitrary error", "exit 255", "remote: fatal: unable to get password from user", "fatal: unable to get password from user-controlled error text"]) {
      const result = classifyAuthResult({ stdout: "", stderr, exitCode: 128, timedOut: false, outputLimited: false, cleanupVerified: true });
      expect(result.code).toBe("AUTH_UNKNOWN"); expect(result.readVerified).toBe(false);
    }
    expect(classifyAuthResult({ stdout: "", stderr: "", exitCode: 0, timedOut: true, outputLimited: false, cleanupVerified: true }).code).toBe("AUTH_UNKNOWN");
  });

  it.skipIf(process.platform === "win32")("passively verifies a briefly delayed group disappearance without signaling again", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "reach-auth-passive-")); roots.push(root);
    const originalKill = process.kill.bind(process);
    let probes = 0;
    const signal = vi.spyOn(process, "kill").mockImplementation((pid, kind) => {
      if (pid < 0 && kind === 0 && ++probes <= 3) return true; // Fixture: kernel visibility lags natural close.
      return originalKill(pid, kind);
    });
    const started = Date.now();
    const result = await runAuthCommand(process.execPath, ["-e", "process.exit(0)"],
      root, buildNonInteractiveEnvironment({ PATH: "/usr/bin:/bin" }), 2000);
    expect(result.cleanupVerified).toBe(true);
    expect(probes).toBeGreaterThanOrEqual(4);
    // pregate-literal: timeout=1500 bounds passive auth-process cleanup after group disappearance; independent of the browser CDP connect timeout.
    expect(Date.now() - started).toBeLessThan(1500);
    expect(signal.mock.calls.filter(([, kind]) => kind !== 0)).toHaveLength(0);
  });

  it.skipIf(process.platform === "win32")("keeps cleanup unknown when passive group observation never proves absence", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "reach-auth-passive-limit-")); roots.push(root);
    const originalKill = process.kill.bind(process);
    const signal = vi.spyOn(process, "kill").mockImplementation((pid, kind) =>
      pid < 0 && kind === 0 ? true : originalKill(pid, kind));
    const started = Date.now();
    const result = await runAuthCommand(process.execPath, ["-e", "process.exit(0)"],
      root, buildNonInteractiveEnvironment({ PATH: "/usr/bin:/bin" }), 2000);
    // pregate-literal: timeout=1500 bounds an unverified auth-process cleanup observation; independent of the browser CDP connect timeout.
    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.cleanupVerified).toBe(false);
    expect(classifyAuthResult(result)).toMatchObject({ code: "AUTH_UNKNOWN", readVerified: false });
    expect(signal.mock.calls.filter(([, kind]) => kind !== 0)).toHaveLength(0);
  });

  it.skipIf(process.platform === "win32")("does not claim cleanup when a detached pipe holder outlives its leader", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "reach-auth-pipe-")); roots.push(root);
    const code = 'const { spawn } = require("node:child_process");' +
      'spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 1100)"], { detached: true, stdio: ["ignore", 1, 2] }).unref();';
    const started = Date.now();
    const result = await runAuthCommand(process.execPath, ["-e", code],
      root, buildNonInteractiveEnvironment({ PATH: "/usr/bin:/bin" }), 100);
    // pregate-literal: timeout=1500 bounds auth pipe-holder observation after a 100 ms process deadline; independent of browser connection.
    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.cleanupVerified).toBe(false);
    expect(classifyAuthResult(result)).toMatchObject({ code: "AUTH_UNKNOWN", readVerified: false });
  });

  it.skipIf(process.platform === "win32")("kills an actual owned process on deadline and never reports read success", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "reach-auth-deadline-")); roots.push(root);
    const started = Date.now();
    const result = await runAuthCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      root, buildNonInteractiveEnvironment({ PATH: "/usr/bin:/bin" }), 100);
    // pregate-literal: timeout=1500 bounds termination and cleanup of the owned auth process; independent of browser connection.
    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.timedOut).toBe(true);
    expect(result.cleanupVerified).toBe(true);
    expect(classifyAuthResult(result)).toMatchObject({ code: "AUTH_UNKNOWN", readVerified: false });
  });
});
