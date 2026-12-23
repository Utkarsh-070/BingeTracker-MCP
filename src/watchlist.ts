import { createPrismaClient, type DatabaseHandle } from "./db.js";
import {
  Prisma,
  ShowStatus,
  WatchEventType as DbWatchEventType,
  type PrismaClient,
  type Show as PrismaShow,
  type WatchEvent as PrismaWatchEvent,
} from "./generated/prisma/client.js";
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
  type Status,
  type UndoProgressInput,
  type UndoProgressResult,
  type UpdateShowChanges,
  type WatchEvent,
  type WatchEventType,
  type WatchHistoryResult,
  type WatchlistStats,
  type WatchlistStore,
} from "./models.js";

export { AmbiguousMatchError, WatchlistError };

type PrismaExecutor = PrismaClient | Prisma.TransactionClient;

const TO_DB_STATUS: Record<Status, ShowStatus> = {
  "Plan to Watch": ShowStatus.PLAN_TO_WATCH,
  "Watching": ShowStatus.WATCHING,
  "On Hold": ShowStatus.ON_HOLD,
  "Completed": ShowStatus.COMPLETED,
  "Dropped": ShowStatus.DROPPED,
};

const FROM_DB_STATUS: Record<ShowStatus, Status> = {
  [ShowStatus.PLAN_TO_WATCH]: "Plan to Watch",
  [ShowStatus.WATCHING]: "Watching",
  [ShowStatus.ON_HOLD]: "On Hold",
  [ShowStatus.COMPLETED]: "Completed",
  [ShowStatus.DROPPED]: "Dropped",
};

const TO_DB_EVENT_TYPE: Record<WatchEventType, DbWatchEventType> = {
  first_watch: DbWatchEventType.FIRST_WATCH,
  rewatch: DbWatchEventType.REWATCH,
  correction: DbWatchEventType.CORRECTION,
  undo: DbWatchEventType.UNDO,
};

const FROM_DB_EVENT_TYPE: Record<DbWatchEventType, WatchEventType> = {
  [DbWatchEventType.FIRST_WATCH]: "first_watch",
  [DbWatchEventType.REWATCH]: "rewatch",
  [DbWatchEventType.CORRECTION]: "correction",
  [DbWatchEventType.UNDO]: "undo",
};

function toShow(row: PrismaShow): Show {
  return {
    id: row.id,
    title: row.title,
    type: row.type,
    genre: row.genre,
    release_year: row.releaseYear,
    provider: row.provider,
    provider_id: row.providerId,
    status: FROM_DB_STATUS[row.status],
    season: row.season,
    episode: row.episode,
    rating: row.rating,
    notes: row.notes,
    created_at: row.createdAt.toISOString(),
    last_updated: row.lastUpdated.toISOString(),
  };
}

function toWatchEvent(row: PrismaWatchEvent, showTitle: string, undone: boolean): WatchEvent {
  return {
    id: row.id,
    show_id: row.showId,
    show_title: showTitle,
    event_type: FROM_DB_EVENT_TYPE[row.eventType],
    season: row.season,
    episode: row.episode,
    status: FROM_DB_STATUS[row.status],
    previous_season: row.previousSeason,
    previous_episode: row.previousEpisode,
    previous_status: FROM_DB_STATUS[row.previousStatus],
    reverted_event_id: row.revertedEventId,
    undone,
    note: row.note,
    logged_at: row.loggedAt.toISOString(),
  };
}

function hasPrismaCode(error: unknown, code: string): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;
}

function isCheckConstraintError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; cause?: { code?: unknown } };
  return candidate.code === "23514" || candidate.cause?.code === "23514";
}

function isRetryableConflict(error: unknown, allowUniqueRetry: boolean): boolean {
  if (hasPrismaCode(error, "P2034")) return true;
  if (allowUniqueRetry && hasPrismaCode(error, "P2002")) return true;
  if (typeof error === "object" && error !== null) {
    const candidate = error as { code?: unknown; cause?: { code?: unknown } };
    if (candidate.code === "40001" || candidate.cause?.code === "40001") return true;
  }
  return false;
}

function formatDuplicateMessage(
  title: string,
  mediaType?: string,
  releaseYear?: number | null,
  provider?: string | null,
  providerId?: string | null,
): string {
  if (provider && providerId) {
    return `'${title}' (${provider}:${providerId}) is already on your watchlist.`;
  }
  const qualifiers = [mediaType, releaseYear !== undefined && releaseYear !== null ? String(releaseYear) : undefined]
    .filter((item): item is string => Boolean(item));
  const suffix = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
  return `'${title}'${suffix} is already on your watchlist.`;
}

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

class ScopedPrismaWatchlist implements WatchlistStore {
  readonly ownerId: string;

  constructor(
    private readonly db: DatabaseHandle,
    ownerId: string,
  ) {
    this.ownerId = validateOwnerId(ownerId);
  }

  private async runSerializable<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
    allowUniqueRetry = false,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return await this.db.prisma.$transaction(operation, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        lastError = error;
        if (isRetryableConflict(error, allowUniqueRetry) && attempt < 3) {
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  async add(input: AddShowInput): Promise<Show> {
    const validated = validateAddShowInput(input);
    try {
      const created = await this.db.prisma.show.create({
        data: {
          ownerId: this.ownerId,
          title: validated.title,
          titleKey: titleKey(validated.title),
          type: validated.mediaType,
          genre: validated.genre,
          releaseYear: validated.releaseYear ?? null,
          provider: validated.provider ?? null,
          providerId: validated.providerId ?? null,
          status: TO_DB_STATUS[validated.status],
          season: validated.season ?? 1,
          episode: validated.episode ?? 0,
          notes: validated.notes ?? null,
        },
      });
      return toShow(created);
    } catch (error) {
      if (hasPrismaCode(error, "P2002")) {
        throw new WatchlistError(
          formatDuplicateMessage(
            validated.title,
            validated.mediaType,
            validated.releaseYear,
            validated.provider,
            validated.providerId,
          ),
        );
      }
      if (isCheckConstraintError(error)) {
        throw new WatchlistError("Invalid show data: check season, episode, rating, release year, provider, and status values.");
      }
      throw error;
    }
  }

  async get(selector: ShowSelector): Promise<Show> {
    const row = await this.findEntry(this.db.prisma, selector);
    return toShow(row);
  }

  async update(selector: ShowSelector, changes: UpdateShowChanges): Promise<Show> {
    const validated = validateUpdateShowChanges(changes);
    const existing = await this.findEntry(this.db.prisma, selector);
    const data: Prisma.ShowUpdateInput = {
      lastUpdated: new Date(),
    };
    if (validated.title !== undefined) {
      data.title = validated.title;
      data.titleKey = titleKey(validated.title);
    }
    if (validated.mediaType !== undefined) data.type = validated.mediaType;
    if (validated.genre !== undefined) data.genre = validated.genre;
    if (validated.releaseYear !== undefined) data.releaseYear = validated.releaseYear;
    if (validated.provider !== undefined) data.provider = validated.provider;
    if (validated.providerId !== undefined) data.providerId = validated.providerId;
    if (validated.status !== undefined) data.status = TO_DB_STATUS[validated.status];
    if (validated.season !== undefined) data.season = validated.season;
    if (validated.episode !== undefined) data.episode = validated.episode;
    if (validated.rating !== undefined) data.rating = validated.rating;
    if (validated.notes !== undefined) data.notes = validated.notes;

    try {
      const updated = await this.db.prisma.show.update({
        where: { id: existing.id, ownerId: this.ownerId },
        data,
      });
      return toShow(updated);
    } catch (error) {
      if (hasPrismaCode(error, "P2002")) {
        throw new WatchlistError(
          formatDuplicateMessage(
            validated.title ?? existing.title,
            validated.mediaType ?? existing.type,
            validated.releaseYear !== undefined ? validated.releaseYear : existing.releaseYear,
            validated.provider !== undefined ? validated.provider : existing.provider,
            validated.providerId !== undefined ? validated.providerId : existing.providerId,
          ),
        );
      }
      if (hasPrismaCode(error, "P2025")) {
        throw new WatchlistError(`Watchlist entry ${existing.id} was not found.`);
      }
      if (isCheckConstraintError(error)) {
        throw new WatchlistError("Invalid progress, rating, release year, or provider value.");
      }
      throw error;
    }
  }

  async logProgress(selector: ShowSelector, input: LogProgressInput): Promise<LogProgressResult> {
    const validated = validateLogProgressInput(input);

    return this.runSerializable(async (tx) => {
      const existing = await this.findEntry(tx, selector);
      const effectiveStatus = validated.status ?? FROM_DB_STATUS[existing.status];
      const eventType = validated.watchType ?? inferWatchLogType(
        existing.season,
        existing.episode,
        validated.season,
        validated.episode,
      );

      if (validated.idempotencyKey !== undefined) {
        const previousByKey = await tx.watchEvent.findFirst({
          where: {
            ownerId: this.ownerId,
            showId: existing.id,
            idempotencyKey: validated.idempotencyKey,
          },
          include: { revertedBy: { select: { id: true } } },
        });
        if (previousByKey) {
          return {
            show: toShow(existing),
            event: toWatchEvent(previousByKey, existing.title, previousByKey.revertedBy.length > 0),
            deduplicated: true,
          };
        }
      } else {
        const latest = await tx.watchEvent.findFirst({
          where: { ownerId: this.ownerId, showId: existing.id },
          orderBy: [{ id: "desc" }],
          include: { revertedBy: { select: { id: true } } },
        });
        if (
          latest &&
          latest.revertedBy.length === 0 &&
          FROM_DB_EVENT_TYPE[latest.eventType] === eventType &&
          existing.season === validated.season &&
          existing.episode === validated.episode &&
          FROM_DB_STATUS[existing.status] === effectiveStatus &&
          latest.season === validated.season &&
          latest.episode === validated.episode &&
          FROM_DB_STATUS[latest.status] === effectiveStatus &&
          latest.note === validated.note &&
          (validated.loggedAt === undefined || latest.loggedAt.getTime() === validated.loggedAt.getTime())
        ) {
          return {
            show: toShow(existing),
            event: toWatchEvent(latest, existing.title, false),
            deduplicated: true,
          };
        }
      }

      const now = new Date();
      const createdEvent = await tx.watchEvent.create({
        data: {
          ownerId: this.ownerId,
          showId: existing.id,
          eventType: TO_DB_EVENT_TYPE[eventType],
          season: validated.season,
          episode: validated.episode,
          status: TO_DB_STATUS[effectiveStatus],
          previousSeason: existing.season,
          previousEpisode: existing.episode,
          previousStatus: existing.status,
          idempotencyKey: validated.idempotencyKey ?? null,
          note: validated.note,
          loggedAt: validated.loggedAt ?? now,
        },
      });

      const updatedShow = await tx.show.update({
        where: { id: existing.id, ownerId: this.ownerId },
        data: {
          season: validated.season,
          episode: validated.episode,
          status: TO_DB_STATUS[effectiveStatus],
          lastUpdated: now,
        },
      });

      return {
        show: toShow(updatedShow),
        event: toWatchEvent(createdEvent, updatedShow.title, false),
        deduplicated: false,
      };
    }, validated.idempotencyKey !== undefined);
  }

  async history(filters: HistoryFilters = {}): Promise<WatchHistoryResult> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);

    const where: Prisma.WatchEventWhereInput = { ownerId: this.ownerId };
    if (hasAnySelectorField(filters.selector)) {
      const target = await this.findEntry(this.db.prisma, filters.selector!);
      where.showId = target.id;
    }
    if (filters.event_type !== undefined) {
      where.eventType = TO_DB_EVENT_TYPE[validateWatchEventType(filters.event_type)];
    }

    const [rows, total] = await this.db.prisma.$transaction([
      this.db.prisma.watchEvent.findMany({
        where,
        include: {
          show: { select: { title: true } },
          revertedBy: { select: { id: true } },
        },
        orderBy: [{ loggedAt: "desc" }, { id: "desc" }],
        take: limit,
        skip: offset,
      }),
      this.db.prisma.watchEvent.count({ where }),
    ]);

    return {
      items: rows.map((row) => toWatchEvent(row, row.show.title, row.revertedBy.length > 0)),
      total,
      limit,
      offset,
      has_more: offset + rows.length < total,
    };
  }

  async undoProgress(selector: ShowSelector, input: UndoProgressInput = {}): Promise<UndoProgressResult> {
    const validated = validateUndoProgressInput(input);

    return this.runSerializable(async (tx) => {
      const existing = await this.findEntry(tx, selector);

      if (validated.idempotencyKey !== undefined) {
        const previousUndo = await tx.watchEvent.findFirst({
          where: {
            ownerId: this.ownerId,
            showId: existing.id,
            idempotencyKey: validated.idempotencyKey,
          },
          include: { revertedEvent: true },
        });
        if (previousUndo) {
          if (previousUndo.eventType !== DbWatchEventType.UNDO || !previousUndo.revertedEvent) {
            throw new WatchlistError("That idempotency_key was already used for a different progress event.");
          }
          return {
            show: toShow(existing),
            undone_event: toWatchEvent(previousUndo.revertedEvent, existing.title, true),
            undo_event: toWatchEvent(previousUndo, existing.title, false),
            deduplicated: true,
          };
        }
      }

      const latestActive = await tx.watchEvent.findFirst({
        where: {
          ownerId: this.ownerId,
          showId: existing.id,
          eventType: { not: DbWatchEventType.UNDO },
          revertedBy: { none: {} },
        },
        orderBy: [{ id: "desc" }],
      });

      if (validated.eventId !== undefined) {
        const requested = await tx.watchEvent.findFirst({
          where: {
            id: validated.eventId,
            ownerId: this.ownerId,
            showId: existing.id,
          },
          include: { revertedBy: { select: { id: true } } },
        });
        if (!requested) {
          throw new WatchlistError(`Watch event #${validated.eventId} was not found for '${existing.title}'.`);
        }
        if (requested.eventType === DbWatchEventType.UNDO) {
          throw new WatchlistError(`Watch event #${validated.eventId} is an undo record and cannot be undone.`);
        }
        if (requested.revertedBy.length > 0) {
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

      const now = new Date();
      const defaultNote = `Undid event #${latestActive.id} (${FROM_DB_EVENT_TYPE[latestActive.eventType]} S${latestActive.season}E${latestActive.episode} -> S${latestActive.previousSeason}E${latestActive.previousEpisode})`;
      const undoEvent = await tx.watchEvent.create({
        data: {
          ownerId: this.ownerId,
          showId: existing.id,
          eventType: DbWatchEventType.UNDO,
          season: latestActive.previousSeason,
          episode: latestActive.previousEpisode,
          status: latestActive.previousStatus,
          previousSeason: existing.season,
          previousEpisode: existing.episode,
          previousStatus: existing.status,
          revertedEventId: latestActive.id,
          idempotencyKey: validated.idempotencyKey ?? null,
          note: validated.note ?? defaultNote,
          loggedAt: now,
        },
      });

      const restoredShow = await tx.show.update({
        where: { id: existing.id, ownerId: this.ownerId },
        data: {
          season: latestActive.previousSeason,
          episode: latestActive.previousEpisode,
          status: latestActive.previousStatus,
          lastUpdated: now,
        },
      });

      return {
        show: toShow(restoredShow),
        undone_event: toWatchEvent(latestActive, restoredShow.title, true),
        undo_event: toWatchEvent(undoEvent, restoredShow.title, false),
        deduplicated: false,
      };
    }, validated.idempotencyKey !== undefined);
  }

  async delete(selector: ShowSelector): Promise<Show> {
    const existing = await this.findEntry(this.db.prisma, selector);
    try {
      const deleted = await this.db.prisma.show.delete({
        where: { id: existing.id, ownerId: this.ownerId },
      });
      return toShow(deleted);
    } catch (error) {
      if (hasPrismaCode(error, "P2025")) {
        throw new WatchlistError(`Watchlist entry ${existing.id} was not found.`);
      }
      throw error;
    }
  }

  async list(filters: ShowFilters = {}): Promise<ShowListResult> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);
    const sortBy = filters.sort_by ?? "last_updated";
    const sortOrder = filters.sort_order ?? (sortBy === "title" ? "asc" : "desc");

    const queryKey = filters.query !== undefined ? titleKey(filters.query) : "";
    const where: Prisma.ShowWhereInput = { ownerId: this.ownerId };
    if (filters.status !== undefined) {
      where.status = TO_DB_STATUS[validateStatus(filters.status)];
    }
    if (filters.genre !== undefined) where.genre = filters.genre;
    if (filters.media_type !== undefined) where.type = filters.media_type;
    if (filters.release_year !== undefined) {
      where.releaseYear = validateReleaseYear(filters.release_year);
    }
    if (filters.provider !== undefined) {
      where.provider = validateProvider(filters.provider);
    }
    if (queryKey !== "") {
      where.titleKey = { contains: queryKey };
    }

    const filtered =
      filters.status !== undefined ||
      filters.genre !== undefined ||
      filters.media_type !== undefined ||
      filters.release_year !== undefined ||
      filters.provider !== undefined ||
      queryKey !== "";

    let orderBy: Prisma.ShowOrderByWithRelationInput[];
    switch (sortBy) {
      case "rating":
        orderBy = [{ rating: { sort: sortOrder, nulls: "last" } }, { lastUpdated: "desc" }, { id: "desc" }];
        break;
      case "release_year":
        orderBy = [{ releaseYear: { sort: sortOrder, nulls: "last" } }, { titleKey: "asc" }, { id: "asc" }];
        break;
      case "title":
        orderBy = [{ titleKey: sortOrder }, { id: sortOrder }];
        break;
      case "created_at":
        orderBy = [{ createdAt: sortOrder }, { id: sortOrder }];
        break;
      case "last_updated":
      default:
        orderBy = [{ lastUpdated: sortOrder }, { id: sortOrder }];
        break;
    }

    const [rows, total, unfilteredTotal] = filtered
      ? await this.db.prisma.$transaction([
          this.db.prisma.show.findMany({ where, orderBy, take: limit, skip: offset }),
          this.db.prisma.show.count({ where }),
          this.db.prisma.show.count({ where: { ownerId: this.ownerId } }),
        ])
      : await this.db.prisma.$transaction([
          this.db.prisma.show.findMany({ where, orderBy, take: limit, skip: offset }),
          this.db.prisma.show.count({ where }),
        ]).then(([foundRows, foundTotal]) => [foundRows, foundTotal, foundTotal] as const);

    const message = total === 0
      ? unfilteredTotal === 0
        ? "Your watchlist is empty."
        : `No entries matched your filters (${unfilteredTotal} total ${unfilteredTotal === 1 ? "entry" : "entries"} on your watchlist).`
      : null;

    return {
      items: rows.map(toShow),
      total,
      unfiltered_total: unfilteredTotal,
      filtered,
      limit,
      offset,
      has_more: offset + rows.length < total,
      message,
    };
  }

  async findByProviderIds(provider: string, providerIds: string[]): Promise<Map<string, number>> {
    const uniqueIds = [...new Set(providerIds.map((id) => id.trim()).filter((id) => id.length > 0))];
    if (uniqueIds.length === 0) return new Map();

    const normalizedProvider = validateProvider(provider);
    const rows = await this.db.prisma.show.findMany({
      where: {
        ownerId: this.ownerId,
        provider: normalizedProvider,
        providerId: { in: uniqueIds },
      },
      select: { id: true, providerId: true },
    });

    const matches = new Map<string, number>();
    for (const row of rows) {
      if (row.providerId !== null) {
        matches.set(row.providerId, row.id);
      }
    }
    return matches;
  }

  async findMatches(query: MatchQuery): Promise<MatchSearchResult> {
    const key = titleKey(query.title);
    if (!key) {
      throw new WatchlistError("Enter a non-blank title.");
    }

    const hasProvider = query.provider !== undefined;
    const hasProviderId = query.provider_id !== undefined;
    if (hasProvider !== hasProviderId) {
      throw new WatchlistError("Provide both provider and provider_id together, or omit both.");
    }

    const normalizedType = query.show_type?.trim().toLowerCase() || undefined;
    const releaseYear = query.release_year !== undefined ? validateReleaseYear(query.release_year) : undefined;
    const provider = hasProvider ? validateProvider(query.provider) : undefined;
    const providerId = hasProviderId ? validateProviderId(query.provider_id) : undefined;

    const exactWhere: Prisma.ShowWhereInput = provider && providerId
      ? { ownerId: this.ownerId, provider, providerId }
      : {
          ownerId: this.ownerId,
          titleKey: key,
          ...(normalizedType ? { type: normalizedType } : {}),
          ...(releaseYear !== undefined ? { releaseYear } : {}),
        };

    const [exactRows, similarRows] = await this.db.prisma.$transaction([
      this.db.prisma.show.findMany({
        where: exactWhere,
        orderBy: [{ releaseYear: { sort: "asc", nulls: "last" } }, { id: "asc" }],
        take: 10,
      }),
      this.db.prisma.show.findMany({
        where: {
          ownerId: this.ownerId,
          titleKey: { contains: key },
          ...(normalizedType ? { type: normalizedType } : {}),
        },
        orderBy: [{ lastUpdated: "desc" }, { id: "desc" }],
        take: 15,
      }),
    ]);

    const exactIds = new Set(exactRows.map((row) => row.id));
    const exactMatches = exactRows.map(toShow);
    const similarMatches = similarRows.filter((row) => !exactIds.has(row.id)).slice(0, 10).map(toShow);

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
    const ownerWhere: Prisma.ShowWhereInput = { ownerId: this.ownerId };
    const [shows, events] = await this.db.prisma.$transaction([
      this.db.prisma.show.findMany({
        where: ownerWhere,
        select: {
          id: true,
          title: true,
          type: true,
          genre: true,
          status: true,
          season: true,
          episode: true,
          rating: true,
        },
        orderBy: { id: "asc" },
      }),
      this.db.prisma.watchEvent.findMany({
        where: { ownerId: this.ownerId },
        select: {
          id: true,
          showId: true,
          eventType: true,
          previousSeason: true,
          previousEpisode: true,
          loggedAt: true,
          revertedBy: { select: { id: true } },
        },
        orderBy: { id: "asc" },
      }),
    ]);

    return computeWatchlistStats(
      shows.map((row) => ({
        id: row.id,
        title: row.title,
        type: row.type,
        genre: row.genre,
        status: FROM_DB_STATUS[row.status],
        season: row.season,
        episode: row.episode,
        rating: row.rating,
      })),
      events.map((event) => ({
        id: event.id,
        showId: event.showId,
        eventType: FROM_DB_EVENT_TYPE[event.eventType],
        previousSeason: event.previousSeason,
        previousEpisode: event.previousEpisode,
        loggedAt: event.loggedAt,
        undone: event.revertedBy.length > 0,
      })),
    );
  }

  async ping(): Promise<boolean> {
    try {
      await this.db.prisma.$queryRaw`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  private async findEntry(client: PrismaExecutor, selector: ShowSelector): Promise<PrismaShow> {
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
      const found = await client.show.findFirst({
        where: { id: selector.entry_id, ownerId: this.ownerId },
      });
      if (!found) throw new WatchlistError(`Watchlist entry ${selector.entry_id} was not found.`);
      return found;
    }

    if (hasProvider && hasProviderId) {
      const provider = validateProvider(selector.provider);
      const providerId = validateProviderId(selector.provider_id);
      const found = await client.show.findFirst({
        where: { ownerId: this.ownerId, provider, providerId },
      });
      if (!found) throw new WatchlistError(`No watchlist entry found for ${provider}:${providerId}.`);
      return found;
    }

    const rawTitle = selector.title!;
    const key = titleKey(rawTitle);
    if (!key) throw new WatchlistError("Enter a non-blank title.");

    const normalizedType = selector.show_type?.trim().toLowerCase() || undefined;
    const releaseYear = selector.release_year !== undefined ? validateReleaseYear(selector.release_year) : undefined;

    const matches = await client.show.findMany({
      where: {
        ownerId: this.ownerId,
        titleKey: key,
        ...(normalizedType ? { type: normalizedType } : {}),
        ...(releaseYear !== undefined ? { releaseYear } : {}),
      },
      orderBy: [{ releaseYear: { sort: "asc", nulls: "last" } }, { id: "asc" }],
      take: 10,
    });

    if (matches.length === 0) {
      throw new WatchlistError(`'${rawTitle}' is not on your watchlist.`);
    }
    if (matches.length > 1) {
      throw new AmbiguousMatchError(rawTitle, matches.map(toShow));
    }
    return matches[0];
  }
}

export class PrismaWatchlist implements MultiUserWatchlistStore {
  constructor(private readonly db: DatabaseHandle) {}

  static connect(
    databaseUrl: string,
    options?: { schema?: string; max?: number },
  ): PrismaWatchlist {
    return new PrismaWatchlist(createPrismaClient(databaseUrl, options));
  }

  forOwner(ownerId: string): WatchlistStore {
    return new ScopedPrismaWatchlist(this.db, ownerId);
  }

  async ping(): Promise<boolean> {
    try {
      await this.db.prisma.$queryRaw`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}
