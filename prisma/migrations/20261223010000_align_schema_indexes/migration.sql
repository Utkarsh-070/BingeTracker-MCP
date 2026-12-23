DROP INDEX "shows_owner_media_identity_key";

CREATE UNIQUE INDEX "shows_owner_media_identity_dated_key"
  ON "shows"("owner_id", "title_key", "type", "release_year")
  WHERE ("release_year" IS NOT NULL);

CREATE UNIQUE INDEX "shows_owner_media_identity_undated_key"
  ON "shows"("owner_id", "title_key", "type")
  WHERE ("release_year" IS NULL);
