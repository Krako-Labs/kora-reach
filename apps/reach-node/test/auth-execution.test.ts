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
    const nonce = randomUUID();
    const releaseFile = path.join(directory, "release-pipe-holder");
    const closedFile = path.join(directory, "pipe-holder-closed");
    const readyFile = path.join(directory, "pipe-holder-ready");
    const descendant = `const fs=require("node:fs");
      const nonce=${JSON.stringify(nonce)},releaseFile=${JSON.stringify(releaseFile)},closedFile=${JSON.stringify(closedFile)},readyFile=${JSON.stringify(readyFile)};
      function close(reason) {
        clearInterval(poll);clearTimeout(expiry);
        fs.closeSync(1);fs.closeSync(2);
        fs.writeFileSync(closedFile+".pending",JSON.stringify({nonce,pid:process.pid,stdoutClosed:true,stderrClosed:true,reason}),
          {mode:0o600,flag:"wx"});
        fs.renameSync(closedFile+".pending",closedFile);
        process.exit(0);
      }
      const poll=setInterval(() => {
        try { if(fs.readFileSync(releaseFile,"utf8")===nonce) close("released"); }
        catch(error) { if(error.code!=="ENOENT") throw error; }
      },25);
      const expiry=setTimeout(() => close("expired"),5000);
      const output=fs.fstatSync(1),errorOutput=fs.fstatSync(2);
      fs.writeFileSync(readyFile+".pending",JSON.stringify({nonce,pid:process.pid,
        stdoutOpen:output.isFIFO()||output.isSocket(),stderrOpen:errorOutput.isFIFO()||errorOutput.isSocket()}),
        {mode:0o600,flag:"wx"});
      fs.renameSync(readyFile+".pending",readyFile);`;
    const bootstrap = `const {spawn}=require("node:child_process");
      const child=spawn(process.execPath,["-e",${JSON.stringify(descendant)}],
        {detached:true,stdio:["ignore",process.stdout,process.stderr]});
      child.on("error",error => {process.stderr.write("Fixture spawn failed: "+error.code);process.exitCode=1;});
      process.stdout.write(String(child.pid ?? ""));child.unref();`;
    // The shell leader exits independently of Node cold start. Its bootstrap
    // creates a detached holder which retains the inherited output pipes.
    const parent = `${shellQuote(process.execPath)} -e ${shellQuote(bootstrap)} &`;
    const started = performance.now();
    let runnerSettled = false;
    let elapsedMs = 0;
    const pending = acceptance.runFixtureCommand("/bin/sh", ["-c", parent], directory, env, 100)
      .then((result: { code: number | string; stdout: string; stderr: string; timedOut: boolean; cleanupVerified: boolean }) => {
        elapsedMs = performance.now() - started; runnerSettled = true; return result;
      });
    let readyReceipt: unknown;
    let readyError: unknown;
    let readyBeforeSettlement = false;
    while (!runnerSettled) {
      try {
        readyReceipt = JSON.parse(await readFile(readyFile, "utf8"));
        readyBeforeSettlement = !runnerSettled;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") { readyError = error; break; }
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const result = await pending;
    const pidText = result.stdout.trim();
    const descendantPid = /^[1-9][0-9]*$/.test(pidText) ? Number(pidText) : undefined;
    const closedBeforeRelease = await exists(closedFile);
    let receipt: unknown;
    let cleanupError: unknown;
    // Release only this fixture's holder. PID polling cannot distinguish a live
    // process from a zombie or PID reuse, and must not mask the primary failure
    // when startup produced no PID (Number("") is 0, the caller's process group).
    try {
      await writeFile(releaseFile, nonce, { mode: 0o600, flag: "wx" });
      const limit = performance.now() + 3000;
      while (performance.now() < limit) {
        try { receipt = JSON.parse(await readFile(closedFile, "utf8")); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    } catch (error) { cleanupError = error; }
    // Keep the runner assertions first: a shutdown diagnostic must not replace
    // evidence that the intended exited-leader condition was never reached.
    expect(typeof descendantPid === "number" && Number.isSafeInteger(descendantPid) && descendantPid > 1,
      "Fixture did not report an owned descendant PID: " + JSON.stringify({ code: result.code, stdout: result.stdout, stderr: result.stderr }))
      .toBe(true);
    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(true);
    expect(result.cleanupVerified).toBe(false);
    expect(elapsedMs).toBeLessThan(1200);
    expect(readyError).toBeUndefined();
    expect(readyBeforeSettlement, "Detached holder readiness was not observed before runner settlement").toBe(true);
    expect(readyReceipt).toEqual({ nonce, pid: descendantPid, stdoutOpen: true, stderrOpen: true });
    expect(closedBeforeRelease).toBe(false);
    expect(cleanupError).toBeUndefined();
    // This proves explicit descriptor closure, not OS reaping of an orphan.
    // The runner's cleanup result above must remain unverified.
    expect(receipt).toEqual({
      nonce, pid: descendantPid, stdoutClosed: true, stderrClosed: true, reason: "released",
    });
  });
});
