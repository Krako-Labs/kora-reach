import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { copyLocalApprovalKey, funnelEndpoint, publishFunnel } from "../scripts/setup-work.mjs";

const endpoint = "https://reach-qa.tail.example.ts.net/mcp";
const hostname = new URL(endpoint).hostname;
function fixture(initial = {}) {
  let config = initial;
  const actions = [];
  return { actions, run(argv) {
    actions.push(argv);
    if (argv[0] === "status") return JSON.stringify({ BackendState: "Running", Self: { Online: true, DNSName: hostname + "." } });
    if (argv[0] === "serve") return JSON.stringify(config);
    if (argv[0] === "funnel") {
      config = { AllowFunnel: { [hostname + ":443"]: true }, Web: { [hostname + ":443"]: { Handlers: { "/": { Proxy: argv.at(-1) } } } } };
      return "";
    }
    throw Error("Unexpected command");
  } };
}
test("a dedicated Funnel publishes exactly once and a subsequent setup reuses it", () => {
  const f = fixture(null);
  assert.equal(funnelEndpoint(f.run), endpoint);
  assert.equal(publishFunnel(endpoint, 3241, f.run), "configured");
  assert.equal(publishFunnel(endpoint, 3241, f.run), "reused");
  assert.deepEqual(f.actions.filter(a => a[0] === "funnel"), [["funnel", "--bg", "--https=443", "http://127.0.0.1:3241"]]);
});
test("the Work installer preserves other routes and stops on a device identity change", () => {
  const f = fixture({ Web: { other: {} } });
  assert.throws(() => publishFunnel(endpoint, 3241, f.run), /already serves/);
  assert.throws(() => publishFunnel("https://different.example/mcp", 3241, f.run), /hostname has changed/);
  assert.throws(() => publishFunnel(endpoint, 0, f.run), /Invalid local port/);
  assert.equal(f.actions.some(a => a[0] === "funnel"), false);
});
test("an interrupted Funnel publication tells the operator how to resume the same installation", () => {
  for (const failure of ["approval", "pending"]) {
    const f = fixture(null);
    const run = args => {
      if (args[0] !== "funnel") return f.run(args);
      if (failure === "approval") throw Error("Device approval required.");
      return "";
    };
    assert.throws(() => publishFunnel(endpoint, 3241, run), /rerun Work setup with --public-funnel.*same --state-dir/);
  }
});
test("an unavailable Tailscale session cannot provide a public endpoint", () => {
  assert.throws(() => funnelEndpoint(() => JSON.stringify({ BackendState: "NeedsLogin" })), /sign-in/);
});

test("only a local interactive request can copy its own saved device key", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reach-clipboard-"));
  const value = "A".repeat(32);
  try {
    await writeFile(path.join(root, "settings.json"), JSON.stringify({ chatgptUrl: endpoint }), { mode: 0o600 });
    await writeFile(path.join(root, "approval-key"), value + "\n", { mode: 0o600 });
    const calls = [];
    function clipboard(name, args, options) {
      calls.push(name);
      assert.equal(args.includes(value), false);
      assert.equal(options.input, value);
      return { status: 0 };
    }
    await assert.rejects(() => copyLocalApprovalKey(root, "darwin", {}, clipboard, false), /local interactive/);
    await assert.rejects(() => copyLocalApprovalKey(root, "darwin", { SSH_TTY: "test" }, clipboard, true), /local interactive/);
    await copyLocalApprovalKey(root, "darwin", {}, clipboard, true);
    assert.deepEqual(calls, ["/usr/bin/pbcopy"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
