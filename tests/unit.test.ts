import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  Authenticator,
  buildProtectedResourceMetadata,
  buildSupabaseIssuer,
  buildSupabaseJwksUrl,
  type AuthMode,
} from "../src/auth.js";
import {
  mapTmdbGenresToTaxonomy,
  parseTmdbProviderId,
  TmdbCatalogProvider,
  type CatalogProvider,
} from "../src/catalog.js";
import { loadConfig } from "../src/config.js";
import { extractSchemaFromUrl } from "../src/db.js";
import {
  catalogSearchResultSchema,
  cleanTitle,
  matchSearchResultSchema,
  MAX_EPISODE,
  MAX_SEASON,
  parseLoggedAt,
  showSchema,
  titleKey,
  VALID_STATUSES,
  validateAddShowInput,
  validateStatus,
  validateUpdateShowChanges,
  watchEventSchema,
  WatchlistError,
  watchlistStatsSchema,
} from "../src/models.js";
import { createMcpServer } from "../src/server.js";
import {
  createMockTmdbCatalog,
  createSupabaseTestAuth,
  MemoryMultiUserWatchlist,
  testTaxonomy as taxonomy,
} from "./helpers.js";

async function connectInMemory(
  t: TestContext,
  options?: {
    store?: MemoryMultiUserWatchlist;
    ownerId?: string;
    authMode?: AuthMode;
    catalog?: CatalogProvider;
  },
) {
  const backing = options?.store ?? new MemoryMultiUserWatchlist();
  const scoped = backing.forOwner(options?.ownerId ?? "local");
  const server = createMcpServer(scoped, taxonomy, {
    authMode: options?.authMode ?? "personal",
    catalog: options?.catalog,
  });
  const client = new Client({ name: "bingetracker-unit-tests", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  t.after(async () => {
    await client.close();
    await server.close();
  });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, backing, scoped };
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

test("validates configuration, Supabase auth settings, TMDB settings, guardrails, and database schema extraction", () => {
  const cfg = loadConfig({ DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/db" });
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.port, 8000);
  assert.equal(cfg.authMode, "personal");
  assert.equal(cfg.defaultOwnerId, "local");
  assert.equal(cfg.supabaseUrl, undefined);
  assert.equal(cfg.publicBaseUrl, undefined);
  assert.deepEqual(cfg.supabaseJwtAudience, ["authenticated"]);
  assert.equal(cfg.rateLimitMaxRequests, 120);
  assert.equal(cfg.rateLimitWindowMs, 60_000);
  assert.equal(cfg.tmdbReadAccessToken, undefined);

  const shared = loadConfig({
    HOST: "0.0.0.0",
    PORT: "3001",
    DATABASE_URL: "postgres://postgres.ref:pass@aws-0-us-east-1.pooler.supabase.com:6543/postgres?pgbouncer=true&schema=custom",
    DIRECT_URL: "postgresql://postgres.ref:pass@aws-0-us-east-1.pooler.supabase.com:5432/postgres",
    AUTH_MODE: "supabase",
    SUPABASE_URL: "https://myproj.supabase.co/auth/v1/",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_demo_123",
    SUPABASE_JWT_AUDIENCE: "authenticated, https://mcp.example.com/mcp",
    PUBLIC_BASE_URL: "https://mcp.example.com/mcp/",
    ALLOWED_ORIGINS: "https://app.example.com",
    RATE_LIMIT_MAX_REQUESTS: "60",
    RATE_LIMIT_WINDOW_MS: "30000",
    TMDB_READ_ACCESS_TOKEN: "tmdb-token-xyz",
    TMDB_BASE_URL: "https://api.themoviedb.org/3/",
  });
  assert.equal(shared.host, "0.0.0.0");
  assert.equal(shared.port, 3001);
  assert.equal(shared.authMode, "supabase");
  assert.equal(shared.supabaseUrl, "https://myproj.supabase.co");
  assert.equal(shared.supabasePublishableKey, "sb_publishable_demo_123");
  assert.deepEqual(shared.supabaseJwtAudience, ["authenticated", "https://mcp.example.com/mcp"]);
  assert.equal(shared.publicBaseUrl, "https://mcp.example.com");
  assert.equal(shared.directUrl, "postgresql://postgres.ref:pass@aws-0-us-east-1.pooler.supabase.com:5432/postgres");
  assert.equal(shared.rateLimitMaxRequests, 60);
  assert.equal(shared.rateLimitWindowMs, 30_000);
  assert.deepEqual(shared.allowedOrigins, ["https://app.example.com"]);
  assert.equal(shared.tmdbReadAccessToken, "tmdb-token-xyz");
  assert.equal(shared.tmdbBaseUrl, "https://api.themoviedb.org/3");
  assert.equal(extractSchemaFromUrl(shared.databaseUrl), "custom");
  assert.equal(extractSchemaFromUrl("invalid-url"), undefined);
  assert.equal(buildSupabaseIssuer(shared.supabaseUrl!), "https://myproj.supabase.co/auth/v1");
  assert.equal(
    buildSupabaseJwksUrl(shared.supabaseUrl!).toString(),
    "https://myproj.supabase.co/auth/v1/.well-known/jwks.json",
  );
  assert.deepEqual(buildProtectedResourceMetadata(shared.publicBaseUrl!, shared.supabaseUrl!), {
    resource: "https://mcp.example.com/mcp",
    authorization_servers: ["https://myproj.supabase.co/auth/v1"],
    bearer_methods_supported: ["header"],
    scopes_supported: ["openid", "email", "profile"],
  });

  const localSupabase = loadConfig({
    DATABASE_URL: "postgresql://localhost/db",
    AUTH_MODE: "supabase",
    SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_ANON_KEY: "legacy-anon-key",
    PUBLIC_BASE_URL: "http://127.0.0.1:8000",
  });
  assert.equal(localSupabase.supabasePublishableKey, "legacy-anon-key");

  assert.throws(
    () => loadConfig({ HOST: "0.0.0.0", DATABASE_URL: "postgresql://localhost/db" }),
    /non-loopback host/i,
  );
  assert.throws(
    () => loadConfig({ AUTH_MODE: "supabase", DATABASE_URL: "postgresql://localhost/db" }),
    /SUPABASE_URL/i,
  );
  assert.throws(
    () =>
      loadConfig({
        AUTH_MODE: "supabase",
        SUPABASE_URL: "https://myproj.supabase.co",
        DATABASE_URL: "postgresql://localhost/db",
      }),
    /PUBLIC_BASE_URL/i,
  );
  assert.throws(
    () =>
      loadConfig({
        AUTH_MODE: "supabase",
        SUPABASE_URL: "https://myproj.supabase.co",
        PUBLIC_BASE_URL: "http://mcp.example.com",
        DATABASE_URL: "postgresql://localhost/db",
      }),
    /https:\/\//i,
  );
  assert.throws(
    () => loadConfig({ DATABASE_URL: "postgresql://localhost/db", DIRECT_URL: "mysql://localhost/db" }),
    /DIRECT_URL/i,
  );
  assert.throws(
    () => loadConfig({ DATABASE_URL: "postgresql://localhost/db", TMDB_BASE_URL: "ftp://bad.example" }),
    /TMDB_BASE_URL/i,
  );
  assert.throws(
    () => loadConfig({ DATABASE_URL: "postgresql://localhost/db", RATE_LIMIT_MAX_REQUESTS: "0" }),
    /RATE_LIMIT_MAX_REQUESTS/i,
  );
  assert.throws(
    () => loadConfig({ DATABASE_URL: "postgresql://localhost/db", RATE_LIMIT_WINDOW_MS: "100" }),
    /RATE_LIMIT_WINDOW_MS/i,
  );
  assert.throws(() => loadConfig({}), /DATABASE_URL/i);
  assert.throws(() => loadConfig({ DATABASE_URL: "sqlite://binge.db" }), /postgresql:\/\//i);
  assert.throws(() => loadConfig({ DATABASE_URL: "postgresql://localhost/db", PORT: "70000" }), /PORT/i);
});

test("authenticates personal mode and Supabase OAuth 2.1 ES256 JWTs via JWKS cleanly", async () => {
  const personal = new Authenticator({ mode: "personal", defaultOwnerId: "utkarsh" });
  assert.deepEqual(await personal.authenticate(undefined), {
    ok: true,
    identity: { ownerId: "utkarsh", authMode: "personal" },
  });
  assert.equal((await personal.authenticate("Bearer bogus-token-value-1234")).ok, false);

  const supa = await createSupabaseTestAuth();
  const aliceId = "11111111-1111-4111-8111-111111111111";
  const bobId = "22222222-2222-4222-8222-222222222222";

  assert.equal((await supa.authenticator.authenticate(undefined)).ok, false);
  assert.equal((await supa.authenticator.authenticate("Basic dXNlcjpwYXNz")).ok, false);
  assert.equal((await supa.authenticator.authenticate("Bearer not-a-jwt")).ok, false);

  const aliceToken = await supa.signToken({
    sub: aliceId,
    clientId: "client-claude-desktop",
    scope: "openid email profile",
  });
  assert.deepEqual(await supa.authenticator.authenticate(`Bearer ${aliceToken}`), {
    ok: true,
    identity: {
      ownerId: aliceId,
      authMode: "supabase",
      clientId: "client-claude-desktop",
      scope: "openid email profile",
    },
  });

  const bobToken = await supa.signToken({ sub: bobId });
  assert.deepEqual(await supa.authenticator.authenticate(`bearer ${bobToken}`), {
    ok: true,
    identity: { ownerId: bobId, authMode: "supabase" },
  });

  const expired = await supa.signToken({ sub: aliceId, expiresIn: "-5m" });
  const expiredRes = await supa.authenticator.authenticate(`Bearer ${expired}`);
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) {
    assert.equal(expiredRes.errorCode, "invalid_token");
    assert.match(expiredRes.message, /expired/i);
  }

  const wrongIssuer = await supa.signToken({ sub: aliceId, iss: "https://other.supabase.co/auth/v1" });
  assert.equal((await supa.authenticator.authenticate(`Bearer ${wrongIssuer}`)).ok, false);

  const wrongAudience = await supa.signToken({ sub: aliceId, aud: "wrong-audience" });
  assert.equal((await supa.authenticator.authenticate(`Bearer ${wrongAudience}`)).ok, false);

  const missingSub = await supa.signToken({ sub: null });
  assert.equal((await supa.authenticator.authenticate(`Bearer ${missingSub}`)).ok, false);

  const wrongKey = await supa.signWithWrongKey(aliceId);
  assert.equal((await supa.authenticator.authenticate(`Bearer ${wrongKey}`)).ok, false);

  const hs256Token = await supa.signSymmetricHs256(aliceId);
  assert.equal((await supa.authenticator.authenticate(`Bearer ${hs256Token}`)).ok, false);
});

test("preserves exact title capitalization, rejects blanks, and validates dates, progress, statuses, years, and providers", () => {
  assert.equal(cleanTitle("  Attack   on   Titan "), "Attack on Titan");
  assert.equal(cleanTitle("  iOS   Devlog  "), "iOS Devlog");
  assert.equal(cleanTitle("  IMDb's   Re:ZERO  "), "IMDb's Re:ZERO");
  assert.equal(titleKey("  Ｓｈōｇｕｎ  "), titleKey("shōgun"));

  assert.equal(parseLoggedAt("2026-12-19").toISOString(), "2026-12-19T00:00:00.000Z");
  assert.equal(parseLoggedAt("2026-12-19T14:30:00Z").toISOString(), "2026-12-19T14:30:00.000Z");
  assert.throws(() => parseLoggedAt("2026-02-31"), WatchlistError);
  assert.throws(() => parseLoggedAt("not-a-date"), WatchlistError);

  assert.deepEqual(parseTmdbProviderId("tv:37854"), { format: "tv", numericId: 37854 });
  assert.deepEqual(parseTmdbProviderId("movie:438631"), { format: "movie", numericId: 438631 });
  assert.throws(() => parseTmdbProviderId("37854"), WatchlistError);
  assert.throws(() => parseTmdbProviderId("person:12"), WatchlistError);
  assert.throws(() => parseTmdbProviderId("tv:0"), WatchlistError);

  assert.deepEqual(mapTmdbGenresToTaxonomy("tv", [16, 10759], "ja", ["JP"], taxonomy), {
    mediaType: "anime",
    genre: "shonen",
  });
  assert.deepEqual(mapTmdbGenresToTaxonomy("tv", [10759, 10765], "en", ["US"], taxonomy), {
    mediaType: "tv_series",
    genre: "sci_fi_fantasy",
  });
  assert.deepEqual(mapTmdbGenresToTaxonomy("movie", [878, 12], "en", ["US"], taxonomy), {
    mediaType: "movies",
    genre: "sci_fi",
  });
  assert.deepEqual(mapTmdbGenresToTaxonomy("movie", [99, 36], "en", ["US"], taxonomy), {
    mediaType: "documentary",
    genre: "history",
  });

  for (const status of VALID_STATUSES) {
    assert.equal(validateStatus(status), status);
  }
  assert.throws(() => validateStatus("banana"), WatchlistError);
  assert.throws(() => validateStatus("watching"), WatchlistError);
  assert.throws(() => validateStatus(""), WatchlistError);

  assert.throws(
    () => validateAddShowInput({ title: "   \t\n ", mediaType: "anime", genre: "shonen", status: "Watching" }),
    WatchlistError,
  );
  assert.throws(
    () => validateAddShowInput({ title: "AOT", mediaType: "anime", genre: "shonen", status: "banana" as never }),
    WatchlistError,
  );
  assert.throws(
    () => validateAddShowInput({ title: "AOT", mediaType: "anime", genre: "shonen", status: "Watching", episode: -1 }),
    WatchlistError,
  );
  assert.throws(
    () => validateAddShowInput({ title: "AOT", mediaType: "anime", genre: "shonen", status: "Watching", season: -2 }),
    WatchlistError,
  );
  assert.throws(
    () => validateAddShowInput({ title: "AOT", mediaType: "anime", genre: "shonen", status: "Watching", releaseYear: 1800 }),
    WatchlistError,
  );
  assert.throws(
    () => validateAddShowInput({ title: "AOT", mediaType: "anime", genre: "shonen", status: "Watching", provider: "tmdb" }),
    WatchlistError,
  );
  assert.throws(() => validateUpdateShowChanges({ episode: -5 }), WatchlistError);
  assert.throws(() => validateUpdateShowChanges({ season: 1.5 }), WatchlistError);
  assert.throws(() => validateUpdateShowChanges({ season: MAX_SEASON + 1 }), WatchlistError);
  assert.throws(() => validateUpdateShowChanges({ episode: MAX_EPISODE + 1 }), WatchlistError);
  assert.throws(() => validateUpdateShowChanges({ status: "banana" as never }), WatchlistError);
  assert.throws(() => validateUpdateShowChanges({ rating: Number.NaN }), WatchlistError);
  assert.throws(() => validateUpdateShowChanges({ provider: null }), WatchlistError);
  assert.throws(() => validateUpdateShowChanges({ providerId: null }), WatchlistError);
  assert.deepEqual(validateUpdateShowChanges({ provider: null, providerId: null }), {
    provider: null,
    providerId: null,
  });
  assert.deepEqual(validateUpdateShowChanges({ season: 0, episode: 0, rating: 0, status: "Watching" }), {
    season: 0,
    episode: 0,
    rating: 0,
    status: "Watching",
  });
});

test("computes history-based statistics without dropping across seasons and preserves undated pre-upgrade progress", async (t) => {
  const fixedNow = new Date("2026-12-23T12:00:00.000Z");
  const store = new MemoryMultiUserWatchlist({ now: () => fixedNow });
  const { client } = await connectInMemory(t, { store });

  const preUpgrade = await success(client, "add_show", {
    title: "Pre-Upgrade Show",
    show_type: "anime",
    genre: "shonen",
    status: "Watching",
    season: 2,
    episode: 1,
  });

  const statsBeforeLogging = watchlistStatsSchema.parse(await success(client, "watchlist_stats"));
  assert.equal(statsBeforeLogging.logged_episodes_watched, 0);
  assert.equal(statsBeforeLogging.episodes_watched_this_week, 0);
  assert.equal(statsBeforeLogging.pre_history_episodes, 1);
  assert.equal(statsBeforeLogging.total_episodes_watched, 1);
  assert.deepEqual(statsBeforeLogging.undated_progress, [
    {
      show_id: preUpgrade.id,
      title: "Pre-Upgrade Show",
      starting_season: 2,
      starting_episode: 1,
      current_season: 2,
      current_episode: 1,
      status: "Watching",
    },
  ]);

  const seasonal = await success(client, "add_show", {
    title: "Seasonal Series",
    show_type: "tv_series",
    genre: "sci_fi_fantasy",
    status: "Watching",
    season: 1,
    episode: 12,
  });

  const movedToSeason2 = await success(client, "update_progress", {
    entry_id: seasonal.id,
    season: 2,
    episode: 1,
    watch_type: "first_watch",
    logged_at: "2026-12-22T18:00:00Z",
  });
  assert.equal(showSchema.parse(movedToSeason2).episode, 1);

  await success(client, "update_progress", {
    entry_id: seasonal.id,
    season: 1,
    episode: 1,
    watch_type: "rewatch",
    logged_at: "2026-12-21T18:00:00Z",
  });

  await success(client, "update_progress", {
    entry_id: seasonal.id,
    season: 2,
    episode: 2,
    watch_type: "first_watch",
    logged_at: "2026-12-01T18:00:00Z",
  });

  await success(client, "add_show", {
    title: "Finished Film",
    show_type: "movies",
    genre: "sci_fi",
    status: "Completed",
  });

  const stats = watchlistStatsSchema.parse(await success(client, "watchlist_stats"));
  assert.equal(stats.total_shows, 3);
  assert.equal(stats.completed_titles, 1);
  assert.equal(stats.first_watch_episodes, 2);
  assert.equal(stats.rewatches, 1);
  assert.equal(stats.logged_episodes_watched, 3);
  assert.equal(stats.episodes_watched_this_week, 2);
  assert.equal(stats.pre_history_episodes, 13);
  assert.equal(stats.total_episodes_watched, 16);
  assert.equal(stats.undated_progress.length, 2);

  await success(client, "undo_progress", { entry_id: seasonal.id });
  const afterUndo = watchlistStatsSchema.parse(await success(client, "watchlist_stats"));
  assert.equal(afterUndo.first_watch_episodes, 1);
  assert.equal(afterUndo.logged_episodes_watched, 2);
  assert.equal(afterUndo.total_episodes_watched, 15);
});

test("handles correction edge cases accurately in computeWatchlistStats", async (t) => {
  const fixedNow = new Date("2026-12-23T12:00:00.000Z");
  const store = new MemoryMultiUserWatchlist({ now: () => fixedNow });
  const { client } = await connectInMemory(t, { store });

  const correctedUp = await success(client, "add_show", {
    title: "Corrected From Default",
    show_type: "anime",
    genre: "shonen",
    status: "Watching",
  });
  await success(client, "update_progress", {
    entry_id: correctedUp.id,
    season: 2,
    episode: 5,
    watch_type: "correction",
  });

  const statsAfterUp = watchlistStatsSchema.parse(await success(client, "watchlist_stats"));
  assert.equal(statsAfterUp.corrections_logged, 1);
  assert.equal(statsAfterUp.logged_episodes_watched, 0);
  assert.equal(statsAfterUp.pre_history_episodes, 5);
  assert.equal(statsAfterUp.total_episodes_watched, 5);
  assert.deepEqual(statsAfterUp.undated_progress, [
    {
      show_id: correctedUp.id,
      title: "Corrected From Default",
      starting_season: 2,
      starting_episode: 5,
      current_season: 2,
      current_episode: 5,
      status: "Watching",
    },
  ]);

  await success(client, "update_progress", {
    entry_id: correctedUp.id,
    season: 2,
    episode: 6,
    watch_type: "first_watch",
    logged_at: "2026-12-22T12:00:00Z",
  });

  const correctedDown = await success(client, "add_show", {
    title: "Typo Corrected Down",
    show_type: "tv_series",
    genre: "sci_fi_fantasy",
    status: "Watching",
    season: 1,
    episode: 12,
  });
  await success(client, "update_progress", {
    entry_id: correctedDown.id,
    season: 1,
    episode: 10,
    watch_type: "correction",
  });

  const correctedToZero = await success(client, "add_show", {
    title: "Corrected To Zero",
    show_type: "movies",
    genre: "sci_fi",
    status: "Plan to Watch",
    season: 1,
    episode: 4,
  });
  await success(client, "update_progress", {
    entry_id: correctedToZero.id,
    season: 1,
    episode: 0,
    watch_type: "correction",
  });

  const undoneThenCorrected = await success(client, "add_show", {
    title: "Undone Then Corrected",
    show_type: "anime",
    genre: "seinen",
    status: "Watching",
    season: 1,
    episode: 12,
  });
  await success(client, "update_progress", {
    entry_id: undoneThenCorrected.id,
    season: 1,
    episode: 13,
    watch_type: "first_watch",
    logged_at: "2026-12-22T12:00:00Z",
  });
  await success(client, "undo_progress", { entry_id: undoneThenCorrected.id });
  await success(client, "update_progress", {
    entry_id: undoneThenCorrected.id,
    season: 1,
    episode: 10,
    watch_type: "correction",
  });

  const combined = watchlistStatsSchema.parse(await success(client, "watchlist_stats"));
  assert.equal(combined.first_watch_episodes, 1);
  assert.equal(combined.logged_episodes_watched, 1);
  assert.equal(combined.corrections_logged, 4);
  assert.equal(combined.pre_history_episodes, 25);
  assert.equal(combined.total_episodes_watched, 26);
  assert.deepEqual(
    combined.undated_progress.map((entry) => [
      entry.title,
      entry.starting_season,
      entry.starting_episode,
      entry.current_season,
      entry.current_episode,
    ]),
    [
      ["Corrected From Default", 2, 5, 2, 6],
      ["Typo Corrected Down", 1, 10, 1, 10],
      ["Undone Then Corrected", 1, 10, 1, 10],
    ],
  );
});

test("discovers all 16 tools, server instructions, 3 static resources, resource template, and 3 prompts", async (t) => {
  const { client } = await connectInMemory(t, { catalog: createMockTmdbCatalog() });

  const instructions = client.getInstructions();
  assert(instructions && instructions.includes("search_catalog") && instructions.includes("undo_progress"));

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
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
  assert.equal(tools.find((tool) => tool.name === "search_catalog")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "search_catalog")?.annotations?.openWorldHint, true);
  assert.equal(tools.find((tool) => tool.name === "watch_history")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "delete_show")?.annotations?.destructiveHint, true);

  assert.deepEqual(await success(client, "whoami"), { owner_id: "local", auth_mode: "personal" });

  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((res) => res.uri).sort(), [
    "binge://categories",
    "binge://history",
    "binge://stats",
  ]);

  const { resourceTemplates } = await client.listResourceTemplates();
  assert.deepEqual(resourceTemplates.map((tpl) => tpl.uriTemplate), ["binge://shows/{id}"]);

  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((prompt) => prompt.name).sort(), [
    "confirm_media",
    "recommend_next",
    "watchlist_review",
  ]);
});

test("searches TMDB catalog for unsaved titles, saves chosen provider ID automatically, and keeps manual fallback", async (t) => {
  const { client } = await connectInMemory(t, { catalog: createMockTmdbCatalog() });

  const searchRes = catalogSearchResultSchema.parse(
    await success(client, "search_catalog", { query: "One Piece" }),
  );
  assert.equal(searchRes.provider, "tmdb");
  assert.equal(searchRes.needs_confirmation, true);
  assert.equal(searchRes.candidates.length, 2);
  assert.deepEqual(
    searchRes.candidates.map((c) => [c.title, c.release_year, c.format, c.provider_id, c.suggested_media_type, c.suggested_genre]),
    [
      ["One Piece", 1999, "tv", "tv:37854", "anime", "shonen"],
      ["One Piece", 2023, "tv", "tv:111110", "tv_series", "sci_fi_fantasy"],
    ],
  );
  assert(searchRes.follow_up_question?.includes("1999"));
  assert(searchRes.follow_up_question?.includes("2023"));
  assert.equal(searchRes.candidates[0].already_in_watchlist, false);

  const savedAnime = await success(client, "add_from_catalog", {
    provider: "tmdb",
    provider_id: "tv:37854",
    status: "Watching",
  });
  const animeShow = showSchema.parse(savedAnime.show);
  assert.equal(animeShow.title, "One Piece");
  assert.equal(animeShow.type, "anime");
  assert.equal(animeShow.genre, "shonen");
  assert.equal(animeShow.release_year, 1999);
  assert.equal(animeShow.provider, "tmdb");
  assert.equal(animeShow.provider_id, "tv:37854");

  await rejectTool(client, "add_from_catalog", { provider: "tmdb", provider_id: "tv:37854" });

  const searchAgain = catalogSearchResultSchema.parse(
    await success(client, "search_catalog", { query: "One Piece" }),
  );
  assert.equal(searchAgain.candidates[0].already_in_watchlist, true);
  assert.equal(searchAgain.candidates[0].existing_entry_id, animeShow.id);
  assert.equal(searchAgain.candidates[1].already_in_watchlist, false);

  const savedLiveAction = await success(client, "add_from_catalog", {
    provider: "tmdb",
    provider_id: "tv:111110",
    genre: "action_adventure",
  });
  const liveShow = showSchema.parse(savedLiveAction.show);
  assert.equal(liveShow.type, "tv_series");
  assert.equal(liveShow.genre, "action_adventure");
  assert.equal(liveShow.release_year, 2023);
  assert.equal(liveShow.provider_id, "tv:111110");

  const duneSearch = catalogSearchResultSchema.parse(
    await success(client, "search_catalog", { query: "Dune", media_type: "movies", release_year: 2021 }),
  );
  assert.equal(duneSearch.candidates.length, 1);
  assert.equal(duneSearch.candidates[0].provider_id, "movie:438631");

  const missingSearch = catalogSearchResultSchema.parse(
    await success(client, "search_catalog", { query: "Obscure Local Indie Film" }),
  );
  assert.equal(missingSearch.candidates.length, 0);
  assert(missingSearch.follow_up_question?.includes("add_show"));

  const manual = await success(client, "add_show", {
    title: "Obscure Local Indie Film",
    show_type: "movies",
    genre: "other",
  });
  assert.equal(showSchema.parse(manual.show).provider, null);

  await rejectTool(client, "add_from_catalog", { provider: "tmdb", provider_id: "tv:999999" });
  await rejectTool(client, "add_from_catalog", { provider: "tmdb", provider_id: "bad-id" });
});

test("search_catalog detects already_in_watchlist accurately even with more than 200 saved provider entries", async (t) => {
  const { client, scoped } = await connectInMemory(t, { catalog: createMockTmdbCatalog() });

  const oldest = await scoped.add({
    title: "One Piece",
    mediaType: "anime",
    genre: "shonen",
    status: "Watching",
    releaseYear: 1999,
    provider: "tmdb",
    providerId: "tv:37854",
  });

  for (let i = 1; i <= 205; i += 1) {
    await scoped.add({
      title: `Saved TMDB Entry ${i}`,
      mediaType: "movies",
      genre: "other",
      status: "Plan to Watch",
      releaseYear: 2020,
      provider: "tmdb",
      providerId: `movie:${900000 + i}`,
    });
  }

  const searchRes = catalogSearchResultSchema.parse(
    await success(client, "search_catalog", { query: "One Piece" }),
  );
  assert.equal(searchRes.candidates.length, 2);
  assert.equal(searchRes.candidates[0].provider_id, "tv:37854");
  assert.equal(searchRes.candidates[0].already_in_watchlist, true);
  assert.equal(searchRes.candidates[0].existing_entry_id, oldest.id);
  assert.equal(searchRes.candidates[1].provider_id, "tv:111110");
  assert.equal(searchRes.candidates[1].already_in_watchlist, false);
  assert.equal(searchRes.candidates[1].existing_entry_id, null);
});

test("reports helpful error when catalog is unconfigured and handles TMDB HTTP failures cleanly", async (t) => {
  const unconfigured = await connectInMemory(t);
  const res = await rejectTool(unconfigured.client, "search_catalog", { query: "One Piece" });
  const text = (res.content as Array<{ text: string }>)[0].text;
  assert(text.includes("TMDB_READ_ACCESS_TOKEN") && text.includes("add_show"));

  const manual = await success(unconfigured.client, "add_show", {
    title: "Manual Entry",
    show_type: "anime",
  });
  assert.equal(showSchema.parse(manual.show).title, "Manual Entry");

  let observedUrl = "";
  const apiKeyProvider = new TmdbCatalogProvider({
    apiKey: "v3-secret-key",
    taxonomy,
    fetchImpl: async (input) => {
      observedUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Response("{}", { status: 401 });
    },
  });
  await assert.rejects(() => apiKeyProvider.search({ query: "Dune" }), /TMDB authentication failed/);
  assert(observedUrl.includes("api_key=v3-secret-key"));
});

test("logs episode history with first_watch/rewatch/correction, deduplicates retries, and supports undo with visible audit trail", async (t) => {
  const { client } = await connectInMemory(t);

  const { id } = await success(client, "add_show", {
    title: "Attack on Titan",
    show_type: "anime",
    genre: "shonen",
    release_year: 2013,
    status: "Plan to Watch",
  });

  const step1 = await success(client, "update_progress", {
    entry_id: id,
    season: 1,
    episode: 6,
    status: "Watching",
    watch_type: "first_watch",
    logged_at: "2026-12-18T19:00:00Z",
    idempotency_key: "req-ep6",
  });
  assert.equal(step1.deduplicated, false);
  const ev1 = watchEventSchema.parse(step1.event);
  assert.equal(ev1.event_type, "first_watch");
  assert.equal(ev1.previous_episode, 0);
  assert.equal(ev1.previous_status, "Plan to Watch");

  const step2 = await success(client, "update_progress", {
    entry_id: id,
    season: 1,
    episode: 7,
    idempotency_key: "req-ep7",
  });
  assert.equal(step2.deduplicated, false);
  const ev2 = watchEventSchema.parse(step2.event);
  assert.equal(ev2.event_type, "first_watch");
  assert.equal(ev2.previous_episode, 6);

  const retryWithKey = await success(client, "update_progress", {
    entry_id: id,
    season: 1,
    episode: 7,
    idempotency_key: "req-ep7",
  });
  assert.equal(retryWithKey.deduplicated, true);
  assert.equal(watchEventSchema.parse(retryWithKey.event).id, ev2.id);

  const retryWithoutKey = await success(client, "update_progress", {
    entry_id: id,
    season: 1,
    episode: 7,
  });
  assert.equal(retryWithoutKey.deduplicated, true);
  assert.equal(watchEventSchema.parse(retryWithoutKey.event).id, ev2.id);

  const rewatch = await success(client, "update_progress", {
    entry_id: id,
    season: 1,
    episode: 7,
    watch_type: "rewatch",
    logged_at: "2026-12-19",
    note: "Rewatched with friends",
  });
  assert.equal(rewatch.deduplicated, false);
  const ev3 = watchEventSchema.parse(rewatch.event);
  assert.equal(ev3.event_type, "rewatch");
  assert.equal(ev3.note, "Rewatched with friends");
  assert.equal(ev3.logged_at, "2026-12-19T00:00:00.000Z");

  const correction = await success(client, "update_progress", {
    entry_id: id,
    season: 1,
    episode: 5,
    note: "Actually stopped at episode 5",
  });
  assert.equal(correction.deduplicated, false);
  const ev4 = watchEventSchema.parse(correction.event);
  assert.equal(ev4.event_type, "correction");
  assert.equal(ev4.previous_episode, 7);

  await rejectTool(client, "undo_progress", { entry_id: id, event_id: ev2.id });

  const undo1 = await success(client, "undo_progress", {
    entry_id: id,
    idempotency_key: "undo-corr",
  });
  assert.equal(undo1.deduplicated, false);
  assert.equal(showSchema.parse(undo1.show).episode, 7);
  assert.equal(watchEventSchema.parse(undo1.undone_event).id, ev4.id);
  assert.equal(watchEventSchema.parse(undo1.undone_event).undone, true);
  const undoEv = watchEventSchema.parse(undo1.undo_event);
  assert.equal(undoEv.event_type, "undo");
  assert.equal(undoEv.reverted_event_id, ev4.id);
  assert.equal(undoEv.season, 1);
  assert.equal(undoEv.episode, 7);
  assert.equal(undoEv.previous_episode, 5);

  const retryUndo = await success(client, "undo_progress", {
    entry_id: id,
    idempotency_key: "undo-corr",
  });
  assert.equal(retryUndo.deduplicated, true);
  assert.equal(watchEventSchema.parse(retryUndo.undo_event).id, undoEv.id);
  assert.equal(showSchema.parse(retryUndo.show).episode, 7);

  await rejectTool(client, "undo_progress", { entry_id: id, event_id: ev4.id });
  await rejectTool(client, "undo_progress", { entry_id: id, event_id: undoEv.id });

  await success(client, "undo_progress", { entry_id: id });
  await success(client, "undo_progress", { entry_id: id });
  const undoFirst = await success(client, "undo_progress", { entry_id: id });
  const restoredInitial = showSchema.parse(undoFirst.show);
  assert.deepEqual([restoredInitial.season, restoredInitial.episode, restoredInitial.status], [1, 0, "Plan to Watch"]);

  await rejectTool(client, "undo_progress", { entry_id: id });

  const fullHistory = await success(client, "watch_history", { entry_id: id });
  const historyItems = watchEventSchema.array().parse(fullHistory.items);
  assert.equal(fullHistory.total, 8);
  assert.equal(historyItems.filter((item) => item.event_type === "undo").length, 4);
  assert.equal(historyItems.filter((item) => item.undone).length, 4);

  const onlyUndos = await success(client, "watch_history", { entry_id: id, event_type: "undo" });
  assert.equal(onlyUndos.total, 4);

  const historyResource = await client.readResource({ uri: "binge://history" });
  assert("text" in historyResource.contents[0]);
  assert.equal(JSON.parse(historyResource.contents[0].text).total, 8);
});

test("distinguishes same-title adaptations via type, release year, and provider IDs with follow-up confirmation", async (t) => {
  const { client } = await connectInMemory(t);

  const anime = await success(client, "add_show", {
    title: "One Piece",
    show_type: "anime",
    genre: "shonen",
    release_year: 1999,
    provider: "mal",
    provider_id: "21",
    status: "Watching",
    season: 1,
    episode: 100,
  });

  const needsConfirmAdd = await rejectTool(client, "add_show", {
    title: "One Piece",
    show_type: "tv_series",
    genre: "action_adventure",
  });
  const confirmPayload = JSON.parse((needsConfirmAdd.content as Array<{ text: string }>)[0].text);
  assert.equal(confirmPayload.needs_confirmation, true);
  assert.equal(confirmPayload.candidates.length, 1);
  assert(confirmPayload.follow_up_question.includes("follow-up question"));

  const liveAction = await success(client, "add_show", {
    title: "One Piece",
    show_type: "tv_series",
    genre: "action_adventure",
    release_year: 2023,
    provider: "tmdb",
    provider_id: "tv:111110",
    status: "Completed",
    season: 1,
    episode: 8,
  });
  assert.notEqual(anime.id, liveAction.id);

  await rejectTool(client, "add_show", {
    title: "  one   piece ",
    show_type: "anime",
    release_year: 1999,
  });
  await rejectTool(client, "add_show", {
    title: "Wan Pisu",
    show_type: "anime",
    release_year: 1999,
    provider: "mal",
    provider_id: "21",
  });

  const ambiguous = await rejectTool(client, "update_progress", {
    title: "One Piece",
    season: 1,
    episode: 101,
  });
  const ambiguousPayload = JSON.parse((ambiguous.content as Array<{ text: string }>)[0].text);
  assert.equal(ambiguousPayload.needs_confirmation, true);
  assert.equal(ambiguousPayload.candidates.length, 2);
  assert(ambiguousPayload.follow_up_question.includes("1999"));
  assert(ambiguousPayload.follow_up_question.includes("2023"));

  const ambiguousUpdate = await rejectTool(client, "update_show", {
    title: "One Piece",
    notes: "Ambiguous metadata edit",
  });
  const ambiguousUpdatePayload = JSON.parse((ambiguousUpdate.content as Array<{ text: string }>)[0].text);
  assert.equal(ambiguousUpdatePayload.needs_confirmation, true);
  assert.equal(ambiguousUpdatePayload.candidates.length, 2);
  assert(ambiguousUpdatePayload.follow_up_question.includes("entry_id or provider + provider_id"));
  assert(ambiguousUpdatePayload.follow_up_question.includes("set the new values rather than selecting"));
  assert(!ambiguousUpdatePayload.follow_up_question.includes("specify show_type, release_year"));

  const matches = matchSearchResultSchema.parse(
    await success(client, "find_matches", { title: "One Piece" }),
  );
  assert.equal(matches.ambiguous, true);
  assert.equal(matches.needs_confirmation, true);
  assert.equal(matches.exact_matches.length, 2);
  assert(matches.follow_up_question !== null);

  const byProvider = showSchema.parse(
    await success(client, "update_progress", {
      provider: "mal",
      provider_id: "21",
      season: 1,
      episode: 101,
    }),
  );
  assert.equal(byProvider.id, anime.id);
  assert.equal(byProvider.episode, 101);

  const byYear = showSchema.parse(
    await success(client, "get_show", {
      title: "One Piece",
      show_type: "tv_series",
      release_year: 2023,
    }),
  );
  assert.equal(byYear.id, liveAction.id);
  assert.equal(byYear.episode, 8);

  const confirmPrompt = await client.getPrompt({
    name: "confirm_media",
    arguments: { title: "One Piece" },
  });
  assert.equal(confirmPrompt.messages.length, 1);
  assert(confirmPrompt.messages[0].content.type === "text");
  assert(confirmPrompt.messages[0].content.text.includes("search_catalog"));
});

test("rejects blank titles and invalid progress or statuses while preserving display capitalization", async (t) => {
  const { client } = await connectInMemory(t);

  await rejectTool(client, "add_show", { title: "", show_type: "anime" });
  await rejectTool(client, "add_show", { title: "   \t\n ", show_type: "anime" });
  await rejectTool(client, "add_show", { title: "Broken Show", show_type: "anime", status: "banana" });
  await rejectTool(client, "add_show", { title: "Negative Ep Show", show_type: "anime", episode: -3 });
  await rejectTool(client, "add_show", { title: "Negative Season Show", show_type: "anime", season: -1 });

  const added = await success(client, "add_show", {
    title: "  Re:ZERO  -  iOS  &  IMDb's  STEINS;GATE  ",
    show_type: "anime",
    genre: "seinen",
    status: "Watching",
    season: 1,
    episode: 5,
  });
  const saved = showSchema.parse(added.show);
  assert.equal(saved.title, "Re:ZERO - iOS & IMDb's STEINS;GATE");

  await rejectTool(client, "update_progress", { entry_id: saved.id, season: 1, episode: -1 });
  await rejectTool(client, "update_progress", { entry_id: saved.id, season: -2, episode: 5 });
  await rejectTool(client, "update_progress", { entry_id: saved.id, season: 1, episode: 6, status: "banana" });
  await rejectTool(client, "update_progress", { entry_id: saved.id, season: 1.5, episode: 6 });
  await rejectTool(client, "update_progress", { entry_id: saved.id, season: 1, episode: 6, logged_at: "2026-02-31" });
  await rejectTool(client, "set_status", { entry_id: saved.id, status: "banana" });

  const intact = showSchema.parse(await success(client, "get_show", { entry_id: saved.id }));
  assert.deepEqual([intact.season, intact.episode, intact.status], [1, 5, "Watching"]);
});

test("isolates watchlists and watch history completely between authenticated users sharing one store", async (t) => {
  const sharedStore = new MemoryMultiUserWatchlist();
  const alice = await connectInMemory(t, {
    store: sharedStore,
    ownerId: "11111111-1111-4111-8111-111111111111",
    authMode: "supabase",
  });
  const bob = await connectInMemory(t, {
    store: sharedStore,
    ownerId: "22222222-2222-4222-8222-222222222222",
    authMode: "supabase",
  });

  assert.deepEqual(await success(alice.client, "whoami"), {
    owner_id: "11111111-1111-4111-8111-111111111111",
    auth_mode: "supabase",
  });
  assert.deepEqual(await success(bob.client, "whoami"), {
    owner_id: "22222222-2222-4222-8222-222222222222",
    auth_mode: "supabase",
  });

  const aliceAdded = await success(alice.client, "add_show", {
    title: "Attack on Titan",
    show_type: "anime",
    genre: "shonen",
    release_year: 2013,
    status: "Watching",
    season: 4,
    episode: 11,
    notes: "Alice private note",
  });
  await success(alice.client, "update_progress", { entry_id: aliceAdded.id, season: 4, episode: 12 });
  await success(alice.client, "rate_show", { entry_id: aliceAdded.id, rating: 9.5 });

  const bobAdded = await success(bob.client, "add_show", {
    title: "Attack on Titan",
    show_type: "anime",
    genre: "seinen",
    release_year: 2013,
    status: "Plan to Watch",
  });
  assert.notEqual(aliceAdded.id, bobAdded.id);

  await rejectTool(bob.client, "get_show", { entry_id: aliceAdded.id });
  await rejectTool(bob.client, "update_progress", { entry_id: aliceAdded.id, season: 1, episode: 1 });
  await rejectTool(bob.client, "undo_progress", { entry_id: aliceAdded.id });
  await rejectTool(bob.client, "watch_history", { entry_id: aliceAdded.id });
  await rejectTool(bob.client, "update_show", { entry_id: aliceAdded.id, notes: "hijacked" });
  await rejectTool(bob.client, "rate_show", { entry_id: aliceAdded.id, rating: 1 });
  await rejectTool(bob.client, "set_status", { entry_id: aliceAdded.id, status: "Dropped" });
  await rejectTool(bob.client, "delete_show", { entry_id: aliceAdded.id });
  await assert.rejects(() => bob.client.readResource({ uri: `binge://shows/${aliceAdded.id}` }));

  const aliceHistory = await success(alice.client, "watch_history");
  const bobHistory = await success(bob.client, "watch_history");
  assert.equal(aliceHistory.total, 1);
  assert.equal(bobHistory.total, 0);

  const aliceList = await success(alice.client, "my_list");
  const bobList = await success(bob.client, "my_list");
  assert.equal(aliceList.total, 1);
  assert.equal(bobList.total, 1);
  assert.equal(showSchema.array().parse(aliceList.items)[0].notes, "Alice private note");
  assert.equal(showSchema.array().parse(bobList.items)[0].notes, null);

  const aliceStats = watchlistStatsSchema.parse(await success(alice.client, "watchlist_stats"));
  const bobStats = watchlistStatsSchema.parse(await success(bob.client, "watchlist_stats"));
  assert.equal(aliceStats.pre_history_episodes, 11);
  assert.equal(aliceStats.logged_episodes_watched, 1);
  assert.equal(aliceStats.total_episodes_watched, 12);
  assert.equal(aliceStats.average_rating, 9.5);
  assert.equal(bobStats.total_episodes_watched, 0);
  assert.equal(bobStats.average_rating, null);

  const bobResources = await bob.client.listResources();
  assert(!bobResources.resources.some((r) => r.uri === `binge://shows/${aliceAdded.id}`));
  assert(bobResources.resources.some((r) => r.uri === `binge://shows/${bobAdded.id}`));
});

test("distinguishes empty filtered search from empty watchlist, updates last_updated on rating, and preserves status on progress corrections", async (t) => {
  const { client } = await connectInMemory(t);

  const empty = await success(client, "my_list");
  assert.equal(empty.total, 0);
  assert.equal(empty.unfiltered_total, 0);
  assert.equal(empty.filtered, false);
  assert.equal(empty.message, "Your watchlist is empty.");

  const added = await success(client, "add_show", {
    title: "Frieren",
    show_type: "anime",
    genre: "seinen",
    release_year: 2023,
    status: "Completed",
    season: 1,
    episode: 28,
  });
  const saved = showSchema.parse(added.show);
  assert.equal(saved.rating, null);

  const noMatch = await success(client, "my_list", { query: "nonexistent" });
  assert.equal(noMatch.total, 0);
  assert.equal(noMatch.unfiltered_total, 1);
  assert.equal(noMatch.filtered, true);
  assert(typeof noMatch.message === "string" && noMatch.message.includes("No entries matched your filters"));
  assert(!noMatch.message.includes("Your watchlist is empty"));

  const corrected = showSchema.parse(
    await success(client, "update_progress", { entry_id: saved.id, season: 1, episode: 27 }),
  );
  assert.equal(corrected.status, "Completed");
  assert.equal(corrected.episode, 27);

  const zeroRated = showSchema.parse(
    await success(client, "rate_show", { entry_id: saved.id, rating: 0 }),
  );
  assert.equal(zeroRated.rating, 0);
  assert(zeroRated.last_updated > corrected.last_updated);

  const statsAfterZero = watchlistStatsSchema.parse(await success(client, "watchlist_stats"));
  assert.equal(statsAfterZero.rated_shows, 1);
  assert.equal(statsAfterZero.average_rating, 0);

  const unrated = showSchema.parse(
    await success(client, "rate_show", { entry_id: saved.id, rating: null }),
  );
  assert.equal(unrated.rating, null);
  assert(unrated.last_updated > zeroRated.last_updated);

  const statsAfterClear = watchlistStatsSchema.parse(await success(client, "watchlist_stats"));
  assert.equal(statsAfterClear.rated_shows, 0);
  assert.equal(statsAfterClear.average_rating, null);
});

test("supports full CRUD, pagination, sorting, analytics, resources, and prompts", async (t) => {
  const { client } = await connectInMemory(t);

  const added = await success(client, "add_show", {
    title: "  Attack   on  Titan ",
    show_type: "anime",
    genre: "shonen",
    release_year: 2013,
    status: "Watching",
    notes: "Season 4 rewatch",
  });
  const firstShow = showSchema.parse(added.show);
  assert.equal(firstShow.title, "Attack on Titan");
  assert.equal(firstShow.release_year, 2013);
  assert.equal(firstShow.notes, "Season 4 rewatch");

  await success(client, "add_show", { title: "Dune", show_type: "movies", genre: "sci_fi", release_year: 2021, status: "Completed" });
  await success(client, "add_show", { title: "Monster", show_type: "anime", genre: "seinen", release_year: 2004, status: "Plan to Watch" });

  await success(client, "update_progress", { entry_id: firstShow.id, season: 4, episode: 12 });
  const fetched = showSchema.parse(await success(client, "get_show", { title: "attack on titan" }));
  assert.deepEqual([fetched.season, fetched.episode, fetched.status], [4, 12, "Watching"]);

  await rejectTool(client, "update_show", { entry_id: firstShow.id });
  await rejectTool(client, "update_show", { entry_id: firstShow.id, show_type: "movies", genre: "shonen" });

  const edited = showSchema.parse(await success(client, "update_show", {
    entry_id: firstShow.id,
    new_title: "Shingeki no Kyojin",
    genre: "seinen",
    new_provider: "mal",
    new_provider_id: "16498",
    notes: null,
  }));
  assert.equal(edited.title, "Shingeki no Kyojin");
  assert.equal(edited.genre, "seinen");
  assert.equal(edited.provider, "mal");
  assert.equal(edited.provider_id, "16498");
  assert.equal(edited.notes, null);

  await success(client, "rate_show", { entry_id: firstShow.id, rating: 9.5 });
  await success(client, "rate_show", { title: "Dune", rating: 0 });
  const cleared = showSchema.parse(await success(client, "rate_show", { title: "Dune", rating: null }));
  assert.equal(cleared.rating, null);

  const page1 = await success(client, "my_list", { sort_by: "title", sort_order: "asc", limit: 2, offset: 0 });
  assert.equal(page1.total, 3);
  assert.equal(page1.has_more, true);
  assert.deepEqual(showSchema.array().parse(page1.items).map((s) => s.title), [
    "Dune",
    "Monster",
  ]);

  const page2 = await success(client, "my_list", { sort_by: "title", sort_order: "asc", limit: 2, offset: 2 });
  assert.equal(page2.has_more, false);
  assert.deepEqual(showSchema.array().parse(page2.items).map((s) => s.title), [
    "Shingeki no Kyojin",
  ]);

  const byYear = await success(client, "my_list", { sort_by: "release_year", sort_order: "asc" });
  assert.deepEqual(showSchema.array().parse(byYear.items).map((s) => s.release_year), [2004, 2013, 2021]);

  const stats = watchlistStatsSchema.parse(await success(client, "watchlist_stats"));
  assert.equal(stats.total_shows, 3);
  assert.equal(stats.completed_titles, 1);
  assert.equal(stats.rated_shows, 1);
  assert.equal(stats.average_rating, 9.5);
  assert.equal(stats.logged_episodes_watched, 1);
  assert.equal(stats.total_episodes_watched, 1);

  const statsRes = await client.readResource({ uri: "binge://stats" });
  assert("text" in statsRes.contents[0]);
  assert.deepEqual(watchlistStatsSchema.parse(JSON.parse(statsRes.contents[0].text)), stats);

  const showRes = await client.readResource({ uri: `binge://shows/${firstShow.id}` });
  assert("text" in showRes.contents[0]);
  assert.equal(showSchema.parse(JSON.parse(showRes.contents[0].text)).title, "Shingeki no Kyojin");

  const { resources } = await client.listResources();
  assert(resources.some((r) => r.uri === `binge://shows/${firstShow.id}`));

  const recPrompt = await client.getPrompt({ name: "recommend_next", arguments: { media_type: "anime", mood: "dark" } });
  assert.equal(recPrompt.messages.length, 1);
  assert(recPrompt.messages[0].content.type === "text");
  assert(recPrompt.messages[0].content.text.includes("Monster"));

  const revPrompt = await client.getPrompt({ name: "watchlist_review", arguments: {} });
  assert.equal(revPrompt.messages.length, 1);
  assert(revPrompt.messages[0].content.type === "text");
  assert(revPrompt.messages[0].content.text.includes("total_shows"));

  const deleted = await success(client, "delete_show", { title: "Monster" });
  assert.equal(deleted.status, "Deleted");
  await rejectTool(client, "get_show", { title: "Monster" });
});
