import { z } from "zod";
import { parseApiTokens, type AuthMode } from "./auth.js";
import { ownerIdSchema } from "./models.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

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

function parseOptionalHttpUrl(raw: string | undefined, name: string): string | undefined {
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
  return value.replace(/\/+$/u, "");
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
  authMode: z.enum(["personal", "token"]).default("personal"),
  defaultOwnerId: ownerIdSchema.default("local"),
});

export type AppConfig = {
  host: string;
  port: number;
  databaseUrl: string;
  authMode: AuthMode;
  defaultOwnerId: string;
  apiTokens: Map<string, string>;
  allowedOrigins: string[];
  tmdbReadAccessToken?: string;
  tmdbApiKey?: string;
  tmdbBaseUrl?: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawHost = env.HOST?.trim();
  const rawPort = env.PORT?.trim();
  const rawAuthMode = env.AUTH_MODE?.trim().toLowerCase();
  const rawOwnerId = env.DEFAULT_OWNER_ID?.trim();

  const parsed = configSchema.safeParse({
    host: rawHost === "" || rawHost === undefined ? undefined : rawHost,
    port: rawPort === "" || rawPort === undefined ? undefined : rawPort,
    databaseUrl: env.DATABASE_URL,
    authMode: rawAuthMode === "" || rawAuthMode === undefined ? undefined : rawAuthMode,
    defaultOwnerId: rawOwnerId === "" || rawOwnerId === undefined ? undefined : rawOwnerId,
  });

  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => issue.message).join(" ");
    throw new Error(`Invalid configuration: ${details}`);
  }

  let apiTokens: Map<string, string>;
  let allowedOrigins: string[];
  let tmdbBaseUrl: string | undefined;
  try {
    apiTokens = parseApiTokens(env.API_TOKENS ?? "");
    allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
    tmdbBaseUrl = parseOptionalHttpUrl(env.TMDB_BASE_URL, "TMDB_BASE_URL");
  } catch (error) {
    throw new Error(`Invalid configuration: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (parsed.data.authMode === "token" && apiTokens.size === 0) {
    throw new Error(
      "Invalid configuration: AUTH_MODE=token requires at least one entry in API_TOKENS (format: 'ownerId:token').",
    );
  }

  if (!isLoopbackHost(parsed.data.host) && parsed.data.authMode !== "token") {
    throw new Error(
      `Invalid configuration: Refusing to bind to non-loopback host '${parsed.data.host}' without AUTH_MODE=token. Use 127.0.0.1 for private personal instances or set AUTH_MODE=token and API_TOKENS for shared access.`,
    );
  }

  return {
    ...parsed.data,
    apiTokens,
    allowedOrigins,
    tmdbReadAccessToken: env.TMDB_READ_ACCESS_TOKEN?.trim() || undefined,
    tmdbApiKey: env.TMDB_API_KEY?.trim() || undefined,
    tmdbBaseUrl,
  };
}
