import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpServer, host } from "../src/http.js";
import { showSchema } from "../src/models.js";
import { createMcpServer } from "../src/server.js";
import { Watchlist } from "../src/watchlist.js";

const taxonomy = { anime: ["shonen", "other"], movies: ["sci_fi", "other"] };

async function connect(t: TestContext, seed?: (path: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "bingetracker-test-"));
  const path = join(directory, "binge.db");
  seed?.(path);
  const watchlist = new Watchlist(path);
  const http = createHttpServer(() => createMcpServer(watchlist, taxonomy));
  const client = new Client({ name: "bingetracker-tests", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    watchlist.close();
    rmSync(directory, { recursive: true });
  });
  http.listen(0, host);
  await once(http, "listening");
  const address = http.address();
  assert(address && typeof address === "object");
  const url = new URL(`http://${host}:${address.port}/mcp`);
  await client.connect(new StreamableHTTPClientTransport(url));
  return { client, url, path };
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
}

test("discovers existing tools, the new status tool, and the category resource", async (t) => {
  const { client } = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "add_show", "get_genres", "my_list", "rate_show", "set_status", "update_progress",
  ]);
  assert.equal(tools.find(({ name }) => name === "my_list")?.annotations?.readOnlyHint, true);
  const data = await client.readResource({ uri: "binge://categories" });
  const categories = data.contents[0];
  assert("text" in categories);
  assert.deepEqual(JSON.parse(categories.text), taxonomy);
  assert.deepEqual(await success(client, "get_genres", { media_type: "Anime" }), {
    media_type: "anime", genres: ["shonen", "other"],
  });
});

test("preserves title formatting and searches by literal text alongside filters", async (t) => {
  const { client } = await connect(t);
  const result = await success(client, "add_show", { title: "  IMDb's 100%_pick  ", show_type: "movies" });
  await success(client, "add_show", { title: "Other title", show_type: "anime" });
  const found = await success(client, "my_list", { query: "100%_", media_type: "MOVIES" });
  const [show] = showSchema.array().parse(found.items);
  assert.equal(show.id, result.id);
  assert.equal(show.title, "IMDb's 100%_pick");
  assert.equal(show.rating, null);
  assert.deepEqual(await success(client, "my_list", { query: "missing" }), { items: [] });
  const raw = await client.callTool({ name: "my_list", arguments: { query: "missing" } });
  assert.deepEqual(raw.content, [{ type: "text", text: "[]" }]);
});

test("prevents duplicate normalized titles even when two adds arrive together", async (t) => {
  const { client } = await connect(t);
  const results = await Promise.all(["One Piece", "  one   piece "].map((title) =>
    client.callTool({ name: "add_show", arguments: { title, show_type: "anime" } }),
  ));
  assert.equal(results.filter((result) => result.isError).length, 1);
  assert.equal(showSchema.array().parse((await success(client, "my_list")).items).length, 1);
});

test("rejects invalid changes while keeping the saved row intact", async (t) => {
  const { client } = await connect(t);
  await success(client, "add_show", { title: "Dune", show_type: "movies", genre: "sci_fi" });
  const before = await success(client, "my_list");
  await rejectTool(client, "add_show", { title: "   ", show_type: "movies" });
  await rejectTool(client, "add_show", { title: "Another title", show_type: "movies", genre: "shonen" });
  await rejectTool(client, "update_progress", { title: "Dune", season: -2, episode: 1 });
  await rejectTool(client, "update_progress", { title: "Dune", season: 1, episode: 2, status: "banana" });
  await rejectTool(client, "rate_show", { title: "Dune", rating: 11 });
  await rejectTool(client, "set_status", { entry_id: 999, status: "On Hold" });
  assert.deepEqual(await success(client, "my_list"), before);
});

test("changes progress, rating, and status independently", async (t) => {
  const { client } = await connect(t);
  const { id } = await success(client, "add_show", {
    title: "Shōgun", show_type: "anime", status: "Completed",
  });
  const progress = await success(client, "update_progress", {
    title: " SHŌGUN ", season: 0, episode: 3,
  });
  assert.equal(progress.status, "Completed");
  const paused = await success(client, "set_status", { entry_id: id, status: "On Hold" });
  assert.deepEqual([paused.season, paused.episode, paused.status], [0, 3, "On Hold"]);
  const rated = await success(client, "rate_show", { entry_id: id, rating: 0 });
  assert.deepEqual([rated.rating, rated.status, rated.episode], [0, "On Hold", 3]);
});

function seedLegacy(path: string, includeGenre: boolean): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE shows (
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
        status TEXT DEFAULT 'Plan to Watch', season INTEGER DEFAULT 1, episode INTEGER DEFAULT 0,
        rating REAL DEFAULT 0.0, last_updated TEXT ${includeGenre ? ", genre TEXT DEFAULT 'other'" : ""}
      );
      INSERT INTO shows (id, title, type, status, season, episode, rating, last_updated)
        VALUES (12, 'One Piece', 'anime', 'Completed', 1, 10, 9, '2026-05-22T12:00:00.031122');
      INSERT INTO shows (id, title, type)
        VALUES (18, '  One Piece  ', 'anime');
    `);
  } finally {
    db.close();
  }
}

for (const includeGenre of [true, false]) {
  test(`opens a legacy database ${includeGenre ? "with" : "without"} genre and keeps existing records`, async (t) => {
    const { client, path } = await connect(t, (database) => seedLegacy(database, includeGenre));
    const { items } = await success(client, "my_list", { query: "one piece" });
    const rows = showSchema.array().parse(items);
    assert.deepEqual(rows.map((row) => row.id), [12, 18]);
    assert.deepEqual(
      [rows[0].genre, rows[0].status, rows[0].episode, rows[0].rating],
      ["other", "Completed", 10, 9],
    );
    await rejectTool(client, "update_progress", { title: "One Piece", season: 1, episode: 11 });
    await success(client, "update_progress", { entry_id: 12, season: 1, episode: 11 });
    const legacy = new Watchlist(path);
    try {
      const updated = legacy.list({ query: "One Piece" }).find((show) => show.id === 12);
      assert.deepEqual([updated?.episode, updated?.status, updated?.rating], [11, "Completed", 9]);
      assert.equal(legacy.list({}).find((show) => show.id === 18)?.rating, 0);
    } finally {
      legacy.close();
    }
  });
}

test("restricts HTTP to the local MCP endpoint", async (t) => {
  const { url } = await connect(t);
  assert.equal((await fetch(url, { headers: { Origin: "https://example.com" } })).status, 403);
  assert.equal((await fetch(new URL("/elsewhere", url))).status, 404);
  assert.equal((await fetch(url)).status, 405);
});
