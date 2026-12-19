CREATE TYPE "WatchEventType" AS ENUM ('first_watch', 'rewatch', 'correction', 'undo');

CREATE TABLE "watch_events" (
    "id" SERIAL NOT NULL,
    "owner_id" TEXT NOT NULL,
    "show_id" INTEGER NOT NULL,
    "event_type" "WatchEventType" NOT NULL,
    "season" INTEGER NOT NULL,
    "episode" INTEGER NOT NULL,
    "status" "ShowStatus" NOT NULL,
    "previous_season" INTEGER NOT NULL,
    "previous_episode" INTEGER NOT NULL,
    "previous_status" "ShowStatus" NOT NULL,
    "idempotency_key" TEXT,
    "reverted_event_id" INTEGER,
    "note" TEXT,
    "logged_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "watch_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "watch_events_show_id_fkey" FOREIGN KEY ("show_id") REFERENCES "shows"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "watch_events_reverted_event_id_fkey" FOREIGN KEY ("reverted_event_id") REFERENCES "watch_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "watch_events_owner_id_nonblank" CHECK (length(btrim("owner_id")) > 0),
    CONSTRAINT "watch_events_season_range" CHECK ("season" >= 0 AND "season" <= 10000),
    CONSTRAINT "watch_events_episode_range" CHECK ("episode" >= 0 AND "episode" <= 100000),
    CONSTRAINT "watch_events_previous_season_range" CHECK ("previous_season" >= 0 AND "previous_season" <= 10000),
    CONSTRAINT "watch_events_previous_episode_range" CHECK ("previous_episode" >= 0 AND "previous_episode" <= 100000),
    CONSTRAINT "watch_events_idempotency_nonblank" CHECK ("idempotency_key" IS NULL OR length(btrim("idempotency_key")) > 0)
);

CREATE INDEX "watch_events_owner_show_logged_idx" ON "watch_events"("owner_id", "show_id", "logged_at" DESC, "id" DESC);
CREATE INDEX "watch_events_owner_logged_idx" ON "watch_events"("owner_id", "logged_at" DESC, "id" DESC);
CREATE UNIQUE INDEX "watch_events_owner_show_idempotency_key"
  ON "watch_events"("owner_id", "show_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;
CREATE UNIQUE INDEX "watch_events_owner_reverted_event_key"
  ON "watch_events"("owner_id", "reverted_event_id")
  WHERE "reverted_event_id" IS NOT NULL;
