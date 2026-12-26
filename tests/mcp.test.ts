import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import pg from "pg";
import { buildProtectedResourceMetadata } from "../src/auth.js";
import type { CatalogProvider } from "../src/catalog.js";
import { createHttpServer, host, type HttpServerOptions } from "../src/http.js";
import {
  catalogSearchResultSchema,
  matchSearchResultSchema,
  showSchema,
  watchEventSchema,
  WatchlistError,
  watchlistStatsSchema,
} from "../src/models.js";
import { createMcpServer } from "../src/server.js";
import { PrismaWatchlist } from "../src/watchlist.js";
import {
  createMockTmdbCatalog,
  createSupabaseTestAuth,
  testTaxonomy as taxonomy,
} from "./helpers.js";

const migrationsDir = new URL("../../prisma/migrations/", import.meta.url);
const migrationSqlFiles = readdirSync(migrationsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()
  .map((dirName) => readFileSync(new URL(`${dirName}/migration.sql`, migrationsDir), "utf8"));

const dbUrl =
  process.env.TEST_DATABASE_URL?.trim() ||
  process.env.DIRECT_URL?.trim() ||
  process.env.DATABASE_URL?.trim();

let probePromise: Promise<boolean> | undefined;

async function isPostgresAvailable(): Promise<boolean> {
  if (!dbUrl) {
    if (process.env.REQUIRE_DB_TESTS === "1") {
      throw new Error("REQUIRE_DB_TESTS=1 is set, but neither TEST_DATABASE_URL nor DATABASE_URL is configured.");
    }
    return false;
  }
  probePromise ??= (async () => {
    const pool = new pg.Pool({ connectionString: dbUrl, connectionTimeoutMillis: 2000 });
    try {
      await pool.query("SELECT 1");
      return true;
    } catch (error) {
      if (process.env.REQUIRE_DB_TESTS === "1") throw error;
      return false;
    } finally {
      await pool.end();
    }
  })();
  return probePromise;
}

async function setupServer(
  t: TestContext,
  options?: { http?: HttpServerOptions; catalog?: CatalogProvider },
) {
  if (!(await isPostgresAvailable()) || !dbUrl) {
    t.skip("PostgreSQL unavailable — configure DATABASE_URL or TEST_DATABASE_URL to run integration tests.");
    return null;
  }

  const schema = `test_${randomUUID().replace(/-/g, "")}`;
  const adminPool = new pg.Pool({ connectionString: dbUrl });
  const clientConn = await adminPool.connect();
  try {
    await clientConn.query(`CREATE SCHEMA "${schema}"`);
    await clientConn.query(`SET search_path TO "${schema}"`);
    for (const sql of migrationSqlFiles) {
      await clientConn.query(sql);
    }
  } finally {
    clientConn.release();
  }

  const watchlist = PrismaWatchlist.connect(dbUrl, { schema });
  const catalog = options?.catalog ?? createMockTmdbCatalog(taxonomy);
  const http = createHttpServer(
    (identity) => createMcpServer(watchlist.forOwner(identity.ownerId), taxonomy, {
      authMode: identity.authMode,
      catalog,
    }),
    {
      checkHealth: () => watchlist.ping(),
      ...options?.http,
    },
  );

  t.after(async () => {
    await new Promise<void>((resolve) => {
      http.close(() => resolve());
      http.closeIdleConnections();
    });
    await watchlist.close();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  });

  http.listen(0, host);
  await once(http, "listening");
  const address = http.address();
  assert(address && typeof address === "object");
  const url = new URL(`http://${host}:${address.port}/mcp`);
  return { url, watchlist };
}

async function connectClient(t: TestContext, url: URL, bearerToken?: string) {
  const client = new Client({ name: "bingetracker-pg-tests", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    url,
    bearerToken ? { requestInit: { headers: { Authorization: `Bearer ${bearerToken}` } } } : undefined,
  );
  t.after(async () => {
    await client.close();
  });
  await client.connect(transport);
  return client;
}

async function connect(t: TestContext) {
  const server = await setupServer(t);
  if (!server) return null;
  const client = await connectClient(t, server.url);
  return { client, url: server.url, watchlist: server.watchlist };
}

async function success(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert(!result.isError, JSON.stringify(result.content));
  assert(result.structuredContent);
  return result.structuredContent as Record<string, unknown>;
}

async function rejectTool(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, JSON.stringify(result));
  return result;
}

test("discovers tools, instructions, resources, templates, and prompts over Streamable HTTP", async (t) => {
  const ctx = await connect(t);
  if (!ctx) return;

  assert(ctx.client.getInstructions()?.includes("search_catalog"));

  const { tools } = await ctx.client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "add_from_catalog",
    "add_show",
    "delete_show",
    "find_matches",
    "get_genres",
    "get_show",
    "my_list",
    "rate_show",
    "search_catalog",
    "set_status",
    "undo_progress",
    "update_progress",
    "update_show",
    "watch_history",
    "watchlist_stats",
    "whoami",
  ]);
  assert.equal(tools.find(({ name }) => name === "my_list")?.annotations?.readOnlyHint, true);

  const data = await ctx.client.readResource({ uri: "binge://categories" });
  const categories = data.contents[0];
  assert("text" in categories);
  assert.deepEqual(JSON.parse(categories.text), taxonomy);
  assert.deepEqual(await success(ctx.client, "get_genres", { media_type: "Anime" }), {
    media_type: "anime",
    genres: ["shonen", "seinen", "movie_adaptation", "other"],
  });
});

test("supports catalog search and selection into Postgres alongside manual entry", async (t) => {
  const ctx = await connect(t);
  if (!ctx) return;

  const catalogRes = catalogSearchResultSchema.parse(
    await success(ctx.client, "search_catalog", { query: "One Piece" }),
  );
  assert.equal(catalogRes.candidates.length, 2);

  const added = await success(ctx.client, "add_from_catalog", {
    provider: "tmdb",
    provider_id: "tv:37854",
    status: "Watching",
  });
  const show = showSchema.parse(added.show);
  assert.equal(show.provider, "tmdb");
  assert.equal(show.provider_id, "tv:37854");
  assert.equal(show.release_year, 1999);
  assert.equal(show.type, "anime");

  await rejectTool(ctx.client, "add_from_catalog", { provider: "tmdb", provider_id: "tv:37854" });

  const afterAdd = catalogSearchResultSchema.parse(
    await success(ctx.client, "search_catalog", { query: "One Piece" }),
  );
  assert.equal(afterAdd.candidates[0].already_in_watchlist, true);
  assert.equal(afterAdd.candidates[0].existing_entry_id, show.id);

  const localStore = ctx.watchlist.forOwner("local");
  for (let i = 1; i <= 205; i += 1) {
    await localStore.add({
      title: `PG TMDB Filler ${i}`,
      mediaType: "movies",
      genre: "other",
      status: "Plan to Watch",
      releaseYear: 2020,
      provider: "tmdb",
      providerId: `movie:${800000 + i}`,
    });
  }

  const afterMany = catalogSearchResultSchema.parse(
    await success(ctx.client, "search_catalog", { query: "One Piece" }),
  );
  assert.equal(afterMany.candidates[0].already_in_watchlist, true);
  assert.equal(afterMany.candidates[0].existing_entry_id, show.id);
  assert.equal(afterMany.candidates[1].already_in_watchlist, false);
});

test("records watch history, deduplicates concurrent retries, and undoes progress in Postgres", async (t) => {
  const ctx = await connect(t);
  if (!ctx) return;

  const { id } = await success(ctx.client, "add_show", {
    title: "Frieren",
    show_type: "anime",
    genre: "seinen",
    release_year: 2023,
    status: "Plan to Watch",
  });

  await success(ctx.client, "update_progress", {
    entry_id: id,
    season: 1,
    episode: 6,
    status: "Watching",
    idempotency_key: "pg-ep6",
  });

  const concurrent = await Promise.all([
    success(ctx.client, "update_progress", { entry_id: id, season: 1, episode: 7, idempotency_key: "pg-ep7" }),
    success(ctx.client, "update_progress", { entry_id: id, season: 1, episode: 7, idempotency_key: "pg-ep7" }),
  ]);
  assert.equal(concurrent.filter((res) => res.deduplicated === true).length, 1);
  assert.equal(watchEventSchema.parse(concurrent[0].event).id, watchEventSchema.parse(concurrent[1].event).id);

  const repeatImplicit = await success(ctx.client, "update_progress", { entry_id: id, season: 1, episode: 7 });
  assert.equal(repeatImplicit.deduplicated, true);

  const undo = await success(ctx.client, "undo_progress", { entry_id: id });
  assert.equal(showSchema.parse(undo.show).episode, 6);
  assert.equal(watchEventSchema.parse(undo.undo_event).event_type, "undo");

  const hist = await success(ctx.client, "watch_history", { entry_id: id });
  assert.equal(hist.total, 3);
  const events = watchEventSchema.array().parse(hist.items);
  assert.equal(events[0].event_type, "undo");
  assert.equal(events[1].undone, true);

  await success(ctx.client, "update_progress", {
    entry_id: id,
    season: 2,
    episode: 1,
    watch_type: "first_watch",
  });
  const stats = watchlistStatsSchema.parse(await success(ctx.client, "watchlist_stats"));
  assert.equal(stats.logged_episodes_watched, 2);
  assert.equal(stats.episodes_watched_this_week, 2);
  assert.equal(stats.total_episodes_watched, 2);

  await success(ctx.client, "undo_progress", { entry_id: id });
  const deleted = await success(ctx.client, "delete_show", { entry_id: id });
  assert.equal(deleted.status, "Deleted");
  await rejectTool(ctx.client, "get_show", { entry_id: id });
  assert.equal((await success(ctx.client, "watch_history")).total, 0);
});

test("preserves title formatting, literal substring search, and pagination in Postgres", async (t) => {
  const ctx = await connect(t);
  if (!ctx) return;

  const result = await success(ctx.client, "add_show", {
    title: "  IMDb's 100%_pick  ",
    show_type: "movies",
  });
  await success(ctx.client, "add_show", { title: "Other title", show_type: "anime" });

  const found = await success(ctx.client, "my_list", { query: "100%_", media_type: "MOVIES" });
  const [show] = showSchema.array().parse(found.items);
  assert.equal(show.id, result.id);
  assert.equal(show.title, "IMDb's 100%_pick");
  assert.equal(show.rating, null);
  assert.equal(found.total, 1);
  assert.equal(found.has_more, false);

  const missing = await success(ctx.client, "my_list", { query: "missing" });
  assert.deepEqual(missing.items, []);
  assert.equal(missing.total, 0);
  assert.equal(missing.unfiltered_total, 2);
  assert.equal(missing.filtered, true);
  assert(typeof missing.message === "string" && missing.message.includes("No entries matched your filters"));
});

test("prevents duplicate normalized titles under concurrent Postgres inserts while allowing distinct adaptations", async (t) => {
  const ctx = await connect(t);
  if (!ctx) return;

  const results = await Promise.all(
    ["One Piece", "  one   piece "].map((title) =>
      ctx.client.callTool({ name: "add_show", arguments: { title, show_type: "anime" } }),
    ),
  );
  assert.equal(results.filter((result) => result.isError).length, 1);
  assert.equal(showSchema.array().parse((await success(ctx.client, "my_list")).items).length, 1);

  const liveAction = await success(ctx.client, "add_show", {
    title: "One Piece",
    show_type: "tv_series",
    genre: "action_adventure",
    release_year: 2023,
    provider: "tmdb",
    provider_id: "tv:111110",
  });
  assert(liveAction.id);

  const matches = matchSearchResultSchema.parse(
    await success(ctx.client, "find_matches", { title: "One Piece" }),
  );
  assert.equal(matches.ambiguous, true);
  assert.equal(matches.exact_matches.length, 2);

  await rejectTool(ctx.client, "update_progress", { title: "One Piece", season: 1, episode: 2 });
  const updated = showSchema.parse(
    await success(ctx.client, "update_progress", {
      provider: "tmdb",
      provider_id: "tv:111110",
      season: 1,
      episode: 8,
    }),
  );
  assert.equal(updated.id, liveAction.id);
  assert.equal(updated.episode, 8);
});

test("rejects invalid progress and statuses at MCP and repository layers while keeping saved row intact", async (t) => {
  const ctx = await connect(t);
  if (!ctx) return;

  await success(ctx.client, "add_show", { title: "Dune", show_type: "movies", genre: "sci_fi", release_year: 2021 });
  const before = await success(ctx.client, "my_list");
  await rejectTool(ctx.client, "add_show", { title: "   ", show_type: "movies" });
  await rejectTool(ctx.client, "add_show", { title: "Another title", show_type: "movies", genre: "shonen" });
  await rejectTool(ctx.client, "add_show", { title: "Negative ep", show_type: "movies", episode: -1 });
  await rejectTool(ctx.client, "update_progress", { title: "Dune", season: -2, episode: 1 });
  await rejectTool(ctx.client, "update_progress", { title: "Dune", season: 1, episode: -3 });
  await rejectTool(ctx.client, "update_progress", { title: "Dune", season: 1, episode: 2, status: "banana" });
  await rejectTool(ctx.client, "rate_show", { title: "Dune", rating: 11 });
  await rejectTool(ctx.client, "set_status", { entry_id: 999, status: "On Hold" });
  await rejectTool(ctx.client, "set_status", { title: "Dune", status: "banana" });

  const direct = ctx.watchlist.forOwner("local");
  await assert.rejects(() => direct.update({ title: "Dune" }, { episode: -4 }), WatchlistError);
  await assert.rejects(() => direct.update({ title: "Dune" }, { status: "banana" as never }), WatchlistError);
  await assert.rejects(() => direct.logProgress({ title: "Dune" }, { season: 1, episode: -2 }), WatchlistError);

  assert.deepEqual(await success(ctx.client, "my_list"), before);
});

test("enforces authenticated per-user isolation in PostgreSQL Supabase OAuth mode", async (t) => {
  const supa = await createSupabaseTestAuth();
  const aliceId = "11111111-1111-4111-8111-111111111111";
  const bobId = "22222222-2222-4222-8222-222222222222";
  const aliceToken = await supa.signToken({ sub: aliceId });
  const bobToken = await supa.signToken({ sub: bobId });
  const oauthProtectedResource = buildProtectedResourceMetadata("https://mcp.example.com", supa.supabaseUrl);

  const server = await setupServer(t, {
    http: {
      authenticator: supa.authenticator,
      oauthProtectedResource,
    },
  });
  if (!server) return;

  const discoveryRes = await fetch(new URL("/.well-known/oauth-protected-resource", server.url));
  assert.equal(discoveryRes.status, 200);
  assert.deepEqual(await discoveryRes.json(), oauthProtectedResource);

  const unauthRes = await fetch(server.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(unauthRes.status, 401);
  assert(
    unauthRes.headers.get("www-authenticate")?.includes(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
    ),
  );

  const alice = await connectClient(t, server.url, aliceToken);
  const bob = await connectClient(t, server.url, bobToken);

  assert.deepEqual(await success(alice, "whoami"), { owner_id: aliceId, auth_mode: "supabase" });
  assert.deepEqual(await success(bob, "whoami"), { owner_id: bobId, auth_mode: "supabase" });

  const aliceShow = await success(alice, "add_show", {
    title: "Attack on Titan",
    show_type: "anime",
    genre: "shonen",
    release_year: 2013,
    status: "Watching",
    season: 3,
    episode: 9,
  });
  await success(alice, "update_progress", { entry_id: aliceShow.id, season: 3, episode: 10 });

  const bobShow = await success(bob, "add_show", {
    title: "Attack on Titan",
    show_type: "anime",
    genre: "seinen",
    release_year: 2013,
    status: "Plan to Watch",
  });
  assert.notEqual(aliceShow.id, bobShow.id);

  await rejectTool(bob, "get_show", { entry_id: aliceShow.id });
  await rejectTool(bob, "undo_progress", { entry_id: aliceShow.id });
  await rejectTool(bob, "watch_history", { entry_id: aliceShow.id });
  await rejectTool(bob, "delete_show", { entry_id: aliceShow.id });
  assert.equal((await success(bob, "watch_history")).total, 0);

  const aliceStats = watchlistStatsSchema.parse(await success(alice, "watchlist_stats"));
  const bobStats = watchlistStatsSchema.parse(await success(bob, "watchlist_stats"));
  assert.equal(aliceStats.pre_history_episodes, 9);
  assert.equal(aliceStats.logged_episodes_watched, 1);
  assert.equal(aliceStats.total_episodes_watched, 10);
  assert.equal(bobStats.total_episodes_watched, 0);
});

test("handles full CRUD, stats, resources, and prompts against Postgres", async (t) => {
  const ctx = await connect(t);
  if (!ctx) return;

  const { id } = await success(ctx.client, "add_show", {
    title: "Shōgun",
    show_type: "anime",
    release_year: 2024,
    status: "Completed",
    notes: "Great miniseries",
  });
  const progress = await success(ctx.client, "update_progress", {
    title: " SHŌGUN ",
    season: 0,
    episode: 3,
  });
  assert.equal(progress.status, "Completed");

  const paused = showSchema.parse(await success(ctx.client, "set_status", { entry_id: id, status: "On Hold" }));
  assert.deepEqual([paused.season, paused.episode, paused.status], [0, 3, "On Hold"]);

  await new Promise((resolve) => setTimeout(resolve, 10));
  const rated = showSchema.parse(await success(ctx.client, "rate_show", { entry_id: id, rating: 0 }));
  assert.deepEqual([rated.rating, rated.status, rated.episode], [0, "On Hold", 3]);
  assert(rated.last_updated > paused.last_updated);

  const edited = showSchema.parse(await success(ctx.client, "update_show", {
    entry_id: id,
    genre: "seinen",
    notes: null,
  }));
  assert.equal(edited.genre, "seinen");
  assert.equal(edited.notes, null);

  const stats = watchlistStatsSchema.parse(await success(ctx.client, "watchlist_stats"));
  assert.equal(stats.total_shows, 1);
  assert.equal(stats.rated_shows, 1);
  assert.equal(stats.average_rating, 0);
  assert.equal(stats.corrections_logged, 1);
  assert.equal(stats.logged_episodes_watched, 0);
  assert.equal(stats.pre_history_episodes, 3);
  assert.equal(stats.total_episodes_watched, 3);
  assert.equal(stats.undated_progress.length, 1);

  const showResource = await ctx.client.readResource({ uri: `binge://shows/${id}` });
  assert("text" in showResource.contents[0]);
  assert.equal(showSchema.parse(JSON.parse(showResource.contents[0].text)).id, id);

  const historyResource = await ctx.client.readResource({ uri: "binge://history" });
  assert("text" in historyResource.contents[0]);
  assert.equal(JSON.parse(historyResource.contents[0].text).total, 1);

  const prompt = await ctx.client.getPrompt({ name: "watchlist_review", arguments: {} });
  assert.equal(prompt.messages.length, 1);

  const deleted = await success(ctx.client, "delete_show", { entry_id: id });
  assert.equal(deleted.status, "Deleted");
  await rejectTool(ctx.client, "get_show", { entry_id: id });
});

test("restricts HTTP to local MCP endpoint, handles CORS preflight, and exposes GET /health", async (t) => {
  const server = await setupServer(t, {
    http: {
      allowedOrigins: ["https://allowed-client.example.com"],
    },
  });
  if (!server) return;

  assert.equal((await fetch(server.url, { headers: { Origin: "https://example.com" } })).status, 403);
  assert.equal((await fetch(new URL("/elsewhere", server.url))).status, 404);
  assert.equal((await fetch(server.url)).status, 405);

  const preflight = await fetch(server.url, {
    method: "OPTIONS",
    headers: {
      Origin: "https://allowed-client.example.com",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "Authorization, Content-Type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://allowed-client.example.com");
  assert.equal(preflight.headers.get("access-control-allow-methods"), "POST, OPTIONS");

  const healthRes = await fetch(new URL("/health", server.url));
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { status: "ok", database: "connected" });
  assert.equal((await fetch(new URL("/health", server.url), { method: "POST" })).status, 405);
});
