import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Only the coarse local device state leaves this probe.
export function checkTailscale(run = spawnSync) {
  const result = run("tailscale", ["status", "--json", "--peers=false"], {
    encoding: "utf8",
    timeout: 3000,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error?.code === "ENOENT") return "missing";
  if (result.error || result.signal || result.status !== 0) return "unavailable";

  let status;
  try { status = JSON.parse(result.stdout); }
  catch { return "unavailable"; }

  switch (status?.BackendState) {
    case "NeedsLogin": return "needs_login";
    case "Starting":
    case "Stopped": return "offline";
    case "Running":
      if (status.Self?.Online === true) return "running";
      if (status.Self?.Online === false) return "offline";
      return "unavailable";
    default: return "unavailable";
  }
}

const aptGuide = "https://tailscale.com/docs/install/linux";
const localLogin = "On the Ubuntu device, run sudo tailscale up and finish sign-in in your browser.";
const success = result => !result.error && result.status === 0;
const probe = { timeout: 5000, encoding: "utf8", maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "ignore"] };

// Only call this function for an explicit --with-tailscale request.
export function prepareTailscale({
  run = spawnSync, read = readFileSync, uid = process.getuid?.(),
  terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  desktop = Boolean((process.env.DISPLAY || process.env.WAYLAND_DISPLAY) && !process.env.SSH_CONNECTION),
} = {}) {
  let status = checkTailscale(run);
  const report = (action = null) => ({ status, action });
  if (status === "running") return report();

  let distribution = "";
  try { distribution = read("/etc/os-release", "utf8"); } catch { /* Unknown distribution. */ }
  if (!/^ID=(?:ubuntu|"ubuntu"|'ubuntu')\s*$/m.test(distribution)) {
    return report("Automatic Tailscale setup supports Ubuntu. See " + aptGuide);
  }

  const privileged = (file, args, options = {}) => {
    const limits = { stdio: "ignore", timeout: 180000, ...options };
    // sudo reads its password from the controlling terminal, never stdin or an agent log.
    return uid === 0 ? run(file, args, limits)
      : run("/usr/bin/sudo", [...(terminal ? [] : ["-n"]), "--", file, ...args], limits);
  };
  if (status === "missing") {
    const hasCandidate = () => {
      const policy = run("/usr/bin/apt-cache", ["policy", "tailscale"], {
        ...probe, env: { ...process.env, LC_ALL: "C" },
      });
      return success(policy) && /^\s*Candidate:\s*\d\S*\s*$/m.test(policy.stdout);
    };
    if (!hasCandidate()) {
      const release = /^VERSION_CODENAME=["']?(focal|jammy|noble)["']?\s*$/m.exec(distribution)?.[1];
      if (!release) return report("This Ubuntu release needs the official Tailscale package source. See " + aptGuide);
      const helper = fileURLToPath(new URL("./tailscale-apt-source.py", import.meta.url));
      const key = run("/usr/bin/python3", ["-I", helper, "fetch", release], {
        timeout: 15000, maxBuffer: 65536, stdio: ["ignore", "pipe", "ignore"],
      });
      if (!success(key)) return report("Could not verify the official Tailscale signing key. See " + aptGuide);
      const written = privileged("/usr/bin/python3", ["-I", helper, "install", release], {
        input: key.stdout, stdio: ["pipe", "ignore", "ignore"], timeout: 45000,
      });
      if (!success(written)) return report("Check local administrator access or an existing Tailscale APT source, then rerun setup. See " + aptGuide);
      const refresh = privileged("/usr/bin/apt-get", [
        "-o", "Dir::Etc::sourcelist=/etc/apt/sources.list.d/tailscale.list",
        "-o", "Dir::Etc::sourceparts=-", "-o", "APT::Get::List-Cleanup=0",
        "-o", "Acquire::AllowInsecureRepositories=false", "update",
      ]);
      if (!success(refresh) || !hasCandidate()) return report("Could not refresh the signed Tailscale package index. Check the network and rerun setup.");
    }
    const install = privileged("/usr/bin/apt-get", [
      "-y", "--no-remove", "-o", "APT::Get::AllowUnauthenticated=false",
      "-o", "DPkg::Lock::Timeout=15", "install", "tailscale",
    ]);
    if (!success(install)) return report("APT could not install Tailscale. Check local administrator access and APT, then rerun setup.");
  }

  const active = run("/usr/bin/systemctl", ["is-active", "--quiet", "tailscaled.service"], probe);
  const enabled = run("/usr/bin/systemctl", ["is-enabled", "--quiet", "tailscaled.service"], probe);
  if (!success(active) || !success(enabled)) {
    const start = privileged("/usr/bin/systemctl", ["enable", "--now", "tailscaled.service"]);
    if (!success(start)) {
      status = checkTailscale(run);
      return report("Check local administrator access and the tailscaled service, then rerun setup.");
    }
  }
  status = checkTailscale(run);
  if (status === "running") return report();
  if (status !== "needs_login") return report("Check the local Tailscale daemon and network, then rerun setup.");
  if (!terminal || !desktop) return report(localLogin);

  // Capture the login URL privately. Only the unprivileged local browser receives it.
  const signIn = privileged("/usr/bin/tailscale", ["up", "--timeout=8s"], {
    ...probe, timeout: 12000, stdio: ["ignore", "pipe", "pipe"],
  });
  status = checkTailscale(run);
  if (status === "running") return report();
  const authUrl = /https:\/\/login\.tailscale\.com\/a\/[a-zA-Z0-9_-]+(?=\s|$)/.exec(
    String(signIn.stdout ?? "") + "\n" + String(signIn.stderr ?? ""),
  )?.[0];
  if (uid !== 0 && authUrl && success(run("/usr/bin/xdg-open", [authUrl], { timeout: 4000, stdio: "ignore" }))) {
    return report("Finish Tailscale sign-in in the browser on this device and rerun setup.");
  }
  return report(localLogin);
}
