import "dotenv/config";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { Authenticator, buildProtectedResourceMetadata, buildSupabaseIssuer } from "./auth.js";
import { TmdbCatalogProvider } from "./catalog.js";
import { isLoopbackHost, loadConfig } from "./config.js";
import { createGracefulShutdown, createHttpServer } from "./http.js";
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
  supabaseUrl: config.supabaseUrl,
  audience: config.supabaseJwtAudience,
});

const oauthProtectedResource =
  config.authMode === "supabase" && config.publicBaseUrl && config.supabaseUrl
    ? buildProtectedResourceMetadata(config.publicBaseUrl, config.supabaseUrl)
    : undefined;

const oauthConsent =
  config.authMode === "supabase" && config.supabaseUrl
    ? {
        supabaseUrl: config.supabaseUrl,
        publishableKey: config.supabasePublishableKey,
      }
    : undefined;

const allowRemoteHost = config.authMode === "supabase" || !isLoopbackHost(config.host);

const http = createHttpServer(
  (identity) => createMcpServer(watchlist.forOwner(identity.ownerId), taxonomy, {
    authMode: identity.authMode,
    catalog,
  }),
  {
    authenticator,
    allowedOrigins: config.allowedOrigins,
    allowRemoteHost,
    checkHealth: () => watchlist.ping(),
    oauthProtectedResource,
    oauthConsent,
    rateLimit: {
      maxRequests: config.rateLimitMaxRequests,
      windowMs: config.rateLimitWindowMs,
      trustProxy: allowRemoteHost,
    },
  },
);

http.listen(config.port, config.host, () => {
  console.log(
    JSON.stringify({
      event: "server_started",
      url: `http://${config.host}:${config.port}/mcp`,
      auth_mode: config.authMode,
      ...(config.publicBaseUrl ? { public_base_url: config.publicBaseUrl } : {}),
      ...(config.authMode === "supabase" && config.supabaseUrl
        ? { supabase_issuer: buildSupabaseIssuer(config.supabaseUrl) }
        : {}),
      oauth_consent_enabled: Boolean(oauthConsent),
      rate_limit: {
        max_requests: config.rateLimitMaxRequests,
        window_ms: config.rateLimitWindowMs,
      },
      catalog_providers: catalog ? [catalog.provider] : [],
    }),
  );
});

const shutdown = createGracefulShutdown({
  server: http,
  onClose: () => watchlist.close(),
});

process.once("SIGINT", () => {
  void shutdown();
});
process.once("SIGTERM", () => {
  void shutdown();
});
