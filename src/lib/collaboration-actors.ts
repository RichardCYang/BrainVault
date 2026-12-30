import type { DbClient } from "./db.js";
import { ApiError } from "./http.js";

export type CollaborationUpdateActors = {
  id: number | bigint;
  user_id: string;
  actor_ids: string | string[] | null;
};

// Advancing the checkpoint consumes the set atomically. A compacted row
// replaces its sender with the complete set, which can be intentionally empty.
export function pendingCollaborationActorIds(
  rows: readonly CollaborationUpdateActors[], materializedUpdateId: number, newEditorId?: string
) {
  const ids = new Set<string>();
  for (const row of rows) {
    if (Number(row.id) <= materializedUpdateId) continue;
    const stored = row.actor_ids ?? [row.user_id];
    const actors: unknown = typeof stored === "string" ? JSON.parse(stored) : stored;
    if (!Array.isArray(actors) || actors.some((id) => typeof id !== "string" || !id || id.length > 64)) {
      throw new ApiError(500, "INVALID_COLLABORATION_STATE", "Invalid collaboration editor history");
    }
    for (const id of actors) ids.add(id);
  }
  if (newEditorId) ids.add(newEditorId);
  return [...ids];
}

// Both server compaction paths hold the page and lineage locks.
export async function loadPendingCollaborationActorIds(
  client: DbClient, pageId: string, materializedUpdateId: number, newEditorId?: string
) {
  const rows = await client.query<CollaborationUpdateActors>(
    `SELECT id, user_id, actor_ids FROM page_yjs_updates
     WHERE page_id = ? AND id > ? ORDER BY id ASC FOR UPDATE`,
    [pageId, materializedUpdateId]
  );
  return pendingCollaborationActorIds(rows, materializedUpdateId, newEditorId);
}
