<div align="center">

# BingeTracker MCP

**One watchlist across every conversation.**

A remote **Model Context Protocol** tool for tracking movies, anime, and TV.<br>
Search TMDB, log episodes, and undo mistakes from Claude or another MCP client.

<p>
  <img alt="TypeScript 5.9" src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=for-the-badge&amp;logo=typescript&amp;logoColor=white" />
  <img alt="Node.js 22.16+" src="https://img.shields.io/badge/Node.js-22.16%2B-287B4B?style=for-the-badge&amp;logo=nodedotjs&amp;logoColor=white" />
  <img alt="MCP Streamable HTTP" src="https://img.shields.io/badge/MCP-Streamable_HTTP-6654BE?style=for-the-badge&amp;logo=modelcontextprotocol&amp;logoColor=white" />
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-36688D?style=for-the-badge&amp;logo=postgresql&amp;logoColor=white" />
  <br>
  <img alt="Prisma 7" src="https://img.shields.io/badge/Prisma-7-30415C?style=for-the-badge&amp;logo=prisma&amp;logoColor=white" />
  <img alt="Supabase OAuth" src="https://img.shields.io/badge/Supabase-OAuth-137A68?style=for-the-badge&amp;logo=supabase&amp;logoColor=white" />
  <img alt="Railway" src="https://img.shields.io/badge/Railway-49386C?style=for-the-badge&amp;logo=railway&amp;logoColor=white" />
  <img alt="TMDB" src="https://img.shields.io/badge/TMDB-087D94?style=for-the-badge&amp;logo=themoviedatabase&amp;logoColor=white" />
</p>

**[Connect with Claude](#connect-with-claude)** &nbsp;·&nbsp; **[Architecture](#architecture)** &nbsp;·&nbsp; **[MCP reference](#mcp-reference)** &nbsp;·&nbsp; **[Run locally](#run-locally)** &nbsp;·&nbsp; **[Testing](#testing)** &nbsp;·&nbsp; **[Deploy](#self-host)**

</div>

---

## What is BingeTracker?

BingeTracker is an AI-assisted watchlist for movies, TV shows, and anime. It runs as a remote Model Context Protocol (MCP) server that connects to Claude and other compatible MCP clients. Once connected, you can manage your watchlist in plain language, from adding a series to checking where you left off.

- **Discover and save titles.** Search TMDB for movies and series, confirm the right release or adaptation, and add it to your watchlist with its metadata. You can also add titles manually.
- **Track your viewing.** Save your current season and episode, organize titles by watch status, and record ratings and notes.
- **Review your history.** See when you watched or rewatched episodes, undo a progress update, and check statistics like weekly viewing activity and average ratings.

MCP Clients interpret your requests and calls BingeTracker’s tools. BingeTracker validates those requests and stores your watchlist in PostgreSQL, so your data is available across conversations. The hosted deployment uses Supabase OAuth to keep each account’s watchlist and history separate.

## Connect with Claude

**Hosted connector** &nbsp;·&nbsp; Streamable HTTP &nbsp;·&nbsp; Supabase OAuth &nbsp;·&nbsp; [Health](https://bingetracker-mcp-production.up.railway.app/health) &nbsp;·&nbsp; [OAuth discovery](https://bingetracker-mcp-production.up.railway.app/.well-known/oauth-protected-resource)

```text
https://bingetracker-mcp-production.up.railway.app/mcp
```

1. In Claude Desktop, open **Explore → Plugins → Add → Add custom connector**. You can also reach Plugins through **Connect your apps**.
1. In Claude Desktop, open **Explore → Plugins → Add → Add custom connector** (or **Settings → Connectors → Add custom connector**, depending on your version). You can also reach Plugins through **Connect your apps**.
1. Paste the URL above, select **Continue**, and name the connector **BingeTracker MCP**.
1. Keep **OAuth** and **Automatic registration (DCR)** selected. Choose **Add**.
1. Sign in with email. For a new account, select **Create Account**, verify your email, then return to sign in and approve Claude's request.
1. Once Claude shows **Connected**, open a new chat and try the read-only example below.

The same `/mcp` URL works with any MCP client that supports Streamable HTTP and OAuth 2.1 with Dynamic Client Registration (such as **MCP Inspector**, **Cursor**, or **VS Code**).

### First query

> Search BingeTracker for Interstellar (2014). Show me the exact match and its TMDB ID. Leave my watchlist unchanged.

| Tool             | Match            | Release | Provider | Provider ID    |
| ---------------- | ---------------- | ------: | -------- | -------------- |
| `search_catalog` | **Interstellar** |    2014 | `tmdb`   | `movie:157336` |

This result came from a live Claude Desktop test against the Railway deployment. Searching works with an empty watchlist. Saving requires a separate `add_from_catalog` call.

> [!TIP]
> Paste `/mcp` into a connector. For a browser check, open [`/health`](https://bingetracker-mcp-production.up.railway.app/health). The MCP route expects HTTP POST, so a browser GET returns “Method not allowed.”

---

## Architecture

BingeTracker runs as **one Node.js service** on Railway. Each authenticated request gets a fresh MCP server and transport. A shared PostgreSQL connection pool outlives the request, so a new conversation can pick up where the last one ended.

### Request routing

```mermaid
flowchart TD
    Client["Claude · MCP client"]
    Auth["Supabase Auth"]
    Client <-->|"OAuth sign-in"| Auth
    subgraph HTTP["01 · HTTP boundary"]
        Ingress["POST /mcp"] --> Gate["Host, origin and IP checks"]
        Gate --> Verify["Verify JWT"]
        Verify --> Limit["Account limit and JSON parsing"]
    end
    Client -->|"Bearer token"| Ingress
    Verify -.->|"Public signing keys"| Auth
    subgraph Runtime["02 · MCP runtime"]
        Dispatch["Streamable HTTP transport"]
        Dispatch --> Tools["16 tools"]
        Dispatch --> Context["Resources and prompts"]
    end
    Limit -->|"Verified identity"| Dispatch
    subgraph Domain["03 · Application services"]
        Catalog["Catalog adapter"]
        Watch["User-scoped watchlist"]
        Tax["Media taxonomy"]
    end
    Tools --> Catalog
    Tools --> Watch
    Context --> Watch
    Context --> Tax
    Catalog --> Tax
    Catalog -->|"HTTPS"| TMDB["TMDB API"]
    Watch --> DB[("Prisma · PostgreSQL")]
    classDef edgeNode fill:#163049,color:#f0f9ff,stroke:#529ac7
    classDef serviceNode fill:#312654,color:#f5f3ff,stroke:#9984de
    classDef storageNode fill:#103d39,color:#ecfdf5,stroke:#43b89e
    class Client,Ingress,Gate,Verify,Limit edgeNode
    class Dispatch,Tools,Context serviceNode
    class Auth,TMDB,DB storageNode
```

| Layer       | Implementation                                                          | Responsibility                                                                                            |
| ----------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Transport   | [Node.js HTTP](./src/http.ts) · Streamable HTTP                         | Routes requests, authenticates the caller, and closes each MCP server after its response.                 |
| Identity    | [jose](./src/auth.ts) · Supabase JWKS                                   | Verifies the signature, issuer, and audience. Derives the owner ID from the token's `sub` claim.          |
| Protocol    | [MCP TypeScript SDK](./src/server.ts) · [Zod](./src/models.ts)          | Publishes typed tools, resources, and prompts. Successful tools return JSON text and `structuredContent`. |
| Catalog     | [TMDB adapter](./src/catalog.ts)                                        | Maps movies and series into the local taxonomy and preserves provider IDs.                                |
| Persistence | [Watchlist repository](./src/watchlist.ts) · [Prisma + pg](./src/db.ts) | Scopes queries by owner and commits progress changes with their history records.                          |

### What happens when a client retries?

A network timeout can happen **after** PostgreSQL commits an update. Here the client retries `update_progress` with the original `idempotency_key`.

```mermaid
sequenceDiagram
    autonumber
    participant C as MCP client
    participant M as MCP handler
    participant W as Watchlist
    participant P as PostgreSQL
    C->>M: Log S1E6 with key k1
    M->>W: Validate and scope to owner
    W->>P: Begin serializable transaction
    W->>P: Resolve show and look up k1
    P-->>W: No matching event
    W->>P: Insert event and update show
    P-->>W: Commit
    W-->>M: Saved event
    M--xC: Response lost
    C->>M: Retry S1E6 with key k1
    M->>W: Validate and scope to owner
    W->>P: Look up k1 for this owner and show
    P-->>W: Existing event
    W-->>M: Return event without another write
    M-->>C: deduplicated = true
```

**Client retries** and **database retries** solve different problems. The client supplies one key per logical action. The repository retries eligible transaction conflicts up to three times after the initial attempt, including PostgreSQL serialization failures (`40001`). A new episode, correction, or intentional rewatch needs a fresh key.
**Client retries** and **database retries** solve different problems. The client supplies one key per logical action (and `update_progress` also deduplicates consecutive identical repeat calls even without a key). The repository retries eligible transaction conflicts up to three times after the initial attempt, including PostgreSQL serialization failures (`40001`). A new episode, correction, or intentional rewatch needs a fresh key.

<details>
<summary><strong>Data model · Partial unique indexes, undo semantics</strong></summary>

The [Prisma schema](./prisma/schema.prisma) separates current state from history. The diagram shows the fields involved in matching a title and reversing progress.

```mermaid
erDiagram
    SHOWS ||--o{ WATCH_EVENTS : records
    WATCH_EVENTS o|--o| WATCH_EVENTS : reverses
    WATCH_EVENTS |o--o| WATCH_EVENTS : reverses
    SHOWS {
        int id PK
        string owner_id
        string title
        string title_key
        string type
        int release_year
        string provider
        string provider_id
        int season
        int episode
        string status
    }
    WATCH_EVENTS {
        int id PK
        string owner_id
        int show_id FK
        string event_type
        int season
        int episode
        string status
        int previous_season
        int previous_episode
        string previous_status
        string idempotency_key
        int reverted_event_id FK
        datetime logged_at
    }
```

| Invariant                 | How PostgreSQL and the application enforce it                                                                                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep adaptations distinct | A dated entry uses owner, normalized title, type, and release year. A separate partial unique index covers entries with no year.                                                                                |
| Preserve display titles   | The lookup key uses Unicode NFKC normalization, collapsed whitespace, and lowercase text. Display titles retain their casing.                                                                                   |
| Avoid duplicate imports   | A partial unique index on owner, provider, and provider ID applies when both provider fields are present.                                                                                                       |
| Deduplicate a retry       | A non-null idempotency key is unique per owner and show. Reusing the key for different input can return the earlier event.                                                                                      |
| Reverse progress once     | An undo event references the event it reverses. The repository permits undo only for the latest active progress event on that show.                                                                             |
| Reverse progress once     | An undo event references the event it reverses. A partial unique index ensures each event can be reversed at most once, and the repository permits undo only for the latest active progress event on that show. |

**Undo has a boundary.** It restores season, episode, and status. Deleting a title cascades to its watch events, so `undo_progress` cannot recover a deleted title.

</details>

<details>
<summary><strong>Catalog lookup · Search, match, confirm, import</strong></summary>

1. **Route the query.** Movie searches use `/search/movie`. Series, anime, and western animation use `/search/tv`. Other searches use `/search/multi`.
2. **Normalize results.** The adapter maps each candidate into a title, release year, format, suggested media type, and genre. It returns up to eight matches by default, with a maximum of twenty.
3. **Match saved entries.** The server checks the candidate provider IDs against the current owner's records in a batch. Each match includes `already_in_watchlist` and `existing_entry_id`.
4. **Confirm the choice.** The client presents the candidates. After confirmation, `add_from_catalog` fetches the selected record by ID and saves it. If the title is missing from TMDB, `add_show` accepts a manual record.

</details>

---

## MCP reference

BingeTracker exposes **16 tools**, **3 static resources**, **1 resource template**, and **3 prompts**.

### Tools

| Tool               | Purpose                                                                                      | Effect                |
| ------------------ | -------------------------------------------------------------------------------------------- | --------------------- |
| `whoami`           | Check the current identity and authentication mode.                                          | Read                  |
| `get_genres`       | List valid genres for a media type.                                                          | Read                  |
| `find_matches`     | Resolve a title against saved entries.                                                       | Read                  |
| `search_catalog`   | Search TMDB by title, optionally filtering by type or year.                                  | External read         |
| `add_from_catalog` | Import a selected catalog result using its provider ID.                                      | External read + write |
| `add_show`         | Create an entry manually, including titles missing from TMDB.                                | Write                 |
| `get_show`         | Retrieve one saved entry.                                                                    | Read                  |
| `my_list`          | Filter, sort, search, and paginate the watchlist.                                            | Read                  |
| `update_progress`  | Log a first watch, rewatch, or correction.                                                   | Write                 |
| `watch_history`    | Inspect progress events and reversals.                                                       | Read                  |
| `undo_progress`    | Revert the latest active progress event for an entry.                                        | Write                 |
| `update_show`      | Edit title metadata or notes.                                                                | Write                 |
| `rate_show`        | Give a title a score from 0 to 10.                                                           | Write                 |
| `rate_show`        | Give a title a score from 0 to 10, or pass `null` to clear it.                               | Write                 |
| `set_status`       | Change a title's watch status.                                                               | Write                 |
| `delete_show`      | Delete an entry and its associated history.                                                  | Delete                |
| `watchlist_stats`  | Summarize ratings, completion, and episode activity.                                         | Read                  |
| `watchlist_stats`  | Summarize ratings, completion, weekly episodes, rewatches, and undated pre-history progress. | Read                  |

**Media types** include `anime`, `documentary`, `movies`, `tv_series`, `web_content`, and `western_animation`. See [categories.json](./categories.json) for the genre lists.

**Statuses** are `Plan to Watch`, `Watching`, `On Hold`, `Completed`, and `Dropped`. An unrated title has a null rating. A score of zero is a recorded rating.

<details>
<summary><strong>Example tool arguments — search, confirm, save</strong></summary>

Call `search_catalog` with these arguments.

```json
{
  "query": "Interstellar",
  "release_year": 2014,
  "media_type": "movies"
}
```

After the user confirms the match, pass the exact provider and ID from the result to `add_from_catalog`. This second call **writes** to the watchlist.

```json
{
  "provider": "tmdb",
  "provider_id": "movie:157336",
  "status": "Plan to Watch"
}
```

For future updates, prefer the saved entry's numeric `entry_id`. The catalog's `provider_id` identifies the external title.

</details>

### Resources and prompts

| Resource URI         | Contents                                  |
| -------------------- | ----------------------------------------- |
| `binge://categories` | Supported media types and genres          |
| `binge://stats`      | Aggregate statistics for the current user |
| `binge://history`    | Up to 50 recent watch events              |
| `binge://shows/{id}` | A single entry by numeric watchlist ID    |

| Prompt             | Arguments                                         | Purpose                                                                           |
| ------------------ | ------------------------------------------------- | --------------------------------------------------------------------------------- |
| `confirm_media`    | `title`, optional `media_type` and `release_year` | Identify the intended title or adaptation.                                        |
| `recommend_next`   | Optional `media_type` and `mood`                  | Give the client context from the backlog, current shows, and highly rated titles. |
| `watchlist_review` | Optional `status`                                 | Review viewing habits, stalled shows, and unrated entries.                        |

Support for displaying resources and prompts varies by MCP client.

## Security model

|                | Personal mode                             | Hosted mode                                     |
| -------------- | ----------------------------------------- | ----------------------------------------------- |
| Identity       | One configured owner, `local` by default  | Subject of a verified Supabase access token     |
| Network        | Loopback only, typically `127.0.0.1:8000` | Public HTTPS endpoint                           |
| Authentication | No sign-in                                | OAuth with bearer tokens                        |
| Persistence    | Your PostgreSQL database                  | PostgreSQL queries scoped to the verified owner |

The server refuses a non-loopback bind in personal mode. Hosted mode uses the verified subject for database queries. Database grants and row-level security are separate deployment controls.

**Data flow.** The hosted database stores your titles, notes, ratings, and watch history. TMDB receives catalog queries and selected provider IDs. The client receives tool results, including any watchlist data requested. Recommendation prompts package watchlist context for the client's model.

<details>
<summary><strong>HTTP contract · OAuth discovery, request limits, and failure handling</strong></summary>

| Method | Route                                       | Behavior                                                                                |
| ------ | ------------------------------------------- | --------------------------------------------------------------------------------------- |
| `POST` | `/mcp`                                      | Accepts JSON-RPC requests over Streamable HTTP. Hosted requests require a bearer token. |
| `GET`  | `/health`                                   | Returns `200` when PostgreSQL responds or `503` when the database check fails.          |
| `GET`  | `/.well-known/oauth-protected-resource`     | Publishes the resource URL, authorization server, and supported scopes in hosted mode.  |
| `GET`  | `/.well-known/oauth-protected-resource/mcp` | Serves the same metadata for clients using path-specific discovery.                     |
| `GET`  | `/oauth/consent`                            | Handles sign-in and approval for a client-initiated authorization request.              |

- **Authentication.** A `401` response includes a `WWW-Authenticate` challenge. When discovery is configured, the challenge links to resource metadata.
- **Authentication.** A `401` response includes a `WWW-Authenticate` challenge. When discovery is configured, the challenge links to resource metadata (and includes `error="invalid_token"` for invalid or expired tokens).
- **CORS.** Allowed origins in `ALLOWED_ORIGINS` receive `OPTIONS` preflight support on `/mcp`, `/health`, and the discovery routes, exposing `Mcp-Session-Id`, `WWW-Authenticate`, and `Retry-After`.
- **Rate limiting.** The HTTP handler checks the client IP before authentication and the user account after authentication in Supabase mode. The default budget is 120 requests per 60 seconds per bucket. Limits are process-local, so replicas do not share counters.
- **Input bounds.** The HTTP handler rejects malformed JSON with `400` and bodies over 1 MiB with `413`. Throttled requests receive `429` and a `Retry-After` header.
- **Timeouts.** TMDB requests have an 8-second timeout. The HTTP server allows 15 seconds for headers and 30 seconds to receive a request. Shutdown has a 10-second grace period.
- **Timeouts.** TMDB requests have an 8-second timeout. The PostgreSQL pool uses a 10-second connection timeout and 30-second idle timeout. The HTTP server allows 15 seconds for headers and 30 seconds per request, with a 10-second shutdown grace period.

</details>

---

## Run locally

Use Node.js **24** (the project declares a minimum of **22.16.0**), npm, and a running PostgreSQL instance. Personal mode uses a single local owner and binds to the loopback interface. Supabase and TMDB are optional for this setup.
Requires **Node.js 22.16+** (tested on Node.js 24), npm, and a running PostgreSQL instance. Personal mode uses a single local owner and binds to the loopback interface. Supabase and TMDB are optional for this setup.

### 1. Install dependencies

```sh
git clone https://github.com/Utkarsh-070/BingeTracker-MCP.git
cd BingeTracker-MCP
npm ci
```

### 2. Configure a development database

Create an empty PostgreSQL database named `bingetracker`. If you have PostgreSQL's command-line tools installed and your role can create databases, you can use `createdb bingetracker`.

Create a file named `.env` in the repository root. Replace the sample credentials with your local database credentials.
Copy [`.env.example`](./.env.example) to `.env` in the repository root and replace the sample credentials with your local PostgreSQL credentials.

```dotenv
DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/bingetracker
AUTH_MODE=personal
HOST=127.0.0.1
PORT=8000
```

For catalog search, optionally add `TMDB_READ_ACCESS_TOKEN` from your [TMDB API settings](https://www.themoviedb.org/settings/api). Supply the raw read access token without the `Bearer` prefix. Without a catalog credential, use `add_show` for manual entries.

### 3. Apply migrations and start the server

```sh
npm run prisma:deploy
npm run build
npm start
```

The build generates the Prisma client and compiles TypeScript. Open [local health](http://127.0.0.1:8000/health) to verify the database connection.

```json
{ "status": "ok", "database": "connected" }
```

Connect a **local** Streamable HTTP client to `http://127.0.0.1:8000/mcp`. For Claude's hosted connector, use the public HTTPS endpoint above.
Connect a **local** Streamable HTTP client — or run `npx @modelcontextprotocol/inspector` — against `http://127.0.0.1:8000/mcp`. For Claude Desktop's hosted connector UI, use the public HTTPS endpoint above.

<details>
<summary><strong>Developer commands · Prisma, builds, and local tools</strong></summary>

| Command                         | Purpose                                                      |
| ------------------------------- | ------------------------------------------------------------ |
| `npm run prisma:generate`       | Regenerate the typed Prisma client after a schema change.    |
| `npm run prisma:migrate:create` | Prepare a migration for review in a development environment. |
| `npm run prisma:migrate`        | Create and apply migrations during local development.        |
| `npm run prisma:deploy`         | Apply committed migrations to the configured database.       |
| `npm run prisma:studio`         | Open Prisma Studio for the configured database.              |
| `npm run build`                 | Generate the Prisma client and compile TypeScript.           |
| `npm start`                     | Run the compiled server from `dist/src/index.js`.            |

</details>

## Testing

The repository defines **29 test cases** across three suites.

| Suite                                         | Cases | What it exercises                                                                                        |
| --------------------------------------------- | ----: | -------------------------------------------------------------------------------------------------------- |
| [Unit](./tests/unit.test.ts)                  |    15 | MCP discovery, title matching, validation, catalog failures, history, and statistics                     |
| [HTTP](./tests/http.test.ts)                  |     5 | JWT verification, OAuth discovery, CORS, limits, health checks, and shutdown                             |
| [PostgreSQL integration](./tests/mcp.test.ts) |     9 | A real Streamable HTTP client, migrations, concurrent retries, duplicate prevention, and owner isolation |

Run `npm run test:unit` to build and execute the 20 unit and HTTP cases using local fixtures. Run `npm test` for all three suites after configuring a test database.

To require database coverage, create a separate `bingetracker_test` database and add these settings to your local test environment. The test role needs permission to create schemas.

```dotenv
TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/bingetracker_test
REQUIRE_DB_TESTS=1
```

Run `npm test`. With `REQUIRE_DB_TESTS=1`, a missing or unreachable test database fails the suite instead of skipping database coverage.

## Self-host

The hosted configuration uses Railway for the Node.js service and Supabase for PostgreSQL and OAuth. Use your own project URLs and credentials when deploying a separate instance.

<details>
<summary><strong>Railway and Supabase setup</strong></summary>

1. Create a Supabase project and copy its PostgreSQL connection strings, project URL, and publishable key. Use a transaction pooler for application traffic and a session pooler or direct connection for migrations.
1. Create a Supabase project and copy its PostgreSQL connection strings, project URL, and publishable key. Use the **Transaction Pooler** (port `6543`, with `?pgbouncer=true`) for `DATABASE_URL` and the **Session Pooler** (port `5432`) for `DIRECT_URL` so migrations work reliably on IPv4 hosts.
1. Connect the repository to a Railway service. Generate an HTTPS domain and set the commands below. Leave `PORT` to Railway.
1. In Supabase **Authentication → URL Configuration**, set the Site URL to the public HTTPS origin. Allow the consent URL and its authorization query parameters, for example `https://YOUR-DOMAIN/oauth/consent` and `https://YOUR-DOMAIN/oauth/consent*`.
1. Enable the [Supabase OAuth server](https://supabase.com/docs/guides/auth/oauth-server/getting-started), set the authorization path to `/oauth/consent`, and enable dynamic client registration for clients such as Claude. Use an asymmetric JWT signing key published through JWKS.
1. Set the service variables below, deploy, and verify `/health` and `/.well-known/oauth-protected-resource`. The advertised resource should be your own HTTPS URL ending in `/mcp`.

| Railway setting    | Value                     |
| ------------------ | ------------------------- |
| Build command      | `npm ci && npm run build` |
| Pre-deploy command | `npm run prisma:deploy`   |
| Start command      | `npm start`               |
| Health check path  | `/health`                 |

| Variable                   | Hosted configuration                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`             | PostgreSQL connection string for runtime queries. Use a role with only the privileges the application needs.                         |
| `DIRECT_URL`               | Migration connection string. Prisma falls back to `DATABASE_URL` when omitted.                                                       |
| `AUTH_MODE`                | `supabase`                                                                                                                           |
| `HOST`                     | `0.0.0.0`                                                                                                                            |
| `SUPABASE_URL`             | Supabase project origin, such as `https://YOUR-REF.supabase.co`.                                                                     |
| `SUPABASE_PUBLISHABLE_KEY` | Publishable client key for the consent page. Never use a service-role key here.                                                      |
| `SUPABASE_PUBLISHABLE_KEY` | Publishable client key for the consent page (`SUPABASE_ANON_KEY` is also accepted as a fallback). Never use a service-role key here. |
| `PUBLIC_BASE_URL`          | Public HTTPS origin without `/mcp`.                                                                                                  |
| `SUPABASE_JWT_AUDIENCE`    | Defaults to `authenticated`.                                                                                                         |
| `TMDB_READ_ACCESS_TOKEN`   | Optional catalog credential. `TMDB_API_KEY` is also supported.                                                                       |
| `ALLOWED_ORIGINS`          | Optional comma-separated browser origins, including scheme and port where applicable.                                                |
| `RATE_LIMIT_MAX_REQUESTS`  | Defaults to `120`.                                                                                                                   |
| `RATE_LIMIT_WINDOW_MS`     | Defaults to `60000` milliseconds.                                                                                                    |

Keep credentials in your hosting provider's variable store. Keep local `.env` files out of Git. Restrict direct access to the database and review grants and [row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security) before sharing a deployment. BingeTracker applies owner filtering in the application.

</details>

### Troubleshooting

| Symptom                                              | What to check                                                                                                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser shows “Use the /mcp endpoint.”               | The root URL serves an API message. Use `/health` to check availability.                                                                                                                                |
| Claude cannot discover OAuth                         | Check that [discovery metadata](https://bingetracker-mcp-production.up.railway.app/.well-known/oauth-protected-resource) points to the correct MCP resource and Supabase issuer for the hosted service. |
| Consent page says “No active authorization request.” | Start the connection from your MCP client so it supplies an authorization ID.                                                                                                                           |
| Social login fails                                   | Use email sign-in. Google and GitHub require separate provider configuration in Supabase.                                                                                                               |
| Catalog search is unavailable                        | Check the server's TMDB credential and restart or redeploy after changing it.                                                                                                                           |
| Health check reports a disconnected database         | Verify the runtime database URL, network connectivity, and database availability.                                                                                                                       |

## Source guide

| Path                                                                      | Responsibility                                                               |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [src/index.ts](./src/index.ts)                                            | Startup, dependency wiring, and shutdown                                     |
| [src/http.ts](./src/http.ts)                                              | Streamable HTTP, OAuth discovery, consent UI, rate limits, and health checks |
| [src/auth.ts](./src/auth.ts) · [src/config.ts](./src/config.ts)           | Token verification and configuration validation                              |
| [src/server.ts](./src/server.ts)                                          | MCP tools, resources, prompts, and client instructions                       |
| [src/catalog.ts](./src/catalog.ts)                                        | TMDB search and metadata mapping                                             |
| [src/watchlist.ts](./src/watchlist.ts) · [src/models.ts](./src/models.ts) | Watchlist operations, validation, history, and statistics                    |
| [src/db.ts](./src/db.ts) · [prisma/](./prisma/)                           | PostgreSQL connection pool, Prisma schema, and migrations                    |
| [tests/](./tests/)                                                        | Unit, HTTP, and PostgreSQL integration suites                                |

## Credits

<a href="https://www.themoviedb.org/"><img src="https://www.themoviedb.org/assets/2/v4/logos/v2/blue_short-8e7b30f73a4020692ccca9c88bafe5dcb6f8a62a4c6bc55cd9ba82bb2cd95f6c.svg" alt="TMDB" width="100"></a>

This product uses the TMDB API but is not endorsed or certified by TMDB.

## License

[MIT](./LICENSE) © 2026 [Utkarsh Singh](https://github.com/Utkarsh-070)
