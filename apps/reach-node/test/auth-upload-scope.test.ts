import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "express";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createBearerAuth, type VerifiedRequestAuth } from "../src/auth.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { ReachOAuthProvider } from "../src/oauth.js";

let dir: string;
let config: AppConfig;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "reach-upload-auth-"));
  const bearer = randomBytes(32).toString("base64url");
  const approvalKey = randomBytes(32).toString("base64url");
  config = loadConfig({
    MCP_AUTH_TOKEN: bearer,
    MCP_OAUTH_ENABLED: "true",
    MCP_OAUTH_APPROVAL_KEY: approvalKey,
    MCP_PUBLIC_URL: "http://127.0.0.1:34567",
    MCP_OAUTH_STATE_FILE: path.join(dir, "oauth.json"),
  }, dir);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function admit(token?: string, verifier?: OAuthTokenVerifier, cfg = config) {
  const next = vi.fn();
  const locals: { reachAuth?: VerifiedRequestAuth } = {};
  const response = { locals, status: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), json: vi.fn() };
  await createBearerAuth(cfg, verifier)(
    { header: () => token && "Bearer " + token } as unknown as Request,
    response as unknown as Response, next,
  );
  if (!locals.reachAuth) {
    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(401);
  }
  return locals.reachAuth;
}

it("assigns private ownership only after static bearer verification", async () => {
  const auth = await admit(config.authToken);
  expect(auth?.uploadCheckpointScope).toMatch(/^[0-9a-f]{64}$/);
  expect((await admit(config.authToken))?.uploadCheckpointScope).toBe(auth!.uploadCheckpointScope);
  expect(JSON.stringify(auth)).toBe('{"method":"static_bearer"}');
  expect({ ...auth }).toEqual({ method: "static_bearer" });
  expect((await admit("fixture-second", undefined, { ...config, authToken: "fixture-second" }))?.uploadCheckpointScope)
    .not.toBe(auth!.uploadCheckpointScope);
  expect(await admit("fixture-wrong")).toBeUndefined();
  const upstream = loadConfig({ MCP_ALLOW_NO_AUTH: "true" }, dir);
  expect(await admit(undefined, undefined, upstream)).toEqual({ method: "upstream_or_disabled" });
  expect((await admit(undefined, undefined, upstream))?.uploadCheckpointScope).toBeUndefined();
});

it("preserves one verified grant across refresh and reload, isolating other grants and clients", async () => {
  const provider = new ReachOAuthProvider(config);
  const metadata = { redirect_uris: ["http://localhost/callback"], token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
  const first = await provider.clientsStore.registerClient(metadata);
  const second = await provider.clientsStore.registerClient(metadata);
  const issue = (id: string) => provider.clientsStore.issueTokenPair(id, ["mcp:tools"], config.oauthResourceUrl!);
  const grant = await issue(first.client_id);
  const concurrent = await issue(first.client_id);
  const other = await issue(second.client_id);
  const auth = await admit(grant.access_token, provider);
  const scope = auth?.uploadCheckpointScope;
  expect(scope).toMatch(/^[0-9a-f]{64}$/);
  const serialized = JSON.stringify(auth);
  for (const privateValue of [scope!, first.client_id, grant.access_token, "uploadCheckpointScope"]) {
    expect(serialized).not.toContain(privateValue);
  }
  expect((await admit(concurrent.access_token, provider))?.uploadCheckpointScope).not.toBe(scope);
  expect((await admit(other.access_token, provider))?.uploadCheckpointScope).not.toBe(scope);
  expect((await admit(config.authToken, provider))?.uploadCheckpointScope).not.toBe(scope);
  const refreshed = await provider.exchangeRefreshToken(first, grant.refresh_token!, undefined, new URL(config.oauthResourceUrl!));
  const restarted = new ReachOAuthProvider(config);
  expect((await admit(refreshed.access_token, restarted))?.uploadCheckpointScope).toBe(scope);
  await restarted.revokeToken(first, { token: refreshed.access_token });
  expect(await admit(refreshed.access_token, restarted)).toBeUndefined();
  expect(await admit(grant.access_token, restarted)).toBeUndefined();
  expect((await admit(concurrent.access_token, restarted))?.uploadCheckpointScope).toBeDefined();
});

it("keeps legacy grants usable without attributing an unverified checkpoint owner", async () => {
  const provider = new ReachOAuthProvider(config);
  const client = await provider.clientsStore.registerClient({ redirect_uris: ["http://localhost/callback"] });
  const pair = await provider.clientsStore.issueTokenPair(client.client_id, ["mcp:tools"], config.oauthResourceUrl!);
  const state = JSON.parse(await readFile(config.oauthStateFile, "utf8"));
  for (const token of Object.values(state.tokens) as { grantId?: string }[]) delete token.grantId;
  await writeFile(config.oauthStateFile, JSON.stringify(state));
  const legacy = new ReachOAuthProvider(config);
  const auth = await admit(pair.access_token, legacy);
  expect(auth?.method).toBe("oauth");
  expect(auth?.uploadCheckpointScope).toBeUndefined();
  expect(await admit(pair.access_token + "altered", legacy)).toBeUndefined();
});

it("ignores checkpoint claims in untrusted verifier extras and still enforces receipt expiry, audience and scope", async () => {
  const info = { token: "fixture", clientId: "registered", expiresAt: Date.now() / 1000 + 3600,
    scopes: ["mcp:tools"], resource: new URL(config.oauthResourceUrl!),
    extra: { uploadCheckpointScope: "fixture-unverified" } };
  const call = (changes: Partial<typeof info>) => admit("fixture", { verifyAccessToken: async () => ({ ...info, ...changes }) });
  const admitted = await call({});
  expect(admitted?.method).toBe("oauth");
  expect(admitted?.uploadCheckpointScope).toBeUndefined();
  expect(await call({ expiresAt: Date.now() / 1000 - 1 })).toBeUndefined();
  expect(await call({ scopes: [] })).toBeUndefined();
  expect(await call({ resource: new URL("http://localhost/other") })).toBeUndefined();
});
