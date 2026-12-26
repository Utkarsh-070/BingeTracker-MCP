import assert from "node:assert/strict";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import { buildProtectedResourceMetadata } from "../src/auth.js";
import {
  createGracefulShutdown,
  createHttpHandler,
  createHttpServer,
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  type HttpServerOptions,
} from "../src/http.js";
import { createMcpServer } from "../src/server.js";
import {
  createSupabaseTestAuth,
  MemoryMultiUserWatchlist,
  testTaxonomy as taxonomy,
} from "./helpers.js";

type SimulatedResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
  json(): unknown;
};

async function dispatch(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  options: {
    method?: string;
    url?: string;
    headers?: IncomingHttpHeaders;
    body?: string | Record<string, unknown>;
  },
): Promise<SimulatedResponse> {
  const payload =
    options.body === undefined
      ? ""
      : typeof options.body === "string"
        ? options.body
        : JSON.stringify(options.body);

  const req = Readable.from(payload ? [Buffer.from(payload, "utf8")] : []) as unknown as IncomingMessage;
  req.method = options.method ?? "POST";
  req.url = options.url ?? "/mcp";
  const mergedHeaders: IncomingHttpHeaders = {
    host: "127.0.0.1:8000",
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...options.headers,
  };
  req.headers = mergedHeaders;
  req.rawHeaders = Object.entries(mergedHeaders).flatMap(([key, value]) =>
    value === undefined
      ? []
      : Array.isArray(value)
        ? value.flatMap((v) => [key, v])
        : [key, String(value)],
  );
  (req as unknown as { socket: Record<string, unknown> }).socket = {};

  let statusCode = 200;
  let headersSent = false;
  const headerMap = new Map<string, string>();
  const chunks: Buffer[] = [];

  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get headersSent() {
      return headersSent;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      headerMap.set(name.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
      return res;
    },
    getHeader(name: string) {
      return headerMap.get(name.toLowerCase());
    },
    writeHead(code: number, headers?: Record<string, string | number | readonly string[]>) {
      statusCode = code;
      headersSent = true;
      if (headers) {
        for (const [key, value] of Object.entries(headers)) {
          headerMap.set(key.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
        }
      }
      return res;
    },
    write(chunk: string | Uint8Array) {
      headersSent = true;
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
      return true;
    },
    end(chunk?: string | Uint8Array) {
      headersSent = true;
      if (chunk !== undefined) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
      }
      return res;
    },
    on() {
      return res;
    },
    once() {
      return res;
    },
    emit() {
      return false;
    },
    removeListener() {
      return res;
    },
  } as unknown as ServerResponse;

  await handler(req, res);

  const body = Buffer.concat(chunks).toString("utf8");
  return {
    status: statusCode,
    headers: Object.fromEntries(headerMap.entries()),
    body,
    json: () => JSON.parse(body),
  };
}

function makeTestHandler(store: MemoryMultiUserWatchlist, options?: HttpServerOptions) {
  return createHttpHandler(
    (identity) => createMcpServer(store.forOwner(identity.ownerId), taxonomy, { authMode: identity.authMode }),
    options,
  );
}

test("enforces host, origin, method, path, body size, JSON parsing, and /health semantics", async () => {
  const store = new MemoryMultiUserWatchlist();
  let healthy = true;
  const handler = makeTestHandler(store, {
    checkHealth: async () => healthy,
    maxBodyBytes: 256,
  });

  const badOrigin = await dispatch(handler, { headers: { origin: "https://evil.example.com" }, body: {} });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.headers["x-content-type-options"], "nosniff");
  assert.equal(badOrigin.headers["cache-control"], "no-store");

  const badHost = await dispatch(handler, { headers: { host: "evil.example.com" }, body: {} });
  assert.equal(badHost.status, 403);

  const notFound = await dispatch(handler, { method: "GET", url: "/elsewhere" });
  assert.equal(notFound.status, 404);

  const badMcpMethod = await dispatch(handler, { method: "GET", url: "/mcp" });
  assert.equal(badMcpMethod.status, 405);
  assert.equal(badMcpMethod.headers.allow, "POST");

  const badHealthMethod = await dispatch(handler, { method: "POST", url: "/health" });
  assert.equal(badHealthMethod.status, 405);
  assert.equal(badHealthMethod.headers.allow, "GET");

  const okHealth = await dispatch(handler, { method: "GET", url: "/health" });
  assert.equal(okHealth.status, 200);
  assert.deepEqual(okHealth.json(), { status: "ok", database: "connected" });

  healthy = false;
  const failHealth = await dispatch(handler, { method: "GET", url: "/health" });
  assert.equal(failHealth.status, 503);
  assert.deepEqual(failHealth.json(), { status: "error", database: "disconnected" });

  const malformed = await dispatch(handler, { body: "{not-json" });
  assert.equal(malformed.status, 400);

  const tooLarge = await dispatch(handler, { body: "x".repeat(300) });
  assert.equal(tooLarge.status, 413);

  const personalDiscovery = await dispatch(handler, {
    method: "GET",
    url: "/.well-known/oauth-protected-resource",
  });
  assert.equal(personalDiscovery.status, 404);

  const personalConsent = await dispatch(handler, {
    method: "GET",
    url: "/oauth/consent?authorization_id=abc",
  });
  assert.equal(personalConsent.status, 404);
});

test("enforces Supabase JWT auth, OAuth discovery metadata, consent page, and per-owner isolation over HTTP", async () => {
  const store = new MemoryMultiUserWatchlist();
  const supa = await createSupabaseTestAuth();
  const aliceId = "11111111-1111-4111-8111-111111111111";
  const bobId = "22222222-2222-4222-8222-222222222222";
  const aliceToken = await supa.signToken({ sub: aliceId });
  const bobToken = await supa.signToken({ sub: bobId });
  const publicBaseUrl = "https://api.example.com";
  const oauthProtectedResource = buildProtectedResourceMetadata(publicBaseUrl, supa.supabaseUrl);

  const handler = makeTestHandler(store, {
    authenticator: supa.authenticator,
    allowRemoteHost: true,
    allowedOrigins: ["https://client.example.com"],
    oauthProtectedResource,
    oauthConsent: {
      supabaseUrl: supa.supabaseUrl,
      publishableKey: "sb_publishable_test_123",
    },
  });

  const discoveryRoot = await dispatch(handler, {
    method: "GET",
    url: "/.well-known/oauth-protected-resource",
    headers: { host: "api.example.com" },
  });
  assert.equal(discoveryRoot.status, 200);
  assert.deepEqual(discoveryRoot.json(), {
    resource: "https://api.example.com/mcp",
    authorization_servers: [supa.issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: ["openid", "email", "profile"],
  });

  const discoverySubpath = await dispatch(handler, {
    method: "GET",
    url: "/.well-known/oauth-protected-resource/mcp",
    headers: { host: "api.example.com", origin: "https://client.example.com" },
  });
  assert.equal(discoverySubpath.status, 200);
  assert.equal(discoverySubpath.headers["access-control-allow-origin"], "https://client.example.com");
  assert.deepEqual(discoverySubpath.json(), discoveryRoot.json());

  const discoveryPreflight = await dispatch(handler, {
    method: "OPTIONS",
    url: "/.well-known/oauth-protected-resource",
    headers: { host: "api.example.com", origin: "https://client.example.com" },
  });
  assert.equal(discoveryPreflight.status, 204);
  assert.equal(discoveryPreflight.headers["access-control-allow-methods"], "GET, OPTIONS");

  const consentRes = await dispatch(handler, {
    method: "GET",
    url: "/oauth/consent?authorization_id=auth-req-123",
    headers: { host: "api.example.com" },
  });
  assert.equal(consentRes.status, 200);
  assert(consentRes.headers["content-type"].includes("text/html"));
  assert.equal(consentRes.headers["x-frame-options"], "DENY");
  assert.equal(consentRes.headers["referrer-policy"], "no-referrer");
  assert(consentRes.headers["content-security-policy"].includes(supa.supabaseUrl));
  assert(consentRes.body.includes("approveAuthorization"));
  assert(consentRes.body.includes("denyAuthorization"));
  assert(consentRes.body.includes("getAuthorizationDetails"));
  assert(consentRes.body.includes("sb_publishable_test_123"));
  assert(consentRes.body.includes("/\\s+/"));

  const consentBadMethod = await dispatch(handler, {
    method: "POST",
    url: "/oauth/consent",
    headers: { host: "api.example.com" },
  });
  assert.equal(consentBadMethod.status, 405);

  const callTool = (token: string | undefined, name: string, args: Record<string, unknown> = {}) =>
    dispatch(handler, {
      headers: {
        host: "api.example.com",
        origin: "https://client.example.com",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
    });

  const missingAuth = await callTool(undefined, "whoami");
  assert.equal(missingAuth.status, 401);
  assert.equal(
    missingAuth.headers["www-authenticate"],
    'Bearer realm="BingeTracker", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"',
  );
  assert(missingAuth.headers["access-control-expose-headers"].includes("WWW-Authenticate"));
  assert(missingAuth.headers["access-control-expose-headers"].includes("Retry-After"));

  const wrongAuth = await callTool("invalid-jwt-token", "whoami");
  assert.equal(wrongAuth.status, 401);
  assert(wrongAuth.headers["www-authenticate"].includes('error="invalid_token"'));
  assert(
    wrongAuth.headers["www-authenticate"].includes(
      'resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"',
    ),
  );

  const forbiddenOrigin = await dispatch(handler, {
    headers: {
      host: "api.example.com",
      origin: "https://untrusted.example.com",
      authorization: `Bearer ${aliceToken}`,
    },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } },
  });
  assert.equal(forbiddenOrigin.status, 403);

  const aliceWho = await callTool(aliceToken, "whoami");
  assert.equal(aliceWho.status, 200);
  assert.deepEqual(
    (aliceWho.json() as { result: { structuredContent: unknown } }).result.structuredContent,
    { owner_id: aliceId, auth_mode: "supabase" },
  );

  const aliceAdd = await callTool(aliceToken, "add_show", {
    title: "Attack on Titan",
    show_type: "anime",
    genre: "shonen",
    release_year: 2013,
    status: "Watching",
  });
  assert.equal(aliceAdd.status, 200);
  const aliceShowId = (aliceAdd.json() as { result: { structuredContent: { id: number } } }).result.structuredContent.id;

  const bobList = await callTool(bobToken, "my_list");
  assert.equal(bobList.status, 200);
  assert.equal(
    (bobList.json() as { result: { structuredContent: { total: number } } }).result.structuredContent.total,
    0,
  );

  const bobSteal = await callTool(bobToken, "get_show", { entry_id: aliceShowId });
  assert.equal(bobSteal.status, 200);
  assert.equal((bobSteal.json() as { result: { isError?: boolean } }).result.isError, true);

  const badProgress = await callTool(aliceToken, "update_progress", {
    entry_id: aliceShowId,
    season: 1,
    episode: -5,
    status: "banana",
  });
  assert.equal(badProgress.status, 200);
  assert.equal((badProgress.json() as { result: { isError?: boolean } }).result.isError, true);
});

test("enforces per-IP and per-account rate limiting on /mcp without throttling /health", async () => {
  const store = new MemoryMultiUserWatchlist();
  const supa = await createSupabaseTestAuth();
  const aliceToken = await supa.signToken({ sub: "11111111-1111-4111-8111-111111111111" });
  let clockMs = 1_700_000_000_000;

  const handler = makeTestHandler(store, {
    authenticator: supa.authenticator,
    allowRemoteHost: true,
    rateLimit: {
      maxRequests: 3,
      maxOwnerRequests: 2,
      windowMs: 60_000,
      trustProxy: true,
      now: () => clockMs,
    },
  });

  const callFromIp = (ip: string, token?: string) =>
    dispatch(handler, {
      headers: {
        host: "api.example.com",
        "x-forwarded-for": ip,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } },
    });

  assert.equal((await callFromIp("203.0.113.10", aliceToken)).status, 200);
  assert.equal((await callFromIp("203.0.113.11", aliceToken)).status, 200);

  const ownerBlocked = await callFromIp("203.0.113.12", aliceToken);
  assert.equal(ownerBlocked.status, 429);
  assert.equal(ownerBlocked.headers["retry-after"], "60");

  assert.equal((await callFromIp("198.51.100.1")).status, 401);
  assert.equal((await callFromIp("198.51.100.1")).status, 401);
  assert.equal((await callFromIp("198.51.100.1")).status, 401);
  const ipBlocked = await callFromIp("198.51.100.1");
  assert.equal(ipBlocked.status, 429);
  assert.equal(ipBlocked.headers["x-ratelimit-remaining"], "0");

  const health = await dispatch(handler, {
    method: "GET",
    url: "/health",
    headers: { host: "api.example.com", "x-forwarded-for": "198.51.100.1" },
  });
  assert.equal(health.status, 200);

  clockMs += 60_001;
  assert.equal((await callFromIp("203.0.113.12", aliceToken)).status, 200);
});

test("handles CORS preflight and response headers for ALLOWED_ORIGINS while rejecting disallowed origins", async () => {
  const store = new MemoryMultiUserWatchlist();
  const supa = await createSupabaseTestAuth();
  const aliceToken = await supa.signToken({ sub: "11111111-1111-4111-8111-111111111111" });
  const handler = makeTestHandler(store, {
    authenticator: supa.authenticator,
    allowRemoteHost: true,
    allowedOrigins: ["https://client.example.com"],
  });

  const preflightMcp = await dispatch(handler, {
    method: "OPTIONS",
    url: "/mcp",
    headers: {
      host: "api.example.com",
      origin: "https://client.example.com",
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type",
    },
  });
  assert.equal(preflightMcp.status, 204);
  assert.equal(preflightMcp.body, "");
  assert.equal(preflightMcp.headers["access-control-allow-origin"], "https://client.example.com");
  assert.equal(preflightMcp.headers["access-control-allow-methods"], "POST, OPTIONS");
  assert(preflightMcp.headers["access-control-allow-headers"].includes("Authorization"));
  assert(preflightMcp.headers["access-control-allow-headers"].includes("Content-Type"));
  assert.equal(preflightMcp.headers["access-control-max-age"], "600");
  assert(preflightMcp.headers.vary.includes("Origin"));

  const preflightHealth = await dispatch(handler, {
    method: "OPTIONS",
    url: "/health",
    headers: {
      host: "api.example.com",
      origin: "https://client.example.com",
      "access-control-request-method": "GET",
    },
  });
  assert.equal(preflightHealth.status, 204);
  assert.equal(preflightHealth.headers["access-control-allow-origin"], "https://client.example.com");
  assert.equal(preflightHealth.headers["access-control-allow-methods"], "GET, OPTIONS");

  const forbiddenPreflight = await dispatch(handler, {
    method: "OPTIONS",
    url: "/mcp",
    headers: {
      host: "api.example.com",
      origin: "https://untrusted.example.com",
    },
  });
  assert.equal(forbiddenPreflight.status, 403);
  assert.equal(forbiddenPreflight.headers["access-control-allow-origin"], undefined);

  const nonCorsOptions = await dispatch(handler, {
    method: "OPTIONS",
    url: "/mcp",
    headers: { host: "api.example.com" },
  });
  assert.equal(nonCorsOptions.status, 405);
  assert.equal(nonCorsOptions.headers.allow, "POST");

  const unauthCrossOrigin = await dispatch(handler, {
    method: "POST",
    url: "/mcp",
    headers: {
      host: "api.example.com",
      origin: "https://client.example.com",
    },
    body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  assert.equal(unauthCrossOrigin.status, 401);
  assert.equal(unauthCrossOrigin.headers["access-control-allow-origin"], "https://client.example.com");
  assert.equal(unauthCrossOrigin.headers.vary, "Origin");

  const okCrossOrigin = await dispatch(handler, {
    method: "POST",
    url: "/mcp",
    headers: {
      host: "api.example.com",
      origin: "https://client.example.com",
      authorization: `Bearer ${aliceToken}`,
    },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } },
  });
  assert.equal(okCrossOrigin.status, 200);
  assert.equal(okCrossOrigin.headers["access-control-allow-origin"], "https://client.example.com");
  assert.equal(okCrossOrigin.headers.vary, "Origin");
});

test("configures HTTP server timeouts and performs clean or forced graceful shutdown", async () => {
  const store = new MemoryMultiUserWatchlist();
  const defaultServer = createHttpServer(
    (identity) => createMcpServer(store.forOwner(identity.ownerId), taxonomy, { authMode: identity.authMode }),
  );
  assert.equal(defaultServer.keepAliveTimeout, DEFAULT_KEEP_ALIVE_TIMEOUT_MS);
  assert.equal(defaultServer.headersTimeout, DEFAULT_HEADERS_TIMEOUT_MS);
  assert.equal(defaultServer.requestTimeout, DEFAULT_REQUEST_TIMEOUT_MS);

  const customServer = createHttpServer(
    (identity) => createMcpServer(store.forOwner(identity.ownerId), taxonomy, { authMode: identity.authMode }),
    { keepAliveTimeoutMs: 1234, headersTimeoutMs: 5678, requestTimeoutMs: 9012 },
  );
  assert.equal(customServer.keepAliveTimeout, 1234);
  assert.equal(customServer.headersTimeout, 5678);
  assert.equal(customServer.requestTimeout, 9012);

  let idleClosed = 0;
  let allClosed = 0;
  let cleanupCalls = 0;
  const exitCodes: number[] = [];

  const cleanShutdown = createGracefulShutdown({
    server: {
      close(cb?: () => void) {
        queueMicrotask(() => cb?.());
        return defaultServer;
      },
      closeIdleConnections() {
        idleClosed += 1;
      },
      closeAllConnections() {
        allClosed += 1;
      },
    },
    onClose: async () => {
      cleanupCalls += 1;
    },
    timeoutMs: 1000,
    onExit: (code) => {
      exitCodes.push(code);
    },
  });

  const [codeA, codeB] = await Promise.all([cleanShutdown(), cleanShutdown()]);
  assert.equal(codeA, 0);
  assert.equal(codeB, 0);
  assert.equal(idleClosed, 1);
  assert.equal(allClosed, 0);
  assert.equal(cleanupCalls, 1);
  assert.deepEqual(exitCodes, [0]);

  let forcedAllClosed = 0;
  let forcedCleanup = 0;
  const forcedExitCodes: number[] = [];

  const forcedShutdown = createGracefulShutdown({
    server: {
      close() {
        return defaultServer;
      },
      closeIdleConnections() {},
      closeAllConnections() {
        forcedAllClosed += 1;
      },
    },
    onClose: async () => {
      forcedCleanup += 1;
    },
    timeoutMs: 25,
    onExit: (code) => {
      forcedExitCodes.push(code);
    },
  });

  const forcedCode = await forcedShutdown();
  assert.equal(forcedCode, 1);
  assert.equal(forcedAllClosed, 1);
  assert.equal(forcedCleanup, 1);
  assert.deepEqual(forcedExitCodes, [1]);
});
