import {
  AmbiguousMatchError,
  buildDisambiguationQuestion,
  buildSimilarConfirmationQuestion,
  titleKey,
  validateAddShowInput,
  validateOwnerId,
  validateProvider,
  validateProviderId,
  validateReleaseYear,
  validateStatus,
  validateUpdateShowChanges,
  WatchlistError,
  type AddShowInput,
  type MatchQuery,
  type MatchSearchResult,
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
  tv_series: ["action_adventure", "sci_fi_fantasy", "other"],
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

  private assertUnique(
    candidate: {
      title: string;
      type: string;
      release_year: number | null;
      provider: string | null;
      provider_id: string | null;
    },
    excludeId?: number,
  ): void {
    const key = titleKey(candidate.title);
    for (const existing of this.ownedRows()) {
      if (excludeId !== undefined && existing.id === excludeId) continue;
      if (
        titleKey(existing.title) === key &&
        existing.type === candidate.type &&
        existing.release_year === candidate.release_year
      ) {
        throw new WatchlistError(`'${candidate.title}' is already on your watchlist.`);
      }
      if (
        candidate.provider !== null &&
        candidate.provider_id !== null &&
        existing.provider === candidate.provider &&
        existing.provider_id === candidate.provider_id
      ) {
        throw new WatchlistError(
          `'${candidate.title}' (${candidate.provider}:${candidate.provider_id}) is already on your watchlist.`,
        );
      }
    }
  }

  async add(input: AddShowInput): Promise<Show> {
    const validated = validateAddShowInput(input);
    const releaseYear = validated.releaseYear ?? null;
    const provider = validated.provider ?? null;
    const providerId = validated.providerId ?? null;

    this.assertUnique({
      title: validated.title,
      type: validated.mediaType,
      release_year: releaseYear,
      provider,
      provider_id: providerId,
    });

    const timestamp = this.backing.now();
    const row: StoredRow = {
      ownerId: this.ownerId,
      id: this.backing.allocateId(),
      title: validated.title,
      type: validated.mediaType,
      genre: validated.genre,
      release_year: releaseYear,
      provider,
      provider_id: providerId,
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

    const nextTitle = validated.title ?? existing.title;
    const nextType = validated.mediaType ?? existing.type;
    const nextReleaseYear = validated.releaseYear === undefined ? existing.release_year : validated.releaseYear;
    const nextProvider = validated.provider === undefined ? existing.provider : validated.provider;
    const nextProviderId = validated.providerId === undefined ? existing.provider_id : validated.providerId;

    this.assertUnique(
      {
        title: nextTitle,
        type: nextType,
        release_year: nextReleaseYear,
        provider: nextProvider,
        provider_id: nextProviderId,
      },
      existing.id,
    );

    const updated: StoredRow = {
      ...existing,
      title: nextTitle,
      type: nextType,
      genre: validated.genre ?? existing.genre,
      release_year: nextReleaseYear,
      provider: nextProvider,
      provider_id: nextProviderId,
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
    const releaseYearFilter = filters.release_year !== undefined ? validateReleaseYear(filters.release_year) : undefined;
    const providerFilter = filters.provider !== undefined ? validateProvider(filters.provider) : undefined;
    const queryKey = filters.query !== undefined ? titleKey(filters.query) : "";

    const owned = this.ownedRows();
    const isFiltered =
      statusFilter !== undefined ||
      filters.genre !== undefined ||
      filters.media_type !== undefined ||
      releaseYearFilter !== undefined ||
      providerFilter !== undefined ||
      queryKey !== "";

    const filtered = owned.filter((show) => {
      if (statusFilter !== undefined && show.status !== statusFilter) return false;
      if (filters.genre !== undefined && show.genre !== filters.genre) return false;
      if (filters.media_type !== undefined && show.type !== filters.media_type) return false;
      if (releaseYearFilter !== undefined && show.release_year !== releaseYearFilter) return false;
      if (providerFilter !== undefined && show.provider !== providerFilter) return false;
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
      if (sortBy === "release_year") {
        if (a.release_year === null && b.release_year === null) return titleKey(a.title).localeCompare(titleKey(b.title)) || a.id - b.id;
        if (a.release_year === null) return 1;
        if (b.release_year === null) return -1;
        if (a.release_year !== b.release_year) return (a.release_year - b.release_year) * dir;
        return titleKey(a.title).localeCompare(titleKey(b.title)) || a.id - b.id;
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
    const unfilteredTotal = owned.length;
    const message = filtered.length === 0
      ? unfilteredTotal === 0
        ? "Your watchlist is empty."
        : `No entries matched your filters (${unfilteredTotal} total ${unfilteredTotal === 1 ? "entry" : "entries"} on your watchlist).`
      : null;

    return {
      items,
      total: filtered.length,
      unfiltered_total: unfilteredTotal,
      filtered: isFiltered,
      limit,
      offset,
      has_more: offset + items.length < filtered.length,
      message,
    };
  }

  async findMatches(query: MatchQuery): Promise<MatchSearchResult> {
    const key = titleKey(query.title);
    if (!key) throw new WatchlistError("Enter a non-blank title.");

    const hasProvider = query.provider !== undefined;
    const hasProviderId = query.provider_id !== undefined;
    if (hasProvider !== hasProviderId) {
      throw new WatchlistError("Provide both provider and provider_id together, or omit both.");
    }

    const normalizedType = query.show_type?.trim().toLowerCase() || undefined;
    const releaseYear = query.release_year !== undefined ? validateReleaseYear(query.release_year) : undefined;
    const provider = hasProvider ? validateProvider(query.provider) : undefined;
    const providerId = hasProviderId ? validateProviderId(query.provider_id) : undefined;

    const owned = this.ownedRows();
    const exactRows = owned
      .filter((row) => {
        if (provider && providerId) {
          return row.provider === provider && row.provider_id === providerId;
        }
        if (titleKey(row.title) !== key) return false;
        if (normalizedType !== undefined && row.type !== normalizedType) return false;
        if (releaseYear !== undefined && row.release_year !== releaseYear) return false;
        return true;
      })
      .sort((a, b) => (a.release_year ?? 9999) - (b.release_year ?? 9999) || a.id - b.id);

    const exactIds = new Set(exactRows.map((row) => row.id));
    const similarRows = owned
      .filter((row) => {
        if (exactIds.has(row.id)) return false;
        if (normalizedType !== undefined && row.type !== normalizedType) return false;
        return titleKey(row.title).includes(key);
      })
      .sort((a, b) => b.last_updated.localeCompare(a.last_updated) || b.id - a.id)
      .slice(0, 10);

    const exactMatches = exactRows.map((row) => this.stripOwner(row));
    const similarMatches = similarRows.map((row) => this.stripOwner(row));
    const ambiguous = exactMatches.length > 1;
    const needsConfirmation = ambiguous || (exactMatches.length === 0 && similarMatches.length > 0);

    let followUpQuestion: string | null = null;
    if (ambiguous) {
      followUpQuestion = buildDisambiguationQuestion(query.title.trim(), exactMatches);
    } else if (exactMatches.length === 0 && similarMatches.length > 0) {
      followUpQuestion = buildSimilarConfirmationQuestion(query.title.trim(), similarMatches);
    }

    return {
      exact_matches: exactMatches,
      similar_matches: similarMatches,
      ambiguous,
      needs_confirmation: needsConfirmation,
      follow_up_question: followUpQuestion,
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

  private find(selector: ShowSelector): StoredRow {
    const hasEntryId = selector.entry_id !== undefined;
    const hasTitle = selector.title !== undefined;
    const hasProvider = selector.provider !== undefined;
    const hasProviderId = selector.provider_id !== undefined;

    if (hasProvider !== hasProviderId) {
      throw new WatchlistError("Provide both provider and provider_id together, or omit both.");
    }

    const primaryCount = Number(hasEntryId) + Number(hasTitle) + Number(hasProvider);
    if (primaryCount !== 1) {
      throw new WatchlistError("Provide exactly one of: entry_id, provider + provider_id, or title.");
    }

    if (hasEntryId) {
      const found = this.backing.getRows().get(selector.entry_id!);
      if (!found || found.ownerId !== this.ownerId) {
        throw new WatchlistError(`Watchlist entry ${selector.entry_id} was not found.`);
      }
      return found;
    }

    if (hasProvider && hasProviderId) {
      const provider = validateProvider(selector.provider);
      const providerId = validateProviderId(selector.provider_id);
      const found = this.ownedRows().find(
        (row) => row.provider === provider && row.provider_id === providerId,
      );
      if (!found) throw new WatchlistError(`No watchlist entry found for ${provider}:${providerId}.`);
      return found;
    }

    const rawTitle = selector.title!;
    const key = titleKey(rawTitle);
    if (!key) throw new WatchlistError("Enter a non-blank title.");

    const normalizedType = selector.show_type?.trim().toLowerCase() || undefined;
    const releaseYear = selector.release_year !== undefined ? validateReleaseYear(selector.release_year) : undefined;

    const matches = this.ownedRows()
      .filter((row) => {
        if (titleKey(row.title) !== key) return false;
        if (normalizedType !== undefined && row.type !== normalizedType) return false;
        if (releaseYear !== undefined && row.release_year !== releaseYear) return false;
        return true;
      })
      .sort((a, b) => (a.release_year ?? 9999) - (b.release_year ?? 9999) || a.id - b.id);

    if (matches.length === 0) {
      throw new WatchlistError(`'${rawTitle}' is not on your watchlist.`);
    }
    if (matches.length > 1) {
      throw new AmbiguousMatchError(rawTitle, matches.map((row) => this.stripOwner(row)));
    }
    return matches[0];
  }
}
