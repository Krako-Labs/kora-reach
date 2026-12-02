import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { VerifiedRequestAuth } from "./auth.js";
import { buildNonInteractiveEnvironment } from "./auth-execution.js";
import { AuthFailureStore, authFailureKey, type AuthProbeOutcome, type CoordinatedAuthResult } from "./auth-failure-store.js";
import type { FileService } from "./file-service.js";
import type { ReachNodeIdentity } from "./reach-node-registry.js";
import { admitHostExecution, PolicyDenied } from "./workspace-policy.js";

export interface AuthCommandResult {
  stdout: string; stderr: string; pid?: number; exitCode: number | null;
  timedOut: boolean; outputLimited: boolean; cleanupVerified: boolean;
}

/** Direct argv only. Raw output stays in memory and must never enter tool receipts or audit. */
export function runAuthCommand(executable: string, args: string[], cwd: string,
  env: NodeJS.ProcessEnv, timeoutMs = 8000): Promise<AuthCommandResult> {
  return new Promise(resolve => {
    const reapAt = performance.now() + timeoutMs + 500;
    const child = spawn(executable, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32", windowsHide: true });
    let stdout = "", stderr = "", bytes = 0, timedOut = false, outputLimited = false, exited = false, closed = false, settled = false;
    let exitCode: number | null = null, passiveUntil: number | undefined;
    let passiveTimer: ReturnType<typeof setTimeout> | undefined;
    const killOwned = () => {
      // Never signal a process group after observing its leader exit (PID reuse).
      if (exited || !child.pid) return;
      try { process.platform === "win32" ? child.kill("SIGKILL") : process.kill(-child.pid, "SIGKILL"); } catch {}
    };
    const finish = (force = false) => {
      if (settled) return;
      let cleanupVerified = exited && (closed || child.pid === undefined);
      if (child.pid && process.platform !== "win32") {
        let absent = false;
        try { process.kill(-child.pid, 0); }
        catch (error) { absent = (error as NodeJS.ErrnoException).code === "ESRCH"; }
        cleanupVerified = exited && closed && absent;
        if (!absent && exited && closed && !force) {
          // Natural close can precede observable group disappearance. Only observe;
          // never send another signal after the leader has exited.
          passiveUntil ??= Math.min(performance.now() + 500, reapAt);
          const remaining = passiveUntil - performance.now();
          if (remaining > 0) {
            clearTimeout(deadline);
            passiveTimer = setTimeout(() => finish(), Math.min(25, remaining));
            return;
          }
        }
      }
      settled = true; clearTimeout(deadline); clearTimeout(reapDeadline); clearTimeout(passiveTimer);
      child.stdout.destroy(); child.stderr.destroy();
      resolve({ stdout, stderr, pid: child.pid, exitCode, timedOut, outputLimited, cleanupVerified });
    };
    const deadline = setTimeout(() => { timedOut = true; killOwned(); }, timeoutMs);
    const reapDeadline = setTimeout(() => finish(true), Math.max(0, reapAt - performance.now()));
    const append = (data: Buffer, stream: "stdout" | "stderr") => {
      bytes += data.length;
      if (bytes > 65536) { outputLimited = true; killOwned(); return; }
      if (stream === "stdout") stdout += data.toString("utf8"); else stderr += data.toString("utf8");
    };
    child.stdout.on("data", data => append(Buffer.from(data), "stdout"));
    child.stderr.on("data", data => append(Buffer.from(data), "stderr"));
    child.once("error", () => { exited = true; finish(); });
    child.once("exit", code => { exited = true; exitCode = code; clearTimeout(deadline); });
    child.once("close", () => { closed = true; finish(); });
  });
}

export function classifyAuthResult(result: AuthCommandResult): AuthProbeOutcome {
  const base = { observedAt: new Date().toISOString(), pid: result.pid, exitCode: result.exitCode,
    timedOut: result.timedOut, cleanupVerified: result.cleanupVerified, readVerified: false };
  if (!result.cleanupVerified || result.outputLimited || result.timedOut) return { ...base, code: "AUTH_UNKNOWN",
    evidence: [result.timedOut ? "probe_deadline_exceeded" : result.outputLimited ? "probe_output_limit" : "process_cleanup_unverified"] };
  if (result.exitCode === 0) return { ...base, code: "READY", readVerified: true, evidence: ["git_read_probe_completed"] };
  const message = result.stderr; // Match narrowly, then discard. Never echo remote text.
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(message)) return { ...base,
    code: "SSH_HOST_KEY_MISMATCH", evidence: ["ssh_host_key_changed"] };
  if (/Host key verification failed/i.test(message)) return { ...base,
    code: "AUTH_INTERACTIVE_REQUIRED", evidence: ["ssh_host_trust_not_verified"] };
  if (/could not resolve (?:host|hostname)|failed to connect|network is unreachable|connection (?:refused|timed out)/i.test(message))
    return { ...base, code: "NETWORK_UNAVAILABLE", evidence: ["transport_connection_failed"] };
  if (/Permission denied \(publickey\)|requested URL returned error: 403/i.test(message)) return { ...base,
    code: "AUTH_PERMISSION_DENIED", evidence: ["remote_access_rejected"] };
  if (/terminal prompts disabled|could not read Username|Authentication failed/i.test(message) ||
      /(?:^|\n)fatal: unable to get password from user(?:\r?\n|$)/i.test(message)) return { ...base,
    code: "AUTH_REQUIRED", evidence: ["noninteractive_credential_unavailable"] };
  // 404, SSH exit 255, and a generic 401 do not prove an expired token or user denial.
  return { ...base, code: "AUTH_UNKNOWN", evidence: ["unclassified_git_failure"] };
}

export function normalizeGitHubRemote(value: string): { repository: string; route: "https-public" | "ssh-file" } | undefined {
  const https = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(value);
  const ssh = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(value);
  const match = https ?? ssh;
  if (!match || [match[1], match[2]].some(part => !part || part === "." || part === ".." || part.startsWith("-"))) return undefined;
  return { repository: "github.com/" + match[1] + "/" + match[2], route: https ? "https-public" : "ssh-file" };
}

async function boundedFile(files: FileService, file: string, max = 16384): Promise<string> {
  const admitted = files.resolve(await realpath(files.resolve(file)));
  const handle = await open(admitted, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > max) throw new Error("Unsupported Git metadata");
    const buffer = Buffer.alloc(max + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > max) throw new Error("Git metadata exceeded the bounded read");
    return buffer.toString("utf8", 0, used);
  } finally { await handle.close(); }
}

function shellQuote(value: string): string { return "'" + value.replaceAll("'", "'\\''") + "'"; }
const gitOptions = ["-c", "credential.helper=", "-c", "credential.interactive=false",
  "-c", "core.askPass=", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
  "-c", "protocol.ssh.allow=always", "-c", "http.followRedirects=false", "-c", "http.sslVerify=true",
  "-c", "http.proxy=", "-c", "core.hooksPath=/dev/null"];

/** Never launch Apple's /usr/bin/git installer shim during an authentication check. */
export async function resolveAuthGitExecutable(platform: NodeJS.Platform = process.platform,
  inspect: (file: string) => Promise<{ isFile(): boolean; mode: number; uid: number }> = file => lstat(file)): Promise<string | undefined> {
  const candidates = platform === "darwin"
    ? ["/Library/Developer/CommandLineTools/usr/bin/git", "/Applications/Xcode.app/Contents/Developer/usr/bin/git"]
    : platform === "linux" ? ["/usr/bin/git"] : [];
  for (const file of candidates) {
    try {
      const info = await inspect(file);
      if (info.isFile() && (info.mode & 0o111) !== 0 && (info.mode & 0o022) === 0 &&
          (info.uid === 0 || info.uid === process.getuid?.())) return file;
    } catch {}
  }
  return undefined;
}

export interface AuthPreflightOptions {
  fileService: FileService; stateDirectory: string; nodeIdentity?: ReachNodeIdentity;
  requestAuth?: VerifiedRequestAuth;
  /** Local composition/test injection only. These are never MCP request fields. */
  gitExecutable?: string; sshExecutable?: string;
}
export class AuthPreflight {
  readonly store: AuthFailureStore;
  constructor(readonly options: AuthPreflightOptions) { this.store = new AuthFailureStore(options.stateDirectory); }

  async #grant(): Promise<void> {
    const auth = this.options.requestAuth;
    if (auth?.method === "oauth" && (!auth.clientVerified || !auth.uploadCheckpointScope || auth.expiresAt * 1000 <= Date.now()))
      throw new PolicyDenied("AUTH_DENIED", "Current authentication grant is not valid");
    if (auth?.checkCurrentGrant) {
      let valid = false;
      try { valid = await auth.checkCurrentGrant(); } catch {}
      if (!valid) throw new PolicyDenied("AUTH_DENIED", "Current authentication grant is no longer valid");
    }
  }

  async #probeDirectory(): Promise<string> {
    if (process.platform === "win32") throw new Error("AUTH_PLATFORM_UNVERIFIED");
    const state = this.options.stateDirectory;
    const info = await lstat(state);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
      throw new Error("Authentication state directory is unsafe");
    const directory = path.join(state, "auth-probe");
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const probeInfo = await lstat(directory);
    if (!probeInfo.isDirectory() || (probeInfo.mode & 0o077) !== 0 || probeInfo.uid !== process.getuid?.())
      throw new Error("Authentication probe directory is unsafe");
    return realpath(directory);
  }

  #environment(directory: string): NodeJS.ProcessEnv {
    // Do not inherit tokens, helpers, proxies, netrc, trace flags, URL rewrites, or Git exec paths.
    return buildNonInteractiveEnvironment({
      PATH: "/usr/bin:/bin", HOME: directory, TMPDIR: directory, LANG: "C", LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CEILING_DIRECTORIES: directory, GIT_ALLOW_PROTOCOL: "https:ssh",
    });
  }

  async #origin(project: string, directory: string, gitExecutable: string): Promise<ReturnType<typeof normalizeGitHubRemote>> {
    const files = this.options.fileService;
    let gitDirectory = files.resolve(path.join(project, ".git"));
    if (!(await lstat(gitDirectory)).isDirectory()) {
      const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await boundedFile(files, gitDirectory));
      if (!pointer) return undefined;
      gitDirectory = files.resolve(path.resolve(project, pointer[1]!));
    }
    gitDirectory = files.resolve(await realpath(gitDirectory));
    let common = gitDirectory;
    try { common = files.resolve(path.resolve(gitDirectory, (await boundedFile(files, path.join(gitDirectory, "commondir"))).trim())); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    // Worktree-specific remote overrides need their own reviewed route profile.
    try { await lstat(files.resolve(path.join(gitDirectory, "config.worktree"))); return undefined; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const config = files.resolve(path.join(common, "config"));
    await boundedFile(files, config, 262144);
    await this.#grant();
    const result = await runAuthCommand(gitExecutable,
      ["config", "--no-includes", "--file", config, "--null", "--get-all", "remote.origin.url"],
      directory, this.#environment(directory));
    if (result.exitCode === null || !result.cleanupVerified || result.timedOut || result.outputLimited)
      throw new Error("Git origin inspection outcome is unverified");
    if (result.exitCode !== 0) return undefined;
    const values = result.stdout.split("\0").filter(Boolean);
    return values.length === 1 ? normalizeGitHubRemote(values[0]!) : undefined;
  }

  async #sshProfile(): Promise<string | undefined> {
    const home = os.userInfo().homedir;
    const identities: string[] = [];
    for (const name of ["id_ed25519", "id_ecdsa", "id_rsa"]) {
      const file = path.join(home, ".ssh", name);
      try {
        const info = await lstat(file);
        if (info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0) identities.push(file);
      } catch {}
    }
    const knownHosts = path.join(home, ".ssh", "known_hosts");
    try { const info = await lstat(knownHosts); if (!info.isFile() || info.size === 0 || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) return undefined; }
    catch { return undefined; }
    if (!identities.length) return undefined;
    return [this.options.sshExecutable ?? "/usr/bin/ssh", "-F", "none", "-T",
      "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oUpdateHostKeys=no", "-oIdentityAgent=none",
      "-oIdentitiesOnly=yes", "-oAddKeysToAgent=no", "-oIgnoreUnknown=UseKeychain", "-oUseKeychain=no",
      "-oPKCS11Provider=none", "-oSecurityKeyProvider=none",
      "-oPubkeyAcceptedKeyTypes=ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521,rsa-sha2-512,rsa-sha2-256",
      "-oPreferredAuthentications=publickey",
      "-oPasswordAuthentication=no", "-oKbdInteractiveAuthentication=no", "-oGSSAPIAuthentication=no",
      "-oHostbasedAuthentication=no", "-oConnectTimeout=5", "-oConnectionAttempts=1",
      "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes", "-oControlMaster=no",
      "-oControlPath=none", "-oPermitLocalCommand=no", "-oUserKnownHostsFile=" + knownHosts,
      ...identities.flatMap(file => ["-i", file])].map(shellQuote).join(" ");
  }

  async inspect(input: { projectPath: string; requestedCapability: "read" | "write"; taskId: string }): Promise<Record<string, unknown>> {
    const files = this.options.fileService;
    await this.#grant();
    admitHostExecution(files.policy);
    const project = files.resolve(await realpath(files.resolve(input.projectPath)));
    const context = { host: os.hostname(), platform: process.platform, architecture: process.arch,
      user: os.userInfo().username, uid: process.getuid?.(), project,
      taskIdHash: authFailureKey([input.taskId]), parentProcessId: process.pid,
      callerParentProcessId: process.ppid, nodeId: this.options.nodeIdentity?.id ?? null,
      nodeIdentityEvidence: this.options.nodeIdentity ? "reach_node_id" : "hostname_uid_fallback",
      principalEvidence: this.options.requestAuth?.uploadCheckpointScope ? "server_verified_scope" : "host_service_unattributed" };
    if (process.platform === "win32") return { ...context, status: "blocked", code: "AUTH_PLATFORM_UNVERIFIED",
      readAccess: "unverified", writeAccess: "unverified", evidence: ["windows_private_state_acl_not_verified"] };
    const gitExecutable = this.options.gitExecutable ?? await resolveAuthGitExecutable();
    if (!gitExecutable) return { ...context, status: "blocked", code: "AUTH_INTERACTIVE_REQUIRED",
      readAccess: "unverified", writeAccess: "unverified", ownerResumeRequired: false,
      evidence: ["trusted_git_executable_not_installed"],
      nextAction: "The local owner must install or configure a trusted Git executable. No installer was launched and no retry is scheduled." };
    const directory = await this.#probeDirectory();
    const remote = await this.#origin(project, directory, gitExecutable);
    if (!remote) return { ...context, status: "blocked", code: "AUTH_INTERACTIVE_REQUIRED",
      readAccess: "unverified", writeAccess: "unverified", evidence: ["explicit_github_origin_profile_required"],
      nextAction: "The local owner must select one plain GitHub origin without embedded credentials or remote helpers." };
    const attempts: Array<Record<string, unknown>> = [];
    const admission = async () => {
      await this.#grant(); admitHostExecution(files.policy);
      if (files.resolve(await realpath(files.resolve(project))) !== project)
        throw new PolicyDenied("WORKSPACE_DENIED", "Project path changed during authentication preflight");
    };
    const probe = async (route: "https-public" | "ssh-file"): Promise<CoordinatedAuthResult | undefined> => {
      await admission();
      const sshCommand = route === "ssh-file" ? await this.#sshProfile() : undefined;
      if (route === "ssh-file" && !sshCommand) {
        attempts.push({ route, status: "unavailable", evidence: ["existing_ordinary_identity_and_known_hosts_required"] });
        return undefined;
      }
      const key = authFailureKey([context.nodeId ? "node:" + context.nodeId : "hostname:" + context.host, String(context.uid),
        this.options.requestAuth?.uploadCheckpointScope ?? "host-service-unattributed",
        project, remote.repository.toLowerCase(), route, "read", "noninteractive-v1"]);
      const receipt = await this.store.run(key, async () => {
        await admission();
        const env = this.#environment(directory);
        if (sshCommand) env.GIT_SSH_COMMAND = sshCommand;
        const repositoryPath = remote.repository.slice("github.com/".length);
        const url = route === "https-public" ? "https://github.com/" + repositoryPath + ".git" : "git@github.com:" + repositoryPath + ".git";
        const result = await runAuthCommand(gitExecutable,
          [...gitOptions, "ls-remote", url, "HEAD"], directory, env);
        await admission();
        return classifyAuthResult(result);
      });
      await admission();
      attempts.push({ route, ...receipt });
      await files.audit.control({ action: "auth_preflight_result", ...context, repository: remote.repository,
        method: route, sanitizedCommand: "git ls-remote <approved-repository> HEAD",
        childProcessId: receipt.outcome.pid, observedAt: receipt.outcome.observedAt, ownerResumeRequired: receipt.ownerResumeRequired,
        failureReason: receipt.outcome.code,
        executionState: receipt.disposition, retryCount: receipt.retryCount, failureKey: receipt.failureKey }, async () => undefined);
      return receipt;
    };
    let selected = await probe(remote.route);
    // Missing credentials on a public/no-helper check are not an owner denial.
    if (remote.route === "https-public" && selected?.outcome.code === "AUTH_REQUIRED")
      selected = await probe("ssh-file") ?? selected;
    const readVerified = selected?.outcome.readVerified === true;
    return { ...context, repository: remote.repository, requestedCapability: input.requestedCapability,
      status: readVerified && input.requestedCapability === "read" ? "verified" : readVerified ? "partially_verified" : "blocked",
      code: selected?.outcome.code ?? "AUTH_INTERACTIVE_REQUIRED", readAccess: readVerified ? "verified" : "unverified",
      writeAccess: "unverified", writeEvidence: "No remote write was attempted; read access does not prove write permission.",
      attempts, failureKey: selected?.failureKey, ownerResumeRequired: selected?.ownerResumeRequired ?? false,
      nextAction: !selected ? "No supported noninteractive SSH profile is available. Use another already approved route or have the local owner configure an existing ordinary identity and trusted host entry. No retry is scheduled."
        : selected.ownerResumeRequired ? "Use the local owner authentication status and resume commands with this failureKey after repairing the approved route."
        : readVerified ? "Use an approved operation and verify its actual result." : "Wait for the reported retry time or continue independent work.",
      independentWorkMayContinue: true };
  }
}
