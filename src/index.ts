import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createHttpServer, host } from "./http.js";
import { createMcpServer } from "./server.js";
import { Watchlist } from "./watchlist.js";

const port = Number(process.env.PORT ?? 8000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer from 1 to 65535.");
}

const categories = JSON.parse(readFileSync(new URL("../../categories.json", import.meta.url), "utf8"));
const taxonomy = z.record(z.string(), z.array(z.string())).parse(categories);
const path = process.env.BINGETRACKER_DB_PATH?.trim() ||
  fileURLToPath(new URL("../../binge.db", import.meta.url));

const watchlist = new Watchlist(path);
const http = createHttpServer(() => createMcpServer(watchlist, taxonomy));
http.listen(port, host, () => console.log(`BingeTracker listening at http://${host}:${port}/mcp`));

function shutdown(): void {
  http.close(() => watchlist.close());
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
