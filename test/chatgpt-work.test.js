import assert from "node:assert/strict";
import test from "node:test";
import { awaitWorkRoute, inspectWorkRoute, waitForLocalListener, workEndpoint } from "../scripts/chatgpt-work.mjs";

const origin = "https://reach.example.com";
const endpoint = origin + "/mcp";
test("accept only dedicated HTTPS origins or the Reach MCP path", () => {
  for (const value of [origin, origin + "/", endpoint, endpoint + "/"]) assert.equal(workEndpoint(value), endpoint);
  for (const value of ["http://reach.example.com", "https://localhost", "https://127.0.0.1", endpoint + "?token=x",
    origin + "/other", endpoint + "#secret"]) {
    assert.throws(() => workEndpoint(value), /HTTPS hostname/);
  }
});

test("reject Work endpoints with a username, password, or both", () => {
  for (const [username, password] of [["test-user", ""], ["", "placeholder"], ["test-user", "placeholder"]]) {
    const url = new URL(endpoint);
    url.username = username;
    url.password = password;
    assert.throws(() => workEndpoint(url.href), /HTTPS hostname/);
  }
});

test("the web probe recovers from a brief DNS or gateway outage at the same URL", async () => {
  const attempts = [];
  const delays = [];
  const result = await inspectWorkRoute(endpoint, async url => {
    attempts.push(url);
    if (attempts.length === 1) throw Error("DNS unavailable");
    if (attempts.length === 2) return { status: 503 };
    if (attempts.length === 3) return { status: 200, data: { resource: endpoint, authorization_servers: [origin + "/"] } };
    return { status: 403 }; // The next stage is a permanent failure; do not repeat it.
  }, 200, async ms => { delays.push(ms); });
  // pregate-literal: timeout=1500 asserts the HTTP retry schedule [500, 1500] from scripts/chatgpt-work.mjs, not CDP connection.
  assert.deepEqual(delays, [500, 1500]);
  assert.equal(new Set(attempts.slice(0, 3)).size, 1);
  assert.equal(attempts.length, 4);
  assert.deepEqual(result, { status: "pending", check: "issuer_metadata" });
});

test("the web probe uses the configured host without credentials and requires all three checks", async () => {
  const replies = [
    { status: 200, data: { resource: endpoint, authorization_servers: [origin + "/"] } },
    { status: 200, data: { issuer: origin + "/", authorization_endpoint: origin + "/authorize",
      registration_endpoint: origin + "/register", token_endpoint: origin + "/token", code_challenge_methods_supported: ["S256"] } },
    { status: 401, data: { error: { code: -32001 } } },
  ];
  for (const [index, failure] of [[-1, null], [0, "resource_metadata"], [1, "issuer_metadata"], [2, "mcp_authentication"]]) {
    let count = 0;
    const result = await inspectWorkRoute(endpoint, async (url, init, timeout) => {
      assert.equal(new URL(url).origin, origin);
      assert.equal(timeout, 200);
      assert.equal(init.headers?.Authorization, undefined);
      assert.equal(init.headers?.Cookie, undefined);
      const i = count++;
      return i === index ? { status: 200, data: {} } : replies[i];
    }, 200);
    assert.deepEqual(result, failure ? { status: "pending", check: failure } : { status: "ready_for_registration" });
  }
});

test("Work waits for the same device through prolonged DNS startup, then verifies its public route", async () => {
  const device = { expectedNodeId: "node-test", route: { status: "pending", retryable: true } };
  const pending = { preflight: "pass", chatgptWork: device };
  const ready = { preflight: "pass", chatgptWork: { ...device, route: { status: "ready_for_registration" } } };
  const waits = [];
  const result = await awaitWorkRoute(pending, async () => waits.length < 4 ? pending : ready, async ms => waits.push(ms));
  assert.deepEqual(waits, [2000, 4000, 8000, 15000]);
  assert.equal(result, ready);
  await assert.rejects(() => awaitWorkRoute(pending, async () => ({
    ...ready, chatgptWork: { ...ready.chatgptWork, expectedNodeId: "different-device" },
  }), async () => {}), /identity changed/);
  const denied = { ...pending, chatgptWork: { ...device, route: { status: "pending", check: "mcp_authentication" } } };
  assert.equal(await awaitWorkRoute(denied, () => assert.fail("Permanent denial must not retry")), denied);
});
test("fresh service startup waits for a private configured listener and stops at the first live result", async () => {
  let attempts = 0;
  const result = await waitForLocalListener(async () => ({ configuration: "pass", health: ++attempts === 3 ? "pass" : "not_checked" }), async () => {});
  assert.equal(attempts, 3);
  assert.equal(result.health, "pass");
});
