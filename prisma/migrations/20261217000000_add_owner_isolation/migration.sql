-- Drop single-tenant indexes
DROP INDEX "shows_title_key_key";
DROP INDEX "shows_status_idx";
DROP INDEX "shows_type_idx";
DROP INDEX "shows_genre_idx";
DROP INDEX "shows_last_updated_id_idx";
DROP INDEX "shows_rating_idx";

-- Add application-level owner isolation and tighter progress bounds
ALTER TABLE "shows"
  ADD COLUMN "owner_id" TEXT NOT NULL DEFAULT 'local',
  ADD CONSTRAINT "shows_owner_id_nonblank" CHECK (length(btrim("owner_id")) > 0),
  ADD CONSTRAINT "shows_season_max" CHECK ("season" <= 10000),
  ADD CONSTRAINT "shows_episode_max" CHECK ("episode" <= 100000);

-- Create per-owner uniqueness and composite query indexes
CREATE UNIQUE INDEX "shows_owner_id_title_key_key" ON "shows"("owner_id", "title_key");
CREATE INDEX "shows_owner_id_status_idx" ON "shows"("owner_id", "status");
CREATE INDEX "shows_owner_id_type_idx" ON "shows"("owner_id", "type");
CREATE INDEX "shows_owner_id_genre_idx" ON "shows"("owner_id", "genre");
CREATE INDEX "shows_owner_id_last_updated_id_idx" ON "shows"("owner_id", "last_updated" DESC, "id" DESC);
CREATE INDEX "shows_owner_id_rating_idx" ON "shows"("owner_id", "rating" DESC);
