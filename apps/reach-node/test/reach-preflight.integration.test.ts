import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { startHttpServer } from "../src/http-server.js";
import { createServices } from "../src/mcp-server.js";
import { ReachStateWriterReservationError } from "../src/reach-durability.js";
import { manageWorkspacePolicy } from "../src/workspace-policy-management.js";
import { policyHistoryDirectory, policyRevision, readManagedPolicyHead, readPolicyRecord } from "../src/workspace-policy-storage.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(dispose => dispose()));
});

async function fixture(
  mode: "full" | "restricted", allowExecution: boolean,
  options: { managedConnected?: boolean; existingChromeConnected?: boolean } = {},
) {
  // A fresh disposable state may hash to a port used by an unrelated host service.
  // Retry only fixture allocation before a server exists; production state never moves.
  for (let attempt = 0; attempt < 3; attempt++) {
    const root = await mkdtemp(path.join(os.tmpdir(), "reach-preflight-"));
    const owned: { server?: Awaited<ReturnType<typeof startHttpServer>>; client?: Client } = {};
    let disposed = false;
    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      try { await owned.client?.close(); }
      finally {
        try { await owned.server?.close(); }
        finally { await rm(root, { recursive: true, force: true }); }
      }
    };
    cleanup.push(dispose);
    try {
      const workspace = path.join(root, "workspace");
      await mkdir(workspace);
      const policyFile = path.join(root, "policy.json");
      await writeFile(policyFile, JSON.stringify(mode === "full"
        ? { version: 2, mode }
        : { version: 2, mode, roots: [workspace], allowExecution }), { mode: 0o600 });
      const config = loadConfig({ KRAKO_REACH_PROFILE: "desktop",
        MCP_HOST: "127.0.0.1",
        MCP_AUTH_TOKEN: "preflight-fixture-only",
        MCP_DEFAULT_CWD: workspace,
        KRAKO_REACH_POLICY_FILE: policyFile,
        KRAKO_REACH_STATE_DIR: path.join(root, "reach-state"),
        MCP_OAUTH_STATE_FILE: path.join(root, "oauth.json"),
      }, root);
      config.port = 0;
      const services = createServices(config);
      const browserStart = vi.spyOn(services.browser!, "start");
      const browserStatus = vi.spyOn(services.browser!, "status");
      if (options.managedConnected !== undefined) {
        browserStatus.mockResolvedValue({
          running: true, connected: options.managedConnected, managed: true, tabs: 0,
        });
      }
      if (options.existingChromeConnected !== undefined) {
        // Only the status method is used by the preflight. No browser attach is made.
        services.existingChrome = {
          status: vi.fn().mockResolvedValue({
            running: options.existingChromeConnected, connected: options.existingChromeConnected,
            managed: false, tabs: 0,
          }),
          close: vi.fn().mockResolvedValue(undefined),
        } as unknown as typeof services.existingChrome;
      }
      const computerStatus = vi.spyOn(services.computer!, "status");
      const server = await startHttpServer(config, services);
      owned.server = server;
      const address = server.httpServer.address();
      if (!address || typeof address === "string") throw new Error("Missing test listener");
      const endpoint = new URL("http://127.0.0.1:" + address.port + config.endpoint);
      const client = new Client({ name: "reach-preflight-test", version: "1" });
      owned.client = client;
      const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { authorization: "Bearer preflight-fixture-only" } },
      });
      await client.connect(transport);
      const call = async (args: Record<string, unknown> = {}) => {
        const result = await client.callTool({ name: "reach_preflight", arguments: args });
        expect(result.isError).not.toBe(true);
        return result.structuredContent as Record<string, unknown>;
      };
      return { root, workspace, config, call, client, endpoint, browserStart, browserStatus, computerStatus };
    } catch (error) {
      await dispose();
      if (attempt < 2 && !owned.server && error instanceof ReachStateWriterReservationError &&
          (error.ownerKind === "unidentified" || error.ownerKind === "foreign_listener")) continue;
      throw error;
    }
  }
  throw new Error("Disposable preflight fixture allocation exhausted");
}

describe("Reach-first read-only capability preflight", () => {
  it("exposes installed service diagnostics only by explicit read-only opt-in; never approves upgrades", async () => {
    const f = await fixture("restricted", false);
    const defaultResult = await f.call();
    expect(defaultResult.installedServices).toMatchObject({ state: "not_probed", upgradeReady: false });
    const result = await f.call({ includeInstalledServices: true });
    const installed = result.installedServices as Record<string, unknown>;
    expect(installed.upgradeReady).toBe(false);
    expect(["blocked", "not_verified", "unsupported"]).toContain(installed.state);
    expect(JSON.stringify(result)).not.toContain(f.root);
    expect(JSON.stringify(result)).not.toContain("preflight-fixture-only");
    expect(f.browserStart).not.toHaveBeenCalled();
  });

  it("keeps stable Mac identity out of unauthenticated health while MCP preflight retains it", async () => {
    const f = await fixture("restricted", false);
    const privatePreflight = await f.call();
    const node = privatePreflight.node as { id: string; name: string };
    expect(node.id).toEqual(expect.any(String));
    expect(node.id.length).toBeGreaterThan(0);
    const publicResponse = await fetch(new URL("/health", f.endpoint));
    expect(publicResponse.status).toBe(200);
    const publicHealth = await publicResponse.json() as Record<string, unknown>;
    expect(publicHealth).toMatchObject({ status: "ok", runtimeBuild: { verified: false } });
    expect(publicHealth).not.toHaveProperty("nodeId");
    expect(publicHealth).not.toHaveProperty("nodeName");
    expect(JSON.stringify(publicHealth)).not.toContain(node.id);
    expect(JSON.stringify(publicHealth)).not.toContain(f.config.reachNodeName);
  });
  it("reports restricted effective policy but neither launches apps nor leaks access roots", async () => {
    const f = await fixture("restricted", false);
    const result = await f.call();
    expect(result).toMatchObject({
      contractVersion: "reach-preflight/1",
      node: { stableIdentityVerified: true },
      atomicSnapshot: false,
      authentication: { mode: "static_bearer", requestAdmitted: true,
        method: "static_bearer", principalKind: "shared_bearer", humanUserVerified: false, principalVerified: false, scopesVerified: false, oauthReadiness: "not_enabled" },
      runtime: { nodePackageVersion: "0.2.0", httpContractVersion: "0.5.0",
        buildIdentity: { status: "unavailable", verified: false },
        runtimeParity: "not_verified" },
      effectiveAccess: {
        mode: "restricted", fileAccess: "restricted_to_approved_roots",
        shellExecution: "disabled_by_reach_policy", elevatedExecutionRisk: false,
      },
      browser: { managedChrome: "not_connected", existingChrome: "not_configured",
        sessionIdentityVerified: false, requiresTargetCheck: true },
      macOS: { permissions: "not_probed", unlockedGuiSessionVerified: false },
      runtimeParity: "not_verified",
      capabilities: {
        filesystem: { state: "unknown", reason: "approved_roots_target_check_required" },
        shell: { state: "blocked", reason: "execution_disabled_by_policy" },
        managedBrowser: { state: "unknown", reason: "browser_not_connected" },
        existingChrome: { state: "not_configured", reason: "browser_not_configured" },
        guiCapture: { state: "not_probed", reason: "os_permission_not_checked" },
        guiInput: { state: "not_probed", reason: "os_permission_not_checked" },
      },
    });
    expect(typeof (result.node as { id: unknown }).id).toBe("string");
    expect(String((result.node as { id: unknown }).id)).toMatch(/^node_[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(String(result.observedAt)))).toBe(false);
    expect(Number.isNaN(Date.parse(String(result.observationFinishedAt)))).toBe(false);
    expect(Date.parse(String(result.observationFinishedAt))).toBeGreaterThanOrEqual(Date.parse(String(result.observedAt)));
    expect(f.browserStart).not.toHaveBeenCalled();
    expect(f.computerStatus).not.toHaveBeenCalled();
    const health = await (await fetch(new URL("/health", f.endpoint))).json();
    expect(health).toMatchObject({ version: "0.5.0", nodePackageVersion: "0.2.0" });
    expect(JSON.stringify(result)).not.toContain(f.root);
    expect(JSON.stringify(result)).not.toContain("preflight-fixture-only");
  });

  it("preserves full access semantics and probes macOS grants only when explicitly requested", async () => {
    const f = await fixture("full", true);
    f.computerStatus.mockResolvedValue({
      platform: "darwin", screenRecording: "granted", accessibility: "denied",
      privateToken: "secret-must-never-be-reflected",
    } as unknown as Awaited<ReturnType<typeof f.computerStatus>>);
    const result = await f.call({ includeOsPermissions: true });
    expect(result).toMatchObject({
      effectiveAccess: { mode: "full", fileAccess: "unrestricted_by_reach_policy",
        shellExecution: "allowed_by_reach_policy" },
      macOS: { permissions: { accessibility: "denied", screenRecording: "granted" },
        unlockedGuiSessionVerified: false },
      capabilities: {
        filesystem: { state: "unknown", reason: "target_path_not_checked" },
        shell: { state: "unknown", reason: "execution_permitted_but_unsandboxed" },
        guiCapture: { state: "unknown", reason: "unlocked_gui_session_not_verified" },
        guiInput: { state: "blocked", reason: "os_permission_denied" },
      },
    });
    expect(f.computerStatus).toHaveBeenCalledTimes(1);
    expect(f.browserStart).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("secret-must-never-be-reflected");
    // A TCC preflight must not be mistaken for an unlocked or actionable desktop.
  });
});

it("does not report success for malformed native permission probes", async () => {
  const f = await fixture("restricted", false);
  f.computerStatus.mockResolvedValue({
    platform: "darwin", accessibility: "maybe", screenRecording: "granted",
  } as unknown as Awaited<ReturnType<typeof f.computerStatus>>);
  const result = await f.call({ includeOsPermissions: true });
  expect(result.macOS).toMatchObject({ permissions: "probe_failed", unlockedGuiSessionVerified: false });
});


it("keeps existing Chrome connected but target identity unverified without attaching or starting it", async () => {
  const f = await fixture("restricted", true, { managedConnected: true, existingChromeConnected: true });
  const result = await f.call();
  expect(result.capabilities).toMatchObject({
    managedBrowser: { state: "unknown", reason: "browser_session_identity_not_verified" },
    existingChrome: { state: "unknown", reason: "browser_session_identity_not_verified" },
  });
  expect(f.browserStart).not.toHaveBeenCalled();
  expect(result.browser).toMatchObject({
    managedChrome: "connected", existingChrome: "connected", sessionIdentityVerified: false,
  });
});

it("does not turn malformed OS probe into a GUI grant", async () => {
  const f = await fixture("full", true);
  f.computerStatus.mockResolvedValue({ platform: "darwin", accessibility: "maybe",
    screenRecording: "granted" } as unknown as Awaited<ReturnType<typeof f.computerStatus>>);
  const result = await f.call({ includeOsPermissions: true });
  expect(result.capabilities).toMatchObject({
    guiCapture: { state: "unknown", reason: "os_permission_probe_failed" },
    guiInput: { state: "unknown", reason: "os_permission_probe_failed" },
  });
});

// Verify the authentication middleware rejects the request before even a
// read-only capability probe. A healthy /health endpoint is not authorization.
it("returns HTTP 401 before preflight probes on an unauthenticated MCP call", async () => {
  const f = await fixture("restricted", false);
  f.browserStatus.mockClear();
  f.computerStatus.mockClear();
  const response = await fetch(f.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/call",
      params: { name: "reach_preflight", arguments: { includeOsPermissions: true } } }),
  });
  expect(response.status).toBe(401);
  expect(f.browserStatus).not.toHaveBeenCalled();
  expect(f.computerStatus).not.toHaveBeenCalled();
});

it("reopens the same persisted node identity without creating an ephemeral ID", async () => {
  const f = await fixture("restricted", false);
  const first = await f.call();
  const persisted = JSON.parse(await readFile(path.join(f.config.reachStateDirectory, "node.json"), "utf8"));
  expect(persisted.id).toBe((first.node as { id: string }).id);
  const { ReachNodeRegistry } = await import("../src/reach-node-registry.js");
  const restarted = await ReachNodeRegistry.open(f.config);
  expect(restarted.identity().id).toBe(persisted.id);
  expect(restarted.identity().id).toBe((first.node as { id: string }).id);
});

it("keeps failed browser status as unknown rather than inaccessible or ready", async () => {
  const f = await fixture("restricted", false);
  f.browserStatus.mockRejectedValue(new Error("synthetic status failure with local path details"));
  const result = await f.call();
  // The fixture's server shutdown also queries adapter status. Restore it so
  // this test isolates the preflight error path without breaking teardown.
  f.browserStatus.mockRestore();
  expect(result.browser).toMatchObject({ managedChrome: "status_unknown", requiresTargetCheck: true });
  expect(result.capabilities).toMatchObject({
    managedBrowser: { state: "unknown", reason: "browser_status_probe_failed" },
  });
  expect(JSON.stringify(result)).not.toContain("local path details");
  expect(f.browserStart).not.toHaveBeenCalled();
});


it("bounds stuck Chrome and optional macOS permission probes without false readiness", async () => {
  const f = await fixture("restricted", false);
  f.browserStatus.mockImplementation(() => new Promise(() => {}));
  f.computerStatus.mockImplementation(() => new Promise(() => {}));
  const started = Date.now();
  const result = await f.call({ includeOsPermissions: true });
  // Restore mocks before the server shutdown attempts a browser status read.
  f.browserStatus.mockRestore();
  f.computerStatus.mockRestore();
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(result.browser).toMatchObject({ managedChrome: "status_unknown", sessionIdentityVerified: false });
  expect(result.macOS).toMatchObject({ permissions: "probe_failed", unlockedGuiSessionVerified: false });
  expect(result.capabilities).toMatchObject({
    managedBrowser: { state: "unknown", reason: "browser_status_probe_failed" },
    guiCapture: { state: "unknown", reason: "os_permission_probe_failed" },
    guiInput: { state: "unknown", reason: "os_permission_probe_failed" },
  });
  expect(f.browserStart).not.toHaveBeenCalled();
});

describe("operation-specific access and shell admission", () => {
  it("separates target read, listing and destination eligibility without returning paths or contents", async () => {
    const f = await fixture("restricted", false);
    const data = path.join(f.workspace, "input.txt");
    await writeFile(data, "private-fixture-content");
    const check = async (taskAccess: Record<string, unknown>) => (await f.call({ taskAccess })).taskAccess;
    const read = await check({ operation: "read_file", path: data });
    expect(read).toMatchObject({ policy: "admitted", state: "observed", observation: "one_byte_read" });
    expect(JSON.stringify(read)).not.toContain(data);
    expect(JSON.stringify(read)).not.toContain("private-fixture-content");
    expect(await check({ operation: "list_directory", path: "." })).toMatchObject({ state: "observed", reason: "directory_sample_read" });
    expect(await check({ operation: "read_file", path: "." })).toMatchObject({ state: "blocked", reason: "not_regular_file" });
    expect(await check({ operation: "read_file", path: "missing" })).toMatchObject({ state: "blocked", reason: "path_not_found" });
    expect(await check({ operation: "read_file", path: path.join(f.root, "not-admitted") })).toMatchObject({ policy: "denied", reason: "WORKSPACE_DENIED", scopeReason: "outside_workspace" });
    expect(await check({ operation: "create_file", path: "input.txt" })).toMatchObject({ reason: "destination_exists" });
    expect(await check({ operation: "create_file", path: "next", requiredBytes: 1 })).toMatchObject({
      state: "eligible", reason: "creation_not_attempted", operationVerified: false, availableBytes: expect.any(String),
    });
    expect(await check({ operation: "create_file", path: "next", requiredBytes: Number.MAX_SAFE_INTEGER })).toMatchObject({ reason: "insufficient_space" });
    expect(await check({ operation: "create_file", expectedVolumeRoot: "absent-volume", path: "absent-volume/next" })).toMatchObject({
      state: "unknown", reason: "expected_volume_or_parent_missing",
    });
    const batch = await f.call({ taskAccess: [
      { operation: "read_file", path: path.join(f.root, "not-admitted") },
      { operation: "read_file", path: data },
    ] });
    expect(batch.taskAccess).toMatchObject([
      { policy: "denied", reason: "WORKSPACE_DENIED" },
      { policy: "admitted", state: "observed", observation: "one_byte_read" },
    ]);
    expect(await readdir(f.workspace)).toEqual(["input.txt"]);
  });

  it("writes and removes a disposable marker only after explicit opt-in to an admitted directory", async () => {
    const f = await fixture("restricted", false);
    const call = (directory: string) => f.client.callTool({ name: "reach_probe_workspace_write", arguments: { directory } });
    const original = path.join(f.workspace, "keep.txt");
    await writeFile(original, "keep");
    const success = await call(".");
    expect(success.structuredContent).toMatchObject({ verified: true, cleanup: "completed" });
    expect(await readFile(original, "utf8")).toBe("keep");
    expect(await readdir(f.workspace)).toEqual(["keep.txt"]);
    const denied = await call(f.root);
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({ errorDetails: { code: "WORKSPACE_DENIED" } });
  });

  const tools = [
    ["exec_command", { cmd: "printf verified" }],
    ["run_script", { runtime: "sh", script: "printf verified" }],
    ["kora_local_task", { task: "Run tests in this repo" }],
    ["reach_job_start", { command: "printf verified" }],
    ["write_stdin", { sessionId: "00000000-0000-4000-8000-000000000111", chars: "test" }],
  ] as const;

  it("hides disabled host execution while denying and auditing calls from clients with cached inventories", async () => {
    const f = await fixture("restricted", false);
    const names = (await f.client.listTools()).tools.map(tool => tool.name);
    for (const [name, args] of tools) {
      expect(names).not.toContain(name);
      const denied = await f.client.callTool({ name, arguments: args });
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toMatchObject({ errorDetails: { code: "WORKSPACE_DENIED" } });
    }
    expect(names).toEqual(expect.arrayContaining(["read_file", "reach_job_status", "reach_job_stop"]));
    const audit = await readFile(path.join(f.config.reachStateDirectory, "audit.jsonl"), "utf8");
    expect(audit).toMatch(/"action":"exec_command".*"outcome":"denied"/);
    expect(audit).not.toContain("printf verified");
  });

  it.each(["restricted", "full"] as const)("preserves %s host execution and refuses workspace-only work before dispatch", async mode => {
    const f = await fixture(mode, true);
    const names = (await f.client.listTools()).tools.map(tool => tool.name);
    const preflight = await f.call({ taskAccess: { operation: "shell_workdir", path: ".", executionScope: "workspace_only" } });
    expect(preflight.effectiveAccess).toMatchObject({ hostExecutionAuthority: "operator_enabled_host_account", shellSandboxed: false });
    expect(preflight.taskAccess).toMatchObject({ policy: "denied", reason: "WORKSPACE_ISOLATION_UNAVAILABLE" });
    for (const [name, args] of tools) {
      expect(names).toContain(name);
      const denied = await f.client.callTool({ name, arguments: { ...args, executionScope: "workspace_only" } });
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toMatchObject({ errorDetails: { code: "WORKSPACE_ISOLATION_UNAVAILABLE" } });
    }
    const host = await f.client.callTool({ name: "exec_command", arguments: { cmd: "printf verified", yieldTimeMs: 1000 } });
    expect(host.structuredContent).toMatchObject({ exitCode: 0, stdout: "verified" });
  });

  it("withdraws new file/host admissions when the loaded policy changes and never self-grants on restoration", async () => {
    const f = await fixture("restricted", true);
    const started = await f.client.callTool({
      name: "exec_command", arguments: { executionScope: "host_account", cmd: "printf session-private-fixture; exec sleep 10", yieldTimeMs: 1 },
    });
    const session = started.structuredContent as { sessionId: string; running: boolean };
    expect(session.running).toBe(true);
    const configPath = f.config.reachPolicyFile!;
    const original = await readFile(configPath);
    await writeFile(configPath, JSON.stringify({ version: 2, mode: "restricted", roots: [f.workspace], allowExecution: false }));
    const report = await f.call({ taskAccess: { operation: "list_directory", path: "." } });
    expect(report.effectiveAccess).toMatchObject({ policyCurrent: false, fileAccess: "blocked_pending_policy_reload",
      shellExecution: "blocked_pending_policy_reload", recoveryAction: "reload_unmanaged_policy", reloadRequired: true });
    expect(report.taskAccess).toMatchObject({ policy: "denied", reason: "POLICY_CHANGED" });
    expect((await f.client.listTools()).tools.map(tool => tool.name)).not.toContain("exec_command");
    const denied = await f.client.callTool({ name: "exec_command", arguments: { cmd: "printf never-dispatched" } });
    expect(denied.structuredContent).toMatchObject({ errorDetails: { code: "POLICY_CHANGED" } });
    const listed = await f.client.callTool({ name: "list_processes", arguments: {} });
    expect(JSON.stringify(listed)).not.toContain("session-private-fixture");
    const observed = await f.client.callTool({ name: "read_process", arguments: { sessionId: session.sessionId } });
    expect(observed.structuredContent).toMatchObject({ sessionId: session.sessionId, contentAccess: "withheld" });
    expect(JSON.stringify(observed)).not.toContain("session-private-fixture");
    const stopped = await f.client.callTool({ name: "terminate_process", arguments: { sessionId: session.sessionId, signal: "SIGTERM", graceMs: 100 } });
    expect(stopped.structuredContent).toMatchObject({ sessionId: session.sessionId, contentAccess: "withheld" });
    expect(JSON.stringify(stopped)).not.toContain("session-private-fixture");
    await writeFile(configPath, original);
    expect((await f.call()).effectiveAccess).toMatchObject({ policyCurrent: false });
  });
});

describe("explicit workspace policy diagnostics", () => {
  it.each([
    { fault: "pending", recoveryAction: "recover_pending_transition", blocked: "blocked_pending_policy_recovery", reason: "policy_transition_incomplete" },
    { fault: "corrupt", recoveryAction: "repair_managed_state", blocked: "blocked_by_policy_integrity", reason: "policy_integrity_unverified" },
  ])("reports the precise managed $fault state over HTTP without advising reload or exposing paths", async scenario => {
    const f = await fixture("restricted", true), project = path.join(f.root, "new-project"), file = f.config.reachPolicyFile!;
    await mkdir(project);
    await manageWorkspacePolicy({ action: "grant", policyFile: file, approvePath: project,
      expectedRevision: policyRevision(await readFile(file, "utf8")) });
    const head = readManagedPolicyHead(file)!;
    const record = readPolicyRecord(file, head.currentRevision, head.currentRecordDigest);
    const recordFile = path.join(policyHistoryDirectory(file), head.currentRevision + ".json");
    const originalRecord = await readFile(recordFile, "utf8");
    if (scenario.fault === "pending") {
      await writeFile(path.join(policyHistoryDirectory(file), "managed.json"), JSON.stringify({
        version: 1, currentRevision: record.previousRevision, currentRecordDigest: record.previousRecordDigest,
        pendingRevision: record.revision, pendingRecordDigest: head.currentRecordDigest,
      }));
    } else {
      await writeFile(recordFile, JSON.stringify({ ...record, actorUid: record.actorUid + 1 }));
    }
    const report = await f.call({ taskAccess: { operation: "shell_workdir", path: project } });
    expect(report.effectiveAccess).toMatchObject({ policyCurrent: false, fileAccess: scenario.blocked,
      shellExecution: scenario.blocked, recoveryAction: scenario.recoveryAction, reloadRequired: false,
      hostExecutionAuthority: "not_admitted" });
    expect(report.capabilities).toMatchObject({
      filesystem: { state: "blocked", reason: scenario.reason }, shell: { state: "blocked", reason: scenario.reason },
    });
    expect(report.taskAccess).toMatchObject({ policy: "denied", reason: "POLICY_CHANGED" });
    expect(report).not.toHaveProperty("workspacePolicy");
    expect(JSON.stringify(report)).not.toContain(f.root);
    const detail = await f.call({ includeWorkspacePolicy: true });
    expect(detail.workspacePolicy).toMatchObject({ current: false, recoveryAction: scenario.recoveryAction, reloadRequired: false });

    if (scenario.fault === "pending") {
      await manageWorkspacePolicy({ action: "recover", policyFile: file, approvePath: project,
        expectedRevision: policyRevision(await readFile(file, "utf8")) });
    } else await writeFile(recordFile, originalRecord);
    const repaired = await f.call({ taskAccess: { operation: "list_directory", path: project } });
    expect(repaired.effectiveAccess).toMatchObject({ policyCurrent: true, shellExecution: "allowed_by_reach_policy", recoveryAction: null });
    expect(repaired.taskAccess).toMatchObject({ policy: "admitted", operationVerified: true });
  }, 15_000);

  it("reports an actual audit-storage failure over HTTP and resumes after that storage is repaired", async () => {
    const f = await fixture("restricted", true), project = path.join(f.root, "new-project"), file = f.config.reachPolicyFile!;
    await mkdir(project);
    const audit = path.join(f.config.reachStateDirectory, "audit.jsonl"), backup = audit + ".fixture-backup";
    await rename(audit, backup); await mkdir(audit);
    try {
      await manageWorkspacePolicy({ action: "grant", policyFile: file, approvePath: project,
        expectedRevision: policyRevision(await readFile(file, "utf8")) });
      const report = await f.call({ taskAccess: { operation: "shell_workdir", path: project } });
      expect(report.effectiveAccess).toMatchObject({ policyCurrent: false, fileAccess: "blocked_by_audit_storage",
        shellExecution: "blocked_by_audit_storage", recoveryAction: "repair_audit_storage", reloadRequired: false,
        hostExecutionAuthority: "not_admitted" });
      expect(report.capabilities).toMatchObject({
        filesystem: { state: "blocked", reason: "audit_storage_unavailable" },
        shell: { state: "blocked", reason: "audit_storage_unavailable" },
      });
      expect(report.taskAccess).toMatchObject({ policy: "denied", reason: "AUDIT_UNAVAILABLE", layer: "audit_storage" });
      expect(report).not.toHaveProperty("workspacePolicy");
      expect(JSON.stringify(report)).not.toContain(f.root);
    } finally { await rm(audit, { recursive: true }); await rename(backup, audit); }
    const repaired = await f.call({ taskAccess: { operation: "list_directory", path: project } });
    expect(repaired.effectiveAccess).toMatchObject({ policyCurrent: true, shellExecution: "allowed_by_reach_policy", recoveryAction: null });
    expect(repaired.taskAccess).toMatchObject({ policy: "admitted", operationVerified: true });
  }, 15_000);


  it("exposes approved paths only through authenticated explicit diagnostics", async () => {
    const f = await fixture("restricted", true);
    expect(await f.call()).not.toHaveProperty("workspacePolicy");
    const optIn = await f.call({ includeWorkspacePolicy: true });
    expect(optIn.workspacePolicy).toMatchObject({
      mode: "restricted", current: true,
      roots: [expect.objectContaining({ path: f.workspace, state: "ready" })],
      execution: { allowed: true, authority: "host_account", sandboxed: false },
    });
    const result = await f.client.callTool({ name: "reach_workspace_policy", arguments: {} });
    expect(result.isError).not.toBe(true);
    const data = result.structuredContent as Record<string, unknown>;
    expect(data).toMatchObject({
      contractVersion: "reach-workspace-policy/1",
      policy: { revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
      node: { id: expect.stringMatching(/^node_/) },
      principal: { method: "static_bearer", kind: "shared_bearer", id: expect.stringMatching(/^[a-f0-9]{32}$/),
        humanUserVerified: false, ownerAdministrationGranted: false },
      ownerManagement: { remoteGrantToolAvailable: false },
    });
    expect(JSON.stringify(data)).not.toContain("preflight-fixture-only");
    const second = await f.client.callTool({ name: "reach_workspace_policy", arguments: {} });
    expect((second.structuredContent as Record<string, unknown>).principal).toEqual(data.principal);
    const response = await fetch(f.endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "reach_workspace_policy", arguments: {} } }),
    });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(f.workspace);
    const health = await (await fetch(new URL("/health", f.endpoint))).json();
    expect(JSON.stringify(health)).not.toContain(f.workspace);
    expect(health.workspacePolicyDiagnosticsVersion).toBe(1);
    expect(f.browserStart).not.toHaveBeenCalled();
    expect(f.computerStatus).not.toHaveBeenCalled();
  });

  it("distinguishes a workspace denial from a missing authorized file and continues an admitted sibling", async () => {
    const f = await fixture("restricted", true);
    const result = await f.client.callTool({ name: "reach_workspace_policy", arguments: { taskAccess: [
      { operation: "shell_workdir", path: path.join(f.root, "unapproved-project") },
      { operation: "read_file", path: path.join(f.workspace, "missing.txt") },
      { operation: "list_directory", path: f.workspace },
    ] } });
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as Record<string, unknown>).taskAccess).toMatchObject([
      { policy: "denied", reason: "WORKSPACE_DENIED", layer: "workspace_policy", scopeReason: "outside_workspace",
        retryable: false, recheckAfter: "owner_scope_or_target_changed", independentWork: "continue_separately_admitted_actions" },
      { policy: "admitted", reason: "path_not_found", layer: "filesystem" },
      { policy: "admitted", state: "observed", operationVerified: true },
    ]);
  });

  it("keeps stored and applied policy changes distinguishable without claiming an OS outage", async () => {
    const f = await fixture("restricted", false);
    await writeFile(f.config.reachPolicyFile!, JSON.stringify({ version: 2, mode: "restricted", roots: [f.workspace], allowExecution: true }));
    const result = await f.client.callTool({ name: "reach_workspace_policy", arguments: {
      taskAccess: { operation: "list_directory", path: f.workspace },
    } });
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as Record<string, unknown>).policy).toMatchObject({ current: false, reloadRequired: true });
    expect((result.structuredContent as Record<string, unknown>).taskAccess).toMatchObject({
      policy: "denied", reason: "POLICY_CHANGED", layer: "workspace_policy", retryable: false,
    });
  });
});
