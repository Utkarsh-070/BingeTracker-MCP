ALTER TABLE "watch_events" DROP CONSTRAINT "watch_events_reverted_event_id_fkey";

ALTER TABLE "watch_events"
  ADD CONSTRAINT "watch_events_reverted_event_id_fkey"
  FOREIGN KEY ("reverted_event_id") REFERENCES "watch_events"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
