import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseLinuxSetupArgs, renderLinuxLauncher, renderLinuxUserUnit, setupLinux } from "../scripts/setup-linux.mjs";

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function fixture() {
  const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), "reach-linux-setup-")));
  const root = path.join(temporary, "package");
  const node = path.join(root, "apps/reach-node");

  await mkdir(path.join(node, "dist/src"), { recursive: true });
  await mkdir(path.join(node, "node_modules/@modelcontextprotocol/sdk"), { recursive: true });
  await writeFile(path.join(node, "package-lock.json"), "{}\n");
  await writeFile(path.join(node, "package.json"), JSON.stringify({ version: "0.2.0" }));
  await mkdir(path.join(node, "scripts"), { recursive: true });
  await writeFile(path.join(node, "scripts/build-server.mjs"), "// source fixture\n");
  await writeFile(path.join(node, "dist/src/server.js"), "// isolated setup fixture\n");
  await writeFile(path.join(node, "node_modules/@modelcontextprotocol/sdk/package.json"), "{}\n");
  await mkdir(path.join(root, "apps/reach-mail/bin"), { recursive: true });
  await writeFile(path.join(root, "apps/reach-mail/bin/reach-mail.mjs"), "// mail fixture\n");
  const homeDirectory = path.join(temporary, "home");
  const workspace = path.join(homeDirectory, "workspace");
  await mkdir(workspace, { recursive: true });
  return { temporary, root, workspace, homeDirectory, state: path.join(homeDirectory, "state"), port: await freePort() };
}

test("pending Tailscale sign-in leaves the primary web setup available and can be resumed", async () => {
  const f = await fixture();
  try {
    let prepares = 0;
    const context = { platform: "linux", homeDirectory: f.homeDirectory, projectRoot: f.root,
      checkTailscale: () => "missing", prepareTailscale: () => { prepares++; return { status: "needs_login", action: "Finish device sign-in" }; } };
    const args = ["--chatgpt-url", "https://reach.example.com", "--with-tailscale", "--service", "none",
      "--state-dir", f.state, "--port", String(f.port), "--no-install"];
    const dry = await setupLinux([...args, "--dry-run"], context);
    assert.equal(dry.chatgptWork.tailscaleRequired, true);
    assert.equal(prepares, 0);
    const setup = await setupLinux(args, context);
    assert.equal(prepares, 1);
    assert.equal(setup.chatgptWork.tailscaleAction, "Finish device sign-in");
    assert.equal(setup.chatgptWork.tailscale, "needs_login");
    assert.equal(setup.operation, "configured");
    const savedKey = await readFile(setup.chatgptWork.approvalKeyFile);
    const again = await setupLinux(args, { ...context, doctorContext: { checkTailscale: context.checkTailscale } });
    assert.equal(prepares, 2);
    assert.equal(again.operation, "existing_installation_checked");
    assert.deepEqual(await readFile(setup.chatgptWork.approvalKeyFile), savedKey);
  } finally { await rm(f.temporary, { recursive: true, force: true }); }
});

test("web setup prepares a repeatable OAuth launcher and keeps credentials separate from its handoff", async () => {
  const f = await fixture();
  const url = "https://reach.example.com/mcp";
  const args = ["--chatgpt-url", url, "--state-dir", f.state, "--port", String(f.port), "--no-install", "--service", "none"];
  try {
    const context = { platform: "linux", homeDirectory: f.homeDirectory, projectRoot: f.root, checkTailscale: () => "missing" };
    const info = await setupLinux(args, context);
    assert.equal(info.chatgptWork.webVerified, false);
    assert.equal(info.chatgptWork.tailscale, "missing");
    assert.equal(info.chatgptWork.route.status, "not_checked");
    assert.equal(parseLinuxSetupArgs(["--chatgpt-url", url]).service, "user");
    const key = (await readFile(info.chatgptWork.approvalKeyFile, "utf8")).trim();
    const bearer = (await readFile(path.join(f.state, "mcp-token"), "utf8")).trim();
    assert.ok(key && key !== bearer);
    assert.equal((await stat(info.chatgptWork.approvalKeyFile)).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(info).includes(key));
    const saved = JSON.parse(await readFile(path.join(f.state, "settings.json"), "utf8"));
    assert.equal(saved.chatgptUrl, url);
    const program = 'console.log(JSON.stringify({enabled:process.env.MCP_OAUTH_ENABLED,resource:process.env.MCP_OAUTH_RESOURCE,separate:process.env.MCP_OAUTH_APPROVAL_KEY!==process.env.MCP_AUTH_TOKEN}));';
    await writeFile(path.join(f.root, "apps/reach-node/dist/src/server.js"), program);
    const { stdout } = await promisify(execFile)("/bin/sh", [info.launcher], { timeout: 5000 });
    assert.deepEqual(JSON.parse(stdout), { enabled: "true", resource: url, separate: true });
    const repeat = await setupLinux(args, context);
    assert.equal(repeat.operation, "existing_installation_checked");
    assert.equal(repeat.diagnostic, "fail"); // The fixture has no running node.
    const alternateHome = path.join(f.temporary, "resume-home");
    await mkdir(alternateHome);
    await symlink(f.state, path.join(alternateHome, "KORA-Workspace"), "dir");
    const reused = await setupLinux(args, { ...context, homeDirectory: alternateHome });
    assert.equal(reused.operation, "existing_installation_checked");
    const portIndex = args.indexOf("--port") + 1;
    const otherPort = args.with(portIndex, String(f.port === 65535 ? f.port - 1 : f.port + 1));
    await assert.rejects(setupLinux(otherPort, context), /saved port/);
    await assert.rejects(setupLinux([...args, "--workspace", f.workspace], context), /saved workspace/);
    assert.equal((await readFile(info.chatgptWork.approvalKeyFile, "utf8")).trim(), key);
    await assert.rejects(setupLinux([...args.slice(0, 1), "https://other.example", ...args.slice(2)], context), /different or unrecorded/);
  } finally { await rm(f.temporary, { recursive: true, force: true }); }
});

test("Linux options reject unknown flags, invalid ports and relative paths", () => {
  assert.throws(() => parseLinuxSetupArgs(["--unsafe"]), /Unknown option/);
  assert.throws(() => parseLinuxSetupArgs(["--port", "3208x"]), /integer/);
  assert.throws(() => parseLinuxSetupArgs(["--workspace", "relative"]), /absolute/);
  assert.throws(() => parseLinuxSetupArgs(["--service", "system"]), /none or user/);
  assert.throws(() => parseLinuxSetupArgs(["--port", "3208", "--port", "3209"]), /Duplicate/);
});

test("dry run creates no state, credentials, dependencies or services", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const result = await setupLinux([
      "--workspace", f.workspace, "--state-dir", f.state, "--port", String(f.port), "--dry-run",
    ], { platform: "linux", homeDirectory: f.homeDirectory, projectRoot: f.root, run: (...args) => calls.push(args) });
    assert.equal(result.operation, "dry_run");
    assert.deepEqual(calls, []);
    await assert.rejects(stat(f.state), { code: "ENOENT" });
  } finally { await rm(f.temporary, { recursive: true, force: true }); }
});

test("fresh setup writes private credentials, enables only requested execution and refuses overwrite", async () => {
  const f = await fixture();
  try {
    const args = ["--workspace", f.workspace, "--state-dir", f.state, "--port", String(f.port), "--no-install", "--allow-execution"];
    const context = { platform: "linux", homeDirectory: f.homeDirectory, projectRoot: f.root, run: () => { throw Error("Unexpected subprocess"); } };
    const result = await setupLinux(args, context);
    const token = await readFile(path.join(f.state, "mcp-token"), "utf8");
    assert.equal(token.trim().length, 96);
    assert.equal(JSON.stringify(result).includes(token.trim()), false);
    assert.equal((await stat(path.join(f.state, "mcp-token"))).mode & 0o777, 0o600);
    assert.equal((await stat(f.state)).mode & 0o777, 0o700);
    const policy = JSON.parse(await readFile(path.join(f.state, "policy.json"), "utf8"));
    assert.equal(policy.allowExecution, true);
    assert.deepEqual(policy.roots, [f.workspace]);
    const launcher = await readFile(path.join(f.state, "start.sh"), "utf8");
    assert.match(launcher, /KRAKO_REACH_PROFILE=server/);
    assert.match(launcher, /MCP_ALLOW_NO_AUTH=false/);
    assert.match(launcher, /MCP_HOST=127\.0\.0\.1/);
    assert.equal(result.serviceStarted, false);
    await assert.rejects(setupLinux(args, context), /will not overwrite/);
    assert.equal(await readFile(path.join(f.state, "mcp-token"), "utf8"), token);
  } finally { await rm(f.temporary, { recursive: true, force: true }); }
});

test("systemd user install is explicit and no-start does not activate a service", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const result = await setupLinux([
      "--workspace", f.workspace, "--state-dir", f.state, "--port", String(f.port),
      "--no-install", "--service", "user", "--no-start",
    ], { platform: "linux", homeDirectory: f.homeDirectory, projectRoot: f.root, run: (cmd, args) => calls.push([cmd, args]) });
    assert.deepEqual(calls, [
      ["systemctl", ["--user", "show", "--property=Version", "--value"]],
      ["systemctl", ["--user", "daemon-reload"]],
    ]);
    assert.equal(result.serviceStarted, false);
    const unit = await readFile(result.unitPath, "utf8");
    assert.match(unit, /KillMode=process/);
    assert.match(unit, /NoNewPrivileges=true/);
    assert.equal(JSON.parse(await readFile(path.join(f.state, "policy.json"), "utf8")).allowExecution, false);
  } finally { await rm(f.temporary, { recursive: true, force: true }); }
});

test("launcher and unit quote spaces, shell metacharacters and systemd specifiers", () => {
  const launcher = renderLinuxLauncher({
    nodeDirectory: "/srv/Reach's package", nodeExecutable: "/usr/bin/node",
    workspace: "/srv/work$(must-not-execute)", stateDirectory: "/srv/Reach state",
    port: 3208, mailDirectory: "/srv/mail space",
  });
  assert.match(launcher, /KRAKO_REACH_MAIL_DIR='\/srv\/mail space'/);
  assert.ok(launcher.includes("'/srv/work$(must-not-execute)'"));
  const unit = renderLinuxUserUnit('/srv/Reach 100%/start.sh');
  assert.ok(unit.includes('"/srv/Reach 100%%/start.sh"'));
});

test("mail instance stays uncreated inside the workspace and external or escaping paths are rejected", async () => {
  const f = await fixture();
  try {
    const context = { platform: "linux", homeDirectory: f.homeDirectory, projectRoot: f.root, run: () => { throw Error("Unexpected subprocess"); } };
    const baseArgs = ["--workspace", f.workspace, "--state-dir", f.state, "--port", String(f.port), "--no-install"];
    const outside = path.join(f.temporary, "outside");
    await mkdir(outside);
    await symlink(outside, path.join(f.workspace, "escape"));
    for (const mail of [outside, f.workspace, path.join(f.workspace, "escape", "mail")]) {
      await assert.rejects(setupLinux([...baseArgs, "--mail-dir", mail], context), /must be inside --workspace/);
      await assert.rejects(stat(f.state), { code: "ENOENT" });
    }
    const mailDirectory = path.join(f.workspace, "services", "mail");
    const result = await setupLinux([...baseArgs, "--mail-dir", mailDirectory], context);
    assert.equal(result.mailConfigured, true);
    await assert.rejects(stat(mailDirectory), { code: "ENOENT" });
    assert.equal(JSON.parse(await readFile(path.join(f.state, "settings.json"), "utf8")).mailDirectory, mailDirectory);
    const policy = JSON.parse(await readFile(path.join(f.state, "policy.json"), "utf8"));
    assert.deepEqual(policy.roots, [f.workspace]);
  } finally { await rm(f.temporary, { recursive: true, force: true }); }
});


test("state credentials cannot share the workspace, including a workspace alias", async () => {
  const f = await fixture();
  try {
    const context = { platform: "linux", homeDirectory: f.homeDirectory, projectRoot: f.root, run: () => { throw Error("Unexpected subprocess"); } };
    for (const stateDirectory of [f.workspace, path.join(f.workspace, "private"), f.homeDirectory]) {
      await assert.rejects(setupLinux([
        "--workspace", f.workspace, "--state-dir", stateDirectory, "--dry-run",
      ], context), /must be separate/);
    }
    const alias = path.join(f.temporary, "workspace-alias");
    await symlink(f.homeDirectory, alias);
    await assert.rejects(setupLinux([
      "--workspace", alias, "--state-dir", f.state, "--dry-run",
    ], context), /must be separate/);
    await assert.rejects(stat(f.state), { code: "ENOENT" });
  } finally { await rm(f.temporary, { recursive: true, force: true }); }
});

test("launcher pins its endpoint, clears unselected mail and preserves explicit OAuth environment", async () => {
  const f = await fixture();
  try {
    const result = await setupLinux([
      "--workspace", f.workspace, "--state-dir", f.state, "--port", String(f.port), "--no-install",
    ], { platform: "linux", homeDirectory: f.homeDirectory, projectRoot: f.root });
    await writeFile(path.join(f.root, "apps/reach-node/dist/src/server.js"),
      'console.log(JSON.stringify({endpoint:process.env.MCP_ENDPOINT,mail:process.env.KRAKO_REACH_MAIL_DIR??null,oauth:process.env.MCP_OAUTH_ENABLED}));\n');
    const { stdout } = await promisify(execFile)("/bin/sh", [result.launcher], {
      env: { ...process.env, MCP_ENDPOINT: "/wrong", KRAKO_REACH_MAIL_DIR: "/old-mail", MCP_OAUTH_ENABLED: "true" },
      timeout: 5000,
    });
    assert.deepEqual(JSON.parse(stdout), { endpoint: "/mcp", mail: null, oauth: "true" });
  } finally { await rm(f.temporary, { recursive: true, force: true }); }
});

test("a runtime-only package rejects mail selection before creating private state", async () => {
  const f = await fixture();
  try {
    await rm(path.join(f.root, "apps/reach-mail"), { recursive: true });
    await assert.rejects(setupLinux([
      "--workspace", f.workspace, "--state-dir", f.state, "--port", String(f.port),
      "--no-install", "--mail-dir", path.join(f.workspace, "mail"),
    ], { platform: "linux", homeDirectory: f.homeDirectory, projectRoot: f.root }), /--with-mail/);
    await assert.rejects(stat(f.state), { code: "ENOENT" });
  } finally { await rm(f.temporary, { recursive: true, force: true }); }
});

// Synthetic dry runs only: no service, credential, or package startup.
test("Linux package admission rejects foreign, wrong-CPU and missing identities before writes", async () => {
  // The valid fixture follows the compiled runtime version contract, not archive metadata.
  const runtimeVersions = await readFile(new URL("../apps/reach-node/src/runtime-versions.ts", import.meta.url), "utf8");
  const runtimeVersion = runtimeVersions.match(/^export const REACH_NODE_PACKAGE_VERSION = "([^"]+)";$/m)?.[1];
  assert.ok(runtimeVersion, "runtime version declaration");
  const scenarios = [
    { name: "generic", file: "BUILD.json", value: { platform: "darwin", architecture: "arm64" }, message: /not Linux server archives/ },
    { name: "wrong-os", file: "PREVIEW_BUILD.json", override: { platform: "darwin" }, message: /OS or CPU architecture/ },
    { name: "wrong-cpu", file: "PREVIEW_BUILD.json", override: { architecture: process.arch === "x64" ? "arm64" : "x64" }, message: /OS or CPU architecture/ },
    { name: "missing", message: /identity missing/ },
    { name: "invalid", file: "PREVIEW_BUILD.json", value: {}, message: /identity invalid/ },
    { name: "symlink", file: "PREVIEW_BUILD.json", override: {}, symlink: true, message: /identity invalid/ },
    { name: "missing-dirty", file: "PREVIEW_BUILD.json", override: { dirty: undefined }, message: /identity invalid/ },
    { name: "wrong-provenance", file: "PREVIEW_BUILD.json", override: { provenanceSource: "unknown" }, message: /identity invalid/ },
    { name: "wrong-version", file: "PREVIEW_BUILD.json", override: { nodePackageVersion: "99.0.0" }, message: /identity invalid/ },
    { name: "paired-wrong-version", file: "PREVIEW_BUILD.json", override: { nodePackageVersion: "99.0.0" }, packageVersion: "99.0.0", message: /identity invalid/ },
    { name: "array-digest", file: "PREVIEW_BUILD.json", override: { sourceContentSha256: ["b".repeat(64)] }, message: /identity invalid/ },
    { name: "missing-node-version", file: "PREVIEW_BUILD.json", override: { nodeVersion: undefined }, message: /identity invalid/ },
    { name: "package-mismatch", file: "PREVIEW_BUILD.json", packageVersion: "99.0.0", message: /version mismatch/ },
    { name: "lock-mismatch", file: "PREVIEW_BUILD.json", lockVersion: "99.0.0", message: /version mismatch/ },
    { name: "lock-root-mismatch", file: "PREVIEW_BUILD.json", lockRootVersion: "99.0.0", message: /version mismatch/ },
    { name: "package-and-lock-mismatch", file: "PREVIEW_BUILD.json", packageVersion: "99.0.0", lockVersion: "99.0.0", lockRootVersion: "99.0.0", message: /version mismatch/ },
    { name: "correct", file: "PREVIEW_BUILD.json", override: {} },
    { name: "valid-dirty-preview", file: "PREVIEW_BUILD.json", override: { dirty: true, provenanceSource: "operator-supplied-snapshot" } },
  ];
  for (const scenario of scenarios) {
    const f = await fixture();
    try {
      await rm(path.join(f.root, "apps/reach-node/scripts/build-server.mjs"));
      await writeFile(path.join(f.root, "apps/reach-node/package.json"), JSON.stringify({ version: scenario.packageVersion ?? runtimeVersion }));
      await writeFile(path.join(f.root, "apps/reach-node/package-lock.json"), JSON.stringify({
        version: scenario.lockVersion ?? runtimeVersion, packages: { "": { version: scenario.lockRootVersion ?? runtimeVersion } }
      }));
      if (scenario.file) {
        const manifest = { format: 1, preview: true, productionCertified: false, packageProfile: "server", includesMail: false,
          platform: "linux", architecture: process.arch, baseGitSha: "a".repeat(40),
          dirty: false, provenanceSource: "git-worktree", nodePackageVersion: runtimeVersion, nodeVersion: "22.16.0",
          sourceContentSha256: "b".repeat(64), compiledRuntimeSha256: "c".repeat(64), ...scenario.override };
        const target = path.join(f.root, scenario.file);
        if (scenario.symlink) {
          const ordinary = path.join(f.temporary, "manifest-fixture.json");
          await writeFile(ordinary, JSON.stringify(manifest));
          await symlink(ordinary, target);
        } else await writeFile(target, JSON.stringify(scenario.value ?? manifest));
      }
      const args = ["--workspace", f.workspace, "--state-dir", f.state, "--dry-run", "--no-install"];
      const context = { platform: "linux", projectRoot: f.root, homeDirectory: f.homeDirectory, run: () => { throw Error("Unexpected subprocess"); } };
      if (scenario.message) await assert.rejects(setupLinux(args, context), scenario.message, scenario.name);
      else assert.equal((await setupLinux(args, context)).operation, "dry_run");
      await assert.rejects(stat(f.state), { code: "ENOENT" });
    } finally { await rm(f.temporary, { recursive: true, force: true }); }
  }
});
