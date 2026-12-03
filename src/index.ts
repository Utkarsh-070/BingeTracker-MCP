import "dotenv/config";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { createHttpServer, host } from "./http.js";
import { createMcpServer } from "./server.js";
import { PrismaWatchlist } from "./watchlist.js";

const config = loadConfig();
const categories = JSON.parse(readFileSync(new URL("../../categories.json", import.meta.url), "utf8"));
const taxonomy = z.record(z.string(), z.array(z.string())).parse(categories);

const watchlist = PrismaWatchlist.connect(config.databaseUrl);
const http = createHttpServer(() => createMcpServer(watchlist, taxonomy), {
  checkHealth: () => watchlist.ping(),
});

http.listen(config.port, host, () => {
  console.log(`BingeTracker listening at http://${host}:${config.port}/mcp`);
});

let shuttingDown = false;

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  http.close(() => {
    void watchlist.close().finally(() => process.exit(0));
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
