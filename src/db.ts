import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "./generated/prisma/client.js";

export type DatabaseHandle = {
  prisma: PrismaClient;
  pool: pg.Pool;
  close: () => Promise<void>;
};

export function extractSchemaFromUrl(databaseUrl: string): string | undefined {
  try {
    const parsed = new URL(databaseUrl);
    const schema = parsed.searchParams.get("schema")?.trim();
    return schema || undefined;
  } catch {
    return undefined;
  }
}

export const DEFAULT_POOL_MAX = 10;
export const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

export function createPrismaClient(
  databaseUrl: string,
  options?: {
    schema?: string;
    max?: number;
    connectionTimeoutMillis?: number;
    idleTimeoutMillis?: number;
  },
): DatabaseHandle {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: options?.max ?? DEFAULT_POOL_MAX,
    connectionTimeoutMillis: options?.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: options?.idleTimeoutMillis ?? DEFAULT_IDLE_TIMEOUT_MS,
  });
  pool.on("error", (error) => {
    console.error("PostgreSQL pool error:", error);
  });

  const schema = options?.schema ?? extractSchemaFromUrl(databaseUrl);
  const adapter = new PrismaPg(pool, schema ? { schema } : undefined);
  const prisma = new PrismaClient({ adapter });

  return {
    prisma,
    pool,
    async close(): Promise<void> {
      await prisma.$disconnect();
      await pool.end();
    },
  };
}
