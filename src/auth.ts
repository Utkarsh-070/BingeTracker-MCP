import { createHash, timingSafeEqual } from "node:crypto";
import { ownerIdSchema } from "./models.js";

export type AuthMode = "personal" | "token";

export type AuthenticatedIdentity = {
  ownerId: string;
  authMode: AuthMode;
};

export type AuthResult =
  | { ok: true; identity: AuthenticatedIdentity }
  | { ok: false; status: 401; message: string };

export const MIN_TOKEN_LENGTH = 16;

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function parseApiTokens(raw: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const trimmed = raw.trim();
  if (!trimmed) return tokens;

  for (const rawEntry of trimmed.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue;

    const colonIndex = entry.indexOf(":");
    if (colonIndex <= 0 || colonIndex === entry.length - 1) {
      throw new Error("Each API_TOKENS entry must use the format 'ownerId:token'.");
    }

    const rawOwner = entry.slice(0, colonIndex).trim();
    const token = entry.slice(colonIndex + 1).trim();

    const parsedOwner = ownerIdSchema.safeParse(rawOwner);
    if (!parsedOwner.success) {
      throw new Error(
        `Invalid owner ID '${rawOwner}' in API_TOKENS: ${parsedOwner.error.issues.map((i) => i.message).join(" ")}`,
      );
    }

    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(
        `Token for owner '${parsedOwner.data}' must be at least ${MIN_TOKEN_LENGTH} characters long.`,
      );
    }
    if (/\s/u.test(token)) {
      throw new Error(`Token for owner '${parsedOwner.data}' cannot contain whitespace.`);
    }
    if (tokens.has(token)) {
      throw new Error("Duplicate token found in API_TOKENS; every token must map to a unique owner.");
    }

    tokens.set(token, parsedOwner.data);
  }

  return tokens;
}

type StoredToken = {
  ownerId: string;
  digest: Buffer;
};

export class Authenticator {
  private readonly mode: AuthMode;
  private readonly defaultOwnerId: string;
  private readonly storedTokens: StoredToken[];

  constructor(options: {
    mode: AuthMode;
    defaultOwnerId: string;
    apiTokens?: Map<string, string>;
  }) {
    this.mode = options.mode;
    this.defaultOwnerId = options.defaultOwnerId;
    this.storedTokens = [...(options.apiTokens?.entries() ?? [])].map(([token, ownerId]) => ({
      ownerId,
      digest: hashToken(token),
    }));
  }

  authenticate(authorizationHeader: string | undefined): AuthResult {
    const hasHeader = authorizationHeader !== undefined && authorizationHeader.trim() !== "";

    if (this.mode === "personal" && !hasHeader) {
      return {
        ok: true,
        identity: { ownerId: this.defaultOwnerId, authMode: "personal" },
      };
    }

    if (!hasHeader) {
      return {
        ok: false,
        status: 401,
        message: "Missing Authorization header. Provide 'Authorization: Bearer <token>'.",
      };
    }

    const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
    if (!match) {
      return {
        ok: false,
        status: 401,
        message: "Malformed Authorization header. Expected 'Authorization: Bearer <token>'.",
      };
    }

    if (this.storedTokens.length === 0) {
      return {
        ok: false,
        status: 401,
        message: "Bearer token authentication is not configured on this server.",
      };
    }

    const presentedDigest = hashToken(match[1]);
    let matchedOwner: string | null = null;
    for (const entry of this.storedTokens) {
      if (timingSafeEqual(presentedDigest, entry.digest)) {
        matchedOwner = entry.ownerId;
      }
    }

    if (matchedOwner === null) {
      return {
        ok: false,
        status: 401,
        message: "Invalid bearer token.",
      };
    }

    return {
      ok: true,
      identity: { ownerId: matchedOwner, authMode: this.mode },
    };
  }
}
