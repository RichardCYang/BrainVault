import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { db, transaction, type DbClient } from "../lib/db.js";
import { assertCurrentAuthSessionBoundary } from "../lib/auth-sessions.js";
import { createId } from "../lib/id.js";
import { auditCollectionShareChange } from "../lib/collection-share-audit.js";
import { ApiError, notFound } from "../lib/http.js";
import {
  assertPageCanAdminister,
  getEffectivePageShareCount,
  getPageAccess,
  type CollectionSharePermission
} from "../lib/page-access.js";
import {
  collaborationShareAccountRateLimit,
  collaborationShareIpRateLimit
} from "../middleware/auth-rate-limit.js";
import { requireRecentAuthentication, requireAuth, requireRequestAuthScope } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { requireUser, routeIdSchema, usernameSchema } from "../utils/schemas.js";
import { toPublicUserFanout } from "../lib/mappers.js";
import { publicProfileSummaryProjection } from "../lib/public-profile-summary.js";
import type { PageRow, UserRow } from "../types/domain.js";
import {
  disconnectPageCollaboratorsForDocumentEpoch,
  disconnectSharedUserGrant
} from "../lib/collaboration-server.js";
import {
  ensureCollaborationState,
  getCollaborationState
} from "../lib/collaboration-lineage.js";
import {
  isUnsupportedCollaborationMaterializationVersion,
  needsCollaborationMaterialization
} from "../lib/collaboration-protocol.js";
import { assertNoActiveCollaborationWriteLeases } from "../lib/collaboration-write-lease.js";
import { quarantineCollaborationHistoryForOwner } from "../lib/collaboration-quarantine.js";
import { lockUserAttachmentGeneration } from "../lib/attachments.js";
import { assertPagesFitSharedDocument } from "../lib/page-resource-limits.js";
import {
  grantDirectPageRecovery,
  grantLegacyYjsPageRecovery,
  grantYjsPageRecovery
} from "../lib/recovery-candidates.js";

export const collectionSharingRouter = Router();
collectionSharingRouter.use(requireAuth);

const collectionIdParamsSchema = z.object({ collectionId: routeIdSchema });
const collectionShareParamsSchema = z.object({
  collectionId: routeIdSchema,
  userId: routeIdSchema
});
const collectionSharePermissionSchema = z.enum(["READ", "WRITE", "ADMIN"]);
const createCollectionShareSchema = z.object({
  username: usernameSchema,
  permission: collectionSharePermissionSchema
}).strict();
const updateCollectionShareSchema = z.object({
  permission: collectionSharePermissionSchema,
  expectedGeneration: routeIdSchema
}).strict();
const removeCollectionShareSchema = z.object({
  expectedGeneration: routeIdSchema
}).strict();

type CollectionShareUserRow = Pick<
  UserRow,
  | "id"
  | "username"
  | "name"
  | "avatar_data"
  | "preferred_language"
  | "default_collection_icon"
  | "theme"
  | "created_at"
  | "updated_at"
> & {
  permission: CollectionSharePermission;
  shared_at: string;
  share_updated_at: string;
  share_generation: string;
};

function toCollectionSharePayload(row: CollectionShareUserRow) {
  return {
    user: toPublicUserFanout(row),
    permission: row.permission,
    sharedAt: row.shared_at,
    updatedAt: row.share_updated_at,
    generation: row.share_generation
  };
}

async function lockCollectionSharingMutationUsers(client: DbClient, userIds: string[]) {
  const uniqueIds = [...new Set(userIds)].sort();
  const rows = await client.query<{ id: string }>(
    `SELECT id FROM users WHERE id IN (${uniqueIds.map(() => "?").join(", ")}) ORDER BY id ASC FOR UPDATE`,
    uniqueIds
  );
  // SQL may match alternate case. Recovery grants and live sockets use exact IDs.
  const lockedIds = new Set(rows.map((row) => row.id));
  if (uniqueIds.some((id) => !lockedIds.has(id))) throw notFound("User");
}

async function getCollectionShareRows(collectionId: string, client: DbClient = db) {
  return client.query<CollectionShareUserRow>(
    `SELECT ${publicProfileSummaryProjection("u")},
            cs.permission, cs.created_at AS shared_at, cs.updated_at AS share_updated_at,
            cs.generation AS share_generation
     FROM collection_shares cs
     INNER JOIN users u ON u.id = cs.user_id
     WHERE cs.collection_id = ?
     ORDER BY cs.created_at ASC, u.username ASC`,
    [collectionId]
  );
}

async function getManageableCollection(
  collectionId: string,
  userId: string,
  client: DbClient,
  lockPage = false,
  leaving = false
) {
  const access = await getPageAccess(collectionId, userId, client, {
    lockPage,
    lockAccess: lockPage
  });
  if (!access.page.is_collection) throw notFound("Collection");
  if (!leaving) assertPageCanAdminister(access, "Administrator permission is required to manage collection sharing");
  return access;
}

const collectionSharePermissionRank: Record<CollectionSharePermission, number> = { READ: 0, WRITE: 1, ADMIN: 2 };

function collectionContainsArchivedContent(collection: PageRow, pages: readonly PageRow[]) {
  return Boolean(collection.is_archived) || pages.some((page) => Boolean(page.is_archived));
}

function assertArchivedCollectionShareCreationAllowed(collection: PageRow, pages: readonly PageRow[]) {
  if (!collectionContainsArchivedContent(collection, pages)) return;
  throw new ApiError(
    400,
    "ARCHIVED_COLLECTION_SHARING_UNSUPPORTED",
    "Restore archived collection content before sharing it"
  );
}

function assertArchivedCollectionPermissionChangeAllowed(
  collection: PageRow,
  pages: readonly PageRow[],
  currentPermission: CollectionSharePermission,
  requestedPermission: CollectionSharePermission
) {
  if (!collectionContainsArchivedContent(collection, pages)) return;
  if (collectionSharePermissionRank[requestedPermission] <= collectionSharePermissionRank[currentPermission]) return;
  throw new ApiError(
    400,
    "ARCHIVED_COLLECTION_SHARING_UNSUPPORTED",
    "Restore archived collection content before increasing shared access"
  );
}

type CollectionManagementAdmission = Readonly<{
  ownerId: string;
  ownerWorkspaceGeneration: number;
  shareGeneration: string | null;
}>;

async function captureCollectionManagementAdmission(
  collectionId: string,
  userId: string,
  leaving = false
): Promise<CollectionManagementAdmission> {
  // Collection ADMIN is delegated authority owned by another workspace. Bind
  // admission to both the grant lineage and the owner's workspace generation:
  // a restore boundary must remain authoritative even if stable IDs reappear.
  const row = await db.queryOne<{
    id: string;
    owner_id: string;
    attachment_generation: number | bigint | string;
    is_collection: boolean;
    collection_permission: CollectionSharePermission | null;
    collection_share_generation: string | null;
    page_share_user_id: string | null;
  }>(
    `SELECT p.id, p.owner_id, u.attachment_generation, p.is_collection,
            cs.permission AS collection_permission,
            cs.generation AS collection_share_generation,
            ps.user_id AS page_share_user_id
     FROM pages p
     INNER JOIN users u ON u.id = p.owner_id
     LEFT JOIN page_collection_memberships pcm ON pcm.page_id = p.id
     LEFT JOIN collection_shares cs
       ON cs.collection_id = pcm.collection_id AND cs.user_id = ?
     LEFT JOIN page_shares ps
       ON ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
     WHERE p.id = ?`,
    [userId, userId, collectionId]
  );
  if (!row || row.id !== collectionId) throw notFound("Page");

  const isOwner = row.owner_id === userId;
  const hasAnyAccess = isOwner || row.collection_permission !== null || row.page_share_user_id !== null;
  if (!hasAnyAccess) throw notFound("Page");
  if (!row.is_collection) throw notFound("Collection");
  if (!isOwner && !leaving && row.collection_permission !== "ADMIN") {
    throw new ApiError(
      403,
      "PAGE_ADMIN_REQUIRED",
      "Administrator permission is required to manage collection sharing"
    );
  }

  const ownerWorkspaceGeneration = Number(row.attachment_generation);
  if (!Number.isSafeInteger(ownerWorkspaceGeneration) || ownerWorkspaceGeneration < 1) {
    throw new Error(`Invalid workspace generation for collection owner: ${row.owner_id}`);
  }
  const shareGeneration = isOwner ? null : row.collection_share_generation;
  if (!isOwner && !shareGeneration) {
    throw new Error(`Missing collection administrator share generation for collection: ${collectionId}`);
  }
  return Object.freeze({ ownerId: row.owner_id, ownerWorkspaceGeneration, shareGeneration });
}

async function assertCollectionOwnerWorkspaceGeneration(
  admission: CollectionManagementAdmission,
  actorId: string,
  client: DbClient
) {
  if (admission.ownerId === actorId) return;
  const currentGeneration = await lockUserAttachmentGeneration(client, admission.ownerId);
  if (currentGeneration === undefined) throw notFound("Collection");
  if (currentGeneration === admission.ownerWorkspaceGeneration) return;
  throw new ApiError(
    409,
    "WORKSPACE_RESTORED",
    "The collection owner's workspace was restored while this request was in progress. Refresh before retrying."
  );
}

function assertCollectionManagementAdmission(
  admission: CollectionManagementAdmission,
  currentAccess: Awaited<ReturnType<typeof getPageAccess>>
) {
  if (
    currentAccess.page.owner_id === admission.ownerId
    && currentAccess.shareGeneration === admission.shareGeneration
  ) return;
  throw new ApiError(
    409,
    "COLLECTION_SHARE_ACCESS_CHANGED",
    "Collection administration access changed while this request was in flight. Refresh before retrying."
  );
}

async function lockCollectionDocumentPages(collectionId: string, client: DbClient) {
  return client.query<PageRow>(
    `SELECT p.*
     FROM pages p
     INNER JOIN page_collection_memberships pcm ON pcm.page_id = p.id
     WHERE pcm.collection_id = ? AND p.is_collection = 0
     ORDER BY p.id ASC
     FOR UPDATE`,
    [collectionId]
  );
}

type DelegatedCollectionGrant = Readonly<{
  userId: string;
  permission: CollectionSharePermission;
  generation: string;
  sharedBy: string;
}>;

type DelegatedDirectGrant = Readonly<{
  pageId: string;
  userId: string;
  generation: string;
}>;

async function lockDelegatedCollectionGrantCascade(
  collectionId: string,
  rootGrantorId: string,
  client: DbClient
): Promise<DelegatedCollectionGrant[]> {
  // A collection ADMIN can delegate collection access to another account, and
  // that ADMIN can delegate again. The shared_by provenance is therefore a
  // grant graph, not merely audit metadata. Lock the complete collection grant
  // set while the collection root is locked and walk only the subtree whose
  // authority descends from the grant being revoked. A grant re-authorized by
  // the owner or another surviving administrator has a different shared_by and
  // intentionally falls outside this cascade.
  const rows = await client.query<{
    user_id: string;
    permission: CollectionSharePermission;
    generation: string;
    shared_by: string;
  }>(
    `SELECT user_id, permission, generation, shared_by
     FROM collection_shares
     WHERE collection_id = ?
     ORDER BY user_id ASC
     FOR UPDATE`,
    [collectionId]
  );

  const byGrantor = new Map<string, typeof rows>();
  for (const row of rows) {
    const children = byGrantor.get(row.shared_by) ?? [];
    children.push(row);
    byGrantor.set(row.shared_by, children);
  }

  const cascade: DelegatedCollectionGrant[] = [];
  const queue = [rootGrantorId];
  const includedUsers = new Set<string>([rootGrantorId]);
  for (let index = 0; index < queue.length; index += 1) {
    const grantorId = queue[index]!;
    for (const child of byGrantor.get(grantorId) ?? []) {
      // Defensive cycle handling also prevents a self-authored grant from
      // re-adding the root account to its own revocation cascade.
      if (includedUsers.has(child.user_id)) continue;
      includedUsers.add(child.user_id);
      cascade.push({
        userId: child.user_id,
        permission: child.permission,
        generation: child.generation,
        sharedBy: child.shared_by
      });
      queue.push(child.user_id);
    }
  }
  return cascade;
}

async function lockDelegatedDirectGrants(
  pages: PageRow[],
  grantorIds: string[],
  client: DbClient
): Promise<DelegatedDirectGrant[]> {
  const uniqueGrantorIds = [...new Set(grantorIds)].sort();
  if (uniqueGrantorIds.length === 0) return [];
  const grantorPlaceholders = uniqueGrantorIds.map(() => "?").join(", ");
  const grants: DelegatedDirectGrant[] = [];
  for (const page of pages) {
    const delegated = await client.query<{ user_id: string; generation: string }>(
      `SELECT user_id, generation
       FROM page_shares
       WHERE page_id = ? AND shared_by IN (${grantorPlaceholders}) AND permission = 'EDIT'
       ORDER BY user_id ASC
       FOR UPDATE`,
      [page.id, ...uniqueGrantorIds]
    );
    for (const grant of delegated) {
      grants.push({ pageId: page.id, userId: grant.user_id, generation: grant.generation });
    }
  }
  return grants;
}

async function deleteDelegatedCollectionGrantCascade(
  collectionId: string,
  grants: DelegatedCollectionGrant[],
  client: DbClient
) {
  for (const grant of grants) {
    const deletion = await client.execute<{ affectedRows: number }>(
      `DELETE FROM collection_shares
       WHERE collection_id = ? AND user_id = ? AND generation = ?`,
      [collectionId, grant.userId, grant.generation]
    );
    if (Number(deletion.affectedRows) !== 1) {
      throw new ApiError(
        409,
        "COLLECTION_SHARE_GENERATION_CHANGED",
        "A delegated collection grant changed while its parent authority was being revoked. Refresh before retrying."
      );
    }
  }
}

async function assertDelegatedReadAllowed(
  client: DbClient, collectionId: string, userId: string, ownerId: string
) {
  const grant = await client.queryOne(
    `SELECT ps.page_id FROM page_shares ps
     JOIN page_collection_memberships pcm ON pcm.page_id = ps.page_id
     WHERE pcm.collection_id = ? AND ps.user_id = ? AND ps.permission = 'EDIT'
       AND ps.shared_by = ? LIMIT 1 FOR UPDATE`,
    [collectionId, userId, ownerId]
  );
  if (grant) {
    throw new ApiError(403, "COLLECTION_OWNER_REQUIRED", "Only the owner can override direct page access");
  }
}

async function deleteDirectEditorsMaskedByCollectionRead(
  collectionId: string,
  removedReaders: string[],
  client: DbClient
) {
  let removed = 0;
  for (const userId of removedReaders) {
    // An existing READ has already superseded EDIT, including old overlaps.
    // Only admitting a new READ requires issuer authorization. Rechecking it
    // on removal would let a stale grant prevent revocation of an entire tree.
    const deletion = await client.execute<{ affectedRows: number }>(
      `DELETE ps FROM page_shares ps
       INNER JOIN page_collection_memberships pcm ON pcm.page_id = ps.page_id
       WHERE pcm.collection_id = ? AND ps.user_id = ? AND ps.permission = 'EDIT'`,
      [collectionId, userId]
    );
    removed += Number(deletion.affectedRows);
  }
  return removed;
}

async function deleteDelegatedDirectGrants(
  pages: PageRow[],
  grantorIds: string[],
  client: DbClient
) {
  const uniqueGrantorIds = [...new Set(grantorIds)].sort();
  for (const page of pages) {
    for (const grantorId of uniqueGrantorIds) {
      await client.execute(
        "DELETE FROM page_shares WHERE page_id = ? AND shared_by = ?",
        [page.id, grantorId]
      );
    }
  }
}

async function resetCollaborationForFirstShare(
  page: PageRow,
  ownerId: string,
  client: DbClient
) {
  const previousState = await getCollaborationState(page.id, client, { lock: true });
  await grantDirectPageRecovery(client, {
    pageId: page.id,
    principalId: ownerId,
    ownerId,
    reason: "SHARE_STARTED"
  });
  await grantLegacyYjsPageRecovery(client, {
    pageId: page.id,
    principalId: ownerId,
    ownerId,
    reason: "SHARE_STARTED"
  });
  if (
    previousState
    && isUnsupportedCollaborationMaterializationVersion(previousState.materialization_version)
  ) {
    throw new ApiError(
      409,
      "COLLABORATION_MATERIALIZATION_VERSION_UNSUPPORTED",
      "This retained collaboration state was written by a newer BrainVault version. Upgrade this server before sharing the collection again."
    );
  }
  if (previousState) {
    const quarantined = await quarantineCollaborationHistoryForOwner(client, {
      pageId: page.id,
      ownerId,
      documentEpoch: previousState.document_epoch,
      reason: "SHARE_STARTED"
    });
    if (!quarantined) {
      throw new ApiError(
        409,
        "COLLABORATION_RECOVERY_REQUIRED",
        "Retained collaboration history could not be moved into recovery. Free recovery capacity or retry before sharing this collection again."
      );
    }
  }
  await client.execute("DELETE FROM page_yjs_updates WHERE page_id = ?", [page.id]);
  await client.execute("DELETE FROM page_collaboration_state WHERE page_id = ?", [page.id]);
  await ensureCollaborationState(page.id, client);
  return previousState?.document_epoch ?? null;
}

async function preserveRevokedGrantRecovery(
  page: PageRow,
  ownerId: string,
  revokedUserId: string,
  client: DbClient
) {
  await grantDirectPageRecovery(client, {
    pageId: page.id,
    principalId: revokedUserId,
    ownerId,
    reason: "SHARE_REMOVED"
  });
  await grantLegacyYjsPageRecovery(client, {
    pageId: page.id,
    principalId: revokedUserId,
    ownerId,
    reason: "SHARE_REMOVED"
  });
  await grantLegacyYjsPageRecovery(client, {
    pageId: page.id,
    principalId: ownerId,
    ownerId,
    reason: "SHARE_REMOVED"
  });

  const state = await getCollaborationState(page.id, client, { lock: true });
  if (state) {
    await grantYjsPageRecovery(client, {
      pageId: page.id,
      principalId: revokedUserId,
      ownerId,
      documentEpoch: state.document_epoch,
      reason: "SHARE_REMOVED"
    });
    await grantYjsPageRecovery(client, {
      pageId: page.id,
      principalId: ownerId,
      ownerId,
      documentEpoch: state.document_epoch,
      reason: "SHARE_REMOVED"
    });
  }
  return state;
}

async function teardownCollaborationIfFinalShare(
  pageId: string,
  ownerId: string,
  preRemovalState: Awaited<ReturnType<typeof getCollaborationState>>,
  client: DbClient
) {
  const remaining = await getEffectivePageShareCount(pageId, client, undefined, { lock: true });
  if (remaining > 0) return remaining;

  // A collection-share transaction can establish a REPEATABLE READ snapshot
  // while authorizing the collection root, then wait for a descendant page
  // lock behind a collaboration write. Read the latest durable update with a
  // locking/current read so teardown cannot miss that newly committed update.
  const latestUpdateRow = await client.queryOne<{ latest_update_id: number | bigint | null }>(
    `SELECT id AS latest_update_id
     FROM page_yjs_updates
     WHERE page_id = ?
     ORDER BY id DESC
     LIMIT 1
     FOR UPDATE`,
    [pageId]
  );
  const state = preRemovalState ?? await getCollaborationState(pageId, client, { lock: true });
  const latestUpdateId = Number(latestUpdateRow?.latest_update_id ?? 0);
  const materializedUpdateId = Number(state?.materialized_update_id ?? 0);
  const materializationVersion = Number(state?.materialization_version ?? 0);
  if (!Number.isSafeInteger(latestUpdateId) || latestUpdateId < 0) {
    throw new ApiError(500, "INVALID_COLLABORATION_STATE", "Collaboration update id exceeded the supported range");
  }
  if (state && isUnsupportedCollaborationMaterializationVersion(materializationVersion)) {
    // Authorization has already been revoked. Preserve the newer lineage in
    // place because this older server cannot prove that replay/quarantine is
    // lossless for invariants introduced by the newer materializer.
    return 0;
  }
  if (needsCollaborationMaterialization({ latestUpdateId, materializedUpdateId, materializationVersion })) {
    const quarantined = state
      ? await quarantineCollaborationHistoryForOwner(client, {
          pageId,
          ownerId,
          documentEpoch: state.document_epoch,
          reason: "SHARE_REMOVED"
        })
      : false;
    // Never roll access revocation back because attacker-influenced content is
    // not currently materializable. Retain inert history if quarantine fails.
    if (!quarantined) return 0;
  }
  await client.execute("DELETE FROM page_yjs_updates WHERE page_id = ?", [pageId]);
  await client.execute("DELETE FROM page_collaboration_state WHERE page_id = ?", [pageId]);
  return 0;
}

collectionSharingRouter.get(
  "/collections/:collectionId/shares",
  validate({ params: collectionIdParamsSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const collectionId = String(req.params.collectionId);
      const rows = await transaction(async (client) => {
        await getManageableCollection(collectionId, user.id, client);
        return getCollectionShareRows(collectionId, client);
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ shares: rows.map(toCollectionSharePayload), count: rows.length });
    } catch (error) {
      next(error);
    }
  }
);

collectionSharingRouter.post(
  "/collections/:collectionId/shares",
  requireRecentAuthentication,
  collaborationShareAccountRateLimit,
  collaborationShareIpRateLimit,
  validate({ params: collectionIdParamsSchema, body: createCollectionShareSchema }),
  async (req, res, next) => {
    try {
      const actor = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const collectionId = String(req.params.collectionId);
      const username = String(req.body.username);
      const permission = String(req.body.permission) as CollectionSharePermission;
      const managementAdmission = await captureCollectionManagementAdmission(collectionId, actor.id);
      // Resolve the target before taking transaction locks so every user row
      // touched by authorization or the share foreign keys can be locked in one order.
      const targetHint = await db.queryOne<{ id: string }>(
        "SELECT id FROM users WHERE username = ? AND id <> ? AND COALESCE(registration_approved, 1) = 1",
        [username, managementAdmission.ownerId]
      );
      const result = await transaction(async (client) => {
        await lockCollectionSharingMutationUsers(client, [
          actor.id,
          managementAdmission.ownerId,
          ...(targetHint ? [targetHint.id] : [])
        ]);
        await assertCurrentAuthSessionBoundary(actor.id, authScope, client);
        await assertCollectionOwnerWorkspaceGeneration(managementAdmission, actor.id, client);
        const collectionAccess = await getManageableCollection(collectionId, actor.id, client, true);
        assertCollectionManagementAdmission(managementAdmission, collectionAccess);
        const ownerId = collectionAccess.page.owner_id;
        const pages = await lockCollectionDocumentPages(collectionId, client);
        assertArchivedCollectionShareCreationAllowed(collectionAccess.page, pages);
        const target = await client.queryOne<UserRow>(
          `SELECT u.* FROM users u
           WHERE u.id = ? AND u.username = ? AND u.id <> ?
             AND COALESCE(u.registration_approved, 1) = 1
             AND NOT EXISTS (
               SELECT 1 FROM collection_shares cs
               WHERE cs.collection_id = ? AND cs.user_id = u.id
             )`,
          [targetHint?.id ?? "", username, ownerId, collectionId]
        );
        if (!target) {
          throw new ApiError(400, "SHARE_TARGET_UNAVAILABLE", "The requested account cannot be added");
        }

        if (actor.id !== ownerId && permission === "READ") {
          await assertDelegatedReadAllowed(client, collectionId, target.id, ownerId);
        }
        const firstSharePages: PageRow[] = [];
        const downgradedTargetPages: PageRow[] = [];
        const overriddenDirectTargetGrants: Array<{ pageId: string; shareGeneration: string }> = [];
        for (const page of pages) {
          const shareCount = await getEffectivePageShareCount(page.id, client, collectionId, { lock: true });
          if (shareCount === 0) firstSharePages.push(page);

          // READ permanently replaces EDIT after recovery is secured. For
          // WRITE/ADMIN keep the independent grant but rotate its generation
          // so delayed disconnects cannot evict a later direct session.
          const directTargetGrant = await client.queryOne<{ generation: string }>(
            `SELECT generation FROM page_shares
             WHERE page_id = ? AND user_id = ? AND permission = 'EDIT'
             FOR UPDATE`,
            [page.id, target.id]
          );
          if (directTargetGrant) {
            overriddenDirectTargetGrants.push({
              pageId: page.id,
              shareGeneration: directTargetGrant.generation
            });
            if (permission === "READ") {
              downgradedTargetPages.push(page);
              continue;
            }
            const replacementGeneration = createId("share");
            const rotation = await client.execute<{ affectedRows: number }>(
              `UPDATE page_shares
               SET generation = ?
               WHERE page_id = ? AND user_id = ? AND permission = 'EDIT' AND generation = ?`,
              [replacementGeneration, page.id, target.id, directTargetGrant.generation]
            );
            if (Number(rotation.affectedRows) !== 1) {
              throw new ApiError(
                409,
                "PAGE_SHARE_GENERATION_CHANGED",
                "A direct page grant changed while collection sharing was being applied."
              );
            }
          }
        }
        const fencedPageIds = [...new Set([
          ...firstSharePages.map((page) => page.id),
          ...downgradedTargetPages.map((page) => page.id)
        ])];
        await assertPagesFitSharedDocument(client, firstSharePages.map((page) => page.id));
        await assertNoActiveCollaborationWriteLeases(client, fencedPageIds);
        for (const page of downgradedTargetPages) {
          // READ replaces the direct EDIT authority, so preserve any local write
          // that can no longer be replayed into the live shared document.
          await preserveRevokedGrantRecovery(page, ownerId, target.id, client);
        }
        if (downgradedTargetPages.length) {
          await deleteDirectEditorsMaskedByCollectionRead(collectionId, [target.id], client);
        }
        const replacedDocumentLineages: Array<{ pageId: string; documentEpoch: string }> = [];
        for (const page of firstSharePages) {
          const previousDocumentEpoch = await resetCollaborationForFirstShare(page, ownerId, client);
          if (previousDocumentEpoch) {
            replacedDocumentLineages.push({ pageId: page.id, documentEpoch: previousDocumentEpoch });
          }
        }

        const generation = createId("cshare");
        await client.execute(
          `INSERT INTO collection_shares (collection_id, user_id, permission, shared_by, generation)
           VALUES (?, ?, ?, ?, ?)`,
          [collectionId, target.id, permission, actor.id, generation]
        );
        const created = (await getCollectionShareRows(collectionId, client))
          .find((row) => row.id === target.id);
        if (!created) throw new ApiError(500, "COLLECTION_SHARE_FAILED", "The collection share was not created");
        const rows = await getCollectionShareRows(collectionId, client);
        return {
          created,
          count: rows.length,
          targetId: target.id,
          overriddenDirectTargetGrants,
          replacedDocumentLineages
        };
      });

      auditCollectionShareChange({
        action: "create", actorId: actor.id, ownerId: managementAdmission.ownerId,
        collectionId, targetId: result.targetId,
        previousPermission: null, permission: result.created.permission,
        previousGeneration: null, generation: result.created.share_generation,
        revokedCollectionGrants: 0,
        revokedDirectGrants: result.created.permission === "READ" ? result.overriddenDirectTargetGrants.length : 0
      });
      for (const lineage of result.replacedDocumentLineages) {
        disconnectPageCollaboratorsForDocumentEpoch(
          lineage.pageId,
          lineage.documentEpoch,
          "Collaboration state was initialized"
        );
      }
      for (const grant of result.overriddenDirectTargetGrants) {
        disconnectSharedUserGrant(
          grant.pageId,
          result.targetId,
          grant.shareGeneration,
          "Collection sharing replaced the page grant"
        );
      }
      res.status(201).json({ share: toCollectionSharePayload(result.created), count: result.count });
    } catch (error) {
      next(error);
    }
  }
);

function requireRecentAuthForCollectionShareRemoval(req: Request, res: Response, next: NextFunction) {
  if (req.user?.id && String(req.params.userId ?? "") === req.user.id) {
    next();
    return;
  }
  requireRecentAuthentication(req, res, next);
}

collectionSharingRouter.patch(
  "/collections/:collectionId/shares/:userId",
  collaborationShareIpRateLimit,
  collaborationShareAccountRateLimit,
  requireRecentAuthentication,
  validate({ params: collectionShareParamsSchema, body: updateCollectionShareSchema }),
  async (req, res, next) => {
    try {
      const actor = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const collectionId = String(req.params.collectionId);
      const sharedUserId = String(req.params.userId);
      const permission = String(req.body.permission) as CollectionSharePermission;
      const expectedGeneration = String(req.body.expectedGeneration);
      const managementAdmission = await captureCollectionManagementAdmission(collectionId, actor.id);
      const result = await transaction(async (client) => {
        await lockCollectionSharingMutationUsers(client, [actor.id, managementAdmission.ownerId, sharedUserId]);
        await assertCurrentAuthSessionBoundary(actor.id, authScope, client);
        await assertCollectionOwnerWorkspaceGeneration(managementAdmission, actor.id, client);
        const collectionAccess = await getManageableCollection(collectionId, actor.id, client, true);
        assertCollectionManagementAdmission(managementAdmission, collectionAccess);
        const ownerId = collectionAccess.page.owner_id;
        const pages = await lockCollectionDocumentPages(collectionId, client);
        const existing = await client.queryOne<{
          generation: string;
          permission: CollectionSharePermission;
          shared_by: string;
        }>(
          `SELECT generation, permission, shared_by FROM collection_shares
           WHERE collection_id = ? AND user_id = ? FOR UPDATE`,
          [collectionId, sharedUserId]
        );
        if (!existing) throw notFound("Collection share");
        if (existing.generation !== expectedGeneration) {
          throw new ApiError(
            409,
            "COLLECTION_SHARE_GENERATION_CHANGED",
            "The collection grant changed in another session. Refresh before updating it."
          );
        }
        assertArchivedCollectionPermissionChangeAllowed(collectionAccess.page, pages, existing.permission, permission);
        if (sharedUserId === actor.id && actor.id !== ownerId) {
          throw new ApiError(
            403,
            "COLLECTION_SHARE_SELF_MANAGEMENT_FORBIDDEN",
            "Delegated collection administrators cannot change their own collection grant"
          );
        }

        if (actor.id !== ownerId && existing.shared_by !== actor.id) {
          throw new ApiError(403, "COLLECTION_GRANT_ISSUER_REQUIRED", "Only the owner or issuing administrator can change this grant");
        }

        if (actor.id !== ownerId && permission === "READ" && existing.permission !== "READ") {
          await assertDelegatedReadAllowed(client, collectionId, sharedUserId, ownerId);
        }

        // Collection grants can themselves be delegated by an ADMIN. Once that
        // ADMIN loses administration authority, every grant whose provenance is
        // rooted in that authority must be revoked as well. Otherwise a delegated
        // ADMIN remains capable of administering the collection after its parent
        // grant has been downgraded. Clean legacy direct grants from every
        // principal in the same revoked delegation subtree at the same time.
        const cascadedCollectionGrants = permission !== "ADMIN"
          ? await lockDelegatedCollectionGrantCascade(collectionId, sharedUserId, client)
          : [];
        const revokedGrantorIds = permission !== "ADMIN"
          ? [sharedUserId, ...cascadedCollectionGrants.map((grant) => grant.userId)]
          : [];
        const cascadedDirectGrants = permission !== "ADMIN"
          ? await lockDelegatedDirectGrants(pages, revokedGrantorIds, client)
          : [];

        const writeAuthorityRevoked = existing.permission !== "READ" && permission === "READ";
        const delegatedCollectionWriteRevoked = cascadedCollectionGrants.some(
          (grant) => grant.permission !== "READ"
        );
        const fencedPageIds = new Set<string>();
        if (writeAuthorityRevoked || delegatedCollectionWriteRevoked) {
          for (const page of pages) fencedPageIds.add(page.id);
        }
        for (const grant of cascadedDirectGrants) fencedPageIds.add(grant.pageId);
        if (fencedPageIds.size > 0) {
          await assertNoActiveCollaborationWriteLeases(client, [...fencedPageIds]);
        }

        // Preserve browser-local edits for every principal whose write
        // authority is being revoked before rotating/deleting the grants.
        for (const page of pages) {
          const principals = new Set<string>();
          if (writeAuthorityRevoked) principals.add(sharedUserId);
          for (const grant of cascadedCollectionGrants) {
            if (grant.permission !== "READ") principals.add(grant.userId);
          }
          for (const grant of cascadedDirectGrants) {
            if (grant.pageId === page.id) principals.add(grant.userId);
          }
          for (const principalId of principals) {
            await preserveRevokedGrantRecovery(page, ownerId, principalId, client);
          }
        }

        const generation = createId("cshare");
        // shared_by is authorization provenance, not mutable audit metadata. A
        // delegated administrator may change a member's permission but cannot
        // rewrite the lineage that the owner's revocation cascade follows. The
        // owner may deliberately re-anchor an existing grant by updating it.
        const sharedBy = actor.id === ownerId ? ownerId : existing.shared_by;
        const update = await client.execute<{ affectedRows: number }>(
          `UPDATE collection_shares
           SET permission = ?, generation = ?, shared_by = ?, updated_at = CURRENT_TIMESTAMP(3)
           WHERE collection_id = ? AND user_id = ? AND generation = ?`,
          [permission, generation, sharedBy, collectionId, sharedUserId, expectedGeneration]
        );
        if (Number(update.affectedRows) !== 1) {
          throw new ApiError(409, "COLLECTION_SHARE_GENERATION_CHANGED", "The collection grant changed in another session.");
        }

        await deleteDelegatedCollectionGrantCascade(collectionId, cascadedCollectionGrants, client);
        if (cascadedDirectGrants.length > 0) {
          await deleteDelegatedDirectGrants(pages, revokedGrantorIds, client);
        }
        const readers = cascadedCollectionGrants.filter((grant) => grant.permission === "READ").map((grant) => grant.userId);
        if (permission === "READ" || existing.permission === "READ") readers.push(sharedUserId);
        const removedMaskedDirectGrantCount = await deleteDirectEditorsMaskedByCollectionRead(collectionId, readers, client);

        const updated = (await getCollectionShareRows(collectionId, client))
          .find((row) => row.id === sharedUserId);
        if (!updated) throw notFound("Collection share");
        return {
          updated,
          oldPermission: existing.permission,
          oldGeneration: existing.generation,
          pages,
          cascadedCollectionGrants,
          cascadedDirectGrants,
          removedMaskedDirectGrantCount
        };
      });

      auditCollectionShareChange({
        action: "update", actorId: actor.id, ownerId: managementAdmission.ownerId,
        collectionId, targetId: sharedUserId,
        previousPermission: result.oldPermission, permission: result.updated.permission,
        previousGeneration: result.oldGeneration, generation: result.updated.share_generation,
        revokedCollectionGrants: result.cascadedCollectionGrants.length,
        revokedDirectGrants: result.cascadedDirectGrants.length + result.removedMaskedDirectGrantCount
      });
      for (const page of result.pages) {
        disconnectSharedUserGrant(
          page.id,
          sharedUserId,
          result.oldGeneration,
          "Collection permission changed"
        );
      }
      for (const grant of result.cascadedCollectionGrants) {
        for (const page of result.pages) {
          disconnectSharedUserGrant(
            page.id,
            grant.userId,
            grant.generation,
            "Collection access delegated by a downgraded administrator was revoked"
          );
        }
      }
      for (const grant of result.cascadedDirectGrants) {
        disconnectSharedUserGrant(
          grant.pageId,
          grant.userId,
          grant.generation,
          "Direct access granted by a downgraded collection administrator was revoked"
        );
      }
      res.json({ share: toCollectionSharePayload(result.updated) });
    } catch (error) {
      next(error);
    }
  }
);

collectionSharingRouter.delete(
  "/collections/:collectionId/shares/:userId",
  collaborationShareIpRateLimit,
  collaborationShareAccountRateLimit,
  requireRecentAuthForCollectionShareRemoval,
  validate({ params: collectionShareParamsSchema, body: removeCollectionShareSchema }),
  async (req, res, next) => {
    try {
      const actor = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const collectionId = String(req.params.collectionId);
      const sharedUserId = String(req.params.userId);
      const expectedGeneration = String(req.body.expectedGeneration);
      const leaving = actor.id === sharedUserId;
      const managementAdmission = await captureCollectionManagementAdmission(collectionId, actor.id, leaving);
      const result = await transaction(async (client) => {
        await lockCollectionSharingMutationUsers(client, [actor.id, managementAdmission.ownerId, sharedUserId]);
        await assertCurrentAuthSessionBoundary(actor.id, authScope, client);
        await assertCollectionOwnerWorkspaceGeneration(managementAdmission, actor.id, client);
        const collectionAccess = await getManageableCollection(collectionId, actor.id, client, true, leaving);
        assertCollectionManagementAdmission(managementAdmission, collectionAccess);
        const ownerId = collectionAccess.page.owner_id;
        const pages = await lockCollectionDocumentPages(collectionId, client);
        await assertNoActiveCollaborationWriteLeases(client, pages.map((page) => page.id));
        const existing = await client.queryOne<{
          generation: string;
          permission: CollectionSharePermission;
          shared_by: string;
        }>(
          `SELECT generation, permission, shared_by FROM collection_shares
           WHERE collection_id = ? AND user_id = ? FOR UPDATE`,
          [collectionId, sharedUserId]
        );
        if (!existing) throw notFound("Collection share");
        if (existing.generation !== expectedGeneration) {
          throw new ApiError(
            409,
            "COLLECTION_SHARE_GENERATION_CHANGED",
            "The collection grant changed in another session. Refresh before removing it."
          );
        }

        if (actor.id !== ownerId && actor.id !== sharedUserId && actor.id !== existing.shared_by) {
          throw new ApiError(403, "COLLECTION_GRANT_ISSUER_REQUIRED", "Only the owner or issuing administrator can remove this grant");
        }

        const cascadedCollectionGrants = await lockDelegatedCollectionGrantCascade(
          collectionId,
          sharedUserId,
          client
        );
        const revokedGrantorIds = [
          sharedUserId,
          ...cascadedCollectionGrants.map((grant) => grant.userId)
        ];
        const cascadedDirectGrants = await lockDelegatedDirectGrants(pages, revokedGrantorIds, client);
        const preRemovalStates = new Map<string, Awaited<ReturnType<typeof getCollaborationState>>>();
        for (const page of pages) {
          // Preserve recovery only for principals whose write authority is being
          // revoked by this lifecycle operation; READ viewers never held edit grants.
          const principals = new Set([
            ...(existing.permission !== "READ" ? [sharedUserId] : []),
            ...cascadedCollectionGrants.filter((grant) => grant.permission !== "READ").map((grant) => grant.userId),
            ...cascadedDirectGrants
              .filter((grant) => grant.pageId === page.id)
              .map((grant) => grant.userId)
          ]);
          let state: Awaited<ReturnType<typeof getCollaborationState>> = null;
          for (const principalId of principals) {
            const preservedState = await preserveRevokedGrantRecovery(page, ownerId, principalId, client);
            state ??= preservedState;
          }
          preRemovalStates.set(page.id, state);
        }
        const deletion = await client.execute<{ affectedRows: number }>(
          `DELETE FROM collection_shares
           WHERE collection_id = ? AND user_id = ? AND generation = ?`,
          [collectionId, sharedUserId, expectedGeneration]
        );
        if (Number(deletion.affectedRows) !== 1) {
          throw new ApiError(409, "COLLECTION_SHARE_GENERATION_CHANGED", "The collection grant changed in another session.");
        }

        const removedReaders = cascadedCollectionGrants
          .filter((grant) => grant.permission === "READ").map((grant) => grant.userId);
        if (existing.permission === "READ") removedReaders.push(sharedUserId);
        await deleteDelegatedCollectionGrantCascade(collectionId, cascadedCollectionGrants, client);

        // Direct grants carry their creator in page_shares.shared_by. Remove any
        // grants planted anywhere in the revoked delegation subtree while
        // preserving grants re-authorized by the owner or a surviving ADMIN.
        if (cascadedDirectGrants.length > 0) {
          await deleteDelegatedDirectGrants(pages, revokedGrantorIds, client);
        }
        const removedMaskedDirectGrantCount = await deleteDirectEditorsMaskedByCollectionRead(
          collectionId, removedReaders, client
        );

        const removedDocumentLineages: Array<{ pageId: string; documentEpoch: string }> = [];
        for (const page of pages) {
          const preRemovalState = preRemovalStates.get(page.id) ?? null;
          const remaining = await teardownCollaborationIfFinalShare(page.id, ownerId, preRemovalState, client);
          if (remaining === 0 && preRemovalState?.document_epoch) {
            removedDocumentLineages.push({
              pageId: page.id,
              documentEpoch: preRemovalState.document_epoch
            });
          }
        }
        const rows = await getCollectionShareRows(collectionId, client);
        return {
          count: rows.length,
          oldPermission: existing.permission,
          oldGeneration: existing.generation,
          pages,
          cascadedCollectionGrants,
          cascadedDirectGrants,
          removedMaskedDirectGrantCount,
          removedDocumentLineages
        };
      });

      auditCollectionShareChange({
        action: "remove", actorId: actor.id, ownerId: managementAdmission.ownerId,
        collectionId, targetId: sharedUserId,
        previousPermission: result.oldPermission, permission: null,
        previousGeneration: result.oldGeneration, generation: null,
        revokedCollectionGrants: result.cascadedCollectionGrants.length,
        revokedDirectGrants: result.cascadedDirectGrants.length + result.removedMaskedDirectGrantCount
      });
      for (const page of result.pages) {
        // Match the revoked collection generation so stale sockets are closed
        // even if another independent direct grant remains effective.
        disconnectSharedUserGrant(page.id, sharedUserId, result.oldGeneration, "Collection access was removed");
      }
      for (const grant of result.cascadedCollectionGrants) {
        for (const page of result.pages) {
          disconnectSharedUserGrant(
            page.id,
            grant.userId,
            grant.generation,
            "Collection access delegated by a removed administrator was revoked"
          );
        }
      }
      for (const grant of result.cascadedDirectGrants) {
        disconnectSharedUserGrant(
          grant.pageId,
          grant.userId,
          grant.generation,
          "Direct access granted by a removed collection administrator was revoked"
        );
      }
      for (const lineage of result.removedDocumentLineages) {
        disconnectPageCollaboratorsForDocumentEpoch(
          lineage.pageId,
          lineage.documentEpoch,
          "Collection sharing ended"
        );
      }
      res.json({ removed: true, count: result.count });
    } catch (error) {
      next(error);
    }
  }
);
