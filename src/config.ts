import { z } from "zod";
import {
  DEFAULT_SUPABASE_JWT_AUDIENCE,
  normalizePublicBaseUrl,
  normalizeSupabaseUrl,
  type AuthMode,
} from "./auth.js";
import { ownerIdSchema } from "./models.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 120;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const origins: string[] = [];
  for (const item of raw.split(",")) {
    const value = item.trim();
    if (!value) continue;
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error(`Invalid origin '${value}' in ALLOWED_ORIGINS.`);
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== value) {
      throw new Error(`ALLOWED_ORIGINS entry '${value}' must be a bare http(s) origin without a path.`);
    }
    origins.push(parsed.origin);
  }
  return origins;
}

function parseOptionalHttpUrl(
  raw: string | undefined,
  name: string,
  options?: { requireHttpsForNonLoopback?: boolean; disallowQueryOrHash?: boolean },
): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must use http:// or https://.`);
  }
  if (options?.disallowQueryOrHash && (parsed.search !== "" || parsed.hash !== "")) {
    throw new Error(`${name} must not include a query string or fragment.`);
  }
  if (options?.requireHttpsForNonLoopback && parsed.protocol !== "https:" && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`${name} must use https:// for non-loopback hosts.`);
  }
  return value.replace(/\/+$/u, "");
}

function parseJwtAudience(raw: string | undefined): string[] {
  if (!raw?.trim()) return [DEFAULT_SUPABASE_JWT_AUDIENCE];
  const values = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return values.length > 0 ? values : [DEFAULT_SUPABASE_JWT_AUDIENCE];
}

export const configSchema = z.object({
  host: z.string().trim().min(1, "HOST cannot be blank.").default("127.0.0.1"),
  port: z.coerce
    .number()
    .int("PORT must be an integer.")
    .min(1, "PORT must be between 1 and 65535.")
    .max(65535, "PORT must be between 1 and 65535.")
    .default(8000),
  databaseUrl: z
    .string({
      error: "DATABASE_URL is required. Copy .env.example to .env and set DATABASE_URL to your PostgreSQL connection string.",
    })
    .trim()
    .min(1, "DATABASE_URL cannot be blank. Set it in .env.")
    .refine(
      (value) => /^postgres(ql)?:\/\//i.test(value),
      "DATABASE_URL must be a valid postgresql:// or postgres:// connection string.",
    ),
  directUrl: z
    .string()
    .trim()
    .refine(
      (value) => /^postgres(ql)?:\/\//i.test(value),
      "DIRECT_URL must be a valid postgresql:// or postgres:// connection string.",
    )
    .optional(),
  authMode: z.enum(["personal", "supabase"]).default("personal"),
  defaultOwnerId: ownerIdSchema.default("local"),
  rateLimitMaxRequests: z.coerce
    .number()
    .int("RATE_LIMIT_MAX_REQUESTS must be an integer.")
    .min(1, "RATE_LIMIT_MAX_REQUESTS must be at least 1.")
    .max(100_000, "RATE_LIMIT_MAX_REQUESTS cannot exceed 100000.")
    .default(DEFAULT_RATE_LIMIT_MAX_REQUESTS),
  rateLimitWindowMs: z.coerce
    .number()
    .int("RATE_LIMIT_WINDOW_MS must be an integer.")
    .min(1_000, "RATE_LIMIT_WINDOW_MS must be at least 1000.")
    .max(3_600_000, "RATE_LIMIT_WINDOW_MS cannot exceed 3600000.")
    .default(DEFAULT_RATE_LIMIT_WINDOW_MS),
});

export type AppConfig = {
  host: string;
  port: number;
  databaseUrl: string;
  directUrl?: string;
  authMode: AuthMode;
  defaultOwnerId: string;
  supabaseUrl?: string;
  supabasePublishableKey?: string;
  supabaseJwtAudience: string[];
  publicBaseUrl?: string;
  allowedOrigins: string[];
  rateLimitMaxRequests: number;
  rateLimitWindowMs: number;
  tmdbReadAccessToken?: string;
  tmdbApiKey?: string;
  tmdbBaseUrl?: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawHost = env.HOST?.trim();
  const rawPort = env.PORT?.trim();
  const rawDirectUrl = env.DIRECT_URL?.trim();
  const rawAuthMode = env.AUTH_MODE?.trim().toLowerCase();
  const rawOwnerId = env.DEFAULT_OWNER_ID?.trim();
  const rawRateLimitMax = env.RATE_LIMIT_MAX_REQUESTS?.trim();
  const rawRateLimitWindow = env.RATE_LIMIT_WINDOW_MS?.trim();

  const parsed = configSchema.safeParse({
    host: rawHost === "" || rawHost === undefined ? undefined : rawHost,
    port: rawPort === "" || rawPort === undefined ? undefined : rawPort,
    databaseUrl: env.DATABASE_URL,
    directUrl: rawDirectUrl === "" || rawDirectUrl === undefined ? undefined : rawDirectUrl,
    authMode: rawAuthMode === "" || rawAuthMode === undefined ? undefined : rawAuthMode,
    defaultOwnerId: rawOwnerId === "" || rawOwnerId === undefined ? undefined : rawOwnerId,
    rateLimitMaxRequests:
      rawRateLimitMax === "" || rawRateLimitMax === undefined ? undefined : rawRateLimitMax,
    rateLimitWindowMs:
      rawRateLimitWindow === "" || rawRateLimitWindow === undefined ? undefined : rawRateLimitWindow,
  });

  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => issue.message).join(" ");
    throw new Error(`Invalid configuration: ${details}`);
  }

  let allowedOrigins: string[];
  let tmdbBaseUrl: string | undefined;
  let supabaseUrl: string | undefined;
  let publicBaseUrl: string | undefined;
  try {
    allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
    tmdbBaseUrl = parseOptionalHttpUrl(env.TMDB_BASE_URL, "TMDB_BASE_URL");
    const parsedSupabaseUrl = parseOptionalHttpUrl(env.SUPABASE_URL, "SUPABASE_URL", {
      requireHttpsForNonLoopback: true,
      disallowQueryOrHash: true,
    });
    supabaseUrl = parsedSupabaseUrl ? normalizeSupabaseUrl(parsedSupabaseUrl) : undefined;
    const parsedPublicBaseUrl = parseOptionalHttpUrl(env.PUBLIC_BASE_URL, "PUBLIC_BASE_URL", {
      requireHttpsForNonLoopback: true,
      disallowQueryOrHash: true,
    });
    publicBaseUrl = parsedPublicBaseUrl ? normalizePublicBaseUrl(parsedPublicBaseUrl) : undefined;
  } catch (error) {
    throw new Error(`Invalid configuration: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (parsed.data.authMode === "supabase") {
    if (!supabaseUrl) {
      throw new Error(
        "Invalid configuration: AUTH_MODE=supabase requires SUPABASE_URL (for example: https://<project-ref>.supabase.co).",
      );
    }
    if (!publicBaseUrl) {
      throw new Error(
        "Invalid configuration: AUTH_MODE=supabase requires PUBLIC_BASE_URL (for example: https://your-domain.com).",
      );
    }
  }

  if (!isLoopbackHost(parsed.data.host) && parsed.data.authMode !== "supabase") {
    throw new Error(
      `Invalid configuration: Refusing to bind to non-loopback host '${parsed.data.host}' without AUTH_MODE=supabase. Use 127.0.0.1 for private personal instances or set AUTH_MODE=supabase, SUPABASE_URL, and PUBLIC_BASE_URL for shared cloud access.`,
    );
  }

  return {
    ...parsed.data,
    supabaseUrl,
    supabasePublishableKey:
      env.SUPABASE_PUBLISHABLE_KEY?.trim() || env.SUPABASE_ANON_KEY?.trim() || undefined,
    supabaseJwtAudience: parseJwtAudience(env.SUPABASE_JWT_AUDIENCE),
    publicBaseUrl,
    allowedOrigins,
    tmdbReadAccessToken: env.TMDB_READ_ACCESS_TOKEN?.trim() || undefined,
    tmdbApiKey: env.TMDB_API_KEY?.trim() || undefined,
    tmdbBaseUrl,
  };
}
