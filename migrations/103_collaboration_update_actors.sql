-- NULL uses the original user_id (ordinary edits and legacy rows).
-- Snapshots hold the distinct editors since the SQL checkpoint. An empty
-- array marks a state-equivalent client snapshot or initial SQL bootstrap.
ALTER TABLE page_yjs_updates ADD COLUMN IF NOT EXISTS actor_ids JSON NULL;
