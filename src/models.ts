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

export const ownerIdSchema = z
  .string({ error: "Owner ID is required." })
  .trim()
  .min(1, "Owner ID cannot be blank.")
  .max(128, "Owner ID cannot exceed 128 characters.")
  .regex(
    /^[a-zA-Z0-9._@-]+$/,
    "Owner ID may only contain letters, digits, and . _ @ -",
  );

export const sortBySchema = z.enum(["last_updated", "rating", "title", "created_at"]);
export type SortBy = z.infer<typeof sortBySchema>;

export const sortOrderSchema = z.enum(["asc", "desc"]);
export type SortOrder = z.infer<typeof sortOrderSchema>;

export const showSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  type: z.string(),
  genre: z.string(),
  status: statusSchema,
  season: seasonSchema,
  episode: episodeSchema,
  rating: ratingSchema.nullable(),
  notes: z.string().nullable(),
  created_at: z.string(),
  last_updated: z.string(),
});

export type Show = z.infer<typeof showSchema>;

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
  title?: string;
  entry_id?: number;
};

export type ShowFilters = {
  status?: Status;
  genre?: string;
  media_type?: string;
  query?: string;
  sort_by?: SortBy;
  sort_order?: SortOrder;
  limit?: number;
  offset?: number;
};

export type ShowListResult = {
  items: Show[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
};

export type AddShowInput = {
  title: string;
  mediaType: string;
  genre: string;
  status: Status;
  season?: number;
  episode?: number;
  notes?: string | null;
};

export type UpdateShowChanges = {
  title?: string;
  mediaType?: string;
  genre?: string;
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

const validatedAddInputSchema = z.object({
  title: z.string().transform(cleanTitle).refine((v) => v.length > 0, "Enter a non-blank title."),
  mediaType: z.string().trim().min(1, "Media type cannot be blank.").transform((v) => v.toLowerCase()),
  genre: z.string().trim().min(1, "Genre cannot be blank.").transform((v) => v.toLowerCase()),
  status: statusSchema,
  season: seasonSchema.optional(),
  episode: episodeSchema.optional(),
  notes: z.string().trim().max(2000, "Notes cannot exceed 2000 characters.").nullable().optional(),
});

const validatedUpdateChangesSchema = z.object({
  title: z.string().transform(cleanTitle).refine((v) => v.length > 0, "Enter a non-blank title.").optional(),
  mediaType: z.string().trim().min(1, "Media type cannot be blank.").transform((v) => v.toLowerCase()).optional(),
  genre: z.string().trim().min(1, "Genre cannot be blank.").transform((v) => v.toLowerCase()).optional(),
  status: statusSchema.optional(),
  season: seasonSchema.optional(),
  episode: episodeSchema.optional(),
  rating: ratingSchema.nullable().optional(),
  notes: z.string().trim().max(2000, "Notes cannot exceed 2000 characters.").nullable().optional(),
});

export function validateAddShowInput(input: AddShowInput): AddShowInput {
  return parseOrThrow(validatedAddInputSchema, input);
}

export function validateUpdateShowChanges(changes: UpdateShowChanges): UpdateShowChanges {
  return parseOrThrow(validatedUpdateChangesSchema, changes);
}

export function validateStatus(status: unknown): Status {
  return parseOrThrow(statusSchema, status);
}
