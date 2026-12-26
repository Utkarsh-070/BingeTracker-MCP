import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  Authenticator,
  normalizeSupabaseUrl,
  type AuthenticatedIdentity,
  type ProtectedResourceMetadata,
} from "./auth.js";
import { createMcpServer } from "./server.js";

export const host = "127.0.0.1";
export const MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

const CORS_MCP_ALLOW_METHODS = "POST, OPTIONS";
const CORS_GET_ALLOW_METHODS = "GET, OPTIONS";
const CORS_MCP_ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID";
const CORS_GET_ALLOW_HEADERS = "Content-Type, Accept";
const CORS_EXPOSE_HEADERS = "Mcp-Session-Id, WWW-Authenticate, Retry-After";
const CORS_MAX_AGE_SECONDS = "600";
const RATE_LIMIT_PRUNE_THRESHOLD = 1_000;

export type OAuthConsentOptions = {
  supabaseUrl: string;
  publishableKey?: string;
};

export type RateLimitOptions = {
  maxRequests: number;
  windowMs: number;
  maxOwnerRequests?: number;
  trustProxy?: boolean;
  now?: () => number;
};

export type RateLimitDecision = {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
};

export type HttpServerOptions = {
  authenticator?: Authenticator;
  allowedOrigins?: string[];
  allowRemoteHost?: boolean;
  checkHealth?: () => Promise<boolean>;
  oauthProtectedResource?: ProtectedResourceMetadata;
  oauthConsent?: OAuthConsentOptions;
  rateLimit?: RateLimitOptions;
  maxBodyBytes?: number;
  keepAliveTimeoutMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
};

export type GracefulShutdownOptions = {
  server: Pick<Server, "close" | "closeIdleConnections" | "closeAllConnections">;
  onClose?: () => Promise<void>;
  timeoutMs?: number;
  onExit?: (code: number) => void;
};

class PayloadTooLargeError extends Error {}
class InvalidJsonError extends Error {}

export class RateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: { maxRequests: number; windowMs: number; now?: () => number }) {
    this.maxRequests = options.maxRequests;
    this.windowMs = options.windowMs;
    this.now = options.now ?? (() => Date.now());
  }

  check(key: string, maxOverride?: number): RateLimitDecision {
    const currentMs = this.now();
    const limit = maxOverride ?? this.maxRequests;

    if (this.buckets.size > RATE_LIMIT_PRUNE_THRESHOLD) {
      for (const [bucketKey, entry] of this.buckets.entries()) {
        if (entry.resetAt <= currentMs) {
          this.buckets.delete(bucketKey);
        }
      }
    }

    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= currentMs) {
      const resetAt = currentMs + this.windowMs;
      this.buckets.set(key, { count: 1, resetAt });
      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - 1),
        retryAfterSeconds: Math.max(1, Math.ceil(this.windowMs / 1_000)),
      };
    }

    if (existing.count >= limit) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - currentMs) / 1_000)),
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - existing.count),
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - currentMs) / 1_000)),
    };
  }
}

function extractClientIp(request: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const cfIp = request.headers["cf-connecting-ip"];
    if (typeof cfIp === "string" && cfIp.trim() !== "") {
      return cfIp.trim();
    }
    const forwarded = request.headers["x-forwarded-for"];
    const firstForwarded = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof firstForwarded === "string" && firstForwarded.trim() !== "") {
      const firstIp = firstForwarded.split(",")[0]?.trim();
      if (firstIp) return firstIp;
    }
  }
  return request.socket?.remoteAddress || "unknown";
}

function resolveResourceMetadataUrl(metadata: ProtectedResourceMetadata): string {
  const parsed = new URL(metadata.resource);
  const basePath = parsed.pathname.replace(/\/mcp$/u, "").replace(/\/+$/u, "");
  return `${parsed.origin}${basePath}/.well-known/oauth-protected-resource`;
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function renderOAuthConsentHtml(options: OAuthConsentOptions): string {
  const supabaseUrl = normalizeSupabaseUrl(options.supabaseUrl);
  const configJson = escapeJsonForScript({
    supabaseUrl,
    publishableKey: options.publishableKey?.trim() || "",
  });

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize BingeTracker MCP</title>
  <style>
    :root { color-scheme: dark light; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; padding: 1.5rem; }
    main { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 1.75rem; box-shadow: 0 20px 45px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
    p { margin: 0.5rem 0; color: #cbd5e1; line-height: 1.5; font-size: 0.95rem; }
    .box { margin: 1rem 0; padding: 0.85rem 1rem; border-radius: 10px; background: #0f172a; border: 1px solid #334155; }
    .label { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.06em; color: #94a3b8; margin-bottom: 0.25rem; }
    .value { font-weight: 600; color: #f8fafc; word-break: break-word; }
    ul { margin: 0.35rem 0 0; padding-left: 1.2rem; color: #e2e8f0; }
    .stack { display: flex; flex-direction: column; gap: 0.65rem; margin-top: 1rem; }
    .row { display: flex; gap: 0.65rem; margin-top: 1.15rem; }
    button { flex: 1; padding: 0.7rem 1rem; border-radius: 9px; border: 1px solid transparent; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .primary { background: #3b82f6; color: #ffffff; }
    .primary:hover:not(:disabled) { background: #2563eb; }
    .secondary { background: #334155; color: #f8fafc; border-color: #475569; }
    .secondary:hover:not(:disabled) { background: #475569; }
    .danger { background: #dc2626; color: #ffffff; }
    .danger:hover:not(:disabled) { background: #b91c1c; }
    input { width: 100%; box-sizing: border-box; padding: 0.65rem 0.8rem; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
    .error { color: #fca5a5; background: rgba(220,38,38,0.14); border: 1px solid rgba(248,113,113,0.4); padding: 0.75rem 0.9rem; border-radius: 9px; margin-top: 0.85rem; }
    .info { color: #93c5fd; background: rgba(59,130,246,0.14); border: 1px solid rgba(147,197,253,0.35); padding: 0.75rem 0.9rem; border-radius: 9px; margin-top: 0.85rem; }
    .hidden { display: none; }
    .divider { text-align: center; font-size: 0.8rem; color: #94a3b8; margin: 0.75rem 0; }
  </style>
</head>
<body>
  <main>
    <h1>BingeTracker MCP</h1>
    <p id="subtitle">Checking your authorization request...</p>

    <div id="status-error" class="error hidden"></div>
    <div id="status-info" class="info hidden"></div>

    <section id="login-section" class="hidden">
      <div class="stack">
        <button id="google-btn" class="primary" type="button">Continue with Google</button>
        <button id="github-btn" class="secondary" type="button">Continue with GitHub</button>
      </div>
      <div class="divider">or sign in with email</div>
      <form id="email-form" class="stack">
        <input id="email-input" type="email" placeholder="Email address" autocomplete="email" required />
        <input id="password-input" type="password" placeholder="Password" autocomplete="current-password" minlength="6" required />
        <div class="row">
          <button id="signin-btn" class="primary" type="submit">Sign In</button>
          <button id="signup-btn" class="secondary" type="button">Create Account</button>
        </div>
      </form>
    </section>

    <section id="consent-section" class="hidden">
      <div class="box">
        <div class="label">Signed In As</div>
        <div id="user-email" class="value"></div>
      </div>
      <div class="box">
        <div class="label">Requesting Application</div>
        <div id="client-name" class="value"></div>
      </div>
      <div id="scope-box" class="box hidden">
        <div class="label">Requested Permissions</div>
        <ul id="scope-list"></ul>
      </div>
      <div class="row">
        <button id="approve-btn" class="primary" type="button">Approve</button>
        <button id="deny-btn" class="danger" type="button">Deny</button>
      </div>
      <div class="stack">
        <button id="signout-btn" class="secondary" type="button">Switch Account</button>
      </div>
    </section>
  </main>

  <script type="module">
    import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

    const CONFIG = ${configJson};
    const STORAGE_KEY = "bingetracker_oauth_authorization_id";

    const subtitleEl = document.getElementById("subtitle");
    const errorEl = document.getElementById("status-error");
    const infoEl = document.getElementById("status-info");
    const loginSection = document.getElementById("login-section");
    const consentSection = document.getElementById("consent-section");

    function showError(message) {
      errorEl.textContent = message;
      errorEl.classList.remove("hidden");
    }

    function showInfo(message) {
      infoEl.textContent = message;
      infoEl.classList.remove("hidden");
    }

    function clearMessages() {
      errorEl.classList.add("hidden");
      infoEl.classList.add("hidden");
    }

    function resolveAuthorizationId() {
      const params = new URLSearchParams(window.location.search);
      const fromQuery = params.get("authorization_id")?.trim();
      if (fromQuery) {
        sessionStorage.setItem(STORAGE_KEY, fromQuery);
        return fromQuery;
      }
      return sessionStorage.getItem(STORAGE_KEY)?.trim() || "";
    }

    async function init() {
      if (!CONFIG.publishableKey) {
        subtitleEl.textContent = "Consent page is not configured yet.";
        showError("Set SUPABASE_PUBLISHABLE_KEY in the server environment to enable the hosted OAuth consent screen.");
        return;
      }

      const authorizationId = resolveAuthorizationId();
      if (!authorizationId) {
        subtitleEl.textContent = "No active authorization request.";
        showInfo("Connect your MCP client to /mcp to start the OAuth sign-in flow.");
        return;
      }

      const supabase = createClient(CONFIG.supabaseUrl, CONFIG.publishableKey);

      const loadConsent = async () => {
        clearMessages();
        loginSection.classList.add("hidden");
        consentSection.classList.add("hidden");

        const { data: userData, error: userError } = await supabase.auth.getUser();
        if (userError || !userData?.user) {
          subtitleEl.textContent = "Sign in to connect your personal watchlist to this MCP client.";
          loginSection.classList.remove("hidden");
          return;
        }

        subtitleEl.textContent = "Loading application details...";
        const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
        if (error) {
          subtitleEl.textContent = "Unable to load authorization request.";
          showError(error.message || "Could not load OAuth authorization details.");
          return;
        }

        if (data && typeof data.redirect_url === "string" && data.redirect_url.length > 0) {
          sessionStorage.removeItem(STORAGE_KEY);
          window.location.assign(data.redirect_url);
          return;
        }

        subtitleEl.textContent = "Review and approve access to your BingeTracker watchlist.";
        document.getElementById("user-email").textContent = userData.user.email || userData.user.id;
        const clientName = data?.client?.name || data?.client_name || "MCP Client";
        document.getElementById("client-name").textContent = clientName;

        const rawScopes = typeof data?.scope === "string"
          ? data.scope
          : typeof data?.scopes === "string"
            ? data.scopes
            : Array.isArray(data?.scopes)
              ? data.scopes.join(" ")
              : "";
        const scopes = rawScopes.split(/\\s+/).filter(Boolean);
        const scopeBox = document.getElementById("scope-box");
        const scopeList = document.getElementById("scope-list");
        scopeList.replaceChildren();
        if (scopes.length > 0) {
          for (const scope of scopes) {
            const li = document.createElement("li");
            li.textContent = scope;
            scopeList.appendChild(li);
          }
          scopeBox.classList.remove("hidden");
        } else {
          scopeBox.classList.add("hidden");
        }

        consentSection.classList.remove("hidden");
      };

      const oauthRedirectUrl = new URL(window.location.pathname, window.location.origin);
      oauthRedirectUrl.searchParams.set("authorization_id", authorizationId);

      const startProviderLogin = async (provider) => {
        clearMessages();
        const { error } = await supabase.auth.signInWithOAuth({
          provider,
          options: { redirectTo: oauthRedirectUrl.toString() },
        });
        if (error) showError(error.message || "Sign-in failed.");
      };

      document.getElementById("google-btn").addEventListener("click", () => startProviderLogin("google"));
      document.getElementById("github-btn").addEventListener("click", () => startProviderLogin("github"));

      document.getElementById("email-form").addEventListener("submit", async (event) => {
        event.preventDefault();
        clearMessages();
        const email = document.getElementById("email-input").value.trim();
        const password = document.getElementById("password-input").value;
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) {
          showError(error.message || "Email sign-in failed.");
          return;
        }
        await loadConsent();
      });

      document.getElementById("signup-btn").addEventListener("click", async () => {
        clearMessages();
        const email = document.getElementById("email-input").value.trim();
        const password = document.getElementById("password-input").value;
        if (!email || password.length < 6) {
          showError("Enter an email address and a password of at least 6 characters.");
          return;
        }
        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: { emailRedirectTo: oauthRedirectUrl.toString() },
        });
        if (error) {
          showError(error.message || "Account creation failed.");
          return;
        }
        if (data?.session) {
          await loadConsent();
        } else {
          showInfo("Account created. Confirm your email address, then return here to approve access.");
        }
      });

      const approveBtn = document.getElementById("approve-btn");
      const denyBtn = document.getElementById("deny-btn");

      approveBtn.addEventListener("click", async () => {
        clearMessages();
        approveBtn.disabled = true;
        denyBtn.disabled = true;
        const { data, error } = await supabase.auth.oauth.approveAuthorization(authorizationId);
        if (error) {
          approveBtn.disabled = false;
          denyBtn.disabled = false;
          showError(error.message || "Could not approve authorization.");
          return;
        }
        sessionStorage.removeItem(STORAGE_KEY);
        if (data?.redirect_url) window.location.assign(data.redirect_url);
      });

      denyBtn.addEventListener("click", async () => {
        clearMessages();
        approveBtn.disabled = true;
        denyBtn.disabled = true;
        const { data, error } = await supabase.auth.oauth.denyAuthorization(authorizationId);
        if (error) {
          approveBtn.disabled = false;
          denyBtn.disabled = false;
          showError(error.message || "Could not deny authorization.");
          return;
        }
        sessionStorage.removeItem(STORAGE_KEY);
        if (data?.redirect_url) window.location.assign(data.redirect_url);
      });

      document.getElementById("signout-btn").addEventListener("click", async () => {
        clearMessages();
        await supabase.auth.signOut();
        await loadConsent();
      });

      await loadConsent();
    }

    init().catch((err) => {
      subtitleEl.textContent = "Unable to initialize authorization screen.";
      showError(err?.message || "Unexpected error loading authentication client.");
    });
  </script>
</body>
</html>`;
}

function isOriginAllowed(
  origin: string | undefined,
  requestHost: string,
  allowedOrigins: Set<string>,
  allowRemoteHost: boolean,
): boolean {
  if (origin === undefined) return true;
  if (origin === `http://${requestHost}`) return true;
  if (allowRemoteHost && origin === `https://${requestHost}`) return true;
  return allowedOrigins.has(origin);
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError(`Request body exceeds the ${maxBytes}-byte limit.`);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      throw new PayloadTooLargeError(`Request body exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buffer);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    throw new InvalidJsonError("Request body cannot be empty.");
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidJsonError("Malformed JSON payload.");
  }
}

export function createHttpHandler(
  makeMcp: (identity: AuthenticatedIdentity) => ReturnType<typeof createMcpServer>,
  options?: HttpServerOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const authenticator = options?.authenticator ?? new Authenticator({
    mode: "personal",
    defaultOwnerId: "local",
  });
  const allowedOrigins = new Set(options?.allowedOrigins ?? []);
  const allowRemoteHost = options?.allowRemoteHost ?? false;
  const maxBodyBytes = options?.maxBodyBytes ?? MAX_BODY_BYTES;
  const oauthProtectedResource = options?.oauthProtectedResource;
  const resourceMetadataUrl = oauthProtectedResource
    ? resolveResourceMetadataUrl(oauthProtectedResource)
    : undefined;
  const oauthConsent = options?.oauthConsent;
  const consentHtml = oauthConsent ? renderOAuthConsentHtml(oauthConsent) : undefined;
  const consentCsp = oauthConsent
    ? `default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; connect-src ${new URL(normalizeSupabaseUrl(oauthConsent.supabaseUrl)).origin} https://cdn.jsdelivr.net; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
    : undefined;
  const rateLimitConfig = options?.rateLimit;
  const rateLimiter = rateLimitConfig
    ? new RateLimiter({
        maxRequests: rateLimitConfig.maxRequests,
        windowMs: rateLimitConfig.windowMs,
        now: rateLimitConfig.now,
      })
    : undefined;
  const trustProxy = rateLimitConfig?.trustProxy ?? allowRemoteHost;
  const maxOwnerRequests = rateLimitConfig?.maxOwnerRequests ?? rateLimitConfig?.maxRequests;

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");

    const requestHost = request.headers.host ?? "";
    const origin = request.headers.origin;
    const isLocalHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(requestHost);
    if ((!allowRemoteHost && !isLocalHost) ||
        !isOriginAllowed(origin, requestHost, allowedOrigins, allowRemoteHost)) {
      sendError(response, 403, "Request origin or host is not allowed.");
      return;
    }

    if (origin !== undefined) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
      response.setHeader("Vary", "Origin");
    } else if (allowedOrigins.size > 0) {
      response.setHeader("Vary", "Origin");
    }

    const pathname = request.url?.split("?")[0];

    if (pathname === "/health") {
      if (request.method === "OPTIONS" && origin !== undefined) {
        response.setHeader("Access-Control-Allow-Methods", CORS_GET_ALLOW_METHODS);
        response.setHeader("Access-Control-Allow-Headers", CORS_GET_ALLOW_HEADERS);
        response.setHeader("Access-Control-Max-Age", CORS_MAX_AGE_SECONDS);
        response.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
        response.writeHead(204).end();
        return;
      }
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        sendError(response, 405, "Method not allowed.");
        return;
      }
      const healthy = options?.checkHealth ? await options.checkHealth() : true;
      const status = healthy ? 200 : 503;
      const body = healthy
        ? { status: "ok", database: "connected" }
        : { status: "error", database: "disconnected" };
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      return;
    }

    if (
      oauthProtectedResource &&
      (pathname === "/.well-known/oauth-protected-resource" ||
        pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      if (request.method === "OPTIONS" && origin !== undefined) {
        response.setHeader("Access-Control-Allow-Methods", CORS_GET_ALLOW_METHODS);
        response.setHeader("Access-Control-Allow-Headers", CORS_GET_ALLOW_HEADERS);
        response.setHeader("Access-Control-Max-Age", CORS_MAX_AGE_SECONDS);
        response.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
        response.writeHead(204).end();
        return;
      }
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        sendError(response, 405, "Method not allowed.");
        return;
      }
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(oauthProtectedResource));
      return;
    }

    if (consentHtml && pathname === "/oauth/consent") {
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        sendError(response, 405, "Method not allowed.");
        return;
      }
      response.setHeader("X-Frame-Options", "DENY");
      response.setHeader("Referrer-Policy", "no-referrer");
      if (consentCsp) response.setHeader("Content-Security-Policy", consentCsp);
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(consentHtml);
      return;
    }

    if (pathname !== "/mcp") {
      sendError(response, 404, "Use the /mcp endpoint.");
      return;
    }
    if (request.method === "OPTIONS" && origin !== undefined) {
      response.setHeader("Access-Control-Allow-Methods", CORS_MCP_ALLOW_METHODS);
      response.setHeader("Access-Control-Allow-Headers", CORS_MCP_ALLOW_HEADERS);
      response.setHeader("Access-Control-Max-Age", CORS_MAX_AGE_SECONDS);
      response.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
      response.writeHead(204).end();
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      sendError(response, 405, "Method not allowed.");
      return;
    }

    let ipLimitDecision: RateLimitDecision | undefined;
    if (rateLimiter) {
      const clientIp = extractClientIp(request, trustProxy);
      ipLimitDecision = rateLimiter.check(`ip:${clientIp}`);
      response.setHeader("X-RateLimit-Limit", String(ipLimitDecision.limit));
      response.setHeader("X-RateLimit-Remaining", String(ipLimitDecision.remaining));
      if (!ipLimitDecision.allowed) {
        response.setHeader("Retry-After", String(ipLimitDecision.retryAfterSeconds));
        sendError(response, 429, "Rate limit exceeded. Try again shortly.");
        return;
      }
    }

    const auth = await authenticator.authenticate(request.headers.authorization);
    if (!auth.ok) {
      const challengeParts = ['Bearer realm="BingeTracker"'];
      if (auth.errorCode) {
        challengeParts.push(`error="${auth.errorCode}"`);
      }
      if (resourceMetadataUrl) {
        challengeParts.push(`resource_metadata="${resourceMetadataUrl}"`);
      }
      response.setHeader("WWW-Authenticate", challengeParts.join(", "));
      sendError(response, auth.status, auth.message);
      return;
    }

    if (rateLimiter && auth.identity.authMode === "supabase") {
      const ownerDecision = rateLimiter.check(`owner:${auth.identity.ownerId}`, maxOwnerRequests);
      const effectiveRemaining = ipLimitDecision
        ? Math.min(ipLimitDecision.remaining, ownerDecision.remaining)
        : ownerDecision.remaining;
      response.setHeader("X-RateLimit-Limit", String(ownerDecision.limit));
      response.setHeader("X-RateLimit-Remaining", String(effectiveRemaining));
      if (!ownerDecision.allowed) {
        response.setHeader("Retry-After", String(ownerDecision.retryAfterSeconds));
        sendError(response, 429, "Rate limit exceeded for this account. Try again shortly.");
        return;
      }
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(request, maxBodyBytes);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendError(response, 413, error.message);
        return;
      }
      if (error instanceof InvalidJsonError) {
        sendError(response, 400, error.message, -32700);
        return;
      }
      throw error;
    }

    const mcp = makeMcp(auth.identity);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response, parsedBody);
    } catch (error) {
      console.error(error);
      if (!response.headersSent) sendError(response, 500, "Internal server error.", -32603);
      else response.end();
    } finally {
      await mcp.close();
    }
  };
}

export function createHttpServer(
  makeMcp: (identity: AuthenticatedIdentity) => ReturnType<typeof createMcpServer>,
  options?: HttpServerOptions,
): Server {
  const server = createServer(createHttpHandler(makeMcp, options));
  server.keepAliveTimeout = options?.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = options?.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  server.requestTimeout = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  return server;
}

export function createGracefulShutdown(options: GracefulShutdownOptions): () => Promise<number> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const onExit = options.onExit ?? ((code: number) => process.exit(code));
  let shutdownPromise: Promise<number> | undefined;

  return () => {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = new Promise<number>((resolve) => {
      let settled = false;

      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);

        const cleanup = options.onClose
          ? options.onClose().catch((error) => {
              console.error("Error during shutdown cleanup:", error);
            })
          : Promise.resolve();

        let cleanupGuard: ReturnType<typeof setTimeout> | undefined;
        const boundedCleanup = code === 0
          ? cleanup
          : Promise.race([
              cleanup,
              new Promise<void>((resolveGuard) => {
                cleanupGuard = setTimeout(resolveGuard, Math.min(timeoutMs, 2_000));
                cleanupGuard.unref();
              }),
            ]);

        void boundedCleanup.finally(() => {
          if (cleanupGuard) clearTimeout(cleanupGuard);
          onExit(code);
          resolve(code);
        });
      };

      const forceTimer = setTimeout(() => {
        options.server.closeAllConnections();
        finish(1);
      }, timeoutMs);
      forceTimer.unref();

      options.server.close(() => {
        finish(0);
      });
      options.server.closeIdleConnections();
    });

    return shutdownPromise;
  };
}

function sendError(response: ServerResponse, status: number, message: string, code = -32000): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({
    jsonrpc: "2.0", id: null, error: { code, message },
  }));
}
