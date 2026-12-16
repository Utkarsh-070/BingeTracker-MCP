import {
  titleKey,
  validateAddShowInput,
  validateOwnerId,
  validateStatus,
  validateUpdateShowChanges,
  WatchlistError,
  type AddShowInput,
  type MultiUserWatchlistStore,
  type Show,
  type ShowFilters,
  type ShowListResult,
  type ShowSelector,
  type UpdateShowChanges,
  type WatchlistStats,
  type WatchlistStore,
} from "../src/models.js";

export const testTaxonomy = {
  anime: ["shonen", "seinen", "other"],
  movies: ["sci_fi", "other"],
};

type StoredRow = Show & { ownerId: string };

export class MemoryMultiUserWatchlist implements MultiUserWatchlistStore {
  private nextId = 1;
  private tick = 0;
  private readonly rows = new Map<number, StoredRow>();

  forOwner(ownerId: string): WatchlistStore {
    const validatedOwner = validateOwnerId(ownerId);
    return new ScopedMemoryWatchlist(this, validatedOwner);
  }

  now(): string {
    this.tick += 1;
    return new Date(Date.UTC(2026, 0, 1, 0, 0, this.tick)).toISOString();
  }

  allocateId(): number {
    return this.nextId++;
  }

  getRows(): Map<number, StoredRow> {
    return this.rows;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

class ScopedMemoryWatchlist implements WatchlistStore {
  constructor(
    private readonly backing: MemoryMultiUserWatchlist,
    readonly ownerId: string,
  ) {}

  private ownedRows(): StoredRow[] {
    return [...this.backing.getRows().values()].filter((row) => row.ownerId === this.ownerId);
  }

  private stripOwner(row: StoredRow): Show {
    const { ownerId: _ignored, ...show } = row;
    return { ...show };
  }

  async add(input: AddShowInput): Promise<Show> {
    const validated = validateAddShowInput(input);
    const key = titleKey(validated.title);
    for (const existing of this.ownedRows()) {
      if (titleKey(existing.title) === key) {
        throw new WatchlistError(`'${validated.title}' is already on your watchlist.`);
      }
    }
    const timestamp = this.backing.now();
    const row: StoredRow = {
      ownerId: this.ownerId,
      id: this.backing.allocateId(),
      title: validated.title,
      type: validated.mediaType,
      genre: validated.genre,
      status: validated.status,
      season: validated.season ?? 1,
      episode: validated.episode ?? 0,
      rating: null,
      notes: validated.notes ?? null,
      created_at: timestamp,
      last_updated: timestamp,
    };
    this.backing.getRows().set(row.id, row);
    return this.stripOwner(row);
  }

  async get(selector: ShowSelector): Promise<Show> {
    return this.stripOwner(this.find(selector));
  }

  async update(selector: ShowSelector, changes: UpdateShowChanges): Promise<Show> {
    const validated = validateUpdateShowChanges(changes);
    const existing = this.find(selector);
    if (validated.title !== undefined) {
      const nextKey = titleKey(validated.title);
      for (const other of this.ownedRows()) {
        if (other.id !== existing.id && titleKey(other.title) === nextKey) {
          throw new WatchlistError(`'${validated.title}' is already on your watchlist.`);
        }
      }
    }
    const updated: StoredRow = {
      ...existing,
      title: validated.title ?? existing.title,
      type: validated.mediaType ?? existing.type,
      genre: validated.genre ?? existing.genre,
      status: validated.status ?? existing.status,
      season: validated.season ?? existing.season,
      episode: validated.episode ?? existing.episode,
      rating: validated.rating === undefined ? existing.rating : validated.rating,
      notes: validated.notes === undefined ? existing.notes : validated.notes,
      last_updated: this.backing.now(),
    };
    this.backing.getRows().set(existing.id, updated);
    return this.stripOwner(updated);
  }

  async delete(selector: ShowSelector): Promise<Show> {
    const existing = this.find(selector);
    this.backing.getRows().delete(existing.id);
    return this.stripOwner(existing);
  }

  async list(filters: ShowFilters = {}): Promise<ShowListResult> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);
    const sortBy = filters.sort_by ?? "last_updated";
    const sortOrder = filters.sort_order ?? (sortBy === "title" ? "asc" : "desc");
    const statusFilter = filters.status !== undefined ? validateStatus(filters.status) : undefined;
    const queryKey = filters.query !== undefined ? titleKey(filters.query) : "";

    const filtered = this.ownedRows().filter((show) => {
      if (statusFilter !== undefined && show.status !== statusFilter) return false;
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

    const items = filtered.slice(offset, offset + limit).map((row) => this.stripOwner(row));
    return {
      items,
      total: filtered.length,
      limit,
      offset,
      has_more: offset + items.length < filtered.length,
    };
  }

  async stats(): Promise<WatchlistStats> {
    const all = this.ownedRows();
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
    return this.backing.ping();
  }

  async close(): Promise<void> {}

  private find({ title, entry_id: entryId }: ShowSelector): StoredRow {
    if (entryId !== undefined && title === undefined) {
      const found = this.backing.getRows().get(entryId);
      if (!found || found.ownerId !== this.ownerId) {
        throw new WatchlistError(`Watchlist entry ${entryId} was not found.`);
      }
      return found;
    }
    if (entryId !== undefined || title === undefined) {
      throw new WatchlistError("Provide either a title or an entry ID.");
    }
    const key = titleKey(title);
    for (const row of this.ownedRows()) {
      if (titleKey(row.title) === key) return row;
    }
    throw new WatchlistError(`'${title}' is not on your watchlist.`);
  }
}
