import path from "node:path";
import { stat } from "node:fs/promises";

// Only a verified local installation waiting on its HTTPS route may proceed to route setup.
export const WORK_ROUTE_PENDING_EXIT = 2;

export async function validateWorkOptions(saved, workspace, port) {
  if (port !== undefined) {
    if (!/^\d+$/.test(String(port)) || Number(port) < 1025 || Number(port) > 65535) {
      throw Error("--port must be an integer between 1025 and 65535.");
    }
    if (saved && saved.port !== Number(port)) {
      throw Error("The requested --port differs from this installation's saved port. Rerun with the saved port or omit --port.");
    }
  }
  if (workspace !== undefined && saved && saved.workspace !== path.resolve(workspace)) {
    throw Error("The requested --workspace differs from this installation's saved workspace. Rerun with the saved workspace or omit --workspace.");
  }
  const selectedWorkspace = workspace ?? saved?.workspace;
  if (selectedWorkspace !== undefined) {
    const entry = await stat(selectedWorkspace).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!entry?.isDirectory()) throw Error("The selected --workspace must be an existing directory.");
  }
}

// The Work client connects to a remote, OAuth-protected MCP server.
export function workEndpoint(value) {
  let url;
  try { url = new URL(value); } catch {}
  if (!url || url.protocol !== "https:" || !url.hostname.includes(".") ||
      url.hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) ||
      /(^|\.)(localhost|local)\.?$/i.test(url.hostname) || url.username || url.password ||
      url.search || url.hash || !["/", "/mcp", "/mcp/"].includes(url.pathname)) {
    throw Error("Use a dedicated HTTPS hostname for your approved tunnel, such as https://reach.example.com/mcp.");
  }
  return url.origin + "/mcp";
}

export function workHandoff(endpoint) {
  return {
    client: "ChatGPT Work on the web",
    serverUrl: workEndpoint(endpoint),
    authentication: "OAuth",
    pluginsUrl: "https://chatgpt.com/plugins",
    registration: "Reuse the existing custom MCP for this URL. For a new connection, select + > Add custom MCP server, review, create and install it.",
    verification: "In a new Work chat, select the connection and call reach_preflight. Compare node.id with expectedNodeId.",
    webVerified: false,
  };
}

// No host credential is sent on any request to the tunnel.
export async function inspectWorkRoute(endpoint, requestJson, timeoutMs, pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const origin = new URL(workEndpoint(endpoint)).origin;
  const failed = (check, retryable = false) => ({ status: "pending", check, ...(retryable ? { retryable } : {}) });
  // All three probes are read-only. Short DNS or gateway interruptions can clear during startup.
  async function probe(url, init = {}) {
    const delays = [500, 1500];
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await requestJson(url, init, timeoutMs);
        if (![408, 502, 503, 504].includes(result.status) || attempt === delays.length) return result;
      } catch (error) {
        if (attempt === delays.length) throw error;
      }
      await pause(delays[attempt]);
    }
  }
  let stage = "resource_metadata";
  try {
    const metadata = await probe(origin + "/.well-known/oauth-protected-resource/mcp");
    if ([408, 429, 502, 503, 504].includes(metadata.status)) return failed(stage, true);
    if (metadata.status !== 200 || metadata.data?.resource !== endpoint ||
        !metadata.data?.authorization_servers?.includes(origin + "/")) return failed(stage);
    stage = "issuer_metadata";
    const issuer = await probe(origin + "/.well-known/oauth-authorization-server");
    const doc = issuer.data;
    if ([408, 429, 502, 503, 504].includes(issuer.status)) return failed(stage, true);
    if (issuer.status !== 200 || doc?.issuer !== origin + "/" ||
        doc.authorization_endpoint !== origin + "/authorize" || doc.token_endpoint !== origin + "/token" ||
        doc.registration_endpoint !== origin + "/register" ||
        !doc.code_challenge_methods_supported?.includes("S256")) return failed(stage);
    stage = "mcp_authentication";
    const anonymous = await probe(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    if ([408, 429, 502, 503, 504].includes(anonymous.status)) return failed(stage, true);
    if (anonymous.status !== 401 || anonymous.data?.error?.code !== -32001) return failed(stage);
    return { status: "ready_for_registration" };
  } catch (error) {
    const code = error?.cause?.code ?? error?.code ?? error?.name;
    return failed(stage, ["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "TimeoutError"].includes(code));
  }
}

export function oauthLauncherEnvironment(chatgptUrl, stateDirectory) {
  if (!chatgptUrl) return [];
  const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
  return [
    "export MCP_OAUTH_ENABLED=true",
    "export MCP_PUBLIC_URL=" + quote(new URL(chatgptUrl).origin),
    "export MCP_OAUTH_ISSUER=" + quote(new URL(chatgptUrl).origin),
    "export MCP_OAUTH_RESOURCE=" + quote(chatgptUrl),
    "export MCP_OAUTH_APPROVAL_KEY=\"$(cat " + quote(path.join(stateDirectory, "approval-key")) + ")\"",
  ];
}

export async function waitForLocalListener(inspect, pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  let result = await inspect();
  for (const delay of [250, 500, 1000, 2000, 3000]) {
    if (result.health !== "not_checked" || result.configuration !== "pass") break;
    await pause(delay);
    result = await inspect();
  }
  return result;
}

export async function awaitWorkRoute(report, inspect, pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const node = report.chatgptWork?.expectedNodeId;
  for (const delay of [2000, 4000, 8000, 15000, 30000, 60000]) {
    if (!node || report.chatgptWork?.expectedNodeId !== node || report.preflight !== "pass" ||
        report.chatgptWork?.route?.retryable !== true) break;
    await pause(delay);
    report = await inspect();
  }
  if (node && report.chatgptWork?.expectedNodeId && report.chatgptWork.expectedNodeId !== node) {
    throw Error("The device identity changed during recovery. Check the selected endpoint.");
  }
  return report;
}
