import type { DbClient } from "./db.js";
import { ApiError } from "./http.js";

// Call in the same transaction as creating rows or restoring a backup.
// The unique key serializes competing workspaces, even for an ID
// whose live row is absent. Keep batch and lock order deterministic.
export async function reserveBackupResourceIds(
  client: DbClient, ownerId: string, kind: "page" | "block" | "comment", ids: readonly string[]
) {
  const ordered = [...new Set(ids)].sort();
  let newBlockIds = 0;
  for (let offset = 0; offset < ordered.length; offset += 500) {
    const batch = ordered.slice(offset, offset + 500);
    if (kind === "block") {
      // Locking reads see earlier reservations even if this transaction has
      // an older snapshot. Duplicate-key affectedRows depends on FOUND_ROWS.
      const existing = await client.query<{ resource_id: string }>(
        `SELECT resource_id FROM backup_resource_owners
         WHERE kind = 'block' AND resource_id IN (${batch.map(() => "?").join(", ")}) FOR UPDATE`, batch
      );
      newBlockIds += batch.length - existing.length;
    }
    await client.execute(
      `INSERT INTO backup_resource_owners (kind, resource_id, owner_id)
       VALUES ${batch.map(() => "(?, ?, ?)").join(", ")}
       ON DUPLICATE KEY UPDATE resource_id = resource_id`,
      batch.flatMap((id) => [kind, id, ownerId])
    );
    const conflict = await client.queryOne(
      `SELECT resource_id FROM backup_resource_owners
       WHERE kind = ? AND resource_id IN (${batch.map(() => "?").join(", ")}) AND owner_id <> ?
       LIMIT 1 FOR UPDATE`, [kind, ...batch, ownerId]
    );
    if (conflict) throw new ApiError(409, "BACKUP_ID_CONFLICT", "A resource identifier belongs to another workspace");
  }
  if (newBlockIds > 0) {
    const { env } = await import("../config/env.js");
    await client.execute(
      `INSERT INTO workspace_block_reservation_usage (owner_id, reserved_count) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE reserved_count = reserved_count + VALUES(reserved_count)`,
      [ownerId, newBlockIds]
    );
    const over = await client.queryOne(
      "SELECT owner_id FROM workspace_block_reservation_usage WHERE owner_id = ? AND reserved_count > ? FOR UPDATE",
      [ownerId, env.WORKSPACE_MAX_RESERVED_BLOCK_IDS]
    );
    if (over) throw new ApiError(413, "WORKSPACE_STORAGE_LIMIT", "The workspace block ID reservation limit was reached");
  }
}
