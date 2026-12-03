import { createServer, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "./server.js";

export const host = "127.0.0.1";

export type HttpServerOptions = {
  checkHealth?: () => Promise<boolean>;
};

export function createHttpServer(
  makeMcp: () => ReturnType<typeof createMcpServer>,
  options?: HttpServerOptions,
) {
  return createServer(async (request, response) => {
    const requestHost = request.headers.host ?? "";
    const origin = request.headers.origin;
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(requestHost) ||
        (origin !== undefined && origin !== `http://${requestHost}`)) {
      sendError(response, 403, "Request must originate from localhost.");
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

    const mcp = makeMcp();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    } catch (error) {
      console.error(error);
      if (!response.headersSent) sendError(response, 500, "Internal server error.", -32603);
      else response.end();
    } finally {
      await mcp.close();
    }
  });
}

function sendError(response: ServerResponse, status: number, message: string, code = -32000): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({
    jsonrpc: "2.0", id: null, error: { code, message },
  }));
}
