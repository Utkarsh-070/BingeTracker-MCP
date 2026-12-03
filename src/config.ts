import { z } from "zod";

export const configSchema = z.object({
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
});

export type AppConfig = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawPort = env.PORT?.trim();
  const parsed = configSchema.safeParse({
    port: rawPort === "" || rawPort === undefined ? undefined : rawPort,
    databaseUrl: env.DATABASE_URL,
  });
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => issue.message).join(" ");
    throw new Error(`Invalid configuration: ${details}`);
  }
  return parsed.data;
}
