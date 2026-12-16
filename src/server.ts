import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AuthMode } from "./auth.js";
import {
  cleanTitle,
  episodeSchema,
  ratingSchema,
  seasonSchema,
  showSchema,
  sortBySchema,
  sortOrderSchema,
  statusSchema,
  WatchlistError,
  watchlistStatsSchema,
  type WatchlistStore,
} from "./models.js";

type Taxonomy = Record<string, string[]>;

export type McpServerOptions = {
  authMode?: AuthMode;
};

const titleInput = z.string().min(1).refine((title) => cleanTitle(title) !== "", "Enter a non-blank title.");
const selector = {
  title: titleInput.optional(),
  entry_id: z.number().int().positive().optional(),
};
const readOnly = { readOnlyHint: true, openWorldHint: false };

async function toolResult<T extends Record<string, unknown>>(
  action: () => Promise<T>,
  format: (value: T) => unknown = (value) => value,
): Promise<CallToolResult> {
  try {
    const result = await action();
    return {
      content: [{ type: "text", text: JSON.stringify(format(result)) }],
      structuredContent: result,
    };
  } catch (error) {
    if (!(error instanceof WatchlistError)) console.error(error);
    const text = error instanceof WatchlistError ? error.message : "Could not access the watchlist.";
    return { isError: true, content: [{ type: "text", text }] };
  }
}

export function createMcpServer(
  watchlist: WatchlistStore,
  taxonomy: Taxonomy,
  options?: McpServerOptions,
): McpServer {
  const mcp = new McpServer({ name: "BingeTracker", version: "1.0.0" });
  const authMode: AuthMode = options?.authMode ?? "personal";

  function genresFor(mediaType: string): string[] {
    if (!Object.hasOwn(taxonomy, mediaType)) {
      throw new WatchlistError(`Unknown media type '${mediaType}'. Use one of: ${Object.keys(taxonomy).join(", ")}.`);
    }
    return taxonomy[mediaType];
  }

  function validateGenre(mediaType: string, genre: string): string {
    const mediaKey = mediaType.trim().toLowerCase();
    const genreKey = genre.trim().toLowerCase();
    const validGenres = genresFor(mediaKey);
    if (!validGenres.includes(genreKey)) {
      throw new WatchlistError(`Invalid genre for ${mediaKey}. Use one of: ${validGenres.join(", ")}.`);
    }
    return genreKey;
  }

  mcp.registerTool("whoami", {
    description: "Show the authenticated watchlist owner and deployment authentication mode.",
    inputSchema: {},
    outputSchema: {
      owner_id: z.string(),
      auth_mode: z.enum(["personal", "token"]),
    },
    annotations: readOnly,
  }, () => toolResult(async () => ({
    owner_id: watchlist.ownerId,
    auth_mode: authMode,
  })));

  mcp.registerTool("get_genres", {
    description: "List allowed genres for a media type such as anime, tv_series, or movies.",
    inputSchema: { media_type: z.string() },
    outputSchema: { media_type: z.string(), genres: z.array(z.string()) },
    annotations: readOnly,
  }, ({ media_type }) => toolResult(async () => {
    const key = media_type.trim().toLowerCase();
    return { media_type: key, genres: genresFor(key) };
  }));

  mcp.registerTool("add_show", {
    description: "Add a title to your watchlist. Use get_genres for valid media types and genres.",
    inputSchema: {
      title: titleInput,
      show_type: z.string(),
      genre: z.string().default("other"),
      status: statusSchema.default("Plan to Watch"),
      season: seasonSchema.optional(),
      episode: episodeSchema.optional(),
      notes: z.string().trim().max(2000).optional(),
    },
    outputSchema: {
      id: z.number().int(),
      status: z.literal("Added"),
      msg: z.string(),
      show: showSchema,
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ title, show_type, genre, status, season, episode, notes }) => toolResult(async () => {
    const mediaType = show_type.trim().toLowerCase();
    const genreKey = validateGenre(mediaType, genre);
    const displayTitle = cleanTitle(title);
    const normalizedNotes = notes && notes.length > 0 ? notes : null;
    const show = await watchlist.add({
      title: displayTitle,
      mediaType,
      genre: genreKey,
      status,
      season,
      episode,
      notes: normalizedNotes,
    });
    return {
      id: show.id,
      status: "Added",
      msg: `Added ${displayTitle} to your watchlist.`,
      show,
    };
  }));

  mcp.registerTool("get_show", {
    description: "Fetch a single watchlist entry by title or entry ID.",
    inputSchema: selector,
    outputSchema: showSchema,
    annotations: readOnly,
  }, ({ title, entry_id }) =>
    toolResult(() => watchlist.get({ title, entry_id })));

  mcp.registerTool("update_progress", {
    description: "Set the last watched season and episode by title or entry ID. Omit status to preserve it.",
    inputSchema: {
      ...selector,
      season: seasonSchema,
      episode: episodeSchema,
      status: statusSchema.optional(),
    },
    outputSchema: showSchema,
    annotations: { openWorldHint: false },
  }, ({ title, entry_id, season, episode, status }) =>
    toolResult(() => watchlist.update({ title, entry_id }, { season, episode, status })));

  mcp.registerTool("update_show", {
    description: "Edit a title's metadata (new_title, show_type, genre, or notes) by title or entry ID.",
    inputSchema: {
      ...selector,
      new_title: titleInput.optional(),
      show_type: z.string().optional(),
      genre: z.string().optional(),
      notes: z.string().trim().max(2000).nullable().optional(),
    },
    outputSchema: showSchema,
    annotations: { openWorldHint: false },
  }, ({ title, entry_id, new_title, show_type, genre, notes }) => toolResult(async () => {
    if (
      new_title === undefined &&
      show_type === undefined &&
      genre === undefined &&
      notes === undefined
    ) {
      throw new WatchlistError("Provide at least one field to update (new_title, show_type, genre, or notes).");
    }

    const current = await watchlist.get({ title, entry_id });
    const mediaType = show_type !== undefined ? show_type.trim().toLowerCase() : current.type;
    const targetGenre = genre !== undefined ? genre : (show_type !== undefined ? "other" : current.genre);
    const genreKey = validateGenre(mediaType, targetGenre);

    return watchlist.update(
      { entry_id: current.id },
      {
        title: new_title !== undefined ? cleanTitle(new_title) : undefined,
        mediaType: show_type !== undefined ? mediaType : undefined,
        genre: genre !== undefined || show_type !== undefined ? genreKey : undefined,
        notes: notes === undefined ? undefined : (notes === null || notes === "" ? null : notes),
      },
    );
  }));

  mcp.registerTool("rate_show", {
    description: "Rate a title from 0 to 10 (or pass null to clear the rating). Use the title or entry ID.",
    inputSchema: { ...selector, rating: ratingSchema.nullable() },
    outputSchema: showSchema,
    annotations: { openWorldHint: false },
  }, ({ title, entry_id, rating }) =>
    toolResult(() => watchlist.update({ title, entry_id }, { rating })));

  mcp.registerTool("set_status", {
    description: "Change a title's status independently of episode progress. Use the title or entry ID.",
    inputSchema: { ...selector, status: statusSchema },
    outputSchema: showSchema,
    annotations: { openWorldHint: false },
  }, ({ title, entry_id, status }) =>
    toolResult(() => watchlist.update({ title, entry_id }, { status })));

  mcp.registerTool("delete_show", {
    description: "Remove a title from your watchlist by title or entry ID.",
    inputSchema: selector,
    outputSchema: {
      id: z.number().int(),
      title: z.string(),
      status: z.literal("Deleted"),
      msg: z.string(),
    },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, ({ title, entry_id }) => toolResult(async () => {
    const deleted = await watchlist.delete({ title, entry_id });
    return {
      id: deleted.id,
      title: deleted.title,
      status: "Deleted",
      msg: `Removed ${deleted.title} from your watchlist.`,
    };
  }));

  mcp.registerTool("my_list", {
    description: "List your watchlist entries with filtering, sorting, and pagination.",
    inputSchema: {
      status: statusSchema.nullish(),
      genre: z.string().nullish(),
      media_type: z.string().nullish(),
      query: z.string().nullish(),
      sort_by: sortBySchema.nullish(),
      sort_order: sortOrderSchema.nullish(),
      limit: z.number().int().min(1).max(200).nullish(),
      offset: z.number().int().min(0).nullish(),
    },
    outputSchema: {
      items: z.array(showSchema),
      total: z.number().int(),
      limit: z.number().int(),
      offset: z.number().int(),
      has_more: z.boolean(),
    },
    annotations: readOnly,
  }, ({ status, genre, media_type, query, sort_by, sort_order, limit, offset }) =>
    toolResult(() =>
      watchlist.list({
        status: status ?? undefined,
        genre: genre?.trim().toLowerCase() || undefined,
        media_type: media_type?.trim().toLowerCase() || undefined,
        query: query ?? undefined,
        sort_by: sort_by ?? undefined,
        sort_order: sort_order ?? undefined,
        limit: limit ?? undefined,
        offset: offset ?? undefined,
      }),
    ));

  mcp.registerTool("watchlist_stats", {
    description: "Get aggregated watchlist analytics for your watchlist including totals, average rating, episode count, and breakdowns.",
    inputSchema: {},
    outputSchema: watchlistStatsSchema,
    annotations: readOnly,
  }, () => toolResult(() => watchlist.stats()));

  mcp.registerResource("categories", "binge://categories", {
    mimeType: "application/json",
    description: "All supported media types and genres.",
  }, (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(taxonomy) }],
  }));

  mcp.registerResource("stats", "binge://stats", {
    mimeType: "application/json",
    description: "Live aggregated watchlist statistics from PostgreSQL.",
  }, async (uri) => {
    const summary = await watchlist.stats();
    return {
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(summary) }],
    };
  });

  mcp.registerResource(
    "show",
    new ResourceTemplate("binge://shows/{id}", {
      list: async () => {
        const { items } = await watchlist.list({ limit: 200 });
        return {
          resources: items.map((item) => ({
            uri: `binge://shows/${item.id}`,
            name: item.title,
            mimeType: "application/json",
            description: `${item.type} · ${item.status}`,
          })),
        };
      },
    }),
    {
      mimeType: "application/json",
      description: "Individual watchlist entry by numeric ID.",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (!rawId || !/^\d+$/.test(rawId)) {
        throw new Error(`Invalid show ID '${rawId ?? ""}'. Expected a positive integer.`);
      }
      const id = Number.parseInt(rawId, 10);
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(`Invalid show ID '${rawId}'. Expected a positive integer.`);
      }
      const show = await watchlist.get({ entry_id: id });
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(show) }],
      };
    },
  );

  mcp.registerPrompt("recommend_next", {
    title: "Recommend Next Watch",
    description: "Suggest what to watch next based on your backlog, current shows, and top-rated favorites.",
    argsSchema: {
      media_type: z.string().optional(),
      mood: z.string().optional(),
    },
  }, async ({ media_type, mood }) => {
    const normalizedType = media_type?.trim().toLowerCase() || undefined;
    if (normalizedType !== undefined) genresFor(normalizedType);

    const [planToWatch, watching, topCompleted] = await Promise.all([
      watchlist.list({ status: "Plan to Watch", media_type: normalizedType, limit: 25 }),
      watchlist.list({ status: "Watching", media_type: normalizedType, limit: 15 }),
      watchlist.list({
        status: "Completed",
        media_type: normalizedType,
        sort_by: "rating",
        sort_order: "desc",
        limit: 10,
      }),
    ]);

    const context = {
      requested_media_type: normalizedType ?? "any",
      mood: mood?.trim() || "any",
      currently_watching: watching.items,
      plan_to_watch_backlog: planToWatch.items,
      top_rated_completed: topCompleted.items,
    };

    return {
      description: "Personalized recommendation prompt using your watchlist data.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Recommend 3 titles for me to watch next based on my watchlist below.",
              "Prioritize strong matches from my 'Plan to Watch' backlog (or suggest new titles if the backlog is empty),",
              "respecting my requested media type and mood, and explain briefly why each pick fits my top-rated taste.",
              "",
              JSON.stringify(context, null, 2),
            ].join("\n"),
          },
        },
      ],
    };
  });

  mcp.registerPrompt("watchlist_review", {
    title: "Watchlist Review",
    description: "Analyze watching habits, stalled titles, and unrated entries.",
    argsSchema: {
      status: statusSchema.optional(),
    },
  }, async ({ status }) => {
    const [summary, entries] = await Promise.all([
      watchlist.stats(),
      watchlist.list({ status, limit: 25 }),
    ]);

    return {
      description: "Summary and cleanup review of your watchlist.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Review my watchlist statistics and recent entries below.",
              "Summarize my watching habits, call out any stalled or unrated shows, and suggest what to finish, drop, or prioritize next.",
              "",
              JSON.stringify({ stats: summary, entries: entries.items, filter_status: status ?? "all" }, null, 2),
            ].join("\n"),
          },
        },
      ],
    };
  });

  return mcp;
}
