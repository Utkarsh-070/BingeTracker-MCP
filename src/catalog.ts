import {
  cleanTitle,
  MAX_RELEASE_YEAR,
  MIN_RELEASE_YEAR,
  WatchlistError,
  type CatalogCandidate,
  type CatalogFormat,
} from "./models.js";

export type Taxonomy = Record<string, string[]>;

export type CatalogSearchQuery = {
  query: string;
  media_type?: string;
  release_year?: number;
  limit?: number;
};

export interface CatalogProvider {
  readonly provider: string;
  search(query: CatalogSearchQuery): Promise<CatalogCandidate[]>;
  getById(providerId: string): Promise<CatalogCandidate>;
}

export type TmdbCatalogOptions = {
  readAccessToken?: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  taxonomy: Taxonomy;
  fetchImpl?: typeof fetch;
};

type TmdbRawItem = {
  id?: unknown;
  media_type?: unknown;
  title?: unknown;
  name?: unknown;
  original_title?: unknown;
  original_name?: unknown;
  release_date?: unknown;
  first_air_date?: unknown;
  genre_ids?: unknown;
  genres?: unknown;
  overview?: unknown;
  original_language?: unknown;
  origin_country?: unknown;
  production_countries?: unknown;
};

const DEFAULT_TMDB_BASE_URL = "https://api.themoviedb.org/3";
const DEFAULT_TIMEOUT_MS = 8000;

export function parseTmdbProviderId(providerId: string): { format: CatalogFormat; numericId: number } {
  const match = /^(movie|tv):([1-9]\d*)$/i.exec(providerId.trim());
  if (!match) {
    throw new WatchlistError(
      `Invalid TMDB provider_id '${providerId}'. Expected 'movie:<id>' or 'tv:<id>' (for example: 'tv:37854' or 'movie:693134').`,
    );
  }
  const numericId = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) {
    throw new WatchlistError(`Invalid TMDB numeric ID in '${providerId}'.`);
  }
  return {
    format: match[1].toLowerCase() as CatalogFormat,
    numericId,
  };
}

function extractReleaseYear(rawDate: unknown): number | null {
  if (typeof rawDate !== "string") return null;
  const match = /^(\d{4})/.exec(rawDate.trim());
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  if (!Number.isInteger(year) || year < MIN_RELEASE_YEAR || year > MAX_RELEASE_YEAR) {
    return null;
  }
  return year;
}

function extractGenreIds(item: TmdbRawItem): number[] {
  if (Array.isArray(item.genre_ids)) {
    return item.genre_ids.filter((id): id is number => typeof id === "number" && Number.isInteger(id));
  }
  if (Array.isArray(item.genres)) {
    return item.genres
      .map((entry) => (typeof entry === "object" && entry !== null ? (entry as { id?: unknown }).id : undefined))
      .filter((id): id is number => typeof id === "number" && Number.isInteger(id));
  }
  return [];
}

function extractOriginCountries(item: TmdbRawItem): string[] {
  if (Array.isArray(item.origin_country)) {
    return item.origin_country
      .filter((code): code is string => typeof code === "string" && code.trim().length > 0)
      .map((code) => code.trim().toUpperCase());
  }
  if (Array.isArray(item.production_countries)) {
    return item.production_countries
      .map((entry) => (typeof entry === "object" && entry !== null ? (entry as { iso_3166_1?: unknown }).iso_3166_1 : undefined))
      .filter((code): code is string => typeof code === "string" && code.trim().length > 0)
      .map((code) => code.trim().toUpperCase());
  }
  return [];
}

function pickFromTaxonomy(
  taxonomy: Taxonomy,
  preferredType: string,
  preferredGenre: string,
  fallbackType: string,
): { mediaType: string; genre: string } {
  const mediaType = Object.hasOwn(taxonomy, preferredType)
    ? preferredType
    : Object.hasOwn(taxonomy, fallbackType)
      ? fallbackType
      : Object.keys(taxonomy)[0];

  const allowedGenres = taxonomy[mediaType] ?? ["other"];
  if (allowedGenres.includes(preferredGenre)) {
    return { mediaType, genre: preferredGenre };
  }
  if (allowedGenres.includes("other")) {
    return { mediaType, genre: "other" };
  }
  return { mediaType, genre: allowedGenres[0] ?? "other" };
}

export function mapTmdbGenresToTaxonomy(
  format: CatalogFormat,
  genreIds: number[],
  originalLanguage: string | null,
  originCountries: string[],
  taxonomy: Taxonomy,
): { mediaType: string; genre: string } {
  const genres = new Set(genreIds);
  const lang = originalLanguage?.toLowerCase() ?? null;
  const isJapanese = lang === "ja" || originCountries.includes("JP");
  const isKorean = lang === "ko" || originCountries.includes("KR");

  if (genres.has(99)) {
    let docGenre = "other";
    if (genres.has(80)) docGenre = "true_crime";
    else if (genres.has(36) || genres.has(10752) || genres.has(10768)) docGenre = "history";
    return pickFromTaxonomy(taxonomy, "documentary", docGenre, format === "movie" ? "movies" : "tv_series");
  }

  if (format === "tv") {
    if (genres.has(16)) {
      if (isJapanese) {
        let animeGenre = "other";
        if (genres.has(10759) || genres.has(28) || genres.has(12)) animeGenre = "shonen";
        else if (genres.has(10749)) animeGenre = "romance";
        else if (genres.has(9648) || genres.has(53)) animeGenre = "psychological_thriller";
        else if (genres.has(35)) animeGenre = "slice_of_life";
        else if (genres.has(18) || genres.has(80)) animeGenre = "seinen";
        return pickFromTaxonomy(taxonomy, "anime", animeGenre, "tv_series");
      }
      let westernGenre = "other";
      if (genres.has(10765) || genres.has(878)) westernGenre = "sci_fi_animated";
      else if (genres.has(10762) || genres.has(10751)) westernGenre = "childhood_nostalgia";
      else if (genres.has(35) || genres.has(18)) westernGenre = "adult_animation";
      return pickFromTaxonomy(taxonomy, "western_animation", westernGenre, "tv_series");
    }

    let tvGenre = "other";
    if (isKorean) tvGenre = "k_drama";
    else if (genres.has(10765) || genres.has(878) || genres.has(14)) tvGenre = "sci_fi_fantasy";
    else if (genres.has(80) || genres.has(9648)) tvGenre = "crime_mystery";
    else if (genres.has(35)) tvGenre = "sitcom_comedy";
    else if (genres.has(10759) || genres.has(28) || genres.has(12)) tvGenre = "action_adventure";
    else if (genres.has(10768)) tvGenre = "political_drama";
    else if (genres.has(10764)) tvGenre = "reality_trash";
    else if (genres.has(36)) tvGenre = "historical_drama";
    return pickFromTaxonomy(taxonomy, "tv_series", tvGenre, "tv_series");
  }

  if (genres.has(16)) {
    if (isJapanese && Object.hasOwn(taxonomy, "anime")) {
      return pickFromTaxonomy(taxonomy, "anime", "movie_adaptation", "movies");
    }
    return pickFromTaxonomy(taxonomy, "movies", "animated_feature", "movies");
  }

  let movieGenre = "other";
  if (genres.has(878)) movieGenre = "sci_fi";
  else if (genres.has(27) && genres.has(53)) movieGenre = "psychological_horror";
  else if (genres.has(27)) movieGenre = "horror_slasher";
  else if (genres.has(10749) && genres.has(35)) movieGenre = "rom_com";
  else if (genres.has(10752) || genres.has(36)) movieGenre = "war_history";
  else if (genres.has(9648) || genres.has(80)) movieGenre = "mystery_noir";
  else if (genres.has(28) || genres.has(12)) movieGenre = "blockbuster_action";
  return pickFromTaxonomy(taxonomy, "movies", movieGenre, "movies");
}

function toCandidate(
  item: TmdbRawItem,
  explicitFormat: CatalogFormat | undefined,
  taxonomy: Taxonomy,
): CatalogCandidate | null {
  const format = explicitFormat ?? (item.media_type === "movie" || item.media_type === "tv" ? item.media_type : null);
  if (!format) return null;
  if (typeof item.id !== "number" || !Number.isSafeInteger(item.id) || item.id <= 0) return null;

  const rawTitle = format === "movie" ? item.title : item.name;
  if (typeof rawTitle !== "string") return null;
  const title = cleanTitle(rawTitle);
  if (!title) return null;

  const rawOriginal = format === "movie" ? item.original_title : item.original_name;
  const originalTitle = typeof rawOriginal === "string" && cleanTitle(rawOriginal) !== ""
    ? cleanTitle(rawOriginal)
    : null;

  const releaseYear = extractReleaseYear(format === "movie" ? item.release_date : item.first_air_date);
  const originalLanguage = typeof item.original_language === "string" && item.original_language.trim() !== ""
    ? item.original_language.trim().toLowerCase()
    : null;
  const originCountries = extractOriginCountries(item);
  const genreIds = extractGenreIds(item);
  const { mediaType, genre } = mapTmdbGenresToTaxonomy(format, genreIds, originalLanguage, originCountries, taxonomy);

  const rawOverview = typeof item.overview === "string" ? item.overview.trim() : "";
  const overview = rawOverview.length > 0 ? rawOverview.slice(0, 400) : null;

  return {
    provider: "tmdb",
    provider_id: `${format}:${item.id}`,
    title,
    original_title: originalTitle,
    release_year: releaseYear,
    format,
    suggested_media_type: mediaType,
    suggested_genre: genre,
    overview,
    original_language: originalLanguage,
    origin_country: originCountries,
  };
}

export class TmdbCatalogProvider implements CatalogProvider {
  readonly provider = "tmdb";
  private readonly readAccessToken?: string;
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly taxonomy: Taxonomy;
  private readonly fetchImpl: typeof fetch;

  constructor(options: TmdbCatalogOptions) {
    const token = options.readAccessToken?.trim() || undefined;
    const key = options.apiKey?.trim() || undefined;
    if (!token && !key) {
      throw new Error("TmdbCatalogProvider requires either readAccessToken or apiKey.");
    }
    this.readAccessToken = token;
    this.apiKey = key;
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_TMDB_BASE_URL).replace(/\/+$/u, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.taxonomy = options.taxonomy;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async search(query: CatalogSearchQuery): Promise<CatalogCandidate[]> {
    const cleanQuery = cleanTitle(query.query);
    if (!cleanQuery) {
      throw new WatchlistError("Enter a non-blank catalog search query.");
    }
    const limit = Math.min(Math.max(query.limit ?? 8, 1), 20);
    const normalizedType = query.media_type?.trim().toLowerCase() || undefined;

    let endpoint = "/search/multi";
    let explicitFormat: CatalogFormat | undefined;
    const params: Record<string, string> = {
      query: cleanQuery,
      include_adult: "false",
      language: "en-US",
      page: "1",
    };

    if (normalizedType === "movies") {
      endpoint = "/search/movie";
      explicitFormat = "movie";
      if (query.release_year !== undefined) params.year = String(query.release_year);
    } else if (
      normalizedType === "tv_series" ||
      normalizedType === "anime" ||
      normalizedType === "western_animation"
    ) {
      endpoint = "/search/tv";
      explicitFormat = "tv";
      if (query.release_year !== undefined) params.first_air_date_year = String(query.release_year);
    }

    const payload = await this.requestJson(endpoint, params);
    const rawResults = Array.isArray((payload as { results?: unknown }).results)
      ? ((payload as { results: TmdbRawItem[] }).results)
      : [];

    const mapped = rawResults
      .map((item) => toCandidate(item, explicitFormat, this.taxonomy))
      .filter((item): item is CatalogCandidate => item !== null)
      .filter((item) => query.release_year === undefined || item.release_year === query.release_year);

    if (normalizedType !== undefined) {
      mapped.sort((a, b) => {
        const aExact = a.suggested_media_type === normalizedType ? 0 : 1;
        const bExact = b.suggested_media_type === normalizedType ? 0 : 1;
        return aExact - bExact;
      });
    }

    return mapped.slice(0, limit);
  }

  async getById(providerId: string): Promise<CatalogCandidate> {
    const { format, numericId } = parseTmdbProviderId(providerId);
    const payload = await this.requestJson(`/${format}/${numericId}`, { language: "en-US" });
    const candidate = toCandidate(payload as TmdbRawItem, format, this.taxonomy);
    if (!candidate) {
      throw new WatchlistError(`TMDB returned incomplete metadata for 'tmdb:${format}:${numericId}'.`);
    }
    return candidate;
  }

  private async requestJson(path: string, params: Record<string, string>): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.readAccessToken) {
      headers.Authorization = `Bearer ${this.readAccessToken}`;
    } else if (this.apiKey) {
      url.searchParams.set("api_key", this.apiKey);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "network error";
      throw new WatchlistError(`TMDB catalog lookup failed (${reason}). You can still add titles manually with add_show.`);
    }

    if (response.status === 404) {
      throw new WatchlistError("Catalog entry was not found on TMDB.");
    }
    if (response.status === 401 || response.status === 403) {
      throw new WatchlistError("TMDB authentication failed. Verify TMDB_READ_ACCESS_TOKEN or TMDB_API_KEY in .env.");
    }
    if (response.status === 429) {
      throw new WatchlistError("TMDB rate limit reached. Try again shortly or add the title manually with add_show.");
    }
    if (!response.ok) {
      throw new WatchlistError(`TMDB catalog lookup returned HTTP ${response.status}. You can add the title manually with add_show.`);
    }

    try {
      return await response.json();
    } catch {
      throw new WatchlistError("TMDB returned an unreadable response.");
    }
  }
}
