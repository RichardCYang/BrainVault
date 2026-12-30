import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { DbClient } from "./db.js";
import type { BlockRow } from "../types/domain.js";
import { reserveBackupResourceIds } from "./backup-resource-owners.js";
import { CollaborationDocumentError } from "./collaboration-document.js";
import type { CollaborationMaterialization } from "./collaboration-materialization.js";

export function collaborationBlockPrefix(ownerId: string, pageId: string) {
  const namespace = createHash("sha256").update(JSON.stringify([ownerId, pageId])).digest("hex").slice(0, 24);
  return `blk_${namespace}_`;
}

export async function reserveCollaborationBlocks(
  dbClient: DbClient,
  ownerId: string,
  pageId: string,
  addedBlockIds: readonly string[],
  addedAttachments: CollaborationMaterialization["blocks"],
  actorId: string,
  repairIds: readonly string[] = []
) {
  // Allow older IDs to be reintroduced only on their original page, before
  // consulting or reserving anything in the global ownership map.
  const prefix = collaborationBlockPrefix(ownerId, pageId);
  const generated = new Set(repairIds);
  const legacy = addedBlockIds.filter((id) =>
    !generated.has(id) && !(id.startsWith(prefix) && /^[a-f0-9]{32}$/.test(id.slice(prefix.length)))
  );
  for (let offset = 0; offset < legacy.length; offset += 500) {
    const ids = legacy.slice(offset, offset + 500);
    const rows = await dbClient.query<{ id: string }>(
      `SELECT id FROM blocks WHERE page_id = ? AND id IN (${ids.map(() => "?").join(", ")}) FOR UPDATE`,
      [pageId, ...ids]
    );
    const current = new Set(rows.map((row) => row.id));
    if (ids.some((id) => !current.has(id))) {
      throw new CollaborationDocumentError("BLOCK_ID_CONFLICT", "Invalid block identifier");
    }
  }
  await reserveBackupResourceIds(dbClient, ownerId, "block", addedBlockIds, actorId);
  const uploads = new Map(addedAttachments.map((block) => [block.id, block]));
  const ordered = [...addedBlockIds].sort();
  for (let offset = 0; offset < ordered.length; offset += 500) {
    const ids = ordered.slice(offset, offset + 500);
    const placeholders = ids.map(() => "?").join(", ");
    // The ownership lock above serializes additions even across two
    // rooms whose updates have not reached their SQL snapshots.
    await dbClient.execute(
      `INSERT INTO pending_collaboration_blocks (block_id, page_id)
       VALUES ${ids.map(() => "(?, ?)").join(", ")}
       ON DUPLICATE KEY UPDATE block_id = block_id`,
      ids.flatMap((id) => [id, pageId])
    );
    const conflict = await dbClient.queryOne(
      `SELECT block_id FROM pending_collaboration_blocks
       WHERE block_id IN (${placeholders}) AND page_id <> ? LIMIT 1 FOR UPDATE`,
      [...ids, pageId]
    );
    if (conflict) throw new CollaborationDocumentError("BLOCK_ID_CONFLICT", "Invalid block identifier");
    const rows = await dbClient.query<Pick<BlockRow, "id" | "page_id" | "type">>(
      `SELECT id, page_id, type FROM blocks WHERE id IN (${placeholders}) FOR UPDATE`, ids
    );
    const exactIds = new Set(ids);
    for (const row of rows) {
      if (row.page_id !== pageId || !exactIds.has(row.id)
        || (row.type === "ATTACHMENT") !== uploads.has(row.id)) {
        throw new CollaborationDocumentError("BLOCK_ID_CONFLICT", "Invalid block identifier");
      }
    }
  }
  // An upload may appear in Yjs after the initial bootstrap. Compare
  // its immutable fields against the locked upload, including re-adds.
  if (uploads.size) {
    const rows = await dbClient.query<BlockRow>(
      `SELECT id, markdown, checked, metadata FROM blocks
       WHERE page_id = ? AND type = 'ATTACHMENT'
         AND id IN (${addedAttachments.map(() => "?").join(", ")}) FOR UPDATE`,
      [pageId, ...uploads.keys()]
    );
    if (rows.length !== uploads.size || rows.some((row) => {
      const block = uploads.get(row.id);
      const metadata = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
      return !block || row.markdown !== block.markdown || Boolean(row.checked) !== block.checked
        || !isDeepStrictEqual(metadata, block.metadata);
    })) {
      throw new CollaborationDocumentError("ATTACHMENT_READ_ONLY", "Attachment content is read-only");
    }
  }
}
