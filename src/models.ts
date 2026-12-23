import { z } from "zod";

export class WatchlistError extends Error {}

export const VALID_STATUSES = [
  "Plan to Watch",
  "Watching",
  "On Hold",
  "Completed",
  "Dropped",
] as const;

export const WATCH_LOG_TYPES = [
  "first_watch",
  "rewatch",
  "correction",
] as const;

export const WATCH_EVENT_TYPES = [
  "first_watch",
  "rewatch",
  "correction",
  "undo",
] as const;

export const MAX_SEASON = 10_000;
export const MAX_EPISODE = 100_000;
export const MIN_RELEASE_YEAR = 1888;
export const MAX_RELEASE_YEAR = 2100;

export const statusSchema = z.enum(VALID_STATUSES, {
  error: `Invalid status. Use one of: ${VALID_STATUSES.join(", ")}.`,
});
export type Status = z.infer<typeof statusSchema>;

export const watchLogTypeSchema = z.enum(WATCH_LOG_TYPES, {
  error: `Invalid watch_type. Use one of: ${WATCH_LOG_TYPES.join(", ")}.`,
});
export type WatchLogType = z.infer<typeof watchLogTypeSchema>;

export const watchEventTypeSchema = z.enum(WATCH_EVENT_TYPES, {
  error: `Invalid event_type. Use one of: ${WATCH_EVENT_TYPES.join(", ")}.`,
});
export type WatchEventType = z.infer<typeof watchEventTypeSchema>;

export const seasonSchema = z
  .number({ error: "Season must be a number." })
  .int("Season must be an integer.")
  .min(0, "Season cannot be negative.")
  .max(MAX_SEASON, `Season cannot exceed ${MAX_SEASON}.`);

export const episodeSchema = z
  .number({ error: "Episode must be a number." })
  .int("Episode must be an integer.")
  .min(0, "Episode cannot be negative.")
  .max(MAX_EPISODE, `Episode cannot exceed ${MAX_EPISODE}.`);

export const ratingSchema = z
  .number({ error: "Rating must be a number." })
  .finite("Rating must be a finite number.")
  .min(0, "Rating must be between 0 and 10.")
  .max(10, "Rating must be between 0 and 10.");

export const releaseYearSchema = z
  .number({ error: "Release year must be a number." })
  .int("Release year must be an integer.")
  .min(MIN_RELEASE_YEAR, `Release year must be at least ${MIN_RELEASE_YEAR}.`)
  .max(MAX_RELEASE_YEAR, `Release year cannot exceed ${MAX_RELEASE_YEAR}.`);

export const providerSchema = z
  .string({ error: "Provider must be a string." })
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9][a-z0-9_-]{1,31}$/,
    "Provider must be 2-32 lowercase letters, digits, hyphens, or underscores (for example: tmdb, imdb, mal, anilist).",
  );

export const providerIdSchema = z
  .string({ error: "Provider ID must be a string." })
  .trim()
  .min(1, "Provider ID cannot be blank.")
  .max(128, "Provider ID cannot exceed 128 characters.");

export const idempotencyKeySchema = z
  .string({ error: "Idempotency key must be a string." })
  .trim()
  .min(1, "Idempotency key cannot be blank.")
  .max(128, "Idempotency key cannot exceed 128 characters.");

export const eventNoteSchema = z
  .string({ error: "Note must be a string." })
  .trim()
  .max(500, "Note cannot exceed 500 characters.");

export const ownerIdSchema = z
  .string({ error: "Owner ID is required." })
  .trim()
  .min(1, "Owner ID cannot be blank.")
  .max(128, "Owner ID cannot exceed 128 characters.")
  .regex(
    /^[a-zA-Z0-9._@-]+$/,
    "Owner ID may only contain letters, digits, and . _ @ -",
  );

export const sortBySchema = z.enum(["last_updated", "rating", "title", "created_at", "release_year"]);
export type SortBy = z.infer<typeof sortBySchema>;

export const sortOrderSchema = z.enum(["asc", "desc"]);
export type SortOrder = z.infer<typeof sortOrderSchema>;

export const showSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  type: z.string(),
  genre: z.string(),
  release_year: releaseYearSchema.nullable(),
  provider: z.string().nullable(),
  provider_id: z.string().nullable(),
  status: statusSchema,
  season: seasonSchema,
  episode: episodeSchema,
  rating: ratingSchema.nullable(),
  notes: z.string().nullable(),
  created_at: z.string(),
  last_updated: z.string(),
});

export type Show = z.infer<typeof showSchema>;

export const watchEventSchema = z.object({
  id: z.number().int(),
  show_id: z.number().int(),
  show_title: z.string(),
  event_type: watchEventTypeSchema,
  season: seasonSchema,
  episode: episodeSchema,
  status: statusSchema,
  previous_season: seasonSchema,
  previous_episode: episodeSchema,
  previous_status: statusSchema,
  reverted_event_id: z.number().int().nullable(),
  undone: z.boolean(),
  note: z.string().nullable(),
  logged_at: z.string(),
});

export type WatchEvent = z.infer<typeof watchEventSchema>;

export const catalogFormatSchema = z.enum(["movie", "tv"]);
export type CatalogFormat = z.infer<typeof catalogFormatSchema>;

export const catalogCandidateSchema = z.object({
  provider: z.string(),
  provider_id: z.string(),
  title: z.string(),
  original_title: z.string().nullable(),
  release_year: releaseYearSchema.nullable(),
  format: catalogFormatSchema,
  suggested_media_type: z.string(),
  suggested_genre: z.string(),
  overview: z.string().nullable(),
  original_language: z.string().nullable(),
  origin_country: z.array(z.string()),
});

export type CatalogCandidate = z.infer<typeof catalogCandidateSchema>;

export const catalogCandidateWithStatusSchema = catalogCandidateSchema.extend({
  already_in_watchlist: z.boolean(),
  existing_entry_id: z.number().int().nullable(),
});

export type CatalogCandidateWithStatus = z.infer<typeof catalogCandidateWithStatusSchema>;

export const catalogSearchResultSchema = z.object({
  provider: z.string(),
  query: z.string(),
  candidates: z.array(catalogCandidateWithStatusSchema),
  needs_confirmation: z.boolean(),
  follow_up_question: z.string().nullable(),
});

export type CatalogSearchResult = z.infer<typeof catalogSearchResultSchema>;

export const matchSearchResultSchema = z.object({
  exact_matches: z.array(showSchema),
  similar_matches: z.array(showSchema),
  ambiguous: z.boolean(),
  needs_confirmation: z.boolean(),
  follow_up_question: z.string().nullable(),
});

export type MatchSearchResult = z.infer<typeof matchSearchResultSchema>;

export const undatedProgressSchema = z.object({
  show_id: z.number().int(),
  title: z.string(),
  starting_season: seasonSchema,
  starting_episode: episodeSchema,
  current_season: seasonSchema,
  current_episode: episodeSchema,
  status: statusSchema,
});

export type UndatedProgress = z.infer<typeof undatedProgressSchema>;

export const watchlistStatsSchema = z.object({
  total_shows: z.number().int(),
  completed_titles: z.number().int(),
  rated_shows: z.number().int(),
  average_rating: z.number().nullable(),
  total_episodes_watched: z.number().int(),
  logged_episodes_watched: z.number().int(),
  first_watch_episodes: z.number().int(),
  rewatches: z.number().int(),
  corrections_logged: z.number().int(),
  episodes_watched_this_week: z.number().int(),
  pre_history_episodes: z.number().int(),
  undated_progress: z.array(undatedProgressSchema),
  by_status: z.record(z.string(), z.number().int()),
  by_media_type: z.record(z.string(), z.number().int()),
  top_genres: z.array(z.object({
    genre: z.string(),
    count: z.number().int(),
  })),
});

export type WatchlistStats = z.infer<typeof watchlistStatsSchema>;

export type StatsShowRecord = {
  id: number;
  title: string;
  type: string;
  genre: string;
  status: Status;
  season: number;
  episode: number;
  rating: number | null;
};

export type StatsEventRecord = {
  id: number;
  showId: number;
  eventType: WatchEventType;
  previousSeason: number;
  previousEpisode: number;
  loggedAt: Date;
  undone: boolean;
};

export function computeWatchlistStats(
  shows: StatsShowRecord[],
  events: StatsEventRecord[],
  now: Date = new Date(),
): WatchlistStats {
  const weekCutoffMs = now.getTime() - 7 * 24 * 60 * 60 * 1000;
  const sortedEvents = [...events].sort((a, b) => a.id - b.id);
  const firstWatchEventByShowId = new Map<number, StatsEventRecord>();

  let firstWatchEpisodes = 0;
  let rewatches = 0;
  let correctionsLogged = 0;
  let episodesWatchedThisWeek = 0;

  for (const event of sortedEvents) {
    if (event.undone || event.eventType === "undo") continue;

    if (event.eventType === "first_watch") {
      if (!firstWatchEventByShowId.has(event.showId)) {
        firstWatchEventByShowId.set(event.showId, event);
      }
      firstWatchEpisodes += 1;
      if (event.loggedAt.getTime() >= weekCutoffMs) {
        episodesWatchedThisWeek += 1;
      }
    } else if (event.eventType === "rewatch") {
      if (!firstWatchEventByShowId.has(event.showId)) {
        firstWatchEventByShowId.set(event.showId, event);
      }
      rewatches += 1;
      if (event.loggedAt.getTime() >= weekCutoffMs) {
        episodesWatchedThisWeek += 1;
      }
    } else if (event.eventType === "correction") {
      correctionsLogged += 1;
    }
  }

  let completedTitles = 0;
  let ratedShows = 0;
  let ratingSum = 0;
  let preHistoryEpisodes = 0;
  const undatedProgress: UndatedProgress[] = [];
  const byStatus: Record<string, number> = {};
  const byMediaType: Record<string, number> = {};
  const genreCounts = new Map<string, number>();

  for (const show of shows) {
    byStatus[show.status] = (byStatus[show.status] ?? 0) + 1;
    byMediaType[show.type] = (byMediaType[show.type] ?? 0) + 1;
    genreCounts.set(show.genre, (genreCounts.get(show.genre) ?? 0) + 1);

    if (show.status === "Completed") completedTitles += 1;
    if (show.rating !== null) {
      ratedShows += 1;
      ratingSum += show.rating;
    }

    const earliestWatch = firstWatchEventByShowId.get(show.id);
    const startingSeason = earliestWatch ? earliestWatch.previousSeason : show.season;
    const startingEpisode = earliestWatch ? earliestWatch.previousEpisode : show.episode;
    if (startingSeason > 1 || startingEpisode > 0) {
      preHistoryEpisodes += startingEpisode;
      undatedProgress.push({
        show_id: show.id,
        title: show.title,
        starting_season: startingSeason,
        starting_episode: startingEpisode,
        current_season: show.season,
        current_episode: show.episode,
        status: show.status,
      });
    }
  }

  const loggedEpisodesWatched = firstWatchEpisodes + rewatches;
  const topGenres = [...genreCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([genre, count]) => ({ genre, count }));

  return {
    total_shows: shows.length,
    completed_titles: completedTitles,
    rated_shows: ratedShows,
    average_rating: ratedShows > 0 ? Math.round((ratingSum / ratedShows) * 100) / 100 : null,
    total_episodes_watched: loggedEpisodesWatched + preHistoryEpisodes,
    logged_episodes_watched: loggedEpisodesWatched,
    first_watch_episodes: firstWatchEpisodes,
    rewatches,
    corrections_logged: correctionsLogged,
    episodes_watched_this_week: episodesWatchedThisWeek,
    pre_history_episodes: preHistoryEpisodes,
    undated_progress: undatedProgress,
    by_status: byStatus,
    by_media_type: byMediaType,
    top_genres: topGenres,
  };
}

export type ShowSelector = {
  entry_id?: number;
  title?: string;
  show_type?: string;
  release_year?: number;
  provider?: string;
  provider_id?: string;
};

export type MatchQuery = {
  title: string;
  show_type?: string;
  release_year?: number;
  provider?: string;
  provider_id?: string;
};

export type ShowFilters = {
  status?: Status;
  genre?: string;
  media_type?: string;
  release_year?: number;
  provider?: string;
  query?: string;
  sort_by?: SortBy;
  sort_order?: SortOrder;
  limit?: number;
  offset?: number;
};

export type ShowListResult = {
  items: Show[];
  total: number;
  unfiltered_total: number;
  filtered: boolean;
  limit: number;
  offset: number;
  has_more: boolean;
  message: string | null;
};

export type AddShowInput = {
  title: string;
  mediaType: string;
  genre: string;
  status: Status;
  releaseYear?: number | null;
  provider?: string | null;
  providerId?: string | null;
  season?: number;
  episode?: number;
  notes?: string | null;
};

export type UpdateShowChanges = {
  title?: string;
  mediaType?: string;
  genre?: string;
  releaseYear?: number | null;
  provider?: string | null;
  providerId?: string | null;
  status?: Status;
  season?: number;
  episode?: number;
  rating?: number | null;
  notes?: string | null;
};

export type LogProgressInput = {
  season: number;
  episode: number;
  status?: Status;
  watchType?: WatchLogType;
  loggedAt?: string;
  note?: string | null;
  idempotencyKey?: string;
};

export type LogProgressResult = {
  show: Show;
  event: WatchEvent;
  deduplicated: boolean;
};

export type HistoryFilters = {
  selector?: ShowSelector;
  event_type?: WatchEventType;
  limit?: number;
  offset?: number;
};

export type WatchHistoryResult = {
  items: WatchEvent[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
};

export type UndoProgressInput = {
  eventId?: number;
  note?: string | null;
  idempotencyKey?: string;
};

export type UndoProgressResult = {
  show: Show;
  undone_event: WatchEvent;
  undo_event: WatchEvent;
  deduplicated: boolean;
};

export interface WatchlistStore {
  readonly ownerId: string;
  add(input: AddShowInput): Promise<Show>;
  get(selector: ShowSelector): Promise<Show>;
  update(selector: ShowSelector, changes: UpdateShowChanges): Promise<Show>;
  logProgress(selector: ShowSelector, input: LogProgressInput): Promise<LogProgressResult>;
  history(filters?: HistoryFilters): Promise<WatchHistoryResult>;
  undoProgress(selector: ShowSelector, input?: UndoProgressInput): Promise<UndoProgressResult>;
  delete(selector: ShowSelector): Promise<Show>;
  list(filters?: ShowFilters): Promise<ShowListResult>;
  findByProviderIds(provider: string, providerIds: string[]): Promise<Map<string, number>>;
  findMatches(query: MatchQuery): Promise<MatchSearchResult>;
  stats(): Promise<WatchlistStats>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export interface MultiUserWatchlistStore {
  forOwner(ownerId: string): WatchlistStore;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export function cleanTitle(title: string): string {
  return title.trim().replace(/\s+/gu, " ");
}

export function titleKey(title: string): string {
  return cleanTitle(title.normalize("NFKC")).toLowerCase();
}

export function inferWatchLogType(
  existingSeason: number,
  existingEpisode: number,
  nextSeason: number,
  nextEpisode: number,
): WatchLogType {
  if (nextSeason < existingSeason || (nextSeason === existingSeason && nextEpisode < existingEpisode)) {
    return "correction";
  }
  return "first_watch";
}

export function parseLoggedAt(raw: string): Date {
  const trimmed = raw.trim();
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      throw new WatchlistError(`Invalid logged_at date '${raw}'. Use YYYY-MM-DD or an ISO-8601 timestamp.`);
    }
    return date;
  }

  const isoDateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(trimmed);
  if (!isoDateTime) {
    throw new WatchlistError(`Invalid logged_at value '${raw}'. Use YYYY-MM-DD or an ISO-8601 timestamp (e.g. 2026-12-19T20:00:00Z).`);
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new WatchlistError(`Invalid logged_at timestamp '${raw}'.`);
  }
  return parsed;
}

export function formatCandidateLabel(show: Show): string {
  const details: string[] = [show.type];
  if (show.release_year !== null) details.push(String(show.release_year));
  if (show.provider !== null && show.provider_id !== null) {
    details.push(`${show.provider}:${show.provider_id}`);
  }
  details.push(`${show.status} S${show.season}E${show.episode}`);
  return `[ID #${show.id}] "${show.title}" (${details.join(", ")})`;
}

export function formatCatalogCandidateLabel(candidate: CatalogCandidateWithStatus): string {
  const details: string[] = [
    candidate.format,
    candidate.suggested_media_type,
    ...(candidate.release_year !== null ? [String(candidate.release_year)] : []),
    `${candidate.provider}:${candidate.provider_id}`,
  ];
  if (candidate.already_in_watchlist && candidate.existing_entry_id !== null) {
    details.push(`already saved as ID #${candidate.existing_entry_id}`);
  }
  return `"${candidate.title}" (${details.join(", ")})`;
}

export function buildCatalogSelectionQuestion(
  query: string,
  candidates: CatalogCandidateWithStatus[],
): string {
  if (candidates.length === 0) {
    return `No catalog matches were found for '${query}'. Ask the user to confirm the title, media type, and optional release year so you can save it manually with add_show.`;
  }
  const options = candidates.map((candidate, index) => `${index + 1}. ${formatCatalogCandidateLabel(candidate)}`).join(" | ");
  return `Catalog matches for '${query}': ${options}. Ask the user which title to save, then call add_from_catalog with its provider and provider_id (or use add_show for manual entry if none match).`;
}

export function buildDisambiguationQuestion(queryTitle: string, candidates: Show[]): string {
  const options = candidates.map(formatCandidateLabel).join("; ");
  return `Multiple watchlist entries match '${queryTitle}': ${options}. Ask the user a follow-up question to confirm which specific entry they mean, then retry with entry_id (or specify show_type, release_year, or provider + provider_id).`;
}

export function buildUpdateShowDisambiguationQuestion(queryTitle: string, candidates: Show[]): string {
  const options = candidates.map(formatCandidateLabel).join("; ");
  return `Multiple watchlist entries match '${queryTitle}': ${options}. Ask the user a follow-up question to confirm which specific entry they mean, then retry update_show with entry_id or provider + provider_id (show_type and release_year on update_show set the new values rather than selecting an entry).`;
}

export function buildSimilarConfirmationQuestion(queryTitle: string, candidates: Show[]): string {
  const options = candidates.map(formatCandidateLabel).join("; ");
  return `No exact match found for '${queryTitle}', but similar entries exist: ${options}. Ask the user to confirm whether they meant one of these entries or want to add a new title (and confirm its media type, release year, or provider ID).`;
}

export function buildDuplicateTitleConfirmationQuestion(
  title: string,
  mediaType: string,
  existing: Show[],
): string {
  const options = existing.map(formatCandidateLabel).join("; ");
  return `You already have entries named '${title}': ${options}. Ask the user a follow-up question to confirm whether they want to add a separate '${mediaType}' adaptation (and ask for its release_year or provider + provider_id), then retry add_show with release_year, provider + provider_id, or confirmed: true.`;
}

export class AmbiguousMatchError extends WatchlistError {
  readonly candidates: Show[];
  readonly followUpQuestion: string;

  constructor(queryTitle: string, candidates: Show[], customQuestion?: string) {
    const question = customQuestion ?? buildDisambiguationQuestion(queryTitle, candidates);
    super(question);
    this.candidates = candidates;
    this.followUpQuestion = question;
  }
}

function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new WatchlistError(result.error.issues.map((issue) => issue.message).join(" "));
  }
  return result.data;
}

export function validateOwnerId(ownerId: string): string {
  return parseOrThrow(ownerIdSchema, ownerId);
}

function validateProviderPair(
  provider: string | null | undefined,
  providerId: string | null | undefined,
): void {
  const hasProvider = provider !== undefined && provider !== null;
  const hasProviderId = providerId !== undefined && providerId !== null;
  if (hasProvider !== hasProviderId) {
    throw new WatchlistError("Provide both provider and provider_id together, or omit both.");
  }
}

const validatedAddInputSchema = z.object({
  title: z.string().transform(cleanTitle).refine((v) => v.length > 0, "Enter a non-blank title."),
  mediaType: z.string().trim().min(1, "Media type cannot be blank.").transform((v) => v.toLowerCase()),
  genre: z.string().trim().min(1, "Genre cannot be blank.").transform((v) => v.toLowerCase()),
  status: statusSchema,
  releaseYear: releaseYearSchema.nullable().optional(),
  provider: providerSchema.nullable().optional(),
  providerId: providerIdSchema.nullable().optional(),
  season: seasonSchema.optional(),
  episode: episodeSchema.optional(),
  notes: z.string().trim().max(2000, "Notes cannot exceed 2000 characters.").nullable().optional(),
});

const validatedUpdateChangesSchema = z.object({
  title: z.string().transform(cleanTitle).refine((v) => v.length > 0, "Enter a non-blank title.").optional(),
  mediaType: z.string().trim().min(1, "Media type cannot be blank.").transform((v) => v.toLowerCase()).optional(),
  genre: z.string().trim().min(1, "Genre cannot be blank.").transform((v) => v.toLowerCase()).optional(),
  releaseYear: releaseYearSchema.nullable().optional(),
  provider: providerSchema.nullable().optional(),
  providerId: providerIdSchema.nullable().optional(),
  status: statusSchema.optional(),
  season: seasonSchema.optional(),
  episode: episodeSchema.optional(),
  rating: ratingSchema.nullable().optional(),
  notes: z.string().trim().max(2000, "Notes cannot exceed 2000 characters.").nullable().optional(),
});

const validatedLogProgressSchema = z.object({
  season: seasonSchema,
  episode: episodeSchema,
  status: statusSchema.optional(),
  watchType: watchLogTypeSchema.optional(),
  loggedAt: z.string().optional(),
  note: eventNoteSchema.nullable().optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

const validatedUndoProgressSchema = z.object({
  eventId: z.number().int().positive("Event ID must be a positive integer.").optional(),
  note: eventNoteSchema.nullable().optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

export function validateAddShowInput(input: AddShowInput): AddShowInput {
  const parsed = parseOrThrow(validatedAddInputSchema, input);
  validateProviderPair(parsed.provider, parsed.providerId);
  return parsed;
}

export function validateUpdateShowChanges(changes: UpdateShowChanges): UpdateShowChanges {
  const parsed = parseOrThrow(validatedUpdateChangesSchema, changes);
  if (parsed.provider !== undefined || parsed.providerId !== undefined) {
    if ((parsed.provider === undefined) !== (parsed.providerId === undefined)) {
      throw new WatchlistError("Provide both provider and provider_id together, or omit both.");
    }
    validateProviderPair(parsed.provider, parsed.providerId);
  }
  return parsed;
}

export function validateLogProgressInput(input: LogProgressInput): {
  season: number;
  episode: number;
  status?: Status;
  watchType?: WatchLogType;
  loggedAt?: Date;
  note: string | null;
  idempotencyKey?: string;
} {
  const parsed = parseOrThrow(validatedLogProgressSchema, input);
  const loggedAt = parsed.loggedAt !== undefined ? parseLoggedAt(parsed.loggedAt) : undefined;
  const note = parsed.note && parsed.note.length > 0 ? parsed.note : null;
  return {
    season: parsed.season,
    episode: parsed.episode,
    status: parsed.status,
    watchType: parsed.watchType,
    loggedAt,
    note,
    idempotencyKey: parsed.idempotencyKey,
  };
}

export function validateUndoProgressInput(input: UndoProgressInput = {}): {
  eventId?: number;
  note: string | null;
  idempotencyKey?: string;
} {
  const parsed = parseOrThrow(validatedUndoProgressSchema, input);
  const note = parsed.note && parsed.note.length > 0 ? parsed.note : null;
  return {
    eventId: parsed.eventId,
    note,
    idempotencyKey: parsed.idempotencyKey,
  };
}

export function validateStatus(status: unknown): Status {
  return parseOrThrow(statusSchema, status);
}

export function validateWatchEventType(eventType: unknown): WatchEventType {
  return parseOrThrow(watchEventTypeSchema, eventType);
}

export function validateProvider(provider: unknown): string {
  return parseOrThrow(providerSchema, provider);
}

export function validateProviderId(providerId: unknown): string {
  return parseOrThrow(providerIdSchema, providerId);
}

export function validateReleaseYear(releaseYear: unknown): number {
  return parseOrThrow(releaseYearSchema, releaseYear);
}
