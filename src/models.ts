import { z } from "zod";

export const statusSchema = z.enum(["Plan to Watch", "Watching", "On Hold", "Completed", "Dropped"]);
export type Status = z.infer<typeof statusSchema>;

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
  season: z.number().int(),
  episode: z.number().int(),
  rating: z.number().nullable(),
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
  add(input: AddShowInput): Promise<Show>;
  get(selector: ShowSelector): Promise<Show>;
  update(selector: ShowSelector, changes: UpdateShowChanges): Promise<Show>;
  delete(selector: ShowSelector): Promise<Show>;
  list(filters?: ShowFilters): Promise<ShowListResult>;
  stats(): Promise<WatchlistStats>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export function cleanTitle(title: string): string {
  return title.trim().replace(/\s+/gu, " ");
}

export function titleKey(title: string): string {
  return cleanTitle(title.normalize("NFKC")).toLowerCase();
}
