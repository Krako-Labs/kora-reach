#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { doctorLinux, doctorMacWork, privateText } from "./doctor-linux.mjs";
import { awaitWorkRoute, workEndpoint } from "./chatgpt-work.mjs";
import { prepareTailscale } from "./tailscale-status.mjs";

const runTailscale = args => {
  const result = spawnSync("tailscale", args, { encoding: "utf8", timeout: 20000, maxBuffer: 256 * 1024 });
  if (result.error?.code === "ENOENT") throw Error("Install Tailscale on this device, sign in, then rerun Work setup. https://tailscale.com/download");
  if (result.error || result.status !== 0) {
    throw Error("Tailscale could not complete " + args[0] + ". Check device sign-in and permission to use Funnel, then rerun this command.");
  }
  return result.stdout;
};

export function funnelEndpoint(run = runTailscale) {
  const device = JSON.parse(run(["status", "--json", "--peers=false"]));
  const name = device.Self?.DNSName?.replace(/\.$/, "").toLowerCase();
  if (device.BackendState !== "Running" || device.Self?.Online !== true ||
      !/^(?:[a-z0-9-]+\.)+ts\.net$/.test(name ?? "")) {
    throw Error("Finish Tailscale sign-in on this device, then rerun this command.");
  }
  return workEndpoint("https://" + name + "/mcp");
}

export function publishFunnel(endpoint, port, run = runTailscale) {
  if (!Number.isInteger(port) || port < 1025 || port > 65535) throw Error("Invalid local port.");
  if (endpoint !== funnelEndpoint(run)) throw Error("The Tailscale device hostname has changed.");
  const host = new URL(endpoint).hostname + ":443";
  const proxy = "http://127.0.0.1:" + port;
  const state = () => JSON.parse(run(["serve", "status", "--json"]));
  const matches = config => typeof config === "object" && config !== null &&
    config.AllowFunnel?.[host] === true && config.Web?.[host]?.Handlers?.["/"]?.Proxy === proxy;
  const current = state();
  if (matches(current)) return "reused";
  // A new Funnel is allowed only on a device with an empty Serve configuration.
  if (current !== null && (typeof current !== "object" || Array.isArray(current) || Object.keys(current).length)) throw Error("This device already serves another route. Keep that route and supply a dedicated HTTPS endpoint.");
  run(["funnel", "--bg", "--https=443", proxy]);
  if (!matches(state())) throw Error("The new Funnel route is awaiting Tailscale confirmation.");
  return "configured";
}

async function savedSettings(stateDirectory) {
  try {
    const filename = path.join(stateDirectory, "settings.json");
    const directory = await lstat(stateDirectory);
    if (!directory.isDirectory() || directory.mode & 0o077 || directory.uid !== process.getuid()) {
      throw Error("The local installation settings must be private and owned by the current user.");
    }
    return JSON.parse(await privateText(filename, 65536));
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export async function copyLocalApprovalKey(state, platform = process.platform, env = process.env, run = spawnSync,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)) {
  if (!interactive || env.SSH_CONNECTION || env.SSH_TTY) throw Error("Copy the key in a local interactive terminal on the installed device.");
  const settings = await savedSettings(state);
  if (!settings?.chatgptUrl) throw Error("This installation has no remote Work approval key.");
  const key = (await privateText(path.join(state, "approval-key"), 4096)).trim();
  if (!/^[A-Za-z0-9_-]{32}$/.test(key)) throw Error("The local device approval key has an unexpected format.");
  let tools;
  if (platform === "darwin") tools = [["/usr/bin/pbcopy", []]];
  else if (platform === "linux") tools = [
    ...(env.WAYLAND_DISPLAY ? [["wl-copy", ["--paste-once"]]] : []),
    ...(env.DISPLAY ? [["xclip", ["-selection", "clipboard", "-loops", "1"]]] : []),
  ];
  else tools = [];
  for (const [name, args] of tools) {
    const result = run(name, args, { input: key, timeout: 5000, stdio: ["pipe", "ignore", "ignore"] });
    if (!result.error && result.status === 0) return;
  }
  throw Error("No local clipboard is available. Open the private approval-key file on this device.");
}

export async function setupWork(args) {
  if (!["darwin", "linux"].includes(process.platform)) throw Error("Work setup supports Linux and macOS.");
  const usage = "node scripts/setup-work.mjs [--chatgpt-url https://your-host/mcp | --public-funnel] [--state-dir path] [--workspace path] [--port number] [--no-install] [--with-tailscale] [--dry-run]";
  if (args.includes("--help")) { console.log(usage + "\nCopy the approval key locally: node scripts/setup-work.mjs --copy-approval-key [--state-dir path]"); return; }
  const values = new Map(), flags = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (flags.has(key) || values.has(key)) throw Error("Duplicate option " + key);
    if (["--public-funnel", "--dry-run", "--no-install", "--with-tailscale", "--copy-approval-key"].includes(key)) { flags.add(key); continue; }
    if (!["--chatgpt-url", "--state-dir", "--workspace", "--port"].includes(key)) throw Error(usage);
    const value = args[++i];
    if (!value || value.startsWith("--") || /[\0\r\n]/.test(value)) throw Error("Missing or invalid value for " + key);
    if (["--state-dir", "--workspace"].includes(key) && !path.isAbsolute(value)) throw Error(key + " requires an absolute path.");
    values.set(key, value);
  }
  const linux = process.platform === "linux";
  const stateDir = values.get("--state-dir") ?? path.join(os.homedir(), ".local/share", linux ? "kora-reach-linux" : "kora-reach");
  if (flags.has("--copy-approval-key")) {
    if (flags.size !== 1 || [...values.keys()].some(key => key !== "--state-dir")) throw Error("Use --copy-approval-key on its own, optionally with --state-dir.");
    await copyLocalApprovalKey(stateDir);
    console.log("Device approval key copied to this device’s clipboard.");
    return;
  }
  const saved = await savedSettings(stateDir);
  let publish = flags.has("--public-funnel");
  if (values.has("--chatgpt-url") && publish) throw Error("Choose the existing HTTPS endpoint or a new public Funnel.");
  let endpoint = values.get("--chatgpt-url") || saved?.chatgptUrl;
  if (endpoint) endpoint = workEndpoint(endpoint);
  if (saved && !saved.chatgptUrl) throw Error("This installation already uses another connection. Its credentials have been preserved. Use its existing connector or set up a separate device installation.");
  if (!endpoint && !publish && !flags.has("--dry-run") && process.stdin.isTTY && process.stdout.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await terminal.question("Connect this device to Work using a public Tailscale HTTPS endpoint? Reach will restrict access to approved workspace files and require OAuth. On Ubuntu, setup may install Tailscale. [y/N] ");
      if (!/^y(es)?$/i.test(answer.trim())) { console.log("No endpoint was created."); return; }
      publish = true;
    } finally { terminal.close(); }
  }
  if (publish) {
    if (flags.has("--dry-run") && !endpoint) { console.log("Dry run: prepare Tailscale, require device sign-in, configure remote OAuth, verify the local node, then publish its HTTPS Funnel."); return; }
    if (linux && !flags.has("--dry-run")) {
      const prepared = prepareTailscale();
      if (prepared.status !== "running") throw Error(prepared.action || "Finish Tailscale sign-in and rerun Work setup.");
    }
    const discovered = funnelEndpoint();
    if (endpoint && discovered !== endpoint) throw Error("This installation has a different saved HTTPS endpoint.");
    endpoint = discovered;
  }
  if (!endpoint) throw Error("To publish this device through Tailscale, run node scripts/setup-work.mjs --public-funnel. For an existing approved route, supply --chatgpt-url.");
  if (saved && endpoint !== saved.chatgptUrl) throw Error("This device already has a different registered endpoint.");
  const installer = fileURLToPath(new URL(linux ? "./setup-linux.mjs" : "./setup-mac.mjs", import.meta.url));
  const pass = ["--chatgpt-url", endpoint];
  for (const [key, value] of values) if (key !== "--chatgpt-url") pass.push(key, value);
  for (const key of ["--dry-run", "--no-install"]) if (flags.has(key)) pass.push(key);
  if (!linux && flags.has("--with-tailscale")) throw Error("--with-tailscale manages Ubuntu private recovery. On this Mac, use the installed Tailscale app.");
  if (publish || flags.has("--with-tailscale")) pass.push(linux ? "--with-tailscale" : "--file-only");
  const installed = spawnSync(process.execPath, [installer, ...pass], { encoding: "utf8", stdio: ["inherit", "pipe", "pipe"] });
  if (installed.error) throw Error("Could not start the device installer.");
  if (flags.has("--dry-run")) {
    process.stdout.write(installed.stdout ?? "");
    if (installed.status !== 0) throw Error(installed.stderr.trim() || "Dry run failed.");
    return;
  }
  const config = await savedSettings(stateDir);
  if (!config || config.chatgptUrl !== endpoint) throw Error(installed.stderr.trim() || "Local OAuth setup is incomplete.");
  const doctor = () => linux ? doctorLinux(["--state-dir", stateDir]) : doctorMacWork(stateDir);
  let report = await doctor();
  if (report.preflight !== "pass" || report.unauthenticatedRequestRejected !== "pass" ||
      !report.chatgptWork?.expectedNodeId || !["oauth", "oauth_or_static_bearer"].includes(report.authenticationMode)) {
    throw Error(installed.stderr.trim() || report.warnings.join(" ") || "Local OAuth preflight is incomplete.");
  }
  if (publish) {
    if (report.effectiveAccess?.mode !== "restricted" || report.effectiveAccess.shellExecution !== "disabled_by_reach_policy" ||
        report.effectiveAccess.modeAndExecutionMatch !== true || report.runtime?.platform !== process.platform ||
        report.runtime?.capabilityProfile !== "server" || report.desktopToolsExposed !== false ||
        report.hostExecutionToolsExposed !== false || report.oauthListenerVerified !== true) throw Error("Public Funnel requires the configured restricted, file-only OAuth node with its console disabled.");
    console.log("Tailscale Funnel: " + publishFunnel(endpoint, config.port));
    report = await doctor();
  }
  if (report.chatgptWork?.route?.retryable) console.log("The local device is ready. Checking the same HTTPS route while the network starts…");
  const verified = await awaitWorkRoute(report, doctor);
  if (verified.status !== "pass") throw Error(verified.warnings.join(" ") || "The public HTTPS route is pending.");
  const web = verified.chatgptWork;
  if (linux) {
    console.log("Private recovery (Tailscale): " + web.tailscale);
    if (web.tailscale === "needs_login") console.log("On this device, sign in to Tailscale to finish private recovery.");
    else if (web.tailscale !== "running") console.log(flags.has("--with-tailscale") ?
      "Check administrator access and the Tailscale service on this device. The primary HTTPS route is ready." :
      "To prepare private recovery on Ubuntu, rerun Work setup with --with-tailscale.");
  }
  console.log(web.registration + "\n" + web.pluginsUrl + "\nServer URL: " + endpoint +
    "\nAuthentication: OAuth\nDevice approval key file: " + path.join(stateDir, "approval-key") +
    "\nTo copy the key privately, run this command locally with --copy-approval-key and the same --state-dir.\n" + web.verification + "\nExpected node ID: " + web.expectedNodeId);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  setupWork(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
