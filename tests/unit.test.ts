import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { extractSchemaFromUrl } from "../src/db.js";
import {
  cleanTitle,
  showSchema,
  titleKey,
  watchlistStatsSchema,
  type AddShowInput,
  type Show,
  type ShowFilters,
  type ShowListResult,
  type ShowSelector,
  type UpdateShowChanges,
  type WatchlistStats,
  type WatchlistStore,
} from "../src/models.js";
import { createMcpServer } from "../src/server.js";
import { WatchlistError } from "../src/watchlist.js";

const taxonomy = {
  anime: ["shonen", "seinen", "other"],
  movies: ["sci_fi", "other"],
};

class MemoryWatchlist implements WatchlistStore {
  private nextId = 1;
  private tick = 0;
  private readonly rows = new Map<number, Show>();

  private now(): string {
    this.tick += 1;
    return new Date(Date.UTC(2026, 0, 1, 0, 0, this.tick)).toISOString();
  }

  async add(input: AddShowInput): Promise<Show> {
    const key = titleKey(input.title);
    for (const existing of this.rows.values()) {
      if (titleKey(existing.title) === key) {
        throw new WatchlistError(`'${input.title}' is already on your watchlist.`);
      }
    }
    const timestamp = this.now();
    const show: Show = {
      id: this.nextId++,
      title: input.title,
      type: input.mediaType,
      genre: input.genre,
      status: input.status,
      season: 1,
      episode: 0,
      rating: null,
      notes: input.notes ?? null,
      created_at: timestamp,
      last_updated: timestamp,
    };
    this.rows.set(show.id, show);
    return { ...show };
  }

  async get(selector: ShowSelector): Promise<Show> {
    return { ...this.find(selector) };
  }

  async update(selector: ShowSelector, changes: UpdateShowChanges): Promise<Show> {
    const existing = this.find(selector);
    if (changes.title !== undefined) {
      const nextKey = titleKey(changes.title);
      for (const other of this.rows.values()) {
        if (other.id !== existing.id && titleKey(other.title) === nextKey) {
          throw new WatchlistError(`'${changes.title}' is already on your watchlist.`);
        }
      }
    }
    const updated: Show = {
      ...existing,
      title: changes.title ?? existing.title,
      type: changes.mediaType ?? existing.type,
      genre: changes.genre ?? existing.genre,
      status: changes.status ?? existing.status,
      season: changes.season ?? existing.season,
      episode: changes.episode ?? existing.episode,
      rating: changes.rating === undefined ? existing.rating : changes.rating,
      notes: changes.notes === undefined ? existing.notes : changes.notes,
      last_updated: this.now(),
    };
    this.rows.set(existing.id, updated);
    return { ...updated };
  }

  async delete(selector: ShowSelector): Promise<Show> {
    const existing = this.find(selector);
    this.rows.delete(existing.id);
    return { ...existing };
  }

  async list(filters: ShowFilters = {}): Promise<ShowListResult> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);
    const sortBy = filters.sort_by ?? "last_updated";
    const sortOrder = filters.sort_order ?? (sortBy === "title" ? "asc" : "desc");
    const queryKey = filters.query !== undefined ? titleKey(filters.query) : "";

    const filtered = [...this.rows.values()].filter((show) => {
      if (filters.status !== undefined && show.status !== filters.status) return false;
      if (filters.genre !== undefined && show.genre !== filters.genre) return false;
      if (filters.media_type !== undefined && show.type !== filters.media_type) return false;
      if (queryKey !== "" && !titleKey(show.title).includes(queryKey)) return false;
      return true;
    });

    const dir = sortOrder === "asc" ? 1 : -1;
    filtered.sort((a, b) => {
      if (sortBy === "rating") {
        if (a.rating === null && b.rating === null) return b.last_updated.localeCompare(a.last_updated) || b.id - a.id;
        if (a.rating === null) return 1;
        if (b.rating === null) return -1;
        if (a.rating !== b.rating) return (a.rating - b.rating) * dir;
        return b.last_updated.localeCompare(a.last_updated) || b.id - a.id;
      }
      if (sortBy === "title") {
        const cmp = titleKey(a.title).localeCompare(titleKey(b.title));
        return (cmp !== 0 ? cmp : a.id - b.id) * dir;
      }
      if (sortBy === "created_at") {
        const cmp = a.created_at.localeCompare(b.created_at);
        return (cmp !== 0 ? cmp : a.id - b.id) * dir;
      }
      const cmp = a.last_updated.localeCompare(b.last_updated);
      return (cmp !== 0 ? cmp : a.id - b.id) * dir;
    });

    const items = filtered.slice(offset, offset + limit).map((row) => ({ ...row }));
    return {
      items,
      total: filtered.length,
      limit,
      offset,
      has_more: offset + items.length < filtered.length,
    };
  }

  async stats(): Promise<WatchlistStats> {
    const all = [...this.rows.values()];
    const rated = all.filter((show) => show.rating !== null);
    const ratingSum = rated.reduce((sum, show) => sum + (show.rating ?? 0), 0);
    const byStatus: Record<string, number> = {};
    const byMediaType: Record<string, number> = {};
    const genreCounts = new Map<string, number>();

    for (const show of all) {
      byStatus[show.status] = (byStatus[show.status] ?? 0) + 1;
      byMediaType[show.type] = (byMediaType[show.type] ?? 0) + 1;
      genreCounts.set(show.genre, (genreCounts.get(show.genre) ?? 0) + 1);
    }

    const topGenres = [...genreCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([genre, count]) => ({ genre, count }));

    return {
      total_shows: all.length,
      rated_shows: rated.length,
      average_rating: rated.length ? Math.round((ratingSum / rated.length) * 100) / 100 : null,
      total_episodes_watched: all.reduce((sum, show) => sum + show.episode, 0),
      by_status: byStatus,
      by_media_type: byMediaType,
      top_genres: topGenres,
    };
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}

  private find({ title, entry_id: entryId }: ShowSelector): Show {
    if (entryId !== undefined && title === undefined) {
      const found = this.rows.get(entryId);
      if (!found) throw new WatchlistError(`Watchlist entry ${entryId} was not found.`);
      return found;
    }
    if (entryId !== undefined || title === undefined) {
      throw new WatchlistError("Provide either a title or an entry ID.");
    }
    const key = titleKey(title);
    for (const row of this.rows.values()) {
      if (titleKey(row.title) === key) return row;
    }
    throw new WatchlistError(`'${title}' is not on your watchlist.`);
  }
}

async function connectInMemory(t: TestContext) {
  const store = new MemoryWatchlist();
  const server = createMcpServer(store, taxonomy);
  const client = new Client({ name: "bingetracker-unit-tests", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  t.after(async () => {
    await client.close();
    await server.close();
    await store.close();
  });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, store };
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

test("validates configuration and database schema extraction", () => {
  const cfg = loadConfig({ DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/db" });
  assert.equal(cfg.port, 8000);
  assert.equal(cfg.databaseUrl, "postgresql://user:pass@127.0.0.1:5432/db");

  const custom = loadConfig({ DATABASE_URL: "postgres://localhost/db?schema=custom", PORT: "3001" });
  assert.equal(custom.port, 3001);
  assert.equal(extractSchemaFromUrl(custom.databaseUrl), "custom");
  assert.equal(extractSchemaFromUrl("invalid-url"), undefined);

  assert.throws(() => loadConfig({}), /DATABASE_URL/i);
  assert.throws(() => loadConfig({ DATABASE_URL: "sqlite://binge.db" }), /postgresql:\/\//i);
  assert.throws(() => loadConfig({ DATABASE_URL: "postgresql://localhost/db", PORT: "70000" }), /PORT/i);
});

test("normalizes titles with Unicode NFKC and whitespace collapsing", () => {
  assert.equal(cleanTitle("  Attack   on   Titan "), "Attack on Titan");
  assert.equal(titleKey("  Ｓｈōｇｕｎ  "), titleKey("shōgun"));
});

test("discovers all 10 tools, resources, resource template, and prompts", async (t) => {
  const { client } = await connectInMemory(t);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "add_show",
    "delete_show",
    "get_genres",
    "get_show",
    "my_list",
    "rate_show",
    "set_status",
    "update_progress",
    "update_show",
    "watchlist_stats",
  ]);
  assert.equal(tools.find((tool) => tool.name === "my_list")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "watchlist_stats")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "delete_show")?.annotations?.destructiveHint, true);

  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((res) => res.uri).sort(), ["binge://categories", "binge://stats"]);

  const { resourceTemplates } = await client.listResourceTemplates();
  assert.deepEqual(resourceTemplates.map((tpl) => tpl.uriTemplate), ["binge://shows/{id}"]);

  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((prompt) => prompt.name).sort(), ["recommend_next", "watchlist_review"]);
});

test("supports full CRUD, pagination, sorting, analytics, resources, and prompts", async (t) => {
  const { client } = await connectInMemory(t);

  const added = await success(client, "add_show", {
    title: "  Attack   on  Titan ",
    show_type: "anime",
    genre: "shonen",
    status: "Watching",
    notes: "Season 4 rewatch",
  });
  const firstShow = showSchema.parse(added.show);
  assert.equal(firstShow.title, "Attack on Titan");
  assert.equal(firstShow.notes, "Season 4 rewatch");

  await success(client, "add_show", { title: "Dune", show_type: "movies", genre: "sci_fi", status: "Completed" });
  await success(client, "add_show", { title: "Monster", show_type: "anime", genre: "seinen", status: "Plan to Watch" });

  await success(client, "update_progress", { entry_id: firstShow.id, season: 4, episode: 12 });
  const fetched = showSchema.parse(await success(client, "get_show", { title: "attack on titan" }));
  assert.deepEqual([fetched.season, fetched.episode, fetched.status], [4, 12, "Watching"]);

  await rejectTool(client, "update_show", { entry_id: firstShow.id });
  await rejectTool(client, "update_show", { entry_id: firstShow.id, show_type: "movies", genre: "shonen" });

  const edited = showSchema.parse(await success(client, "update_show", {
    entry_id: firstShow.id,
    new_title: "Shingeki no Kyojin",
    genre: "seinen",
    notes: null,
  }));
  assert.equal(edited.title, "Shingeki no Kyojin");
  assert.equal(edited.genre, "seinen");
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
