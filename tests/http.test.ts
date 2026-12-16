import assert from "node:assert/strict";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Authenticator, parseApiTokens } from "../src/auth.js";
import { createHttpHandler, type HttpServerOptions } from "../src/http.js";
import { createMcpServer } from "../src/server.js";
import { MemoryMultiUserWatchlist, testTaxonomy as taxonomy } from "./helpers.js";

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
});

test("enforces Bearer token auth and per-owner isolation over HTTP MCP JSON-RPC", async () => {
  const store = new MemoryMultiUserWatchlist();
  const tokens = parseApiTokens("alice:alice-secret-token-1234,bob:bob-secret-token-56789");
  const handler = makeTestHandler(store, {
    authenticator: new Authenticator({ mode: "token", defaultOwnerId: "local", apiTokens: tokens }),
    allowRemoteHost: true,
    allowedOrigins: ["https://client.example.com"],
  });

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

  // Unauthenticated and invalid tokens get 401
  const missingAuth = await callTool(undefined, "whoami");
  assert.equal(missingAuth.status, 401);
  assert.equal(missingAuth.headers["www-authenticate"], 'Bearer realm="BingeTracker"');

  const wrongAuth = await callTool("invalid-secret-token-9999", "whoami");
  assert.equal(wrongAuth.status, 401);

  // Disallowed origin still rejected with 403
  const forbiddenOrigin = await dispatch(handler, {
    headers: {
      host: "api.example.com",
      origin: "https://untrusted.example.com",
      authorization: "Bearer alice-secret-token-1234",
    },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } },
  });
  assert.equal(forbiddenOrigin.status, 403);

  // Alice adds a show
  const aliceWho = await callTool("alice-secret-token-1234", "whoami");
  assert.equal(aliceWho.status, 200);
  assert.deepEqual(
    (aliceWho.json() as { result: { structuredContent: unknown } }).result.structuredContent,
    { owner_id: "alice", auth_mode: "token" },
  );

  const aliceAdd = await callTool("alice-secret-token-1234", "add_show", {
    title: "Attack on Titan",
    show_type: "anime",
    genre: "shonen",
    status: "Watching",
  });
  assert.equal(aliceAdd.status, 200);
  const aliceShowId = (aliceAdd.json() as { result: { structuredContent: { id: number } } }).result.structuredContent.id;

  // Bob sees an empty list and cannot access Alice's show ID
  const bobList = await callTool("bob-secret-token-56789", "my_list");
  assert.equal(bobList.status, 200);
  assert.equal(
    (bobList.json() as { result: { structuredContent: { total: number } } }).result.structuredContent.total,
    0,
  );

  const bobSteal = await callTool("bob-secret-token-56789", "get_show", { entry_id: aliceShowId });
  assert.equal(bobSteal.status, 200);
  assert.equal((bobSteal.json() as { result: { isError?: boolean } }).result.isError, true);

  // Invalid progress ("banana" / negative episode) rejected over HTTP too
  const badProgress = await callTool("alice-secret-token-1234", "update_progress", {
    entry_id: aliceShowId,
    season: 1,
    episode: -5,
    status: "banana",
  });
  assert.equal(badProgress.status, 200);
  assert.equal((badProgress.json() as { result: { isError?: boolean } }).result.isError, true);
});
