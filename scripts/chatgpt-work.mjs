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
  const failed = check => ({ status: "pending", check });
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
    if (metadata.status !== 200 || metadata.data?.resource !== endpoint ||
        !metadata.data?.authorization_servers?.includes(origin + "/")) return failed(stage);
    stage = "issuer_metadata";
    const issuer = await probe(origin + "/.well-known/oauth-authorization-server");
    const doc = issuer.data;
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
    if (anonymous.status !== 401 || anonymous.data?.error?.code !== -32001) return failed(stage);
    return { status: "ready_for_registration" };
  } catch { return failed(stage); }
}
