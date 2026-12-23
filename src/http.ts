import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Authenticator, type AuthenticatedIdentity } from "./auth.js";
import { createMcpServer } from "./server.js";

export const host = "127.0.0.1";
export const MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

const CORS_MCP_ALLOW_METHODS = "POST, OPTIONS";
const CORS_HEALTH_ALLOW_METHODS = "GET, OPTIONS";
const CORS_MCP_ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID";
const CORS_HEALTH_ALLOW_HEADERS = "Content-Type, Accept";
const CORS_EXPOSE_HEADERS = "Mcp-Session-Id";
const CORS_MAX_AGE_SECONDS = "600";

export type HttpServerOptions = {
  authenticator?: Authenticator;
  allowedOrigins?: string[];
  allowRemoteHost?: boolean;
  checkHealth?: () => Promise<boolean>;
  maxBodyBytes?: number;
  keepAliveTimeoutMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
};

export type GracefulShutdownOptions = {
  server: Pick<Server, "close" | "closeIdleConnections" | "closeAllConnections">;
  onClose?: () => Promise<void>;
  timeoutMs?: number;
  onExit?: (code: number) => void;
};

class PayloadTooLargeError extends Error {}
class InvalidJsonError extends Error {}

function isOriginAllowed(
  origin: string | undefined,
  requestHost: string,
  allowedOrigins: Set<string>,
  allowRemoteHost: boolean,
): boolean {
  if (origin === undefined) return true;
  if (origin === `http://${requestHost}`) return true;
  if (allowRemoteHost && origin === `https://${requestHost}`) return true;
  return allowedOrigins.has(origin);
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError(`Request body exceeds the ${maxBytes}-byte limit.`);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      throw new PayloadTooLargeError(`Request body exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buffer);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    throw new InvalidJsonError("Request body cannot be empty.");
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidJsonError("Malformed JSON payload.");
  }
}

export function createHttpHandler(
  makeMcp: (identity: AuthenticatedIdentity) => ReturnType<typeof createMcpServer>,
  options?: HttpServerOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const authenticator = options?.authenticator ?? new Authenticator({
    mode: "personal",
    defaultOwnerId: "local",
  });
  const allowedOrigins = new Set(options?.allowedOrigins ?? []);
  const allowRemoteHost = options?.allowRemoteHost ?? false;
  const maxBodyBytes = options?.maxBodyBytes ?? MAX_BODY_BYTES;

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");

    const requestHost = request.headers.host ?? "";
    const origin = request.headers.origin;
    const isLocalHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(requestHost);
    if ((!allowRemoteHost && !isLocalHost) ||
        !isOriginAllowed(origin, requestHost, allowedOrigins, allowRemoteHost)) {
      sendError(response, 403, "Request origin or host is not allowed.");
      return;
    }

    if (origin !== undefined) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
      response.setHeader("Vary", "Origin");
    } else if (allowedOrigins.size > 0) {
      response.setHeader("Vary", "Origin");
    }

    const pathname = request.url?.split("?")[0];
    if (pathname === "/health") {
      if (request.method === "OPTIONS" && origin !== undefined) {
        response.setHeader("Access-Control-Allow-Methods", CORS_HEALTH_ALLOW_METHODS);
        response.setHeader("Access-Control-Allow-Headers", CORS_HEALTH_ALLOW_HEADERS);
        response.setHeader("Access-Control-Max-Age", CORS_MAX_AGE_SECONDS);
        response.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
        response.writeHead(204).end();
        return;
      }
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        sendError(response, 405, "Method not allowed.");
        return;
      }
      const healthy = options?.checkHealth ? await options.checkHealth() : true;
      const status = healthy ? 200 : 503;
      const body = healthy
        ? { status: "ok", database: "connected" }
        : { status: "error", database: "disconnected" };
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      return;
    }

    if (pathname !== "/mcp") {
      sendError(response, 404, "Use the /mcp endpoint.");
      return;
    }
    if (request.method === "OPTIONS" && origin !== undefined) {
      response.setHeader("Access-Control-Allow-Methods", CORS_MCP_ALLOW_METHODS);
      response.setHeader("Access-Control-Allow-Headers", CORS_MCP_ALLOW_HEADERS);
      response.setHeader("Access-Control-Max-Age", CORS_MAX_AGE_SECONDS);
      response.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
      response.writeHead(204).end();
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      sendError(response, 405, "Method not allowed.");
      return;
    }

    const auth = authenticator.authenticate(request.headers.authorization);
    if (!auth.ok) {
      response.setHeader("WWW-Authenticate", 'Bearer realm="BingeTracker"');
      sendError(response, auth.status, auth.message);
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(request, maxBodyBytes);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendError(response, 413, error.message);
        return;
      }
      if (error instanceof InvalidJsonError) {
        sendError(response, 400, error.message, -32700);
        return;
      }
      throw error;
    }

    const mcp = makeMcp(auth.identity);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response, parsedBody);
    } catch (error) {
      console.error(error);
      if (!response.headersSent) sendError(response, 500, "Internal server error.", -32603);
      else response.end();
    } finally {
      await mcp.close();
    }
  };
}

export function createHttpServer(
  makeMcp: (identity: AuthenticatedIdentity) => ReturnType<typeof createMcpServer>,
  options?: HttpServerOptions,
): Server {
  const server = createServer(createHttpHandler(makeMcp, options));
  server.keepAliveTimeout = options?.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = options?.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  server.requestTimeout = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  return server;
}

export function createGracefulShutdown(options: GracefulShutdownOptions): () => Promise<number> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const onExit = options.onExit ?? ((code: number) => process.exit(code));
  let shutdownPromise: Promise<number> | undefined;

  return () => {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = new Promise<number>((resolve) => {
      let settled = false;

      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);

        const cleanup = options.onClose
          ? options.onClose().catch((error) => {
              console.error("Error during shutdown cleanup:", error);
            })
          : Promise.resolve();

        let cleanupGuard: ReturnType<typeof setTimeout> | undefined;
        const boundedCleanup = code === 0
          ? cleanup
          : Promise.race([
              cleanup,
              new Promise<void>((resolveGuard) => {
                cleanupGuard = setTimeout(resolveGuard, Math.min(timeoutMs, 2_000));
                cleanupGuard.unref();
              }),
            ]);

        void boundedCleanup.finally(() => {
          if (cleanupGuard) clearTimeout(cleanupGuard);
          onExit(code);
          resolve(code);
        });
      };

      const forceTimer = setTimeout(() => {
        options.server.closeAllConnections();
        finish(1);
      }, timeoutMs);
      forceTimer.unref();

      options.server.close(() => {
        finish(0);
      });
      options.server.closeIdleConnections();
    });

    return shutdownPromise;
  };
}

function sendError(response: ServerResponse, status: number, message: string, code = -32000): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({
    jsonrpc: "2.0", id: null, error: { code, message },
  }));
}
