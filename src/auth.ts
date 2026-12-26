import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { ownerIdSchema } from "./models.js";

export type AuthMode = "personal" | "supabase";

export type AuthenticatedIdentity = {
  ownerId: string;
  authMode: AuthMode;
  clientId?: string;
  scope?: string;
};

export type AuthResult =
  | { ok: true; identity: AuthenticatedIdentity }
  | { ok: false; status: 401; message: string; errorCode?: "invalid_token" };

export const DEFAULT_SUPABASE_JWT_AUDIENCE = "authenticated";

export const ALLOWED_JWT_ALGORITHMS = [
  "ES256",
  "ES384",
  "ES512",
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "EdDSA",
] as const;

export type ProtectedResourceMetadata = {
  resource: string;
  authorization_servers: string[];
  bearer_methods_supported: ["header"];
  scopes_supported: string[];
};

export function normalizeSupabaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, "").replace(/\/auth\/v1$/i, "");
}

export function buildSupabaseIssuer(supabaseUrl: string): string {
  return `${normalizeSupabaseUrl(supabaseUrl)}/auth/v1`;
}

export function buildSupabaseJwksUrl(supabaseUrl: string): URL {
  return new URL(`${buildSupabaseIssuer(supabaseUrl)}/.well-known/jwks.json`);
}

export function normalizePublicBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, "").replace(/\/mcp$/i, "");
}

export function buildProtectedResourceMetadata(
  publicBaseUrl: string,
  supabaseUrl: string,
): ProtectedResourceMetadata {
  const baseUrl = normalizePublicBaseUrl(publicBaseUrl);
  return {
    resource: `${baseUrl}/mcp`,
    authorization_servers: [buildSupabaseIssuer(supabaseUrl)],
    bearer_methods_supported: ["header"],
    scopes_supported: ["openid", "email", "profile"],
  };
}

export type AuthenticatorOptions = {
  mode: AuthMode;
  defaultOwnerId: string;
  supabaseUrl?: string;
  audience?: string | string[];
  jwks?: JWTVerifyGetKey;
};

export class Authenticator {
  private readonly mode: AuthMode;
  private readonly defaultOwnerId: string;
  private readonly issuer?: string;
  private readonly audience?: string | string[];
  private readonly jwks?: JWTVerifyGetKey;

  constructor(options: AuthenticatorOptions) {
    this.mode = options.mode;
    this.defaultOwnerId = options.defaultOwnerId;

    if (options.mode === "supabase") {
      const normalizedUrl = options.supabaseUrl ? normalizeSupabaseUrl(options.supabaseUrl) : "";
      if (!normalizedUrl) {
        throw new Error("Supabase authentication requires supabaseUrl.");
      }
      this.issuer = buildSupabaseIssuer(normalizedUrl);
      this.jwks = options.jwks ?? createRemoteJWKSet(buildSupabaseJwksUrl(normalizedUrl));
      const audience = options.audience;
      if (Array.isArray(audience)) {
        this.audience = audience.length > 0 ? audience : [DEFAULT_SUPABASE_JWT_AUDIENCE];
      } else if (typeof audience === "string" && audience.trim() !== "") {
        this.audience = audience.trim();
      } else {
        this.audience = [DEFAULT_SUPABASE_JWT_AUDIENCE];
      }
    }
  }

  async authenticate(authorizationHeader: string | undefined): Promise<AuthResult> {
    const hasHeader = authorizationHeader !== undefined && authorizationHeader.trim() !== "";

    if (this.mode === "personal") {
      if (!hasHeader) {
        return {
          ok: true,
          identity: { ownerId: this.defaultOwnerId, authMode: "personal" },
        };
      }
      return {
        ok: false,
        status: 401,
        message: "Bearer token authentication is not enabled in personal mode.",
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
        errorCode: "invalid_token",
        message: "Malformed Authorization header. Expected 'Authorization: Bearer <token>'.",
      };
    }

    if (!this.jwks || !this.issuer) {
      return {
        ok: false,
        status: 401,
        message: "Supabase authentication is not configured on this server.",
      };
    }

    try {
      const { payload } = await jwtVerify(match[1], this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: [...ALLOWED_JWT_ALGORITHMS],
      });

      const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
      const parsedOwner = ownerIdSchema.safeParse(sub);
      if (!parsedOwner.success) {
        return {
          ok: false,
          status: 401,
          errorCode: "invalid_token",
          message: "Access token is missing a valid subject claim.",
        };
      }

      const clientId =
        typeof payload.client_id === "string" && payload.client_id.trim() !== ""
          ? payload.client_id.trim()
          : undefined;
      const scope =
        typeof payload.scope === "string" && payload.scope.trim() !== ""
          ? payload.scope.trim()
          : undefined;

      return {
        ok: true,
        identity: {
          ownerId: parsedOwner.data,
          authMode: "supabase",
          ...(clientId ? { clientId } : {}),
          ...(scope ? { scope } : {}),
        },
      };
    } catch (error) {
      if (error instanceof joseErrors.JWTExpired) {
        return {
          ok: false,
          status: 401,
          errorCode: "invalid_token",
          message: "Access token has expired.",
        };
      }
      if (error instanceof joseErrors.JWTClaimValidationFailed) {
        return {
          ok: false,
          status: 401,
          errorCode: "invalid_token",
          message: "Access token failed issuer or audience validation.",
        };
      }
      return {
        ok: false,
        status: 401,
        errorCode: "invalid_token",
        message: "Invalid access token.",
      };
    }
  }
}
