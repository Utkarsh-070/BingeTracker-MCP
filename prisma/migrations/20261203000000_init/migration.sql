-- CreateEnum
CREATE TYPE "ShowStatus" AS ENUM ('Plan to Watch', 'Watching', 'On Hold', 'Completed', 'Dropped');

-- CreateTable
CREATE TABLE "shows" (
    "id" SERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "title_key" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "genre" TEXT NOT NULL DEFAULT 'other',
    "status" "ShowStatus" NOT NULL DEFAULT 'Plan to Watch',
    "season" INTEGER NOT NULL DEFAULT 1,
    "episode" INTEGER NOT NULL DEFAULT 0,
    "rating" DOUBLE PRECISION,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_updated" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shows_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shows_title_nonblank" CHECK (length(btrim("title")) > 0),
    CONSTRAINT "shows_season_nonnegative" CHECK ("season" >= 0),
    CONSTRAINT "shows_episode_nonnegative" CHECK ("episode" >= 0),
    CONSTRAINT "shows_rating_range" CHECK ("rating" IS NULL OR ("rating" >= 0 AND "rating" <= 10))
);

-- CreateIndex
CREATE UNIQUE INDEX "shows_title_key_key" ON "shows"("title_key");

-- CreateIndex
CREATE INDEX "shows_status_idx" ON "shows"("status");

-- CreateIndex
CREATE INDEX "shows_type_idx" ON "shows"("type");

-- CreateIndex
CREATE INDEX "shows_genre_idx" ON "shows"("genre");

-- CreateIndex
CREATE INDEX "shows_last_updated_id_idx" ON "shows"("last_updated" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "shows_rating_idx" ON "shows"("rating" DESC);
