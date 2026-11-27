# BingeTracker MCP

Manage a personal watchlist from an MCP client. Add titles, track the last episode you watched, rate movies and series, and search your list. BingeTracker runs on Node.js and stores your list in SQLite.

## Run locally

Use Node.js 22.16 or newer. From the project directory:

```sh
npm ci
npm run build
npm start
```

Connect your MCP client to `http://127.0.0.1:8000/mcp` using Streamable HTTP. For clients that accept an `mcpServers` configuration:

```json
{
  "mcpServers": {
    "BingeTracker": {
      "url": "http://127.0.0.1:8000/mcp"
    }
  }
}
```

Try “Add Attack on Titan as anime”, “I finished episode 7 of Attack on Titan”, or “Which shows are on hold?”

## Watchlist tools

| Tool | What it does |
| --- | --- |
| `get_genres` | Finds genres for a media type such as `anime`, `tv_series`, or `movies`. |
| `add_show` | Adds a title with its media type, optional genre, and optional status. |
| `update_progress` | Sets the last watched season and episode. Pass a status to change it as well. |
| `set_status` | Changes the status to Plan to Watch, Watching, On Hold, Completed, or Dropped. |
| `rate_show` | Rates an entry from 0 to 10. Unrated entries have no score. |
| `my_list` | Searches by partial title and filters by status, genre, or media type. Results include entry IDs. |

The `binge://categories` resource lists all media types and genres. For updates, provide either the title or its entry ID. Use an ID when existing records have similar names.

## Database

The server opens or creates `binge.db` in the project directory. It reuses the database from the Python version, including existing IDs, scores, and progress. New entries start unrated. Existing zero ratings are kept as stored.

Set `BINGETRACKER_DB_PATH` to use a SQLite file in another writable directory. If the Python server used a database in a temporary directory or on a hosting service, copy that file to a durable location and point the variable at it. Stop the old server before copying its database. Set `PORT` to change the local port.

This server binds to localhost and has one watchlist per database. The previous FastMCP Cloud URL refers to a separate deployment. Use the local URL above for this version.

## Project layout

| File | Role |
| --- | --- |
| `src/index.ts` | Loads settings and starts the server. |
| `src/http.ts` | Serves the local MCP endpoint. |
| `src/server.ts` | Registers tools and the category resource. |
| `src/models.ts` | Defines watchlist types and title normalization. |
| `src/watchlist.ts` | Opens SQLite and handles queries and updates. |
| `categories.json` | Lists supported genres by media type. |
| `tests/mcp.test.ts` | Exercises the HTTP endpoint with an MCP client and temporary databases. |

Run the type check, build, and integration suite with `npm test`.

## License

[MIT](LICENSE)
