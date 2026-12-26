import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { Authenticator, buildSupabaseIssuer } from "../src/auth.js";
import { TmdbCatalogProvider } from "../src/catalog.js";
import {
  AmbiguousMatchError,
  buildDisambiguationQuestion,
  buildSimilarConfirmationQuestion,
  computeWatchlistStats,
  inferWatchLogType,
  titleKey,
  validateAddShowInput,
  validateLogProgressInput,
  validateOwnerId,
  validateProvider,
  validateProviderId,
  validateReleaseYear,
  validateStatus,
  validateUndoProgressInput,
  validateUpdateShowChanges,
  validateWatchEventType,
  WatchlistError,
  type AddShowInput,
  type HistoryFilters,
  type LogProgressInput,
  type LogProgressResult,
  type MatchQuery,
  type MatchSearchResult,
  type MultiUserWatchlistStore,
  type Show,
  type ShowFilters,
  type ShowListResult,
  type ShowSelector,
  type UndoProgressInput,
  type UndoProgressResult,
  type UpdateShowChanges,
  type WatchEvent,
  type WatchHistoryResult,
  type WatchlistStats,
  type WatchlistStore,
} from "../src/models.js";

export const testTaxonomy = {
  anime: ["shonen", "seinen", "movie_adaptation", "other"],
  tv_series: ["action_adventure", "sci_fi_fantasy", "k_drama", "other"],
  movies: ["sci_fi", "blockbuster_action", "animated_feature", "other"],
  documentary: ["history", "true_crime", "other"],
  western_animation: ["adult_animation", "sci_fi_animated", "other"],
};

export function createMockTmdbCatalog(taxonomy: Record<string, string[]> = testTaxonomy): TmdbCatalogProvider {
  const detailsByPath = new Map<string, Record<string, unknown>>([
    [
      "/3/tv/37854",
      {
        id: 37854,
        name: "One Piece",
        original_name: "ワンピース",
        first_air_date: "1999-10-20",
        genres: [{ id: 16, name: "Animation" }, { id: 10759, name: "Action & Adventure" }],
        original_language: "ja",
        origin_country: ["JP"],
        overview: "Monkey D. Luffy sets off on an adventure with his pirate crew.",
      },
    ],
    [
      "/3/tv/111110",
      {
        id: 111110,
        name: "One Piece",
        original_name: "One Piece",
        first_air_date: "2023-08-31",
        genres: [{ id: 10759, name: "Action & Adventure" }, { id: 10765, name: "Sci-Fi & Fantasy" }],
        original_language: "en",
        origin_country: ["US"],
        overview: "Live-action adaptation of the manga.",
      },
    ],
    [
      "/3/movie/438631",
      {
        id: 438631,
        title: "Dune",
        original_title: "Dune",
        release_date: "2021-09-15",
        genres: [{ id: 878, name: "Science Fiction" }, { id: 12, name: "Adventure" }],
        original_language: "en",
        production_countries: [{ iso_3166_1: "US" }],
        overview: "Paul Atreides travels to Arrakis.",
      },
    ],
    [
      "/3/movie/841",
      {
        id: 841,
        title: "Dune",
        original_title: "Dune",
        release_date: "1984-12-14",
        genres: [{ id: 878, name: "Science Fiction" }],
        original_language: "en",
        production_countries: [{ iso_3166_1: "US" }],
        overview: "David Lynch adaptation.",
      },
    ],
  ]);

  const mockFetch: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/3/search/multi" || url.pathname === "/3/search/tv" || url.pathname === "/3/search/movie") {
      const q = (url.searchParams.get("query") ?? "").toLowerCase();
      const results: Record<string, unknown>[] = [];
      if (q.includes("one piece")) {
        if (url.pathname !== "/3/search/movie") {
          results.push(
            {
              id: 37854,
              media_type: "tv",
              name: "One Piece",
              original_name: "ワンピース",
              first_air_date: "1999-10-20",
              genre_ids: [16, 10759],
              original_language: "ja",
              origin_country: ["JP"],
              overview: "Monkey D. Luffy sets off on an adventure with his pirate crew.",
            },
            {
              id: 111110,
              media_type: "tv",
              name: "One Piece",
              original_name: "One Piece",
              first_air_date: "2023-08-31",
              genre_ids: [10759, 10765],
              original_language: "en",
              origin_country: ["US"],
              overview: "Live-action adaptation of the manga.",
            },
          );
        }
        if (url.pathname === "/3/search/multi") {
          results.push({ id: 999, media_type: "person", name: "Eiichiro Oda" });
        }
      } else if (q.includes("dune")) {
        if (url.pathname !== "/3/search/tv") {
          results.push(
            {
              id: 438631,
              media_type: "movie",
              title: "Dune",
              original_title: "Dune",
              release_date: "2021-09-15",
              genre_ids: [878, 12],
              original_language: "en",
              overview: "Paul Atreides travels to Arrakis.",
            },
            {
              id: 841,
              media_type: "movie",
              title: "Dune",
              original_title: "Dune",
              release_date: "1984-12-14",
              genre_ids: [878],
              original_language: "en",
              overview: "David Lynch adaptation.",
            },
          );
        }
      }
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const detail = detailsByPath.get(url.pathname);
    if (detail) {
      return new Response(JSON.stringify(detail), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ status_message: "Not found" }), { status: 404 });
  };

  return new TmdbCatalogProvider({
    readAccessToken: "test-tmdb-bearer-token",
    taxonomy,
    fetchImpl: mockFetch,
  });
}

type StoredRow = Show & { ownerId: string };
type StoredEvent = Omit<WatchEvent, "show_title" | "undone"> & {
  ownerId: string;
  idempotencyKey: string | null;
};

function hasAnySelectorField(selector?: ShowSelector): boolean {
  if (!selector) return false;
  return (
    selector.entry_id !== undefined ||
    selector.title !== undefined ||
    selector.show_type !== undefined ||
    selector.release_year !== undefined ||
    selector.provider !== undefined ||
    selector.provider_id !== undefined
  );
}

export class MemoryMultiUserWatchlist implements MultiUserWatchlistStore {
  private nextId = 1;
  private nextEventId = 1;
  private lastTimestampMs = 0;
  private readonly rows = new Map<number, StoredRow>();
  private readonly events = new Map<number, StoredEvent>();
  private readonly clock: () => Date;

  constructor(options?: { now?: () => Date }) {
    this.clock = options?.now ?? (() => new Date());
  }

  forOwner(ownerId: string): WatchlistStore {
    const validatedOwner = validateOwnerId(ownerId);
    return new ScopedMemoryWatchlist(this, validatedOwner);
  }

  now(): string {
    const currentMs = this.clock().getTime();
    this.lastTimestampMs = currentMs > this.lastTimestampMs ? currentMs : this.lastTimestampMs + 1;
    return new Date(this.lastTimestampMs).toISOString();
  }

  currentTime(): Date {
    return this.clock();
  }

  allocateId(): number {
    return this.nextId++;
  }

  allocateEventId(): number {
    return this.nextEventId++;
  }

  getRows(): Map<number, StoredRow> {
    return this.rows;
  }

  getEvents(): Map<number, StoredEvent> {
    return this.events;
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

  private ownedEvents(): StoredEvent[] {
    return [...this.backing.getEvents().values()].filter((event) => event.ownerId === this.ownerId);
  }

  private isUndone(eventId: number): boolean {
    return this.ownedEvents().some((event) => event.reverted_event_id === eventId);
  }

  private stripOwner(row: StoredRow): Show {
    const { ownerId: _ignored, ...show } = row;
    return { ...show };
  }

  private toPublicEvent(event: StoredEvent): WatchEvent {
    const show = this.backing.getRows().get(event.show_id);
    const { ownerId: _owner, idempotencyKey: _key, ...rest } = event;
    return {
      ...rest,
      show_title: show?.title ?? "",
      undone: this.isUndone(event.id),
    };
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

  async logProgress(selector: ShowSelector, input: LogProgressInput): Promise<LogProgressResult> {
    const validated = validateLogProgressInput(input);
    const existing = this.find(selector);
    const effectiveStatus = validated.status ?? existing.status;
    const eventType = validated.watchType ?? inferWatchLogType(
      existing.season,
      existing.episode,
      validated.season,
      validated.episode,
    );

    const showEvents = this.ownedEvents()
      .filter((event) => event.show_id === existing.id)
      .sort((a, b) => b.id - a.id);

    if (validated.idempotencyKey !== undefined) {
      const previous = showEvents.find((event) => event.idempotencyKey === validated.idempotencyKey);
      if (previous) {
        return {
          show: this.stripOwner(existing),
          event: this.toPublicEvent(previous),
          deduplicated: true,
        };
      }
    } else {
      const latest = showEvents[0];
      if (
        latest &&
        !this.isUndone(latest.id) &&
        latest.event_type === eventType &&
        existing.season === validated.season &&
        existing.episode === validated.episode &&
        existing.status === effectiveStatus &&
        latest.season === validated.season &&
        latest.episode === validated.episode &&
        latest.status === effectiveStatus &&
        latest.note === validated.note &&
        (validated.loggedAt === undefined || new Date(latest.logged_at).getTime() === validated.loggedAt.getTime())
      ) {
        return {
          show: this.stripOwner(existing),
          event: this.toPublicEvent(latest),
          deduplicated: true,
        };
      }
    }

    const now = this.backing.now();
    const createdEvent: StoredEvent = {
      id: this.backing.allocateEventId(),
      ownerId: this.ownerId,
      show_id: existing.id,
      event_type: eventType,
      season: validated.season,
      episode: validated.episode,
      status: effectiveStatus,
      previous_season: existing.season,
      previous_episode: existing.episode,
      previous_status: existing.status,
      reverted_event_id: null,
      idempotencyKey: validated.idempotencyKey ?? null,
      note: validated.note,
      logged_at: validated.loggedAt ? validated.loggedAt.toISOString() : now,
    };
    this.backing.getEvents().set(createdEvent.id, createdEvent);

    const updatedShow: StoredRow = {
      ...existing,
      season: validated.season,
      episode: validated.episode,
      status: effectiveStatus,
      last_updated: now,
    };
    this.backing.getRows().set(existing.id, updatedShow);

    return {
      show: this.stripOwner(updatedShow),
      event: this.toPublicEvent(createdEvent),
      deduplicated: false,
    };
  }

  async history(filters: HistoryFilters = {}): Promise<WatchHistoryResult> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);
    const eventTypeFilter = filters.event_type !== undefined
      ? validateWatchEventType(filters.event_type)
      : undefined;

    let targetShowId: number | undefined;
    if (hasAnySelectorField(filters.selector)) {
      targetShowId = this.find(filters.selector!).id;
    }

    const filtered = this.ownedEvents()
      .filter((event) => {
        if (targetShowId !== undefined && event.show_id !== targetShowId) return false;
        if (eventTypeFilter !== undefined && event.event_type !== eventTypeFilter) return false;
        return true;
      })
      .sort((a, b) => b.logged_at.localeCompare(a.logged_at) || b.id - a.id);

    const items = filtered.slice(offset, offset + limit).map((event) => this.toPublicEvent(event));
    return {
      items,
      total: filtered.length,
      limit,
      offset,
      has_more: offset + items.length < filtered.length,
    };
  }

  async undoProgress(selector: ShowSelector, input: UndoProgressInput = {}): Promise<UndoProgressResult> {
    const validated = validateUndoProgressInput(input);
    const existing = this.find(selector);

    const showEvents = this.ownedEvents()
      .filter((event) => event.show_id === existing.id)
      .sort((a, b) => b.id - a.id);

    if (validated.idempotencyKey !== undefined) {
      const previousUndo = showEvents.find((event) => event.idempotencyKey === validated.idempotencyKey);
      if (previousUndo) {
        const reverted = previousUndo.reverted_event_id !== null
          ? this.backing.getEvents().get(previousUndo.reverted_event_id)
          : undefined;
        if (previousUndo.event_type !== "undo" || !reverted) {
          throw new WatchlistError("That idempotency_key was already used for a different progress event.");
        }
        return {
          show: this.stripOwner(existing),
          undone_event: this.toPublicEvent(reverted),
          undo_event: this.toPublicEvent(previousUndo),
          deduplicated: true,
        };
      }
    }

    const latestActive = showEvents.find(
      (event) => event.event_type !== "undo" && !this.isUndone(event.id),
    );

    if (validated.eventId !== undefined) {
      const requested = showEvents.find((event) => event.id === validated.eventId);
      if (!requested) {
        throw new WatchlistError(`Watch event #${validated.eventId} was not found for '${existing.title}'.`);
      }
      if (requested.event_type === "undo") {
        throw new WatchlistError(`Watch event #${validated.eventId} is an undo record and cannot be undone.`);
      }
      if (this.isUndone(requested.id)) {
        throw new WatchlistError(`Watch event #${validated.eventId} has already been undone.`);
      }
      if (!latestActive || latestActive.id !== requested.id) {
        throw new WatchlistError(
          `Only the most recent active progress event (#${latestActive?.id}) can be undone first.`,
        );
      }
    }

    if (!latestActive) {
      throw new WatchlistError(`There are no progress updates left to undo for '${existing.title}'.`);
    }

    const now = this.backing.now();
    const defaultNote = `Undid event #${latestActive.id} (${latestActive.event_type} S${latestActive.season}E${latestActive.episode} -> S${latestActive.previous_season}E${latestActive.previous_episode})`;
    const undoEvent: StoredEvent = {
      id: this.backing.allocateEventId(),
      ownerId: this.ownerId,
      show_id: existing.id,
      event_type: "undo",
      season: latestActive.previous_season,
      episode: latestActive.previous_episode,
      status: latestActive.previous_status,
      previous_season: existing.season,
      previous_episode: existing.episode,
      previous_status: existing.status,
      reverted_event_id: latestActive.id,
      idempotencyKey: validated.idempotencyKey ?? null,
      note: validated.note ?? defaultNote,
      logged_at: now,
    };
    this.backing.getEvents().set(undoEvent.id, undoEvent);

    const restoredShow: StoredRow = {
      ...existing,
      season: latestActive.previous_season,
      episode: latestActive.previous_episode,
      status: latestActive.previous_status,
      last_updated: now,
    };
    this.backing.getRows().set(existing.id, restoredShow);

    return {
      show: this.stripOwner(restoredShow),
      undone_event: this.toPublicEvent(latestActive),
      undo_event: this.toPublicEvent(undoEvent),
      deduplicated: false,
    };
  }

  async delete(selector: ShowSelector): Promise<Show> {
    const existing = this.find(selector);
    this.backing.getRows().delete(existing.id);
    for (const [eventId, event] of this.backing.getEvents().entries()) {
      if (event.show_id === existing.id) {
        this.backing.getEvents().delete(eventId);
      }
    }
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

  async findByProviderIds(provider: string, providerIds: string[]): Promise<Map<string, number>> {
    const uniqueIds = new Set(providerIds.map((id) => id.trim()).filter((id) => id.length > 0));
    if (uniqueIds.size === 0) return new Map();

    const normalizedProvider = validateProvider(provider);
    const matches = new Map<string, number>();
    for (const row of this.ownedRows()) {
      if (row.provider === normalizedProvider && row.provider_id !== null && uniqueIds.has(row.provider_id)) {
        matches.set(row.provider_id, row.id);
      }
    }
    return matches;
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
    const ownedShows = this.ownedRows();
    const ownedEvents = this.ownedEvents();
    const revertedIds = new Set(
      ownedEvents
        .map((event) => event.reverted_event_id)
        .filter((id): id is number => id !== null),
    );

    return computeWatchlistStats(
      ownedShows.map((row) => ({
        id: row.id,
        title: row.title,
        type: row.type,
        genre: row.genre,
        status: row.status,
        season: row.season,
        episode: row.episode,
        rating: row.rating,
      })),
      ownedEvents.map((event) => ({
        id: event.id,
        showId: event.show_id,
        eventType: event.event_type,
        previousSeason: event.previous_season,
        previousEpisode: event.previous_episode,
        loggedAt: new Date(event.logged_at),
        undone: revertedIds.has(event.id),
      })),
      this.backing.currentTime(),
    );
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

export async function createSupabaseTestAuth(options?: {
  supabaseUrl?: string;
  audience?: string | string[];
}) {
  const supabaseUrl = options?.supabaseUrl ?? "https://demo-project.supabase.co";
  const issuer = buildSupabaseIssuer(supabaseUrl);
  const defaultAudience = Array.isArray(options?.audience)
    ? (options.audience[0] ?? "authenticated")
    : (options?.audience ?? "authenticated");

  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const { privateKey: wrongPrivateKey } = await generateKeyPair("ES256");
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "test-es256-key-1";
  publicJwk.alg = "ES256";
  publicJwk.use = "sig";

  const jwks = createLocalJWKSet({ keys: [publicJwk] });
  const authenticator = new Authenticator({
    mode: "supabase",
    defaultOwnerId: "local",
    supabaseUrl,
    audience: options?.audience,
    jwks,
  });

  async function signToken(claims?: {
    sub?: string | null;
    iss?: string;
    aud?: string | string[];
    expiresIn?: string;
    clientId?: string;
    scope?: string;
  }): Promise<string> {
    const payload: Record<string, unknown> = {};
    if (claims?.clientId !== undefined) payload.client_id = claims.clientId;
    if (claims?.scope !== undefined) payload.scope = claims.scope;

    const builder = new SignJWT(payload)
      .setProtectedHeader({ alg: "ES256", kid: "test-es256-key-1" })
      .setIssuer(claims?.iss ?? issuer)
      .setAudience(claims?.aud ?? defaultAudience)
      .setIssuedAt()
      .setExpirationTime(claims?.expiresIn ?? "1h");

    if (claims?.sub !== null) {
      builder.setSubject(claims?.sub ?? "11111111-1111-4111-8111-111111111111");
    }

    return builder.sign(privateKey);
  }

  async function signWithWrongKey(sub: string): Promise<string> {
    return new SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: "test-es256-key-1" })
      .setIssuer(issuer)
      .setAudience(defaultAudience)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(wrongPrivateKey);
  }

  async function signSymmetricHs256(sub: string): Promise<string> {
    return new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(issuer)
      .setAudience(defaultAudience)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("super-secret-symmetric-key-for-test-only"));
  }

  return {
    supabaseUrl,
    issuer,
    authenticator,
    signToken,
    signWithWrongKey,
    signSymmetricHs256,
  };
}
