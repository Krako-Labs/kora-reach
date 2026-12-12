import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("..", import.meta.url));
const host = "mac-work-fixture.example.invalid";
const jsonHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));

async function issueToken(base, resource, approval, profile) {
  const redirect = "https://chatgpt.com/connector/oauth/test-callback";
  const registration = await fetch(base + "/register", {
    method: "POST", headers: jsonHeaders, body: JSON.stringify({
      redirect_uris: [redirect], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"], response_types: ["code"],
    }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const verifier = randomBytes(48).toString("base64url");
  const auth = { client_id, redirect_uri: redirect, resource, response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", scope: "mcp:tools", state: "fixture", access_key: approval };
  const post = (url, params) => fetch(base + url, { method: "POST", body: new URLSearchParams(params), redirect: "manual" });
  const { access_key: _private, ...publicRequest } = auth;
  const consentForm = await fetch(base + "/authorize?" + new URLSearchParams(publicRequest), { headers: { "Accept-Language": "en" } });
  const text = await consentForm.text();
  assert.equal(consentForm.status, 200);
  assert.match(text, /File tools are limited to the approved workspace/);
  assert.doesNotMatch(text, /Host commands can run/);
  assert.equal(text.includes("Desktop and browser tools"), profile === "desktop");
  const consent = await post("/authorize", auth);
  assert.equal(consent.status, 303);
  const callback = new URL(consent.headers.get("location"));
  assert.equal(callback.searchParams.get("state"), "fixture");
  const token = await post("/token", { client_id, redirect_uri: redirect, resource,
    grant_type: "authorization_code", code: callback.searchParams.get("code"), code_verifier: verifier });
  assert.equal(token.status, 200);
  return (await token.json()).access_token;
}

test("fresh private Mac Work setup verifies identity, OAuth, file I/O and capabilities in both profiles", {
  skip: process.platform !== "darwin",
}, async () => {
  const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), "reach-mac-work-")));
  const node = path.join(temporary, "candidate/apps/reach-node");
  const scripts = path.join(temporary, "candidate/scripts");
  try {
    await mkdir(node, { recursive: true });
    const original = path.join(repo, "apps/reach-node");
    await cp(path.join(repo, "scripts"), scripts, { recursive: true });
    await cp(path.join(original, "src"), path.join(node, "src"), { recursive: true });
    for (const file of ["package.json", "tsconfig.json"]) await cp(path.join(original, file), path.join(node, file));
    await symlink(path.join(original, "node_modules"), path.join(node, "node_modules"), "dir");
    await exec(process.execPath, [path.join(node, "node_modules/typescript/bin/tsc"), "-p", node]);

    for (const asset of ["staged-file.py", "auth-execution.js"]) {
      await cp(path.join(node, "src", asset), path.join(node, "dist/src", asset));
    }

    // Only child processes resolve this synthetic name to the loopback TLS relay.
    const resolver = path.join(temporary, "resolver.cjs"), cert = path.join(temporary, "cert.pem");
    const key = path.join(temporary, "key.pem"), cfg = path.join(temporary, "cert.cnf");
    await writeFile(resolver, `const d = require("node:dns"), lookup = d.lookup;
d.lookup = (name, ...args) => lookup(name === "${host}" ? "127.0.0.1" : name, ...args);\n`);
    await writeFile(cfg, `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=${host}\n[ext]\nsubjectAltName=DNS:${host}\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nextendedKeyUsage=serverAuth\n`);
    await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", key, "-out", cert, "-config", cfg]);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      !/^(MCP_|KRAKO_|KORA_|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$|(?:HTTP|HTTPS|ALL)_PROXY$)/i.test(k)));
    Object.assign(env, { NODE_OPTIONS: "--require=" + resolver, NODE_EXTRA_CA_CERTS: cert });
    for (const profile of ["desktop", "server"]) {
      const workspace = path.join(temporary, profile + "-work"), state = path.join(temporary, profile + "-state");
      await mkdir(workspace);
      const reservation = net.createServer();
      const port = await listen(reservation);
      await close(reservation);
      const base = "http://127.0.0.1:" + port;
      let pendingRouteProbes = 0;
      const relay = https.createServer({ key: await readFile(key), cert: await readFile(cert) }, (incoming, outgoing) => {
        if (pendingRouteProbes > 0 && incoming.url === "/.well-known/oauth-protected-resource/mcp") {
          pendingRouteProbes--;
          outgoing.writeHead(404);
          outgoing.end();
          return;
        }
        const forward = http.request(base + incoming.url, { method: incoming.method, headers: incoming.headers }, response => {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        });
        forward.on("error", () => { outgoing.writeHead(503); outgoing.end(); });
        incoming.pipe(forward);
      });
      const endpoint = "https://" + host + ":" + await listen(relay) + "/mcp";
      let child;
      try {
        const args = [path.join(scripts, "setup-mac.mjs"), "--service", "none", "--no-install",
          "--workspace", workspace, "--state-dir", state, "--port", String(port), "--chatgpt-url", endpoint];
        if (profile === "server") args.push("--file-only");
        await exec(process.execPath, args, { env });
        const privateFiles = ["mcp-token", "approval-key", "policy.json", "settings.json", "start.sh"];
        const hashes = () => Promise.all(privateFiles.map(async name =>
          createHash("sha256").update(await readFile(path.join(state, name))).digest("hex")));
        const before = await hashes();
        child = spawn(path.join(state, "start.sh"), { env, stdio: "ignore" });
        const deadline = Date.now() + 15000;
        for (;;) {
          if (child.exitCode !== null) throw Error("Candidate service exited before readiness");
          if ((await fetch(base + "/health").catch(() => null))?.ok) break;
          if (Date.now() >= deadline) throw Error("Candidate loopback listener did not become ready");
          await delay(50);
        }
        const rpc = (method, params, token) => fetch(base + "/mcp", { method: "POST",
          headers: { ...jsonHeaders, ...(token ? { Authorization: "Bearer " + token } : {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        assert.equal((await rpc("tools/list", {})).status, 401);
        const token = await issueToken(base, endpoint, (await readFile(path.join(state, "approval-key"), "utf8")).trim(), profile);
        const tools = (await (await rpc("tools/list", {}, token)).json()).result.tools.map(tool => tool.name);
        assert.ok(tools.includes("write_file") && tools.includes("read_file"));
        assert.ok(!tools.includes("exec_command") && !tools.includes("reach_job_start"));
        assert.equal(tools.includes("control_observe"), profile === "desktop");
        assert.equal(tools.includes("computer_screenshot"), profile === "desktop");
        const call = async (name, args) => {
          const data = await (await rpc("tools/call", { name, arguments: args }, token)).json();
          assert.ok(data.result && !data.result.isError, "Expected successful " + name);
          return data.result.structuredContent;
        };
        const preflight = () => call("reach_preflight", { includeOsPermissions: false, includeInstalledServices: false });
        const first = await preflight();
        assert.equal(first.node.stableIdentityVerified, true);
        assert.equal(first.runtime.capabilityProfile, profile);
        const file = "round-trip.txt", content = "Mac 설치 확인\n";
        await call("write_file", { path: file, content });
        assert.equal((await call("read_file", { path: file })).content, content);
        assert.equal(await readFile(path.join(workspace, file), "utf8"), content);
        const staged = await call("stage_new_file", { content });
        const delivered = await call("deliver_staged_file", { destination: "delivered.txt", stagedName: path.basename(staged.path), sha256: staged.sha256 });
        assert.equal(delivered.verified, true);
        assert.equal(await readFile(path.join(workspace, "delivered.txt"), "utf8"), content);
        // This fixture owns its compiled helper. An incomplete installation must stop before writing.
        const asset = path.join(node, "dist/src/staged-file.py");
        const names = (await readdir(workspace)).sort();
        await rename(asset, asset + ".saved");
        try {
          const failure = await (await rpc("tools/call", { name: "stage_new_file", arguments: { content } }, token)).json();
          assert.equal(failure.result.isError, true);
          assert.match(failure.result.structuredContent.error, /packaged staged-file\.py/);
          assert.deepEqual((await readdir(workspace)).sort(), names);
        } finally { await rename(asset + ".saved", asset); }
        const repeated = await exec(process.execPath, args, { env });
        assert.match(repeated.stdout, /ready_for_registration/);
        assert.ok(repeated.stdout.includes("Expected node ID: " + first.node.id));
        const wrapperArgs = [path.join(scripts, "setup-work.mjs"), "--state-dir", state];
        // The installer's initial HTTPS probe can precede publication. The wrapper rechecks the same node.
        pendingRouteProbes = 1;
        const wrapper = await exec(process.execPath, [...wrapperArgs, "--workspace", workspace, "--port", String(port)], { env });
        assert.equal(pendingRouteProbes, 0);
        assert.ok(wrapper.stdout.includes("Server URL: " + endpoint));
        assert.ok(wrapper.stdout.includes("Expected node ID: " + first.node.id));
        // With no explicit workspace, a rerun must inspect the saved workspace, not today's home default.
        const alternateHome = path.join(temporary, profile + "-resume-home");
        await mkdir(alternateHome);
        await symlink(state, path.join(alternateHome, "KORA-Workspace"), "dir");
        const reused = await exec(process.execPath, wrapperArgs, { env: { ...env, HOME: alternateHome } });
        assert.ok(reused.stdout.includes("Expected node ID: " + first.node.id));
        for (const [option, requested] of [
          ["--port", "1"], ["--port", String(port === 65535 ? port - 1 : port + 1)],
          ["--workspace", path.join(temporary, "missing")], ["--workspace", temporary],
        ]) {
          await assert.rejects(exec(process.execPath, [...wrapperArgs, option, requested], { env }), error => {
            assert.equal(error.code, 1);
            assert.ok(error.stderr.includes(option));
            assert.ok(!error.stdout.includes("Expected node ID:"));
            return true;
          });
        }
        // A disconnected workspace must not yield a ready result from the still-running node.
        await rename(workspace, workspace + ".offline");
        try {
          await assert.rejects(exec(process.execPath, wrapperArgs, { env }), error => {
            assert.equal(error.code, 1);
            assert.match(error.stderr, /--workspace must be an existing directory/);
            assert.ok(!error.stdout.includes("Expected node ID:"));
            return true;
          });
        } finally { await rename(workspace + ".offline", workspace); }
        // Simulate a failed installer with the old healthy node still at the same URL.
        const installerPath = path.join(scripts, "setup-mac.mjs");
        const installerSource = await readFile(installerPath);
        try {
          await writeFile(installerPath, 'console.error("Device installer failed"); process.exitCode = 1;');
          await assert.rejects(exec(process.execPath, wrapperArgs, { env }), error => {
            assert.equal(error.code, 1);
            assert.match(error.stderr, /Device installer failed/);
            assert.ok(!error.stdout.includes("Expected node ID:"));
            return true;
          });
        } finally { await writeFile(installerPath, installerSource); }
        assert.deepEqual(await hashes(), before);
        assert.equal((await preflight()).node.id, first.node.id);
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit");
          child.kill("SIGTERM");
          await exited;
        }
        relay.closeAllConnections();
        await close(relay);
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
