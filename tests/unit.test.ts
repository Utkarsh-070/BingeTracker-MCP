import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Authenticator, parseApiTokens, type AuthMode } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { extractSchemaFromUrl } from "../src/db.js";
import {
  cleanTitle,
  matchSearchResultSchema,
  MAX_EPISODE,
  MAX_SEASON,
  showSchema,
  titleKey,
  VALID_STATUSES,
  validateAddShowInput,
  validateStatus,
  validateUpdateShowChanges,
  WatchlistError,
  watchlistStatsSchema,
} from "../src/models.js";
import { createMcpServer } from "../src/server.js";
import { MemoryMultiUserWatchlist, testTaxonomy as taxonomy } from "./helpers.js";

async function connectInMemory(
  t: TestContext,
  options?: { store?: MemoryMultiUserWatchlist; ownerId?: string; authMode?: AuthMode },
) {
  const backing = options?.store ?? new MemoryMultiUserWatchlist();
  const scoped = backing.forOwner(options?.ownerId ?? "local");
  const server = createMcpServer(scoped, taxonomy, { authMode: options?.authMode ?? "personal" });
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

test("validates configuration, deployment security guardrails, and database schema extraction", () => {
  const cfg = loadConfig({ DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/db" });
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.port, 8000);
  assert.equal(cfg.authMode, "personal");
  assert.equal(cfg.defaultOwnerId, "local");

  const shared = loadConfig({
    HOST: "0.0.0.0",
    PORT: "3001",
    DATABASE_URL: "postgres://localhost/db?schema=custom",
    AUTH_MODE: "token",
    API_TOKENS: "alice:alice-secret-token-1234,bob:bob-secret-token-56789",
    ALLOWED_ORIGINS: "https://app.example.com",
  });
  assert.equal(shared.host, "0.0.0.0");
  assert.equal(shared.port, 3001);
  assert.equal(shared.authMode, "token");
  assert.equal(shared.apiTokens.get("alice-secret-token-1234"), "alice");
  assert.equal(shared.apiTokens.get("bob-secret-token-56789"), "bob");
  assert.deepEqual(shared.allowedOrigins, ["https://app.example.com"]);
  assert.equal(extractSchemaFromUrl(shared.databaseUrl), "custom");
  assert.equal(extractSchemaFromUrl("invalid-url"), undefined);

  assert.throws(
    () => loadConfig({ HOST: "0.0.0.0", DATABASE_URL: "postgresql://localhost/db" }),
    /non-loopback host/i,
  );
  assert.throws(
    () => loadConfig({ AUTH_MODE: "token", DATABASE_URL: "postgresql://localhost/db" }),
    /API_TOKENS/i,
  );
  assert.throws(() => parseApiTokens("alice:short"), /at least 16 characters/i);
  assert.throws(
    () => parseApiTokens("alice:same-secret-token-1234,bob:same-secret-token-1234"),
    /Duplicate token/i,
  );
  assert.throws(() => loadConfig({}), /DATABASE_URL/i);
  assert.throws(() => loadConfig({ DATABASE_URL: "sqlite://binge.db" }), /postgresql:\/\//i);
  assert.throws(() => loadConfig({ DATABASE_URL: "postgresql://localhost/db", PORT: "70000" }), /PORT/i);
});

test("authenticates personal and multi-user token modes cleanly", () => {
  const personal = new Authenticator({ mode: "personal", defaultOwnerId: "utkarsh" });
  assert.deepEqual(personal.authenticate(undefined), {
    ok: true,
    identity: { ownerId: "utkarsh", authMode: "personal" },
  });
  assert.equal(personal.authenticate("Bearer bogus-token-value-1234").ok, false);

  const tokens = parseApiTokens("alice:alice-secret-token-1234,bob:bob-secret-token-56789");
  const tokenAuth = new Authenticator({ mode: "token", defaultOwnerId: "local", apiTokens: tokens });

  assert.equal(tokenAuth.authenticate(undefined).ok, false);
  assert.equal(tokenAuth.authenticate("Basic dXNlcjpwYXNz").ok, false);
  assert.equal(tokenAuth.authenticate("Bearer wrong-token-value-0000").ok, false);
  assert.deepEqual(tokenAuth.authenticate("Bearer alice-secret-token-1234"), {
    ok: true,
    identity: { ownerId: "alice", authMode: "token" },
  });
  assert.deepEqual(tokenAuth.authenticate("bearer bob-secret-token-56789"), {
    ok: true,
    identity: { ownerId: "bob", authMode: "token" },
  });
});

test("preserves exact title capitalization, rejects blanks, and enforces progress, status, year, and provider rules", () => {
  assert.equal(cleanTitle("  Attack   on   Titan "), "Attack on Titan");
  assert.equal(cleanTitle("  iOS   Devlog  "), "iOS Devlog");
  assert.equal(cleanTitle("  IMDb's   Re:ZERO  "), "IMDb's Re:ZERO");
  assert.equal(titleKey("  Ｓｈōｇｕｎ  "), titleKey("shōgun"));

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
  assert.throws(
    () => validateUpdateShowChanges({ episode: -5 }),
    WatchlistError,
  );
  assert.throws(
    () => validateUpdateShowChanges({ season: 1.5 }),
    WatchlistError,
  );
  assert.throws(
    () => validateUpdateShowChanges({ season: MAX_SEASON + 1 }),
    WatchlistError,
  );
  assert.throws(
    () => validateUpdateShowChanges({ episode: MAX_EPISODE + 1 }),
    WatchlistError,
  );
  assert.throws(
    () => validateUpdateShowChanges({ status: "banana" as never }),
    WatchlistError,
  );
  assert.throws(
    () => validateUpdateShowChanges({ rating: Number.NaN }),
    WatchlistError,
  );
  assert.deepEqual(validateUpdateShowChanges({ season: 0, episode: 0, rating: 0, status: "Watching" }), {
    season: 0,
    episode: 0,
    rating: 0,
    status: "Watching",
  });
});

test("discovers all 12 tools, server instructions, resources, resource template, and 3 prompts", async (t) => {
  const { client } = await connectInMemory(t);

  const instructions = client.getInstructions();
  assert(instructions && instructions.includes("follow-up question"));

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "add_show",
    "delete_show",
    "find_matches",
    "get_genres",
    "get_show",
    "my_list",
    "rate_show",
    "set_status",
    "update_progress",
    "update_show",
    "watchlist_stats",
    "whoami",
  ]);
  assert.equal(tools.find((tool) => tool.name === "my_list")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "find_matches")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "watchlist_stats")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "whoami")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "delete_show")?.annotations?.destructiveHint, true);

  assert.deepEqual(await success(client, "whoami"), { owner_id: "local", auth_mode: "personal" });

  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((res) => res.uri).sort(), ["binge://categories", "binge://stats"]);

  const { resourceTemplates } = await client.listResourceTemplates();
  assert.deepEqual(resourceTemplates.map((tpl) => tpl.uriTemplate), ["binge://shows/{id}"]);

  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((prompt) => prompt.name).sort(), [
    "confirm_media",
    "recommend_next",
    "watchlist_review",
  ]);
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
    provider_id: "111110",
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
  assert(confirmPrompt.messages[0].content.text.includes("tmdb"));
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
  await rejectTool(client, "set_status", { entry_id: saved.id, status: "banana" });

  const intact = showSchema.parse(await success(client, "get_show", { entry_id: saved.id }));
  assert.deepEqual([intact.season, intact.episode, intact.status], [1, 5, "Watching"]);
});

test("isolates watchlists completely between authenticated users sharing one store", async (t) => {
  const sharedStore = new MemoryMultiUserWatchlist();
  const alice = await connectInMemory(t, { store: sharedStore, ownerId: "alice", authMode: "token" });
  const bob = await connectInMemory(t, { store: sharedStore, ownerId: "bob", authMode: "token" });

  assert.deepEqual(await success(alice.client, "whoami"), { owner_id: "alice", auth_mode: "token" });
  assert.deepEqual(await success(bob.client, "whoami"), { owner_id: "bob", auth_mode: "token" });

  const aliceAdded = await success(alice.client, "add_show", {
    title: "Attack on Titan",
    show_type: "anime",
    genre: "shonen",
    release_year: 2013,
    status: "Watching",
    season: 4,
    episode: 12,
    notes: "Alice private note",
  });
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
  await rejectTool(bob.client, "update_show", { entry_id: aliceAdded.id, notes: "hijacked" });
  await rejectTool(bob.client, "rate_show", { entry_id: aliceAdded.id, rating: 1 });
  await rejectTool(bob.client, "set_status", { entry_id: aliceAdded.id, status: "Dropped" });
  await rejectTool(bob.client, "delete_show", { entry_id: aliceAdded.id });
  await assert.rejects(() => bob.client.readResource({ uri: `binge://shows/${aliceAdded.id}` }));

  const aliceList = await success(alice.client, "my_list");
  const bobList = await success(bob.client, "my_list");
  assert.equal(aliceList.total, 1);
  assert.equal(bobList.total, 1);
  assert.equal(showSchema.array().parse(aliceList.items)[0].notes, "Alice private note");
  assert.equal(showSchema.array().parse(bobList.items)[0].notes, null);

  const aliceStats = watchlistStatsSchema.parse(await success(alice.client, "watchlist_stats"));
  const bobStats = watchlistStatsSchema.parse(await success(bob.client, "watchlist_stats"));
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
  assert.equal(stats.rated_shows, 1);
  assert.equal(stats.average_rating, 9.5);
  assert.equal(stats.total_episodes_watched, 12);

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
