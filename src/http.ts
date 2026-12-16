import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Authenticator, type AuthenticatedIdentity } from "./auth.js";
import { createMcpServer } from "./server.js";

export const host = "127.0.0.1";
export const MAX_BODY_BYTES = 1024 * 1024;

export type HttpServerOptions = {
  authenticator?: Authenticator;
  allowedOrigins?: string[];
  allowRemoteHost?: boolean;
  checkHealth?: () => Promise<boolean>;
  maxBodyBytes?: number;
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

    const pathname = request.url?.split("?")[0];
    if (pathname === "/health") {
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
) {
  return createServer(createHttpHandler(makeMcp, options));
}

function sendError(response: ServerResponse, status: number, message: string, code = -32000): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({
    jsonrpc: "2.0", id: null, error: { code, message },
  }));
}
