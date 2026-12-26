import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AuthMode } from "./auth.js";
import type { CatalogProvider } from "./catalog.js";
import {
  AmbiguousMatchError,
  buildCatalogSelectionQuestion,
  buildDuplicateTitleConfirmationQuestion,
  buildUpdateShowDisambiguationQuestion,
  catalogCandidateSchema,
  catalogSearchResultSchema,
  cleanTitle,
  episodeSchema,
  eventNoteSchema,
  idempotencyKeySchema,
  matchSearchResultSchema,
  providerIdSchema,
  providerSchema,
  ratingSchema,
  releaseYearSchema,
  seasonSchema,
  showSchema,
  sortBySchema,
  sortOrderSchema,
  statusSchema,
  watchEventSchema,
  watchEventTypeSchema,
  WatchlistError,
  watchlistStatsSchema,
  watchLogTypeSchema,
  type WatchlistStore,
} from "./models.js";

type Taxonomy = Record<string, string[]>;

export type McpServerOptions = {
  authMode?: AuthMode;
  catalog?: CatalogProvider | CatalogProvider[];
};

export const SERVER_INSTRUCTIONS = [
  "When a user asks to add a title they have not saved yet (for example 'Add One Piece'), call search_catalog first if configured, show the matching candidates with title, release year, and format, ask a brief follow-up question to confirm which candidate they want, and then save it with add_from_catalog using the exact provider and provider_id.",
  "If the catalog is not configured or cannot find the title, fall back to manual entry with add_show after confirming media type and optional release year.",
  "Use find_matches when checking titles already on the user's watchlist. When any tool returns needs_confirmation with candidates and a follow_up_question, ask the user that follow-up question and retry with entry_id, provider + provider_id, or show_type + release_year (on update_show, use entry_id or provider + provider_id since show_type and release_year set the new values; on add_show, confirmed: true also works).",
  "When logging watched episodes via update_progress, pass watch_type ('first_watch', 'rewatch', or 'correction') and an idempotency_key so retries do not create duplicate history events. Use watch_history to inspect past logs and undo_progress to revert the latest mistake while preserving the audit trail.",
  "Preserve the user's exact capitalization for display titles; never reject or alter casing on titles like 'iOS', 'IMDb', or 'Re:ZERO'.",
].join(" ");

const titleInput = z.string().min(1).refine((title) => cleanTitle(title) !== "", "Enter a non-blank title.");

const disambiguatedSelector = {
  entry_id: z.number().int().positive().optional(),
  title: titleInput.optional(),
  show_type: z.string().optional(),
  release_year: releaseYearSchema.optional(),
  provider: providerSchema.optional(),
  provider_id: providerIdSchema.optional(),
};

const updateShowSelector = {
  entry_id: z.number().int().positive().optional(),
  title: titleInput.optional(),
  provider: providerSchema.optional(),
  provider_id: providerIdSchema.optional(),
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
    if (error instanceof AmbiguousMatchError) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: "needs_confirmation",
              needs_confirmation: true,
              follow_up_question: error.followUpQuestion,
              candidates: error.candidates,
            }),
          },
        ],
      };
    }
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
  const mcp = new McpServer(
    { name: "BingeTracker", version: "1.0.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const authMode: AuthMode = options?.authMode ?? "personal";
  const catalogs = new Map<string, CatalogProvider>();
  if (options?.catalog) {
    const list = Array.isArray(options.catalog) ? options.catalog : [options.catalog];
    for (const entry of list) {
      catalogs.set(entry.provider.toLowerCase(), entry);
    }
  }

  function resolveCatalog(providerName: string): CatalogProvider {
    if (catalogs.size === 0) {
      throw new WatchlistError(
        "Catalog search is not configured. Set TMDB_READ_ACCESS_TOKEN (or TMDB_API_KEY) in .env to enable TMDB lookups, or use add_show for manual entry.",
      );
    }
    const key = providerName.trim().toLowerCase();
    const provider = catalogs.get(key);
    if (!provider) {
      throw new WatchlistError(
        `Unknown catalog provider '${key}'. Configured providers: ${[...catalogs.keys()].join(", ")}.`,
      );
    }
    return provider;
  }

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
      auth_mode: z.enum(["personal", "supabase"]),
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

  mcp.registerTool("find_matches", {
    description: "Search titles already on your watchlist for exact or similar matches and get a follow-up question when confirmation is needed.",
    inputSchema: {
      title: titleInput,
      show_type: z.string().optional(),
      release_year: releaseYearSchema.optional(),
      provider: providerSchema.optional(),
      provider_id: providerIdSchema.optional(),
    },
    outputSchema: matchSearchResultSchema,
    annotations: readOnly,
  }, ({ title, show_type, release_year, provider, provider_id }) =>
    toolResult(() => watchlist.findMatches({ title, show_type, release_year, provider, provider_id })));

  mcp.registerTool("search_catalog", {
    description: "Search an external media catalog (such as TMDB) for movies and TV shows not yet on your watchlist. Show candidates with title, year, and format so the user can choose one before calling add_from_catalog.",
    inputSchema: {
      query: titleInput,
      media_type: z.string().optional(),
      release_year: releaseYearSchema.optional(),
      provider: providerSchema.default("tmdb"),
      limit: z.number().int().min(1).max(20).optional(),
    },
    outputSchema: catalogSearchResultSchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ query, media_type, release_year, provider, limit }) => toolResult(async () => {
    const catalog = resolveCatalog(provider);
    const cleanedQuery = cleanTitle(query);
    const rawCandidates = await catalog.search({ query: cleanedQuery, media_type, release_year, limit });
    const existingByProviderId = await watchlist.findByProviderIds(
      catalog.provider,
      rawCandidates.map((candidate) => candidate.provider_id),
    );

    const candidates = rawCandidates.map((candidate) => {
      const existingId = existingByProviderId.get(candidate.provider_id) ?? null;
      return {
        ...candidate,
        already_in_watchlist: existingId !== null,
        existing_entry_id: existingId,
      };
    });

    return {
      provider: catalog.provider,
      query: cleanedQuery,
      candidates,
      needs_confirmation: true,
      follow_up_question: buildCatalogSelectionQuestion(cleanedQuery, candidates),
    };
  }));

  mcp.registerTool("add_from_catalog", {
    description: "Save a title selected from search_catalog using its exact provider and provider_id. Automatically fills title, release year, media type, and genre from the catalog.",
    inputSchema: {
      provider: providerSchema.default("tmdb"),
      provider_id: providerIdSchema,
      status: statusSchema.default("Plan to Watch"),
      show_type: z.string().optional(),
      genre: z.string().optional(),
      season: seasonSchema.optional(),
      episode: episodeSchema.optional(),
      notes: z.string().trim().max(2000).optional(),
    },
    outputSchema: {
      id: z.number().int(),
      status: z.literal("Added"),
      msg: z.string(),
      show: showSchema,
      catalog_source: catalogCandidateSchema,
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, ({ provider, provider_id, status, show_type, genre, season, episode, notes }) => toolResult(async () => {
    const catalog = resolveCatalog(provider);
    const candidate = await catalog.getById(provider_id);

    const mediaType = show_type !== undefined ? show_type.trim().toLowerCase() : candidate.suggested_media_type;
    const targetGenre = genre !== undefined
      ? genre
      : (show_type !== undefined && mediaType !== candidate.suggested_media_type ? "other" : candidate.suggested_genre);
    const genreKey = validateGenre(mediaType, targetGenre);
    const normalizedNotes = notes && notes.length > 0 ? notes : null;

    const show = await watchlist.add({
      title: candidate.title,
      mediaType,
      genre: genreKey,
      status,
      releaseYear: candidate.release_year,
      provider: candidate.provider,
      providerId: candidate.provider_id,
      season,
      episode,
      notes: normalizedNotes,
    });

    return {
      id: show.id,
      status: "Added",
      msg: `Added ${show.title} (${candidate.provider}:${candidate.provider_id}) to your watchlist.`,
      show,
      catalog_source: candidate,
    };
  }));

  mcp.registerTool("add_show", {
    description: "Manually add a title to your watchlist (use this when the catalog cannot find a title or is unconfigured). Supports release_year, optional provider + provider_id, genre, status, initial progress, and notes.",
    inputSchema: {
      title: titleInput,
      show_type: z.string(),
      genre: z.string().default("other"),
      status: statusSchema.default("Plan to Watch"),
      release_year: releaseYearSchema.optional(),
      provider: providerSchema.optional(),
      provider_id: providerIdSchema.optional(),
      season: seasonSchema.optional(),
      episode: episodeSchema.optional(),
      notes: z.string().trim().max(2000).optional(),
      confirmed: z.boolean().optional(),
    },
    outputSchema: {
      id: z.number().int(),
      status: z.literal("Added"),
      msg: z.string(),
      show: showSchema,
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({
    title,
    show_type,
    genre,
    status,
    release_year,
    provider,
    provider_id,
    season,
    episode,
    notes,
    confirmed,
  }) => toolResult(async () => {
    const mediaType = show_type.trim().toLowerCase();
    const genreKey = validateGenre(mediaType, genre);
    const displayTitle = cleanTitle(title);

    if (!confirmed && release_year === undefined && provider_id === undefined) {
      const existing = await watchlist.findMatches({ title: displayTitle });
      if (existing.exact_matches.length > 0) {
        const hasExactSameNullIdentity = existing.exact_matches.some(
          (item) => item.type === mediaType && item.release_year === null,
        );
        if (!hasExactSameNullIdentity) {
          throw new AmbiguousMatchError(
            displayTitle,
            existing.exact_matches,
            buildDuplicateTitleConfirmationQuestion(displayTitle, mediaType, existing.exact_matches),
          );
        }
      }
    }

    const normalizedNotes = notes && notes.length > 0 ? notes : null;
    const show = await watchlist.add({
      title: displayTitle,
      mediaType,
      genre: genreKey,
      status,
      releaseYear: release_year ?? null,
      provider: provider ?? null,
      providerId: provider_id ?? null,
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
    description: "Fetch a single watchlist entry by entry_id, provider + provider_id, or title (optionally narrowed by show_type and release_year).",
    inputSchema: disambiguatedSelector,
    outputSchema: showSchema,
    annotations: readOnly,
  }, ({ entry_id, title, show_type, release_year, provider, provider_id }) =>
    toolResult(() => watchlist.get({ entry_id, title, show_type, release_year, provider, provider_id })));

  mcp.registerTool("update_progress", {
    description: "Log episode progress and update current season/episode. Records watch history (first_watch, rewatch, or correction) and deduplicates retries via idempotency_key or identical repeat calls. Omit status to preserve it.",
    inputSchema: {
      ...disambiguatedSelector,
      season: seasonSchema,
      episode: episodeSchema,
      status: statusSchema.optional(),
      watch_type: watchLogTypeSchema.optional(),
      logged_at: z.string().optional(),
      note: eventNoteSchema.optional(),
      idempotency_key: idempotencyKeySchema.optional(),
    },
    outputSchema: {
      ...showSchema.shape,
      event: watchEventSchema,
      deduplicated: z.boolean(),
    },
    annotations: { openWorldHint: false },
  }, ({
    entry_id,
    title,
    show_type,
    release_year,
    provider,
    provider_id,
    season,
    episode,
    status,
    watch_type,
    logged_at,
    note,
    idempotency_key,
  }) => toolResult(async () => {
    const result = await watchlist.logProgress(
      { entry_id, title, show_type, release_year, provider, provider_id },
      {
        season,
        episode,
        status,
        watchType: watch_type,
        loggedAt: logged_at,
        note: note ?? null,
        idempotencyKey: idempotency_key,
      },
    );
    return {
      ...result.show,
      event: result.event,
      deduplicated: result.deduplicated,
    };
  }));

  mcp.registerTool("watch_history", {
    description: "View logged episode history (first_watch, rewatch, correction, and undo records) for a specific entry or across your entire watchlist.",
    inputSchema: {
      ...disambiguatedSelector,
      event_type: watchEventTypeSchema.nullish(),
      limit: z.number().int().min(1).max(200).nullish(),
      offset: z.number().int().min(0).nullish(),
    },
    outputSchema: {
      items: z.array(watchEventSchema),
      total: z.number().int(),
      limit: z.number().int(),
      offset: z.number().int(),
      has_more: z.boolean(),
    },
    annotations: readOnly,
  }, ({ entry_id, title, show_type, release_year, provider, provider_id, event_type, limit, offset }) =>
    toolResult(() =>
      watchlist.history({
        selector: { entry_id, title, show_type, release_year, provider, provider_id },
        event_type: event_type ?? undefined,
        limit: limit ?? undefined,
        offset: offset ?? undefined,
      }),
    ));

  mcp.registerTool("undo_progress", {
    description: "Undo the most recent progress update for a title, restoring its prior season, episode, and status while keeping both the original log and undo correction visible in history.",
    inputSchema: {
      ...disambiguatedSelector,
      event_id: z.number().int().positive().optional(),
      note: eventNoteSchema.optional(),
      idempotency_key: idempotencyKeySchema.optional(),
    },
    outputSchema: {
      show: showSchema,
      undone_event: watchEventSchema,
      undo_event: watchEventSchema,
      deduplicated: z.boolean(),
    },
    annotations: { openWorldHint: false },
  }, ({ entry_id, title, show_type, release_year, provider, provider_id, event_id, note, idempotency_key }) =>
    toolResult(() =>
      watchlist.undoProgress(
        { entry_id, title, show_type, release_year, provider, provider_id },
        { eventId: event_id, note: note ?? null, idempotencyKey: idempotency_key },
      ),
    ));

  mcp.registerTool("update_show", {
    description: "Edit a title's metadata (new_title, show_type, genre, release_year, new_provider + new_provider_id, or notes) by entry_id, provider + provider_id, or title.",
    inputSchema: {
      ...updateShowSelector,
      new_title: titleInput.optional(),
      show_type: z.string().optional(),
      genre: z.string().optional(),
      release_year: releaseYearSchema.nullable().optional(),
      new_provider: providerSchema.nullable().optional(),
      new_provider_id: providerIdSchema.nullable().optional(),
      notes: z.string().trim().max(2000).nullable().optional(),
    },
    outputSchema: showSchema,
    annotations: { openWorldHint: false },
  }, ({
    entry_id,
    title,
    provider,
    provider_id,
    new_title,
    show_type,
    genre,
    release_year,
    new_provider,
    new_provider_id,
    notes,
  }) => toolResult(async () => {
    if (
      new_title === undefined &&
      show_type === undefined &&
      genre === undefined &&
      release_year === undefined &&
      new_provider === undefined &&
      new_provider_id === undefined &&
      notes === undefined
    ) {
      throw new WatchlistError(
        "Provide at least one field to update (new_title, show_type, genre, release_year, new_provider + new_provider_id, or notes).",
      );
    }

    let current;
    try {
      current = await watchlist.get({ entry_id, title, provider, provider_id });
    } catch (error) {
      if (error instanceof AmbiguousMatchError) {
        throw new AmbiguousMatchError(
          title?.trim() ?? "",
          error.candidates,
          buildUpdateShowDisambiguationQuestion(title?.trim() ?? "", error.candidates),
        );
      }
      throw error;
    }
    const mediaType = show_type !== undefined ? show_type.trim().toLowerCase() : current.type;
    const targetGenre = genre !== undefined ? genre : (show_type !== undefined ? "other" : current.genre);
    const genreKey = validateGenre(mediaType, targetGenre);

    return watchlist.update(
      { entry_id: current.id },
      {
        title: new_title !== undefined ? cleanTitle(new_title) : undefined,
        mediaType: show_type !== undefined ? mediaType : undefined,
        genre: genre !== undefined || show_type !== undefined ? genreKey : undefined,
        releaseYear: release_year,
        provider: new_provider,
        providerId: new_provider_id,
        notes: notes === undefined ? undefined : (notes === null || notes === "" ? null : notes),
      },
    );
  }));

  mcp.registerTool("rate_show", {
    description: "Rate a title from 0 to 10 (or pass null to clear the rating) by entry_id, provider + provider_id, or title.",
    inputSchema: { ...disambiguatedSelector, rating: ratingSchema.nullable() },
    outputSchema: showSchema,
    annotations: { openWorldHint: false },
  }, ({ entry_id, title, show_type, release_year, provider, provider_id, rating }) =>
    toolResult(() =>
      watchlist.update(
        { entry_id, title, show_type, release_year, provider, provider_id },
        { rating },
      ),
    ));

  mcp.registerTool("set_status", {
    description: "Change a title's status independently of episode progress by entry_id, provider + provider_id, or title.",
    inputSchema: { ...disambiguatedSelector, status: statusSchema },
    outputSchema: showSchema,
    annotations: { openWorldHint: false },
  }, ({ entry_id, title, show_type, release_year, provider, provider_id, status }) =>
    toolResult(() =>
      watchlist.update(
        { entry_id, title, show_type, release_year, provider, provider_id },
        { status },
      ),
    ));

  mcp.registerTool("delete_show", {
    description: "Remove a title from your watchlist by entry_id, provider + provider_id, or title (with optional show_type / release_year).",
    inputSchema: disambiguatedSelector,
    outputSchema: {
      id: z.number().int(),
      title: z.string(),
      status: z.literal("Deleted"),
      msg: z.string(),
    },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, ({ entry_id, title, show_type, release_year, provider, provider_id }) => toolResult(async () => {
    const deleted = await watchlist.delete({ entry_id, title, show_type, release_year, provider, provider_id });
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
      release_year: releaseYearSchema.nullish(),
      provider: providerSchema.nullish(),
      query: z.string().nullish(),
      sort_by: sortBySchema.nullish(),
      sort_order: sortOrderSchema.nullish(),
      limit: z.number().int().min(1).max(200).nullish(),
      offset: z.number().int().min(0).nullish(),
    },
    outputSchema: {
      items: z.array(showSchema),
      total: z.number().int(),
      unfiltered_total: z.number().int(),
      filtered: z.boolean(),
      limit: z.number().int(),
      offset: z.number().int(),
      has_more: z.boolean(),
      message: z.string().nullable(),
    },
    annotations: readOnly,
  }, ({ status, genre, media_type, release_year, provider, query, sort_by, sort_order, limit, offset }) =>
    toolResult(() =>
      watchlist.list({
        status: status ?? undefined,
        genre: genre?.trim().toLowerCase() || undefined,
        media_type: media_type?.trim().toLowerCase() || undefined,
        release_year: release_year ?? undefined,
        provider: provider ?? undefined,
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

  mcp.registerResource("history", "binge://history", {
    mimeType: "application/json",
    description: "Recent episode watch history including first watches, rewatches, corrections, and undos.",
  }, async (uri) => {
    const recent = await watchlist.history({ limit: 50 });
    return {
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(recent) }],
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
            description: `${item.type}${item.release_year ? ` (${item.release_year})` : ""} · ${item.status}`,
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

  mcp.registerPrompt("confirm_media", {
    title: "Confirm Exact Media",
    description: "Ask focused follow-up questions to identify the exact adaptation, release year, provider ID, or existing watchlist entry before adding or modifying media.",
    argsSchema: {
      title: titleInput,
      media_type: z.string().optional(),
      release_year: z.string().optional(),
    },
  }, async ({ title, media_type, release_year }) => {
    const parsedYear =
      release_year !== undefined && release_year.trim() !== ""
        ? releaseYearSchema.parse(Number(release_year.trim()))
        : undefined;
    const matches = await watchlist.findMatches({
      title,
      show_type: media_type,
      release_year: parsedYear,
    });

    return {
      description: "Follow-up confirmation guide to identify the exact media entry.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `The user mentioned '${cleanTitle(title)}'. Before adding or modifying it, ask a concise follow-up question to confirm the exact media they mean.`,
              "Confirm: (1) whether they mean an existing watchlist entry below (by entry_id) or a new entry, (2) the exact media type (for example anime vs. tv_series vs. movies), (3) the release year, and (4) an optional external provider ID (use search_catalog when adding new movies or TV shows).",
              "",
              JSON.stringify(matches, null, 2),
            ].join("\n"),
          },
        },
      ],
    };
  });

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
