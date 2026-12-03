import { createPrismaClient, type DatabaseHandle } from "./db.js";
import { Prisma, ShowStatus, type Show as PrismaShow } from "./generated/prisma/client.js";
import {
  titleKey,
  type AddShowInput,
  type Show,
  type ShowFilters,
  type ShowListResult,
  type ShowSelector,
  type Status,
  type UpdateShowChanges,
  type WatchlistStats,
  type WatchlistStore,
} from "./models.js";

export class WatchlistError extends Error {}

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

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export class PrismaWatchlist implements WatchlistStore {
  constructor(private readonly db: DatabaseHandle) {}

  static connect(
    databaseUrl: string,
    options?: { schema?: string; max?: number },
  ): PrismaWatchlist {
    return new PrismaWatchlist(createPrismaClient(databaseUrl, options));
  }

  async add(input: AddShowInput): Promise<Show> {
    try {
      const created = await this.db.prisma.show.create({
        data: {
          title: input.title,
          titleKey: titleKey(input.title),
          type: input.mediaType,
          genre: input.genre,
          status: TO_DB_STATUS[input.status],
          notes: input.notes ?? null,
        },
      });
      return toShow(created);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new WatchlistError(`'${input.title}' is already on your watchlist.`);
      }
      throw error;
    }
  }

  async get(selector: ShowSelector): Promise<Show> {
    const row = await this.findEntry(selector);
    return toShow(row);
  }

  async update(selector: ShowSelector, changes: UpdateShowChanges): Promise<Show> {
    const existing = await this.findEntry(selector);
    const data: Prisma.ShowUpdateInput = {
      lastUpdated: new Date(),
    };
    if (changes.title !== undefined) {
      data.title = changes.title;
      data.titleKey = titleKey(changes.title);
    }
    if (changes.mediaType !== undefined) data.type = changes.mediaType;
    if (changes.genre !== undefined) data.genre = changes.genre;
    if (changes.status !== undefined) data.status = TO_DB_STATUS[changes.status];
    if (changes.season !== undefined) data.season = changes.season;
    if (changes.episode !== undefined) data.episode = changes.episode;
    if (changes.rating !== undefined) data.rating = changes.rating;
    if (changes.notes !== undefined) data.notes = changes.notes;

    try {
      const updated = await this.db.prisma.show.update({
        where: { id: existing.id },
        data,
      });
      return toShow(updated);
    } catch (error) {
      if (isUniqueViolation(error) && changes.title !== undefined) {
        throw new WatchlistError(`'${changes.title}' is already on your watchlist.`);
      }
      throw error;
    }
  }

  async delete(selector: ShowSelector): Promise<Show> {
    const existing = await this.findEntry(selector);
    const deleted = await this.db.prisma.show.delete({
      where: { id: existing.id },
    });
    return toShow(deleted);
  }

  async list(filters: ShowFilters = {}): Promise<ShowListResult> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);
    const sortBy = filters.sort_by ?? "last_updated";
    const sortOrder = filters.sort_order ?? (sortBy === "title" ? "asc" : "desc");

    const where: Prisma.ShowWhereInput = {};
    if (filters.status !== undefined) where.status = TO_DB_STATUS[filters.status];
    if (filters.genre !== undefined) where.genre = filters.genre;
    if (filters.media_type !== undefined) where.type = filters.media_type;
    if (filters.query !== undefined) {
      const key = titleKey(filters.query);
      if (key !== "") {
        where.titleKey = { contains: key };
      }
    }

    let orderBy: Prisma.ShowOrderByWithRelationInput[];
    switch (sortBy) {
      case "rating":
        orderBy = [{ rating: { sort: sortOrder, nulls: "last" } }, { lastUpdated: "desc" }, { id: "desc" }];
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

    const [rows, total] = await this.db.prisma.$transaction([
      this.db.prisma.show.findMany({ where, orderBy, take: limit, skip: offset }),
      this.db.prisma.show.count({ where }),
    ]);

    return {
      items: rows.map(toShow),
      total,
      limit,
      offset,
      has_more: offset + rows.length < total,
    };
  }

  async stats(): Promise<WatchlistStats> {
    const [agg, ratedCount, statusGroups, typeGroups, genreGroups] = await this.db.prisma.$transaction([
      this.db.prisma.show.aggregate({
        _count: { _all: true },
        _avg: { rating: true },
        _sum: { episode: true },
      }),
      this.db.prisma.show.count({ where: { rating: { not: null } } }),
      this.db.prisma.show.groupBy({
        by: ["status"],
        _count: { _all: true },
        orderBy: { status: "asc" },
      }),
      this.db.prisma.show.groupBy({
        by: ["type"],
        _count: { _all: true },
        orderBy: { type: "asc" },
      }),
      this.db.prisma.show.groupBy({
        by: ["genre"],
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

  private async findEntry({ title, entry_id: entryId }: ShowSelector): Promise<PrismaShow> {
    if (entryId !== undefined && title === undefined) {
      const found = await this.db.prisma.show.findUnique({ where: { id: entryId } });
      if (!found) throw new WatchlistError(`Watchlist entry ${entryId} was not found.`);
      return found;
    }
    if (entryId !== undefined || title === undefined) {
      throw new WatchlistError("Provide either a title or an entry ID.");
    }
    const found = await this.db.prisma.show.findUnique({ where: { titleKey: titleKey(title) } });
    if (!found) throw new WatchlistError(`'${title}' is not on your watchlist.`);
    return found;
  }
}
