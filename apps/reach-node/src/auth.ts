import { timingSafeEqual } from "node:crypto";

import type { RequestHandler } from "express";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";

import { OAuthStorageUnavailable } from "./oauth-storage.js";
import type { AppConfig } from "./config.js";

export function tokensEqual(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function oauthResourceMetadataUrl(config: AppConfig): string {
  const resource = new URL(config.oauthResourceUrl!);
  const suffix = resource.pathname === "/" ? "" : resource.pathname;
  return new URL(`/.well-known/oauth-protected-resource${suffix}`, resource).href;
}

// A receipt for this HTTP request only. Never forward the token, client ID, or other OAuth fields.
export type VerifiedRequestAuth =
  | { method: "static_bearer" | "upstream_or_disabled" }
  | { method: "oauth"; clientVerified: boolean; expiresAt: number };

export function createBearerAuth(
  config: AppConfig,
  oauthVerifier?: OAuthTokenVerifier,
): RequestHandler {
  return async (request, response, next) => {
    if (config.allowNoAuth && !config.authToken && !oauthVerifier) {
      response.locals.reachAuth = { method: "upstream_or_disabled" } satisfies VerifiedRequestAuth;
      next();
      return;
    }

    const authorization = request.header("authorization");
    const match = authorization?.match(/^Bearer\s+(.+)$/i);
    const suppliedToken = match?.[1];
    if (suppliedToken && config.authToken && tokensEqual(suppliedToken, config.authToken)) {
      response.locals.reachAuth = { method: "static_bearer" } satisfies VerifiedRequestAuth;
      next();
      return;
    }

    if (suppliedToken && oauthVerifier && config.oauthResourceUrl) {
      try {
        const authInfo = await oauthVerifier.verifyAccessToken(suppliedToken);
        const expectedResource = new URL(config.oauthResourceUrl).href;
        if (
          authInfo.expiresAt !== undefined &&
          authInfo.expiresAt >= Date.now() / 1000 &&
          authInfo.resource?.href === expectedResource &&
          authInfo.scopes.includes("mcp:tools")
        ) {
          response.locals.reachAuth = {
            method: "oauth", clientVerified: Boolean(authInfo.clientId), expiresAt: authInfo.expiresAt,
          } satisfies VerifiedRequestAuth;
          next();
          return;
        }
      } catch (error) {
        if (error instanceof OAuthStorageUnavailable) {
          response.status(503).set("Retry-After", "1").json({ error: "temporarily_unavailable" });
          return;
        }
        // Return the same challenge for every invalid token.
      }
    }

    const challenge = config.oauthEnabled
      ? `Bearer realm="krako-reach", error="invalid_token", scope="mcp:tools", resource_metadata="${oauthResourceMetadataUrl(config)}"`
      : 'Bearer realm="krako-reach"';
    response.status(401).set("WWW-Authenticate", challenge).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized" },
      id: null,
    });
  };
}

export function createHostValidation(config: AppConfig): RequestHandler {
  return (request, response, next) => {
    if (!config.allowedHosts || config.allowedHosts.length === 0) {
      next();
      return;
    }
    const rawHost = request.header("host");
    let hostname = "";
    try {
      hostname = new URL(`http://${rawHost ?? ""}`).hostname.toLowerCase();
    } catch {
      // The empty value is rejected below.
    }
    if (!config.allowedHosts.includes(hostname)) {
      response.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32002, message: "Host header is not allowed" },
        id: null,
      });
      return;
    }
    next();
  };
}
