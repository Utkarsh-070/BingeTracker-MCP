import { z } from "zod";

export class WatchlistError extends Error {}

export const VALID_STATUSES = [
  "Plan to Watch",
  "Watching",
  "On Hold",
  "Completed",
  "Dropped",
] as const;

export const MAX_SEASON = 10_000;
export const MAX_EPISODE = 100_000;
export const MIN_RELEASE_YEAR = 1888;
export const MAX_RELEASE_YEAR = 2100;

export const statusSchema = z.enum(VALID_STATUSES, {
  error: `Invalid status. Use one of: ${VALID_STATUSES.join(", ")}.`,
});
export type Status = z.infer<typeof statusSchema>;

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

export const matchSearchResultSchema = z.object({
  exact_matches: z.array(showSchema),
  similar_matches: z.array(showSchema),
  ambiguous: z.boolean(),
  needs_confirmation: z.boolean(),
  follow_up_question: z.string().nullable(),
});

export type MatchSearchResult = z.infer<typeof matchSearchResultSchema>;

export const watchlistStatsSchema = z.object({
  total_shows: z.number().int(),
  rated_shows: z.number().int(),
  average_rating: z.number().nullable(),
  total_episodes_watched: z.number().int(),
  by_status: z.record(z.string(), z.number().int()),
  by_media_type: z.record(z.string(), z.number().int()),
  top_genres: z.array(z.object({
    genre: z.string(),
    count: z.number().int(),
  })),
});

export type WatchlistStats = z.infer<typeof watchlistStatsSchema>;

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

export interface WatchlistStore {
  readonly ownerId: string;
  add(input: AddShowInput): Promise<Show>;
  get(selector: ShowSelector): Promise<Show>;
  update(selector: ShowSelector, changes: UpdateShowChanges): Promise<Show>;
  delete(selector: ShowSelector): Promise<Show>;
  list(filters?: ShowFilters): Promise<ShowListResult>;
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

export function formatCandidateLabel(show: Show): string {
  const details: string[] = [show.type];
  if (show.release_year !== null) details.push(String(show.release_year));
  if (show.provider !== null && show.provider_id !== null) {
    details.push(`${show.provider}:${show.provider_id}`);
  }
  details.push(`${show.status} S${show.season}E${show.episode}`);
  return `[ID #${show.id}] "${show.title}" (${details.join(", ")})`;
}

export function buildDisambiguationQuestion(queryTitle: string, candidates: Show[]): string {
  const options = candidates.map(formatCandidateLabel).join("; ");
  return `Multiple watchlist entries match '${queryTitle}': ${options}. Ask the user a follow-up question to confirm which specific entry they mean, then retry with entry_id (or specify show_type, release_year, or provider + provider_id).`;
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

export function validateAddShowInput(input: AddShowInput): AddShowInput {
  const parsed = parseOrThrow(validatedAddInputSchema, input);
  validateProviderPair(parsed.provider, parsed.providerId);
  return parsed;
}

export function validateUpdateShowChanges(changes: UpdateShowChanges): UpdateShowChanges {
  const parsed = parseOrThrow(validatedUpdateChangesSchema, changes);
  if (parsed.provider !== undefined || parsed.providerId !== undefined) {
    validateProviderPair(parsed.provider, parsed.providerId);
  }
  return parsed;
}

export function validateStatus(status: unknown): Status {
  return parseOrThrow(statusSchema, status);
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
