DROP INDEX "shows_owner_id_title_key_key";

ALTER TABLE "shows"
  ADD COLUMN "release_year" INTEGER,
  ADD COLUMN "provider" TEXT,
  ADD COLUMN "provider_id" TEXT,
  ADD CONSTRAINT "shows_release_year_range" CHECK ("release_year" IS NULL OR ("release_year" >= 1888 AND "release_year" <= 2100)),
  ADD CONSTRAINT "shows_provider_pair" CHECK (("provider" IS NULL) = ("provider_id" IS NULL)),
  ADD CONSTRAINT "shows_provider_nonblank" CHECK ("provider" IS NULL OR length(btrim("provider")) > 0),
  ADD CONSTRAINT "shows_provider_id_nonblank" CHECK ("provider_id" IS NULL OR length(btrim("provider_id")) > 0);

CREATE INDEX "shows_owner_id_title_key_idx" ON "shows"("owner_id", "title_key");
CREATE UNIQUE INDEX "shows_owner_media_identity_key"
  ON "shows"("owner_id", "title_key", "type", "release_year") NULLS NOT DISTINCT;
CREATE UNIQUE INDEX "shows_owner_provider_key"
  ON "shows"("owner_id", "provider", "provider_id")
  WHERE "provider" IS NOT NULL AND "provider_id" IS NOT NULL;
