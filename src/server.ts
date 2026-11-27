import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { cleanTitle, showSchema, statusSchema } from "./models.js";
import { Watchlist, WatchlistError } from "./watchlist.js";

type Taxonomy = Record<string, string[]>;

const titleInput = z.string().min(1).refine((title) => cleanTitle(title) !== "", "Enter a non-blank title.");
const selector = {
  title: titleInput.optional(),
  entry_id: z.number().int().positive().optional(),
};
const readOnly = { readOnlyHint: true, openWorldHint: false };

function toolResult<T extends Record<string, unknown>>(
  action: () => T,
  format: (value: T) => unknown = (value) => value,
): CallToolResult {
  try {
    const result = action();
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

export function createMcpServer(watchlist: Watchlist, taxonomy: Taxonomy): McpServer {
  const mcp = new McpServer({ name: "BingeTracker", version: "0.2.0" });
  function genresFor(mediaType: string): string[] {
    if (!Object.hasOwn(taxonomy, mediaType)) {
      throw new WatchlistError(`Unknown media type '${mediaType}'. Use one of: ${Object.keys(taxonomy).join(", ")}.`);
    }
    return taxonomy[mediaType];
  }

  mcp.registerTool("get_genres", {
    description: "List allowed genres for a media type such as anime, tv_series, or movies.",
    inputSchema: { media_type: z.string() },
    outputSchema: { media_type: z.string(), genres: z.array(z.string()) },
    annotations: readOnly,
  }, ({ media_type }) => toolResult(() => {
    const key = media_type.trim().toLowerCase();
    return { media_type: key, genres: genresFor(key) };
  }));

  mcp.registerTool("add_show", {
    description: "Add a title to the watchlist. Use get_genres for valid media types and genres.",
    inputSchema: {
      title: titleInput,
      show_type: z.string(),
      genre: z.string().default("other"),
      status: statusSchema.default("Plan to Watch"),
    },
    outputSchema: { id: z.number().int(), status: z.literal("Added"), msg: z.string() },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ title, show_type, genre, status }) => toolResult(() => {
    const mediaType = show_type.trim().toLowerCase();
    const genreKey = genre.trim().toLowerCase();
    const validGenres = genresFor(mediaType);
    if (!validGenres.includes(genreKey)) {
      throw new WatchlistError(`Invalid genre for ${mediaType}. Use one of: ${validGenres.join(", ")}.`);
    }
    const displayTitle = cleanTitle(title);
    const id = watchlist.add(displayTitle, mediaType, genreKey, status);
    return { id, status: "Added", msg: `Added ${displayTitle} to your watchlist.` };
  }));

  mcp.registerTool("update_progress", {
    description: "Set the last watched season and episode by title or entry ID. Omit status to preserve it.",
    inputSchema: {
      ...selector,
      season: z.number().int().nonnegative(),
      episode: z.number().int().nonnegative(),
      status: statusSchema.optional(),
    },
    outputSchema: showSchema,
    annotations: { openWorldHint: false },
  }, ({ title, entry_id, season, episode, status }) =>
    toolResult(() => watchlist.update({ title, entry_id }, { season, episode, status })));

  mcp.registerTool("rate_show", {
    description: "Rate a title from 0 to 10. Use the title or entry ID.",
    inputSchema: { ...selector, rating: z.number().min(0).max(10) },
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

  mcp.registerTool("my_list", {
    description: "List entries by most recent update. Search with a partial title and combine optional filters.",
    inputSchema: {
      status: statusSchema.nullish(),
      genre: z.string().nullish(),
      media_type: z.string().nullish(),
      query: z.string().nullish(),
    },
    outputSchema: { items: z.array(showSchema) },
    annotations: readOnly,
  }, ({ status, genre, media_type, query }) => toolResult(
    () => ({
      items: watchlist.list({
        status: status ?? undefined,
        genre: genre?.trim().toLowerCase() || undefined,
        media_type: media_type?.trim().toLowerCase() || undefined,
        query: query ?? undefined,
      }),
    }),
    ({ items }) => items,
  ));

  mcp.registerResource("categories", "binge://categories", { mimeType: "application/json" }, (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(taxonomy) }],
  }));

  return mcp;
}
