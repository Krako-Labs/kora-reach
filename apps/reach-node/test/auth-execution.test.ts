import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildNonInteractiveEnvironment } from "../src/auth-execution.js";
import { ProcessManager } from "../src/process-manager.js";

type CommandResult = { code: number | string; stdout: string; stderr: string; killed: boolean };
const acceptance = await import(new URL("../../../scripts/auth-acceptance.mjs", import.meta.url).href);
const run: (executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<CommandResult>
  = acceptance.runFixtureCommand;
const exists: (file: string) => Promise<boolean> = acceptance.fixtureFileExists;

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

describe("autonomous authentication guard with real Git", () => {
  let directory: string;
  let closeFixture: (() => Promise<void>) | undefined;
  let remote: string;
  let env: NodeJS.ProcessEnv;
  let helperMarker: string;
  let askpassMarker: string;
  let manager: ProcessManager | undefined;

  beforeEach(async () => {
    const fixture = await acceptance.createAuthenticationFixture();
    ({ directory, remote, env, helperMarker, askpassMarker } = fixture);
    closeFixture = fixture.close;
  });

  afterEach(async () => {
    await manager?.shutdown();
    manager = undefined;
    await closeFixture?.();
    closeFixture = undefined;
  });

  async function expectSuppressed(result: CommandResult): Promise<void> {
    expect(result.code).not.toBe(0);
    expect(result.killed).toBe(false);
    expect(result.stderr).toMatch(/terminal prompts disabled|unable to get password from user/i);
    expect(await exists(helperMarker)).toBe(false);
    expect(await exists(askpassMarker)).toBe(false);
  }

  it("reproduces why terminal-prompt=0 alone still invokes helpers and askpass", async () => {
    const result = await run("git", ["ls-remote", remote], directory, env);
    expect(result.code).not.toBe(0);
    expect(result.killed).toBe(false);
    expect(await exists(helperMarker)).toBe(true);
    expect(await exists(askpassMarker)).toBe(true);
  });

  it("suppresses inherited helper and core.askPass without changing Git config", async () => {
    const originalConfig = await readFile(env.GIT_CONFIG_GLOBAL!, "utf8");
    await expectSuppressed(await run("git", ["ls-remote", remote], directory, buildNonInteractiveEnvironment(env)));
    expect(await readFile(env.GIT_CONFIG_GLOBAL!, "utf8")).toBe(originalConfig);
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
  });

  it("supports legacy Git configuration injection without GIT_CONFIG_COUNT", async () => {
    const guarded = buildNonInteractiveEnvironment(env);
    for (const key of Object.keys(guarded)) {
      if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete guarded[key];
    }
    await expectSuppressed(await run("git", ["ls-remote", remote], directory, guarded));
  });

  it("does not allow request environment to re-enable authentication prompts", async () => {
    const protectedEnv = buildNonInteractiveEnvironment(env, {
      GIT_TERMINAL_PROMPT: "1",
      GIT_CONFIG_PARAMETERS: "'credential.helper=!'",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "!printf invoked",
      GIT_CONFIG_KEY_1: "core.askPass",
      GIT_CONFIG_VALUE_1: "some-interactive-helper",
      git_askpass: "some-interactive-helper",
      GCM_INTERACTIVE: "1",
      GIT_TRACE: path.join(directory, "unapproved-git-trace"),
      GIT_TRACE_CURL: path.join(directory, "unapproved-curl-trace"),
      GCM_TRACE_SECRETS: "1",
      GIT_SSH_COMMAND: "ssh -oStrictHostKeyChecking=no",
    });
    expect(protectedEnv.GIT_CONFIG_PARAMETERS).not.toContain("printf invoked");
    expect(protectedEnv.git_askpass).toBeUndefined();
    expect(protectedEnv.GCM_INTERACTIVE).toBe("0");
    expect(protectedEnv.GCM_TRACE_SECRETS).toBe("0");
    expect(protectedEnv.GIT_TRACE).toBeUndefined();
    expect(protectedEnv.GIT_TRACE_CURL).toBeUndefined();
    expect(protectedEnv.GIT_SSH_COMMAND).toContain("-oStrictHostKeyChecking=yes");
    expect(protectedEnv.GIT_SSH_COMMAND).toContain("-oIdentityAgent=none");
    expect(protectedEnv.GIT_SSH_COMMAND).toContain("-oUseKeychain=no");
    await expectSuppressed(await run("git", ["ls-remote", remote], directory, protectedEnv));
    expect(await exists(path.join(directory, "unapproved-git-trace"))).toBe(false);
    expect(await exists(path.join(directory, "unapproved-curl-trace"))).toBe(false);
  });

  it("guards actual ProcessManager children, including supplied environment", async () => {
    manager = new ProcessManager({
      maxRetainedOutputBytes: 1024 * 1024,
      processRetentionMs: 60_000,
      maxProcesses: 8,
      defaultMaxOutputBytes: 1024 * 1024,
    });
    const session = manager.start({
      executable: "git",
      args: ["ls-remote", remote],
      commandForDisplay: "isolated auth fixture",
      cwd: directory,
      env: { ...env, GIT_TERMINAL_PROMPT: "1" } as Record<string, string>,
      timeoutMs: 5000,
    });
    await manager.waitForExit(session, 6000);
    const result = await manager.read(session);
    expect(result.running).toBe(false);
    await expectSuppressed({
      code: result.exitCode ?? -1, stdout: result.stdout, stderr: result.stderr, killed: result.timedOut,
    });
  });

  it("guards actual local CLI runProcess children", async () => {
    const core = await import(new URL("../../../src/core.js", import.meta.url).href);
    const result = await core.runProcess("git", ["ls-remote", remote], {
      cwd: directory, env: { ...env, GIT_TERMINAL_PROMPT: "1" }, timeoutMs: 5000,
    });
    await expectSuppressed({ ...result, killed: result.timedOut });
  });

  it.skipIf(process.platform === "win32")("guards the detached durable runner at its own spawn boundary", async () => {
    const spec = {
      jobId: randomUUID(), runId: randomUUID(), controlKey: randomUUID(),
      cwd: directory, shell: "/bin/sh", logPath: path.join(directory, "runner.log"),
      command: "git ls-remote " + shellQuote(remote),
    };
    await writeFile(path.join(directory, "spec.json"), JSON.stringify(spec), { mode: 0o600 });
    const runner = fileURLToPath(new URL("../src/reach-runner.mjs", import.meta.url));
    const processResult = await run(process.execPath, [runner, directory], directory, {
      ...env, GIT_TERMINAL_PROMPT: "1",
    });
    expect(processResult.code).toBe(0);
    expect(processResult.killed).toBe(false);
    const result = JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"));
    expect(result.status).toBe("failed");
    const log = await readFile(spec.logPath, "utf8");
    await expectSuppressed({ code: result.exitCode, stdout: "", stderr: log, killed: false });
  });
  it("bounds a running fixture command and verifies its process-group cleanup", async () => {
    const started = Date.now();
    const result = await acceptance.runFixtureCommand(process.execPath,
      ["-e", "setInterval(() => {}, 1000)"], directory, env, 100);
    expect(result.timedOut).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.cleanupVerified).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it.skipIf(process.platform === "win32")("bounds an exited leader's open pipe without claiming descendant cleanup", async () => {
    const descendant = "setTimeout(() => process.exit(0), 1400)";
    const parent = `const {spawn}=require("node:child_process");
      const child=spawn(process.execPath,["-e",${JSON.stringify(descendant)}],
        {detached:true,stdio:["ignore",process.stdout,process.stderr]});
      process.stdout.write(String(child.pid));child.unref();`;
    const started = Date.now();
    const result = await acceptance.runFixtureCommand(process.execPath, ["-e", parent], directory, env, 100);
    const descendantPid = Number(result.stdout.trim());
    try {
      expect(Number.isInteger(descendantPid) && descendantPid > 1).toBe(true);
      expect(result.code).toBe(0);
      expect(result.timedOut).toBe(true);
      expect(result.cleanupVerified).toBe(false);
      expect(Date.now() - started).toBeLessThan(1200);
      // The detached fixture self-exits. The runner must not signal a stale
      // leader/group after observing its exit or misreport this as cleanup.
      expect(() => process.kill(descendantPid, 0)).not.toThrow();
    } finally {
      const limit = Date.now() + 3000;
      let gone = false;
      while (Date.now() < limit) {
        try { process.kill(descendantPid, 0); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") { gone = true; break; } throw error; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (!gone) throw Error("Self-expiring detached fixture did not terminate");
    }
  });

});
