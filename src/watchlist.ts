import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { titleKey, type Show, type ShowFilters, type ShowSelector, type Status } from "./models.js";

type ShowChanges = { season?: number; episode?: number; status?: Status; rating?: number };

export class WatchlistError extends Error {}

export class Watchlist {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.db.function("binge_title_key", { deterministic: true }, (title) => titleKey(String(title)));
      this.write(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS shows (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL UNIQUE,
            type TEXT NOT NULL,
            genre TEXT DEFAULT 'other',
            status TEXT DEFAULT 'Plan to Watch',
            season INTEGER DEFAULT 1,
            episode INTEGER DEFAULT 0,
            rating REAL,
            last_updated TEXT
          )
        `);
        const columns = this.db.prepare("PRAGMA table_info(shows)").all();
        if (!columns.some((column) => column.name === "genre")) {
          this.db.exec("ALTER TABLE shows ADD COLUMN genre TEXT DEFAULT 'other'");
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  add(title: string, mediaType: string, genre: string, status: Status): number {
    return this.write(() => {
      const existing = this.db.prepare(
        "SELECT id FROM shows WHERE binge_title_key(title) = ? LIMIT 1",
      ).get(titleKey(title));
      if (existing) throw new WatchlistError(`'${title}' is already on your watchlist.`);

      const result = this.db.prepare(`
        INSERT INTO shows (title, type, genre, status, rating, last_updated)
        VALUES (?, ?, ?, ?, NULL, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime'))
      `).run(title, mediaType, genre, status);
      return Number(result.lastInsertRowid);
    });
  }

  update(selector: ShowSelector, changes: ShowChanges): Show {
    return this.write(() => {
      const id = this.findId(selector);
      const show = this.db.prepare(`
        UPDATE shows
        SET season = COALESCE(?, season), episode = COALESCE(?, episode),
            status = COALESCE(?, status), rating = COALESCE(?, rating),
            last_updated = strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime')
        WHERE id = ?
        RETURNING id, title, type, genre, status, season, episode, rating, last_updated
      `).get(changes.season ?? null, changes.episode ?? null, changes.status ?? null, changes.rating ?? null, id);
      if (!show) throw new WatchlistError(`Watchlist entry ${id} was not found.`);
      return show as Show;
    });
  }

  list({ status, genre, media_type: mediaType, query }: ShowFilters): Show[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [column, value] of [["status", status], ["genre", genre], ["type", mediaType]]) {
      if (value !== undefined) {
        conditions.push(`${column} = ?`);
        params.push(value);
      }
    }
    if (query !== undefined) {
      conditions.push("instr(binge_title_key(title), ?) > 0");
      params.push(titleKey(query));
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.db.prepare(`
      SELECT id, title, type, genre, status, season, episode, rating, last_updated
      FROM shows ${where}
      ORDER BY last_updated DESC, id DESC
    `).all(...params) as Show[];
  }

  private findId({ title, entry_id: entryId }: ShowSelector): number {
    if (entryId !== undefined && title === undefined) return entryId;
    if (entryId !== undefined || title === undefined) {
      throw new WatchlistError("Provide either a title or an entry ID.");
    }
    const matches = this.db.prepare(
      "SELECT id FROM shows WHERE binge_title_key(title) = ? LIMIT 2",
    ).all(titleKey(title));
    if (!matches.length) throw new WatchlistError(`'${title}' is not on your watchlist.`);
    if (matches.length > 1) {
      throw new WatchlistError(`Multiple entries match '${title}'. Search your list and use an entry ID.`);
    }
    return Number(matches[0].id);
  }

  private write<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
