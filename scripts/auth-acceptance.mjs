#!/usr/bin/env node
// Isolated KR-AUTH-001 acceptance. Uses Node built-ins and a supplied shared guard.
// No real credential helpers, remote repositories, OS settings, or user files.
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function fixtureFileExists(file) {
  try { await access(file); return true; } catch { return false; }
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function runFixtureCommand(executable, args, cwd, env, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", bytes = 0, killed = false, settled = false;
    let exited = false, closed = false, timedOut = false, outputLimited = false;
    let exitCode = null, reapDeadline, cleanupProbeTimer, passiveUntil;
    const startedAt = performance.now();
    let reapAt = startedAt + timeoutMs + 500, cleanupProbes = 0;
    const child = spawn(executable, args, {
      cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      detached: process.platform !== "win32",
    });
    function finish() {
      if (settled) return;
      // Group disappearance alone is insufficient: a detached descendant can
      // retain the output pipes after its former group leader has exited.
      let cleanupVerified = exited && closed;
      if (child.pid && process.platform !== "win32") {
        cleanupProbes++;
        try { process.kill(-child.pid, 0); cleanupVerified = false; }
        catch (error) { cleanupVerified &&= error.code === "ESRCH"; }
      }
      // Linux can briefly retain a group after natural close. Observe only;
      // never signal it after leader exit, and never extend the absolute bound.
      if (exited && closed && child.pid && !cleanupVerified && process.platform !== "win32") {
        passiveUntil ??= Math.min(performance.now() + 500, reapAt);
        if (performance.now() < Math.min(passiveUntil, reapAt)) {
          clearTimeout(cleanupProbeTimer);
          cleanupProbeTimer = setTimeout(finish, Math.min(25, Math.min(passiveUntil, reapAt) - performance.now()));
          return;
        }
      }
      settled = true;
      clearTimeout(deadline);
      clearTimeout(reapDeadline);
      clearTimeout(cleanupProbeTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: exitCode ?? "SIGNALLED", pid: child.pid, stdout, stderr, killed, timedOut, outputLimited,
        cleanupVerified, cleanupProbes, elapsedMs: performance.now() - startedAt });
    }
    function stop() {
      if (killed || settled) return;
      killed = true;
      // Signal only while the observed leader still exists. Never send a late
      // signal to a group ID after leader exit, because the ID can be reused.
      if (!exited && child.exitCode === null && child.signalCode === null && child.pid) {
        try {
          if (process.platform === "win32") child.kill("SIGKILL");
          else process.kill(-child.pid, "SIGKILL");
        } catch { /* Report unverified cleanup if termination was unsuccessful. */ }
      }
      reapAt = Math.min(reapAt, performance.now() + 500);
      clearTimeout(reapDeadline);
      reapDeadline = setTimeout(finish, Math.max(0, reapAt - performance.now()));
    }
    const deadline = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    function collect(kind, data) {
      bytes += data.length;
      if (bytes > 64 * 1024) { outputLimited = true; stop(); return; }
      if (kind === "stdout") stdout += data.toString();
      else stderr += data.toString();
    }
    child.stdout.on("data", (data) => collect("stdout", data));
    child.stderr.on("data", (data) => collect("stderr", data));
    child.on("error", (error) => { exitCode = error.code ?? "SPAWN_ERROR"; exited = true; closed = true; finish(); });
    child.on("exit", (code) => { exited = true; exitCode = code; });
    child.on("close", () => { closed = true; finish(); });
  });
}

export async function createAuthenticationFixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "reach-auth-guard-"));
  const helperMarker = path.join(directory, "helper-invoked");
  const askpassMarker = path.join(directory, "askpass-invoked");
  const helper = path.join(directory, "harmless-helper.cjs");
  const askpass = path.join(directory, process.platform === "win32" ? "askpass.cmd" : "askpass.sh");
  const config = path.join(directory, ".gitconfig");
  const node = process.execPath.replaceAll("\\", "/");
  const script = helper.replaceAll("\\", "/");
  const harmlessCommand = shellQuote(node) + " " + shellQuote(script);
  let server;
  try {
    await writeFile(helper, [
      'const fs = require("node:fs");',
      'const marker = process.argv[2] === "askpass" ? process.env.KR_AUTH_ASKPASS_MARKER : process.env.KR_AUTH_HELPER_MARKER;',
      'fs.appendFileSync(marker, "invoked\\n");',
      'process.exit(1);',
    ].join("\n"), { mode: 0o600 });
    await writeFile(askpass, process.platform === "win32"
      ? '@"' + process.execPath + '" "' + helper + '" askpass %*\r\n'
      : "#!/bin/sh\nexec " + harmlessCommand + ' askpass "$@"\n', { mode: 0o700 });
    await writeFile(config, [
      "[credential]",
      "\thelper = " + JSON.stringify("!" + harmlessCommand + " helper"),
      "[core]",
      "\taskPass = " + JSON.stringify(askpass.replaceAll("\\", "/")),
      "",
    ].join("\n"), { mode: 0o600 });
    let requests = 0;
    server = createServer((_request, response) => {
      requests++;
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="isolated KORA test"' });
      response.end();
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw Error("Missing fixture listener");
    const remote = "http://127.0.0.1:" + address.port + "/repo.git";
    const env = { ...process.env };
    // Tests must not inherit Git config injection, trace destinations or another
    // project's repository. No credential values are logged or written.
    for (const key of Object.keys(env)) {
      if (/^(?:GIT_|SSH_ASKPASS|GCM_)|^(?:(?:http|https|all|no)_proxy|CURL_HOME|NETRC)$/i.test(key)) delete env[key];
    }
    Object.assign(env, {
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: config,
      KR_AUTH_HELPER_MARKER: helperMarker,
      KR_AUTH_ASKPASS_MARKER: askpassMarker,
      HOME: directory,
      USERPROFILE: directory,
      XDG_CONFIG_HOME: directory,
      GIT_AUTHOR_NAME: "KORA isolated acceptance",
      GIT_AUTHOR_EMAIL: "auth-fixture@example.invalid",
      GIT_COMMITTER_NAME: "KORA isolated acceptance",
      GIT_COMMITTER_EMAIL: "auth-fixture@example.invalid",
      LC_ALL: "C",
    });
    return {
      directory, remote, env, helperMarker, askpassMarker, config,
      requests: () => requests,
      async clearMarkers() {
        await rm(helperMarker, { force: true });
        await rm(askpassMarker, { force: true });
      },
      async close() {
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        });
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    server?.close();
    server?.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function runAuthenticationAcceptance(buildEnvironment) {
  const fixture = await createAuthenticationFixture();
  const report = {
    scope: "isolated real Git, harmless marker helpers, loopback HTTP, local bare repository",
    host: os.hostname(), platform: process.platform, architecture: process.arch,
    node: process.version, git: null, red: null, green: null, legacyConfigGreen: null,
    sshConfiguration: null, localGit: null, passed: false,
    limitations: [
      "No real Keychain or GUI provider was invoked.",
      "Local bare-repository writes are not proof of GitHub write permission.",
      "Arbitrary shell commands can override an environment guard.",
    ],
  };
  try {
    const version = await runFixtureCommand("git", ["--version"], fixture.directory, fixture.env);
    if (version.code !== 0 || version.killed || !version.cleanupVerified) throw Error("Git version check failed");
    report.git = version.stdout.trim();
    const originalConfig = await readFile(fixture.config, "utf8");
    const command = ["ls-remote", fixture.remote];
    const red = await runFixtureCommand("git", command, fixture.directory, fixture.env);
    report.red = {
      gitExit: red.code, pid: red.pid, bounded: !red.killed, cleanupVerified: red.cleanupVerified,
      cleanupProbes: red.cleanupProbes, elapsedMs: red.elapsedMs,
      helperInvoked: await fixtureFileExists(fixture.helperMarker),
      askpassInvoked: await fixtureFileExists(fixture.askpassMarker),
    };
    if (!report.red.helperInvoked || !report.red.askpassInvoked || red.code === 0 || red.killed || !red.cleanupVerified) {
      throw Error("RED fixture did not reproduce helper and askpass invocation");
    }
    await fixture.clearMarkers();
    const guarded = buildEnvironment(fixture.env, {
      GIT_TERMINAL_PROMPT: "1", GCM_INTERACTIVE: "1",
      GIT_CONFIG_PARAMETERS: "'credential.helper=unapproved-helper'",
    });
    async function greenCheck(env) {
      const before = fixture.requests();
      const result = await runFixtureCommand("git", command, fixture.directory, env);
      return {
        gitExit: result.code, pid: result.pid, bounded: !result.killed, cleanupVerified: result.cleanupVerified,
        cleanupProbes: result.cleanupProbes, elapsedMs: result.elapsedMs, reachedLocalChallenge: fixture.requests() > before,
        helperSuppressed: !(await fixtureFileExists(fixture.helperMarker)),
        askpassSuppressed: !(await fixtureFileExists(fixture.askpassMarker)),
        authenticationFailure: /terminal prompts disabled|unable to get password from user/i.test(result.stderr),
      };
    }
    report.green = await greenCheck(guarded);
    const greenPass = (value) => value.gitExit !== 0 && value.bounded && value.cleanupVerified && value.reachedLocalChallenge
      && value.helperSuppressed && value.askpassSuppressed && value.authenticationFailure;
    if (!greenPass(report.green)) throw Error("Guard did not suppress the isolated authentication helpers");
    // Exercise the legacy fallback on new Git too. Old Git ignores COUNT/pairs.
    const legacy = { ...guarded };
    for (const key of Object.keys(legacy)) {
      if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete legacy[key];
    }
    report.legacyConfigGreen = await greenCheck(legacy);
    if (!greenPass(report.legacyConfigGreen)) throw Error("Legacy Git configuration fallback failed");
    if (await readFile(fixture.config, "utf8") !== originalConfig) throw Error("Fixture Git configuration changed");

    // -G only parses effective SSH configuration. It makes no network or agent
    // connection. Check actual option support on each target OpenSSH version.
    const sshCommand = guarded.GIT_SSH_COMMAND.match(/^("[^"]+"|\S+)\s+(.+)$/);
    if (!sshCommand) throw Error("Missing fixed Git SSH command");
    const sshExecutable = sshCommand[1].replace(/^"|"$/g, "");
    const sshArgs = [...sshCommand[2].split(/\s+/), "-G", "auth-fixture.invalid"];
    const ssh = await runFixtureCommand(sshExecutable, sshArgs, fixture.directory, guarded);
    report.sshConfiguration = {
      accepted: ssh.code === 0 && !ssh.killed && ssh.cleanupVerified,
      batchMode: /^batchmode yes$/m.test(ssh.stdout),
      strictHostTrust: /^stricthostkeychecking (?:true|yes)$/m.test(ssh.stdout),
      noAgent: /^identityagent none$/m.test(ssh.stdout),
      publicKeyOnly: /^preferredauthentications publickey$/m.test(ssh.stdout),
      ordinaryIdentitiesOnly: /^identitiesonly yes$/m.test(ssh.stdout)
        && !/^identityfile .*_sk$/m.test(ssh.stdout),
    };
    if (Object.values(report.sshConfiguration).some((value) => value !== true)) {
      throw Error("Installed OpenSSH did not accept the noninteractive profile");
    }

    async function git(args, cwd = fixture.directory) {
      const result = await runFixtureCommand("git", args, cwd, guarded);
      if (result.code !== 0 || result.killed || !result.cleanupVerified) throw Error("Isolated local Git operation failed: " + args[0]);
      return result.stdout.trim();
    }
    const remote = path.join(fixture.directory, "remote.git");
    const seed = path.join(fixture.directory, "seed");
    const clone = path.join(fixture.directory, "clone");
    await git(["init", "--bare", remote]);
    await git(["symbolic-ref", "HEAD", "refs/heads/main"], remote);
    await git(["init", seed]);
    await writeFile(path.join(seed, "fixture.txt"), "first\n");
    await git(["add", "fixture.txt"], seed);
    await git(["commit", "-m", "isolated initial commit"], seed);
    await git(["branch", "-M", "main"], seed);
    await git(["push", remote, "HEAD:refs/heads/main"], seed);
    await git(["clone", remote, clone]);
    await writeFile(path.join(seed, "fixture.txt"), "second\n");
    await git(["commit", "-am", "isolated update"], seed);
    await git(["push", remote, "HEAD:refs/heads/main"], seed);
    await git(["fetch", "origin"], clone);
    await git(["pull", "--ff-only"], clone);
    await writeFile(path.join(clone, "write-proof.txt"), "local fixture only\n");
    await git(["add", "write-proof.txt"], clone);
    await git(["commit", "-m", "isolated local push"], clone);
    await git(["push", "origin", "HEAD:refs/heads/main"], clone);
    const headMatched = await git(["rev-parse", "HEAD"], clone) === await git(["rev-parse", "refs/heads/main"], remote);
    report.localGit = { clone: true, fetch: true, pull: true, push: true, headMatched, remoteAuthWriteProof: false };
    if (!headMatched) throw Error("Local bare-repository verification failed");
    if (await fixtureFileExists(fixture.helperMarker) || await fixtureFileExists(fixture.askpassMarker)) {
      throw Error("A later fixture operation invoked an authentication helper");
    }
    report.passed = true;
  } catch (error) {
    report.failure = error.message;
  } finally {
    await fixture.close();
  }
  return report;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--guard")) {
    throw Error("Usage: node auth-acceptance.mjs [--guard /absolute/path/auth-execution.js]");
  }
  const guard = args.length
    ? pathToFileURL(path.resolve(args[1])).href
    : new URL("../apps/reach-node/src/auth-execution.js", import.meta.url).href;
  const { buildNonInteractiveEnvironment } = await import(guard);
  const report = await runAuthenticationAcceptance(buildNonInteractiveEnvironment);
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
