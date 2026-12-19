import "dotenv/config";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { Authenticator } from "./auth.js";
import { TmdbCatalogProvider } from "./catalog.js";
import { isLoopbackHost, loadConfig } from "./config.js";
import { createHttpServer } from "./http.js";
import { createMcpServer } from "./server.js";
import { PrismaWatchlist } from "./watchlist.js";

const config = loadConfig();
const categories = JSON.parse(readFileSync(new URL("../../categories.json", import.meta.url), "utf8"));
const taxonomy = z.record(z.string(), z.array(z.string())).parse(categories);

const catalog = config.tmdbReadAccessToken || config.tmdbApiKey
  ? new TmdbCatalogProvider({
      readAccessToken: config.tmdbReadAccessToken,
      apiKey: config.tmdbApiKey,
      baseUrl: config.tmdbBaseUrl,
      taxonomy,
    })
  : undefined;

const watchlist = PrismaWatchlist.connect(config.databaseUrl);
const authenticator = new Authenticator({
  mode: config.authMode,
  defaultOwnerId: config.defaultOwnerId,
  apiTokens: config.apiTokens,
});

const http = createHttpServer(
  (identity) => createMcpServer(watchlist.forOwner(identity.ownerId), taxonomy, {
    authMode: identity.authMode,
    catalog,
  }),
  {
    authenticator,
    allowedOrigins: config.allowedOrigins,
    allowRemoteHost: config.authMode === "token" || !isLoopbackHost(config.host),
    checkHealth: () => watchlist.ping(),
  },
);

http.listen(config.port, config.host, () => {
  console.log(
    JSON.stringify({
      event: "server_started",
      url: `http://${config.host}:${config.port}/mcp`,
      auth_mode: config.authMode,
      owner_count: config.authMode === "token" ? config.apiTokens.size : 1,
      catalog_providers: catalog ? [catalog.provider] : [],
    }),
  );
});

let shuttingDown = false;

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  http.close(() => {
    void watchlist.close().finally(() => process.exit(0));
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
