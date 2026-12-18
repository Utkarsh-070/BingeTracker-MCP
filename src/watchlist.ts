import { createPrismaClient, type DatabaseHandle } from "./db.js";
import { Prisma, ShowStatus, type Show as PrismaShow } from "./generated/prisma/client.js";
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
  type Status,
  type UpdateShowChanges,
  type WatchlistStats,
  type WatchlistStore,
} from "./models.js";

export { AmbiguousMatchError, WatchlistError };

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

function readGroupCount(count: true | { _all?: number } | undefined): number {
  return typeof count === "object" && count !== null ? (count._all ?? 0) : 0;
}

function hasPrismaCode(error: unknown, code: string): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;
}

function isCheckConstraintError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; cause?: { code?: unknown } };
  return candidate.code === "23514" || candidate.cause?.code === "23514";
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

class ScopedPrismaWatchlist implements WatchlistStore {
  readonly ownerId: string;

  constructor(
    private readonly db: DatabaseHandle,
    ownerId: string,
  ) {
    this.ownerId = validateOwnerId(ownerId);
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
    const row = await this.findEntry(selector);
    return toShow(row);
  }

  async update(selector: ShowSelector, changes: UpdateShowChanges): Promise<Show> {
    const validated = validateUpdateShowChanges(changes);
    const existing = await this.findEntry(selector);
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

  async delete(selector: ShowSelector): Promise<Show> {
    const existing = await this.findEntry(selector);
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
    const [agg, ratedCount, statusGroups, typeGroups, genreGroups] = await this.db.prisma.$transaction([
      this.db.prisma.show.aggregate({
        where: ownerWhere,
        _count: { _all: true },
        _avg: { rating: true },
        _sum: { episode: true },
      }),
      this.db.prisma.show.count({ where: { ownerId: this.ownerId, rating: { not: null } } }),
      this.db.prisma.show.groupBy({
        by: ["status"],
        where: ownerWhere,
        _count: { _all: true },
        orderBy: { status: "asc" },
      }),
      this.db.prisma.show.groupBy({
        by: ["type"],
        where: ownerWhere,
        _count: { _all: true },
        orderBy: { type: "asc" },
      }),
      this.db.prisma.show.groupBy({
        by: ["genre"],
        where: ownerWhere,
        _count: { _all: true },
        orderBy: [{ _count: { genre: "desc" } }, { genre: "asc" }],
        take: 10,
      }),
    ]);

    const byStatus: Record<string, number> = {};
    for (const group of statusGroups) {
      byStatus[FROM_DB_STATUS[group.status]] = readGroupCount(group._count);
    }

    const byMediaType: Record<string, number> = {};
    for (const group of typeGroups) {
      byMediaType[group.type] = readGroupCount(group._count);
    }

    const topGenres = genreGroups.map((group) => ({
      genre: group.genre,
      count: readGroupCount(group._count),
    }));

    return {
      total_shows: agg._count._all,
      rated_shows: ratedCount,
      average_rating: agg._avg.rating === null ? null : Math.round(agg._avg.rating * 100) / 100,
      total_episodes_watched: agg._sum.episode ?? 0,
      by_status: byStatus,
      by_media_type: byMediaType,
      top_genres: topGenres,
    };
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

  private async findEntry(selector: ShowSelector): Promise<PrismaShow> {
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
      const found = await this.db.prisma.show.findFirst({
        where: { id: selector.entry_id, ownerId: this.ownerId },
      });
      if (!found) throw new WatchlistError(`Watchlist entry ${selector.entry_id} was not found.`);
      return found;
    }

    if (hasProvider && hasProviderId) {
      const provider = validateProvider(selector.provider);
      const providerId = validateProviderId(selector.provider_id);
      const found = await this.db.prisma.show.findFirst({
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

    const matches = await this.db.prisma.show.findMany({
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
