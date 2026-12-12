import assert from "node:assert/strict";
import test from "node:test";
import { checkTailscale } from "../scripts/tailscale-status.mjs";

test("Tailscale preflight reads only local device status and bounds the probe", () => {
  const result = checkTailscale((file, args, options) => {
    assert.equal(file, "tailscale");
    assert.deepEqual(args, ["status", "--json", "--peers=false"]);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
    assert.ok(options.timeout > 0 && options.timeout <= 5000);
    assert.ok(options.maxBuffer > 0 && options.maxBuffer <= 1024 * 1024);
    return { status: 0, stdout: JSON.stringify({
      BackendState: "Running", Self: { Online: true, DNSName: "private.example." },
    }) };
  });
  assert.equal(result, "running");
});

test("Tailscale preflight distinguishes local device and CLI states", () => {
  for (const [payload, expected] of [
    [{ BackendState: "NeedsLogin", AuthURL: "https://private.example" }, "needs_login"],
    [{ BackendState: "Stopped" }, "offline"],
    [{ BackendState: "Starting" }, "offline"],
    [{ BackendState: "Running", Self: { Online: false } }, "offline"],
    [{ BackendState: "Running", Self: {} }, "unavailable"],
    [{ BackendState: "NeedsMachineAuth" }, "unavailable"],
    [null, "unavailable"],
  ]) {
    assert.equal(checkTailscale(() => ({ status: 0, stdout: JSON.stringify(payload) })), expected);
  }
  for (const [result, expected] of [
    [{ error: { code: "ENOENT" } }, "missing"],
    [{ error: { code: "ETIMEDOUT" } }, "unavailable"],
    [{ error: { code: "ENOBUFS" } }, "unavailable"],
    [{ status: 1, stderr: "private diagnostic" }, "unavailable"],
    [{ status: 0, stdout: "malformed" }, "unavailable"],
  ]) {
    assert.equal(checkTailscale(() => result), expected);
  }
});

import { prepareTailscale } from "../scripts/tailscale-status.mjs";

function simulate(states, onCommand = () => ({ status: 0 }), options = {}) {
  const commands = [];
  const result = prepareTailscale({
    uid: 501, terminal: false, desktop: false, read: () => 'ID="ubuntu"\n',
    ...options,
    run(file, args, config) {
      if (file === "tailscale") {
        const state = states.length > 1 ? states.shift() : states[0];
        if (state === "missing") return { error: { code: "ENOENT" } };
        return { status: 0, stdout: JSON.stringify({ BackendState: state, Self: { Online: true } }) };
      }
      commands.push([file, args]);
      return onCommand(file, args, config);
    },
  });
  return { result, commands };
}

test("explicit setup reuses a healthy tailnet and preserves a stopped client", () => {
  assert.deepEqual(simulate(["Running"]), { result: { status: "running", action: null }, commands: [] });
  const stopped = simulate(["Stopped"]);
  assert.equal(stopped.result.status, "offline");
  assert.ok(stopped.commands.every(([file]) => file === "/usr/bin/systemctl"));
});

test("install uses configured APT, non-interactive sudo and a non-secret headless login handoff", () => {
  const mock = (file, args) => {
    if (file.endsWith("apt-cache")) return { status: 0, stdout: "  Candidate: 1.104.7\n" };
    if (file.endsWith("systemctl")) return { status: 3 };
    assert.equal(file, "/usr/bin/sudo");
    assert.deepEqual(args.slice(0, 2), ["-n", "--"]);
    return { status: 0 };
  };
  const { result, commands } = simulate(["missing", "NeedsLogin"], mock);
  assert.equal(result.status, "needs_login");
  assert.match(result.action, /Ubuntu device/);
  assert.ok(commands.some(([, args]) => args.includes("/usr/bin/apt-get")));
  assert.ok(commands.some(([, args]) => args.includes("enable")));
});

test("missing package candidate and rejected sudo produce recoverable outcomes", () => {
  const absent = simulate(["missing"], () => ({ status: 0, stdout: "Candidate: (none)" }));
  assert.equal(absent.commands.length, 1);
  assert.match(absent.result.action, /tailscale.com\/docs\/install\/linux/);
  const denied = simulate(["missing"], file => file.endsWith("apt-cache")
    ? { status: 0, stdout: "Candidate: 1.104.7" } : { status: 1 });
  assert.equal(denied.commands.length, 2);
  assert.match(denied.result.action, /administrator/);
});

test("interactive sign-in only passes a known login URL to the unprivileged local browser", () => {
  const login = "https://login.tailscale.com/a/privatecode";
  const { result, commands } = simulate(["NeedsLogin"], (file, args, config) => {
    if (file.endsWith("sudo")) {
      assert.deepEqual(args, ["--", "/usr/bin/tailscale", "up", "--timeout=8s"]);
      assert.deepEqual(config.stdio, ["ignore", "pipe", "pipe"]);
      return { status: 1, stderr: "Sign in at " + login + "\n" };
    }
    if (file.endsWith("xdg-open")) assert.deepEqual(args, [login]);
    return { status: 0 };
  }, { terminal: true, desktop: true });
  assert.ok(commands.some(([file]) => file.endsWith("xdg-open")));
  assert.ok(!JSON.stringify(result).includes("privatecode"));
});

test("stock Ubuntu LTS gets a scoped, signed source and only refreshes its index", () => {
  for (const release of ["focal", "jammy", "noble"]) {
    let refreshed = false;
    const { result, commands } = simulate(["missing", "NeedsLogin"], (file, args, opts) => {
      if (file.endsWith("apt-cache")) return { status: 0, stdout: refreshed ? "Candidate: 1.104" : "" };
      if (file === "/usr/bin/python3") return { status: 0, stdout: Buffer.from("public-key") };
      if (file.endsWith("sudo")) {
        assert.ok(opts.timeout > 0 && opts.timeout <= 180000);
        if (args.includes("update")) {
          assert.ok(args.includes("APT::Get::List-Cleanup=0"));
          assert.ok(args.includes("Dir::Etc::sourcelist=/etc/apt/sources.list.d/tailscale.list"));
          refreshed = true;
        }
      }
      return { status: 0 };
    }, { read: () => "ID=ubuntu\nVERSION_CODENAME=" + release });
    assert.equal(result.status, "needs_login");
    assert.ok(commands.some(([, args]) => args.includes("fetch") && args.includes(release)));
    assert.ok(commands.some(([, args]) => args.includes("install") && args.includes("tailscale")));
  }
});

test("a failed signing key verification cannot start any privileged operation", () => {
  const { result, commands } = simulate(["missing"], () => ({ status: 1 }), {
    read: () => "ID=ubuntu\nVERSION_CODENAME=focal",
  });
  assert.match(result.action, /signing key/);
  assert.ok(!commands.some(([file]) => file.endsWith("sudo")));
});
