import { z } from "zod";

export const statusSchema = z.enum(["Plan to Watch", "Watching", "On Hold", "Completed", "Dropped"]);
export type Status = z.infer<typeof statusSchema>;

export const showSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  type: z.string(),
  genre: z.string().nullable(),
  status: z.string().nullable(),
  season: z.number().int().nullable(),
  episode: z.number().int().nullable(),
  rating: z.number().nullable(),
  last_updated: z.string().nullable(),
});

export type Show = z.infer<typeof showSchema>;

export type ShowSelector = {
  title?: string;
  entry_id?: number;
};

export type ShowFilters = {
  status?: Status;
  genre?: string;
  media_type?: string;
  query?: string;
};

export function cleanTitle(title: string): string {
  return title.trim().replace(/\s+/gu, " ");
}

export function titleKey(title: string): string {
  return cleanTitle(title.normalize("NFKC")).toLowerCase();
}
