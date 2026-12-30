import { Router, raw } from "express";
import { z } from "zod";
import { db, transaction, type DbClient } from "../lib/db.js";
import { admitPageProjection, assertPagesFitSharedDocument, assertSharedBlockCount, assertStoredPageResourceBudget, addPageBlockUsage, emptyPageResourceUsage } from "../lib/page-resource-limits.js";
import { assertCurrentAuthSessionBoundary } from "../lib/auth-sessions.js";
import { requireRecentAuthentication, requireAuth, requireRequestAuthScope } from "../middleware/auth.js";
import { reserveMediaDownload, workspaceQueryRateLimit } from "../middleware/workspace-read-limits.js";
import {
  collaborationSessionPageRateLimit,
  collaborationShareAccountRateLimit,
  collaborationShareIpRateLimit
} from "../middleware/auth-rate-limit.js";
import { getValidatedQuery, validate } from "../middleware/validate.js";
import {
  admitRecoveryUpload,
  beginRecoveryUploadProcessing,
  recoveryCandidateUploadRateLimit,
  validateRecoveryUploadHeaders
} from "../middleware/recovery-upload.js";
import { idParamSchema, requireUser, routeIdSchema, safeVersionSchema, usernameSchema } from "../utils/schemas.js";
import { ApiError, notFound } from "../lib/http.js";
import { deletedCommentRetentionDays as pageCommentDeletionRetentionDays } from "../lib/retention.js";
import { checkPageStorageGrowth } from "../lib/workspace-storage.js";
import { reserveBackupResourceIds } from "../lib/backup-resource-owners.js";
import { collaborationBlockPrefix } from "../lib/collaboration-block-reservations.js";
import { createId } from "../lib/id.js";
import { createMutationRequestHash } from "../lib/mutation.js";
import {
  assertCollaborationDocumentEpoch,
  ensureCollaborationState,
  getCollaborationState
} from "../lib/collaboration-lineage.js";
import {
  assertPageCanAdminister,
  assertPageCanEdit,
  assertPageNotArchived,
  type CollectionSharePermission,
  type PageAccess,
  getEffectivePageShareCount,
  getPageAccess,
  toAccessPayload,
  toCollaborationPayload
} from "../lib/page-access.js";
import {
  collaborationTicketTtlSeconds,
  createCollaborationSessionBinding,
  signCollaborationToken
} from "../lib/collaboration-token.js";
import {
  collaborationTicketProtocolPrefix,
  collaborationWebSocketProtocol,
  disconnectPageCollaboratorsForDocumentEpoch,
  disconnectSharedUserGrant
} from "../lib/collaboration-server.js";
import { toBlocksWithinPageBudget, toPublicUserFanout } from "../lib/mappers.js";
import { publicProfileSummaryProjection } from "../lib/public-profile-summary.js";
import { renderBlockHtml } from "../lib/markdown.js";
import { changedAccordionImages } from "../lib/accordion-image-references.js";
import { assertMaterializedAccordionImages } from "../lib/custom-icons.js";
import { prepareBlockContent } from "../lib/collaboration-block-content.js";
import {
  assertStructuredBlockMetadataIntegrity,
  StructuredMetadataIntegrityError
} from "../lib/structured-metadata-integrity.js";
import { lockUserAttachmentGeneration, removeDeletedAttachmentFiles } from "../lib/attachments.js";
import { attachmentTombstoneBytes, CollaborationDocumentError } from "../lib/collaboration-document.js";
import type { CollaborationMaterialization } from "../lib/collaboration-materialization.js";
import {
  diffPageVersionBlocks,
  diffPageVersionPage,
  loadPageVersionActors,
  recordPageVersion
} from "../lib/page-version-history.js";
import { pendingCollaborationActorIds, type CollaborationUpdateActors } from "../lib/collaboration-actors.js";
import {
  currentCollaborationMaterializationVersion,
  isUnsupportedCollaborationMaterializationVersion,
  needsCollaborationMaterialization
} from "../lib/collaboration-protocol.js";
import { assessCollaborationHistoryReplay } from "../lib/collaboration-update-policy.js";
import {
  CollaborationHistoryTimeoutError,
  CollaborationValidationCapacityError,
  CollaborationValidationPool,
  CollaborationValidationResourceLimitError
} from "../lib/collaboration-update-worker-pool.js";
import { readAuthSessionCookie } from "../lib/session-cookie.js";
import type { BlockRow, PageRow, UserRow } from "../types/domain.js";
import { assertNoActiveCollaborationWriteLeases } from "../lib/collaboration-write-lease.js";
import { quarantineCollaborationHistoryForOwner } from "../lib/collaboration-quarantine.js";
import {
  assertRecoveryUploadGrant,
  deleteRecoveryCandidate,
  directRecoveryLineageKey,
  getRecoveryCandidate,
  readRecoveryDownloadInfo,
  grantDirectPageRecovery,
  grantLegacyYjsPageRecovery,
  grantYjsPageRecovery,
  legacyYjsRecoveryLineageKey,
  listRecoveryCandidates,
  maxRecoveryCandidateBytes,
  storeRecoveryCandidate,
  yjsRecoveryLineageKey,
  type RecoveryCandidateKind
} from "../lib/recovery-candidates.js";

export const collaborationRouter = Router();
collaborationRouter.use(requireAuth);

// HTTP snapshot materialization uses a dedicated bounded worker so replaying a
// large persisted Yjs history never monopolizes Node's shared event loop.
const collaborationMaterializationPool = new CollaborationValidationPool(1);

async function lockCollaborationMutationUsers(client: DbClient, userIds: string[]) {
  const uniqueIds = [...new Set(userIds)].sort();
  const rows = await client.query<{ id: string }>(
    `SELECT id FROM users WHERE id IN (${uniqueIds.map(() => "?").join(", ")}) ORDER BY id ASC FOR UPDATE`,
    uniqueIds
  );
  if (rows.length !== uniqueIds.length) throw notFound("User");
}

type PageCommentMutationAdmission = Readonly<{
  ownerId: string;
  ownerWorkspaceGeneration: number;
  shareGeneration: string | null;
}>;

async function capturePageCommentMutationAdmission(
  pageId: string,
  userId: string
): Promise<PageCommentMutationAdmission> {
  // A collaborator's own workspace generation does not change when the page
  // owner restores their workspace. Capture both the owner generation and the
  // effective grant so a request cannot adopt a replacement page generation.
  const row = await db.queryOne<{
    id: string;
    owner_id: string;
    attachment_generation: number | bigint | string;
    access_share_generation: string | null;
  }>(
    `SELECT p.id, p.owner_id,
            u.attachment_generation,
            CASE
              WHEN p.owner_id = ? THEN NULL
              WHEN cs.user_id IS NOT NULL THEN cs.generation
              ELSE ps.generation
            END AS access_share_generation
     FROM pages p
     INNER JOIN users u ON u.id = p.owner_id
     LEFT JOIN page_collection_memberships pcm ON pcm.page_id = p.id
     LEFT JOIN collection_shares cs
       ON cs.collection_id = pcm.collection_id AND cs.user_id = ?
     LEFT JOIN page_shares ps
       ON ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
     WHERE p.id = ?
       AND (
         p.owner_id = ?
         OR cs.user_id IS NOT NULL
         OR (cs.user_id IS NULL AND ps.user_id IS NOT NULL)
       )`,
    [userId, userId, userId, pageId, userId]
  );
  if (!row || row.id !== pageId) throw notFound("Page");

  const ownerWorkspaceGeneration = Number(row.attachment_generation);
  if (!Number.isSafeInteger(ownerWorkspaceGeneration) || ownerWorkspaceGeneration < 1) {
    throw new Error(`Invalid workspace generation for page owner: ${row.owner_id}`);
  }
  const shareGeneration = row.owner_id === userId ? null : row.access_share_generation;
  if (row.owner_id !== userId && !shareGeneration) {
    throw new Error(`Missing collaborator share generation for page comment target: ${pageId}`);
  }
  return Object.freeze({ ownerId: row.owner_id, ownerWorkspaceGeneration, shareGeneration });
}

async function assertPageCommentOwnerWorkspaceGeneration(
  admission: PageCommentMutationAdmission,
  actorId: string,
  client: DbClient
) {
  if (admission.ownerId === actorId) return;
  const currentGeneration = await lockUserAttachmentGeneration(client, admission.ownerId);
  if (currentGeneration === undefined) throw notFound("Page");
  if (currentGeneration === admission.ownerWorkspaceGeneration) return;
  throw new ApiError(
    409,
    "WORKSPACE_RESTORED",
    "The page owner's workspace was restored while this comment request was in progress. Refresh before retrying."
  );
}

function assertPageCommentMutationAdmission(
  admission: PageCommentMutationAdmission,
  currentAccess: Awaited<ReturnType<typeof getPageAccess>>
) {
  if (
    currentAccess.page.owner_id === admission.ownerId
    && currentAccess.shareGeneration === admission.shareGeneration
  ) {
    return;
  }
  throw new ApiError(
    409,
    "PAGE_COMMENT_ACCESS_CHANGED",
    "Page access changed while this comment was being created. Refresh before retrying."
  );
}

type PageShareAdministrationAdmission = Readonly<{
  ownerId: string;
  ownerWorkspaceGeneration: number;
  collectionId: string | null;
  shareGeneration: string | null;
}>;

async function capturePageShareAdministrationAdmission(
  pageId: string,
  userId: string,
  leaving = false
): Promise<PageShareAdministrationAdmission> {
  // Direct grants are owner-controlled capabilities. Preserve the admission
  // snapshot and transaction-bound revalidation across workspace restores.
  const row = await db.queryOne<{
    id: string;
    owner_id: string;
    attachment_generation: number | bigint | string;
    collection_id: string | null;
    collection_permission: "READ" | "WRITE" | "ADMIN" | null;
    collection_share_generation: string | null;
    direct_share_user_id: string | null;
  }>(
    `SELECT p.id, p.owner_id,
            u.attachment_generation,
            pcm.collection_id,
            cs.permission AS collection_permission,
            cs.generation AS collection_share_generation,
            ps.user_id AS direct_share_user_id
     FROM pages p
     INNER JOIN users u ON u.id = p.owner_id
     LEFT JOIN page_collection_memberships pcm ON pcm.page_id = p.id
     LEFT JOIN collection_shares cs
       ON cs.collection_id = pcm.collection_id AND cs.user_id = ?
     LEFT JOIN page_shares ps
       ON ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
     WHERE p.id = ?`,
    [userId, userId, pageId]
  );
  if (!row || row.id !== pageId) throw notFound("Page");

  if (row.owner_id !== userId && !(leaving && row.direct_share_user_id === userId)) {
    if (!row.collection_permission && !row.direct_share_user_id) throw notFound("Page");
    throw new ApiError(403, "PAGE_OWNER_REQUIRED", "Direct page shares can only be changed by the workspace owner");
  }

  const ownerWorkspaceGeneration = Number(row.attachment_generation);
  if (!Number.isSafeInteger(ownerWorkspaceGeneration) || ownerWorkspaceGeneration < 1) {
    throw new Error(`Invalid workspace generation for page owner: ${row.owner_id}`);
  }

  return Object.freeze({
    ownerId: row.owner_id,
    ownerWorkspaceGeneration,
    collectionId: row.collection_id,
    shareGeneration: row.owner_id === userId ? null : row.collection_share_generation
  });
}

async function assertPageShareAdministrationOwnerWorkspaceGeneration(
  admission: PageShareAdministrationAdmission,
  actorId: string,
  client: DbClient
) {
  if (admission.ownerId === actorId) return;
  const currentGeneration = await lockUserAttachmentGeneration(client, admission.ownerId);
  if (currentGeneration === undefined) throw notFound("Page");
  if (currentGeneration === admission.ownerWorkspaceGeneration) return;
  throw new ApiError(
    409,
    "WORKSPACE_RESTORED",
    "The page owner's workspace was restored while page sharing was being changed. Refresh before retrying."
  );
}

function assertPageShareAdministrationMutationAdmission(
  admission: PageShareAdministrationAdmission,
  actorId: string,
  currentAccess: Awaited<ReturnType<typeof getPageAccess>>
) {
  const stillAuthorized = currentAccess.page.owner_id === admission.ownerId
    && (
      admission.ownerId === actorId
        ? currentAccess.role === "OWNER" && currentAccess.scope === "OWNER"
        : currentAccess.role === "ADMIN"
          && currentAccess.scope === "COLLECTION"
          && currentAccess.collectionId === admission.collectionId
          && currentAccess.shareGeneration === admission.shareGeneration
    );
  if (stillAuthorized) return;

  throw new ApiError(
    409,
    "PAGE_SHARE_ACCESS_CHANGED",
    "Page administration access changed while sharing was being changed. Refresh before retrying."
  );
}

const shareUserSchema = z.object({
  username: usernameSchema
});

const removeShareSchema = z.object({
  expectedGeneration: routeIdSchema
});

const shareParamsSchema = z.object({
  pageId: routeIdSchema,
  userId: routeIdSchema
});

const pageCommentTextSchema = z.string().trim().min(1).max(2_000);
const pageCommentMutationIdSchema = z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/);

const pageCommentBodySchema = z.object({
  body: pageCommentTextSchema,
  // Optional for compatibility with pre-idempotency clients. Current clients
  // always send it so an ambiguous committed POST can be replayed safely.
  mutationId: pageCommentMutationIdSchema.optional()
}).strict();

const pageCommentEditSchema = z.object({
  body: pageCommentTextSchema,
  expectedVersion: safeVersionSchema
}).strict();

const pageCommentDeleteSchema = z.object({
  expectedVersion: safeVersionSchema
}).strict();

const pageCommentParamsSchema = z.object({
  pageId: routeIdSchema,
  commentId: routeIdSchema
});

const maxPageCommentsPerPage = 500;
const pageCommentsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(100),
  cursor: z.string().min(1).max(256).optional()
});
const pageCommentCursorSchema = z.object({
  createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/),
  id: routeIdSchema
}).strict();

function decodePageCommentCursor(value: string) {
  try {
    return pageCommentCursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    throw new ApiError(400, "INVALID_COMMENT_CURSOR", "The comment cursor is invalid");
  }
}

// Pre-fix tabs may still send title/blocks/deletedAttachmentIds. Zod strips
// those unknown fields, but the server never trusts or materializes them.
const materializeSchema = z.object({
  documentEpoch: z.string().min(1).max(64),
  updateId: z.number().int().min(1)
});

const collaborationSessionSchema = z.object({
  documentEpochProtocol: z.literal(2)
}).strict();

const recoveryCandidateUploadQuerySchema = z.object({
  kind: z.enum(["DIRECT_DRAFT", "YJS_UPDATE", "YJS_LEGACY_UPDATE"]),
  documentEpoch: z.string().min(1).max(64).optional(),
  sourceId: z.string().min(1).max(128),
  generation: z.string().min(1).max(128)
}).superRefine((value, context) => {
  if (value.kind === "YJS_UPDATE" && !value.documentEpoch) {
    context.addIssue({ code: "custom", path: ["documentEpoch"], message: "documentEpoch is required" });
  }
  if (value.kind !== "YJS_UPDATE" && value.documentEpoch) {
    context.addIssue({ code: "custom", path: ["documentEpoch"], message: "documentEpoch is valid only for epoch-bound Yjs recovery" });
  }
});

const recoveryCandidateParamsSchema = z.object({
  candidateId: routeIdSchema
});

type ShareTargetRow = Pick<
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
>;

type ShareUserRow = ShareTargetRow & {
  permission: "EDIT";
  shared_at: string;
  share_generation: string;
};

type PageCommentRow = ShareTargetRow & {
  comment_id: string;
  page_id: string;
  user_id: string;
  body: string;
  edit_version: number;
  comment_created_at: string;
  comment_updated_at: string;
};

type PageCommentCreateMutationReceipt = {
  page_id: string;
  request_hash: string;
  comment_id: string | null;
  actor_workspace_generation: number | string | bigint;
  workspace_owner_id: string;
  owner_workspace_generation: number | string | bigint;
  share_generation: string | null;
};

type CollaborationUpdateRow = {
  id: number | bigint;
  update_data: Buffer;
  update_hash: string;
};

type CollaborationHistoryStatsRow = {
  history_entries: number | string | bigint | null;
  history_bytes: number | string | bigint | null;
};

function toSafeHistoryMetric(value: unknown, label: string) {
  const metric = Number(value ?? 0);
  if (!Number.isSafeInteger(metric) || metric < 0) {
    throw new ApiError(
      500,
      "INVALID_COLLABORATION_STATE",
      `Stored collaboration ${label} is invalid`
    );
  }
  return metric;
}

function assertShareablePage(page: PageRow, { allowArchived = false } = {}) {
  if (page.is_collection) {
    throw new ApiError(400, "COLLECTION_SHARING_UNSUPPORTED", "Collections cannot be shared for live editing");
  }
  if (page.is_archived && !allowArchived) {
    throw new ApiError(400, "ARCHIVED_PAGE_SHARING_UNSUPPORTED", "Restore the page before sharing it");
  }
}

function assertDirectPageShareOwner(access: Pick<PageAccess, "role" | "scope">, message: string) {
  if (access.role !== "OWNER" || access.scope !== "OWNER") {
    throw new ApiError(403, "PAGE_OWNER_REQUIRED", message);
  }
}

async function countDirectShares(pageId: string, client: DbClient) {
  const row = await client.queryOne<{ total: number }>(
    "SELECT COUNT(*) AS total FROM page_shares WHERE page_id = ? AND permission = 'EDIT'", [pageId]
  );
  return Number(row?.total ?? 0);
}

const sharesPerPage = 50;
async function getShareRows(pageId: string, ownerId: string, client: DbClient, cursor: string) {
  return client.query<ShareUserRow>(
    `SELECT ${publicProfileSummaryProjection("u")},
            ps.permission, ps.created_at AS shared_at, ps.generation AS share_generation
     FROM page_shares ps
     INNER JOIN pages p ON p.id = ps.page_id AND p.owner_id = ?
     INNER JOIN users u ON u.id = ps.user_id
     WHERE ps.page_id = ? AND ps.permission = 'EDIT'
       AND ps.user_id > ?
     ORDER BY ps.user_id ASC LIMIT ?`,
    [ownerId, pageId, cursor, sharesPerPage + 1]
  );
}

function toSharePayload(row: ShareUserRow) {
  return {
    user: toPublicUserFanout(row),
    permission: row.permission,
    sharedAt: row.shared_at,
    generation: row.share_generation
  };
}

async function getPageCommentRow(
  pageId: string,
  commentId: string,
  client: DbClient = db
): Promise<PageCommentRow | null> {
  return (await client.queryOne<PageCommentRow>(
    `SELECT pc.id AS comment_id, pc.page_id, pc.user_id, pc.body, pc.edit_version,
            pc.created_at AS comment_created_at, pc.updated_at AS comment_updated_at,
            ${publicProfileSummaryProjection("u")}
     FROM page_comments pc
     INNER JOIN users u ON u.id = pc.user_id
     WHERE pc.page_id = ? AND pc.id = ?`,
    [pageId, commentId]
  )) ?? null;
}

function toPageCommentPayload(
  row: PageCommentRow,
  viewer: { id: string; isOwner: boolean }
) {
  const isAuthor = row.user_id === viewer.id;
  return {
    id: row.comment_id,
    pageId: row.page_id,
    body: row.body,
    version: Number(row.edit_version),
    author: toPublicUserFanout(row),
    createdAt: row.comment_created_at,
    updatedAt: row.comment_updated_at,
    canEdit: isAuthor,
    canDelete: isAuthor || viewer.isOwner
  };
}

function isDuplicateEntryError(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ER_DUP_ENTRY";
}

function parseCommentReceiptGeneration(value: number | string | bigint, label: string) {
  const generation = Number(value);
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new ApiError(
      500,
      "PAGE_COMMENT_CREATE_RECEIPT_INCOMPLETE",
      `The stored comment creation receipt has an invalid ${label} generation.`
    );
  }
  return generation;
}

function assertLosslessStructuredMetadata(type: BlockRow["type"], metadata: unknown) {
  try {
    const validated = assertStructuredBlockMetadataIntegrity(type, metadata);
    return validated === undefined ? metadata : validated;
  } catch (error) {
    if (error instanceof StructuredMetadataIntegrityError) {
      throw new ApiError(
        409,
        "COLLABORATION_METADATA_WOULD_TRUNCATE",
        "The collaboration snapshot contains structured data that cannot be materialized losslessly.",
        { path: error.path, reason: error.message }
      );
    }
    throw error;
  }
}

function assertExistingMetadataSafeToMaterialize(existing: BlockRow) {
  try {
    assertStructuredBlockMetadataIntegrity(existing.type, existing.metadata);
  } catch (error) {
    if (error instanceof StructuredMetadataIntegrityError) {
      throw new ApiError(
        409,
        "BLOCK_METADATA_RECOVERY_REQUIRED",
        "Stored block metadata failed integrity validation. The original data was preserved and must be recovered or repaired explicitly.",
        {
          blockId: existing.id,
          path: error.path,
          reason: error.message
        }
      );
    }
    throw error;
  }
}

function canonicalJsonForComparison(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;

  let decoded: unknown = value;
  if (typeof decoded === "string") {
    try {
      decoded = JSON.parse(decoded) as unknown;
    } catch {
      return undefined;
    }
  }

  const normalize = (candidate: unknown): unknown => {
    if (Array.isArray(candidate)) return candidate.map(normalize);
    if (candidate && typeof candidate === "object") {
      return Object.fromEntries(
        Object.entries(candidate as Record<string, unknown>)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([key, entry]) => [key, normalize(entry)])
      );
    }
    return candidate;
  };

  try {
    return JSON.stringify(normalize(decoded));
  } catch {
    return undefined;
  }
}


collaborationRouter.get(
  "/pages/:pageId/comments",
  validate({ params: idParamSchema, query: pageCommentsQuerySchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const pageId = String(req.params.pageId);
      const query = getValidatedQuery<z.infer<typeof pageCommentsQuerySchema>>(req);
      const cursor = query.cursor ? decodePageCommentCursor(query.cursor) : null;
      const result = await transaction(async (client) => {
        const access = await getPageAccess(pageId, user.id, client);
        const rows = await client.query<PageCommentRow & { cursor_created_at: string }>(
          `SELECT pc.id AS comment_id, pc.page_id, pc.user_id, pc.body, pc.edit_version,
                  pc.created_at AS comment_created_at, pc.updated_at AS comment_updated_at,
                  DATE_FORMAT(pc.created_at, '%Y-%m-%d %H:%i:%s.%f') AS cursor_created_at,
                  ${publicProfileSummaryProjection("u")}
           FROM page_comments pc
           INNER JOIN users u ON u.id = pc.user_id
           WHERE pc.page_id = ?${cursor ? " AND (pc.created_at > ? OR (pc.created_at = ? AND pc.id > ?))" : ""}
           ORDER BY pc.created_at ASC, pc.id ASC
           LIMIT ?`,
          cursor ? [pageId, cursor.createdAt, cursor.createdAt, cursor.id, query.limit + 1] : [pageId, query.limit + 1]
        );
        const viewer = { id: user.id, isOwner: access.role === "OWNER" || access.role === "ADMIN" };
        const visible = rows.slice(0, query.limit);
        const last = visible.at(-1);
        const countRow = await client.queryOne<{ count: number }>(
          "SELECT COUNT(*) AS count FROM page_comments WHERE page_id = ?", [pageId]
        );
        return {
          comments: visible.map((row) => toPageCommentPayload(row, viewer)),
          count: Number(countRow?.count ?? 0),
          nextCursor: rows.length > query.limit && last
            ? Buffer.from(JSON.stringify({ createdAt: last.cursor_created_at, id: last.comment_id }), "utf8").toString("base64url")
            : null
        };
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.json(result);
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.post(
  "/pages/:pageId/comments",
  validate({ params: idParamSchema, body: pageCommentBodySchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const body = String(req.body.body).trim();
      const mutationId = typeof req.body.mutationId === "string" ? req.body.mutationId : null;
      const requestHash = mutationId
        ? createMutationRequestHash({ kind: "PAGE_COMMENT_CREATE", pageId, body })
        : null;
      const admission = await capturePageCommentMutationAdmission(pageId, user.id);
      const comment = await transaction(async (client) => {
        // Comment mutations can span the actor and page-owner workspaces. Lock
        // both user rows in the repository-wide deterministic order before any
        // per-user boundary check so reciprocal collaborator writes cannot form
        // an actor->owner / owner->actor deadlock.
        await lockCollaborationMutationUsers(client, [user.id, admission.ownerId]);
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);
        await assertPageCommentOwnerWorkspaceGeneration(admission, user.id, client);
        const access = await getPageAccess(pageId, user.id, client, { lockPage: true, lockAccess: true });
        assertPageCommentMutationAdmission(admission, access);
        assertPageCanEdit(access, "This shared collection is read-only for your account");
        assertPageNotArchived(access.page, "Restore the page before adding a comment");

        if (mutationId && requestHash) {
          let reserved = true;
          try {
            // Reserve the receipt before inserting user data. Concurrent copies
            // of the same request then serialize on one durable mutation id; a
            // loser can only replay the committed comment, never create another.
            await client.execute(
              `INSERT INTO page_comment_create_mutations
                 (actor_id, mutation_id, page_id, request_hash, comment_id,
                  actor_workspace_generation, workspace_owner_id, owner_workspace_generation, share_generation)
               VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
              [
                user.id,
                mutationId,
                pageId,
                requestHash,
                authScope.workspaceGeneration,
                admission.ownerId,
                admission.ownerWorkspaceGeneration,
                admission.shareGeneration
              ]
            );
          } catch (error) {
            if (!isDuplicateEntryError(error)) throw error;
            reserved = false;
          }

          if (!reserved) {
            const receipt = await client.queryOne<PageCommentCreateMutationReceipt>(
              `SELECT page_id, request_hash, comment_id, actor_workspace_generation,
                      workspace_owner_id, owner_workspace_generation, share_generation
               FROM page_comment_create_mutations
               WHERE actor_id = ? AND mutation_id = ?
               FOR UPDATE`,
              [user.id, mutationId]
            );
            if (!receipt) {
              throw new ApiError(
                500,
                "PAGE_COMMENT_CREATE_RECEIPT_INCOMPLETE",
                "The comment creation receipt is incomplete. The comment was not created again."
              );
            }
            if (receipt.page_id !== pageId || receipt.request_hash !== requestHash) {
              throw new ApiError(
                409,
                "MUTATION_ID_REUSED",
                "This mutation id was already used for a different comment creation request. No additional comment was created."
              );
            }

            const actorWorkspaceGeneration = parseCommentReceiptGeneration(
              receipt.actor_workspace_generation,
              "actor workspace"
            );
            const ownerWorkspaceGeneration = parseCommentReceiptGeneration(
              receipt.owner_workspace_generation,
              "page owner workspace"
            );
            if (
              actorWorkspaceGeneration !== authScope.workspaceGeneration
              || receipt.workspace_owner_id !== admission.ownerId
              || ownerWorkspaceGeneration !== admission.ownerWorkspaceGeneration
              || receipt.share_generation !== admission.shareGeneration
            ) {
              throw new ApiError(
                409,
                "PAGE_COMMENT_CREATE_REPLAY_SUPERSEDED",
                "This comment creation belongs to an older page or access generation and was not replayed."
              );
            }
            if (!receipt.comment_id) {
              throw new ApiError(
                500,
                "PAGE_COMMENT_CREATE_RECEIPT_INCOMPLETE",
                "The comment creation receipt is incomplete. The comment was not created again."
              );
            }

            const replayed = await getPageCommentRow(pageId, receipt.comment_id, client);
            if (!replayed || replayed.user_id !== user.id) {
              throw new ApiError(
                409,
                "PAGE_COMMENT_CREATE_REPLAY_SUPERSEDED",
                "The originally created comment no longer exists in this page generation and was not created again."
              );
            }
            return toPageCommentPayload(replayed, {
              id: user.id,
              isOwner: access.role === "OWNER" || access.role === "ADMIN"
            });
          }
        }

        const countRow = await client.queryOne<{ count: number }>(
          "SELECT COUNT(*) AS count FROM page_comments WHERE page_id = ?",
          [pageId]
        );
        if (Number(countRow?.count ?? 0) >= maxPageCommentsPerPage) {
          throw new ApiError(409, "PAGE_COMMENT_LIMIT_REACHED", `A page can contain up to ${maxPageCommentsPerPage} comments`);
        }
        const commentId = createId("cmt");
        await reserveBackupResourceIds(client, access.page.owner_id, "comment", [commentId], user.id);
        await client.execute(
          `INSERT INTO page_comments (id, page_id, user_id, body)
           VALUES (?, ?, ?, ?)`,
          [commentId, pageId, user.id, body]
        );
        await checkPageStorageGrowth(client, pageId);
        if (mutationId && requestHash) {
          const receiptUpdate = await client.execute<{ affectedRows: number }>(
            `UPDATE page_comment_create_mutations
             SET comment_id = ?
             WHERE actor_id = ? AND mutation_id = ? AND comment_id IS NULL`,
            [commentId, user.id, mutationId]
          );
          if (Number(receiptUpdate.affectedRows) !== 1) {
            throw new ApiError(
              500,
              "PAGE_COMMENT_CREATE_RECEIPT_INCOMPLETE",
              "The comment creation receipt could not be finalized. The comment was not committed."
            );
          }
        }
        const created = await getPageCommentRow(pageId, commentId, client);
        if (!created) throw new ApiError(500, "PAGE_COMMENT_CREATE_FAILED", "The comment was not created");
        return toPageCommentPayload(created, { id: user.id, isOwner: access.role === "OWNER" || access.role === "ADMIN" });
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.status(201).json({ comment });
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.patch(
  "/pages/:pageId/comments/:commentId",
  validate({ params: pageCommentParamsSchema, body: pageCommentEditSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const commentId = String(req.params.commentId);
      const body = String(req.body.body).trim();
      const expectedVersion = Number(req.body.expectedVersion);
      const admission = await capturePageCommentMutationAdmission(pageId, user.id);
      const comment = await transaction(async (client) => {
        // Comment mutations can span the actor and page-owner workspaces. Lock
        // both user rows in the repository-wide deterministic order before any
        // per-user boundary check so reciprocal collaborator writes cannot form
        // an actor->owner / owner->actor deadlock.
        await lockCollaborationMutationUsers(client, [user.id, admission.ownerId]);
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);
        await assertPageCommentOwnerWorkspaceGeneration(admission, user.id, client);
        const access = await getPageAccess(pageId, user.id, client, { lockPage: true, lockAccess: true });
        assertPageCommentMutationAdmission(admission, access);
        assertPageCanEdit(access, "This shared collection is read-only for your account");
        assertPageNotArchived(access.page, "Restore the page before editing a comment");
        const existing = await client.queryOne<{ id: string; user_id: string; edit_version: number }>(
          `SELECT id, user_id, edit_version FROM page_comments
           WHERE page_id = ? AND id = ? FOR UPDATE`,
          [pageId, commentId]
        );
        if (!existing || existing.id !== commentId) throw notFound("Page comment");
        if (existing.user_id !== user.id) {
          throw new ApiError(403, "PAGE_COMMENT_EDIT_FORBIDDEN", "Only the comment author can edit this comment");
        }
        const currentVersion = Number(existing.edit_version);
        if (!Number.isSafeInteger(currentVersion) || currentVersion < 1) {
          throw new ApiError(500, "INVALID_PAGE_COMMENT_VERSION", "The stored comment version is invalid");
        }
        if (currentVersion !== expectedVersion || currentVersion >= Number.MAX_SAFE_INTEGER) {
          throw new ApiError(
            409,
            "PAGE_COMMENT_EDIT_CONFLICT",
            "This comment changed in another session. Your change was not applied."
          );
        }
        const update = await client.execute<{ affectedRows: number }>(
          `UPDATE page_comments
           SET body = ?, edit_version = edit_version + 1, updated_at = CURRENT_TIMESTAMP(3)
           WHERE page_id = ? AND id = ? AND edit_version = ? AND edit_version < ?`,
          [body, pageId, commentId, expectedVersion, Number.MAX_SAFE_INTEGER]
        );
        if (Number(update.affectedRows) !== 1) {
          throw new ApiError(
            409,
            "PAGE_COMMENT_EDIT_CONFLICT",
            "This comment changed in another session. Your change was not applied."
          );
        }
        await checkPageStorageGrowth(client, pageId);
        const updated = await getPageCommentRow(pageId, commentId, client);
        if (!updated) throw notFound("Page comment");
        return toPageCommentPayload(updated, { id: user.id, isOwner: access.role === "OWNER" || access.role === "ADMIN" });
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ comment });
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.delete(
  "/pages/:pageId/comments/:commentId",
  validate({ params: pageCommentParamsSchema, body: pageCommentDeleteSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const commentId = String(req.params.commentId);
      const expectedVersion = Number(req.body.expectedVersion);
      const admission = await capturePageCommentMutationAdmission(pageId, user.id);
      await transaction(async (client) => {
        // Match create/edit lock ordering for the same actor/owner pair.
        await lockCollaborationMutationUsers(client, [user.id, admission.ownerId]);
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);
        await assertPageCommentOwnerWorkspaceGeneration(admission, user.id, client);
        const access = await getPageAccess(pageId, user.id, client, { lockPage: true, lockAccess: true });
        assertPageCommentMutationAdmission(admission, access);
        assertPageCanEdit(access, "This shared collection is read-only for your account");
        assertPageNotArchived(access.page, "Restore the page before deleting a comment");
        const existing = await client.queryOne<{ id: string; user_id: string; edit_version: number }>(
          `SELECT id, user_id, edit_version FROM page_comments
           WHERE page_id = ? AND id = ? FOR UPDATE`,
          [pageId, commentId]
        );
        if (!existing || existing.id !== commentId) throw notFound("Page comment");
        if (existing.user_id !== user.id && access.role !== "OWNER" && access.role !== "ADMIN") {
          throw new ApiError(403, "PAGE_COMMENT_DELETE_FORBIDDEN", "You cannot delete this comment");
        }
        const currentVersion = Number(existing.edit_version);
        if (!Number.isSafeInteger(currentVersion) || currentVersion < 1) {
          throw new ApiError(500, "INVALID_PAGE_COMMENT_VERSION", "The stored comment version is invalid");
        }
        if (currentVersion !== expectedVersion) {
          throw new ApiError(
            409,
            "PAGE_COMMENT_EDIT_CONFLICT",
            "This comment changed in another session. It was not deleted."
          );
        }
        // Keep an undo copy first (a page owner may be deleting someone else's
        // words), and let copies older than the undo window go.
        await client.execute(
          `INSERT INTO page_comment_deletions
             (id, page_id, user_id, body, edit_version, created_at, updated_at, deleted_by)
           SELECT id, page_id, user_id, body, edit_version, created_at, updated_at, ?
           FROM page_comments WHERE page_id = ? AND id = ? AND edit_version = ?
           ON DUPLICATE KEY UPDATE
             page_id = VALUES(page_id), user_id = VALUES(user_id), body = VALUES(body),
             edit_version = VALUES(edit_version), created_at = VALUES(created_at),
             updated_at = VALUES(updated_at), deleted_by = VALUES(deleted_by),
             deleted_at = CURRENT_TIMESTAMP(3)`,
          [user.id, pageId, commentId, expectedVersion]
        );
        await client.execute(
          `DELETE FROM page_comment_deletions
           WHERE page_id = ? AND deleted_at < CURRENT_TIMESTAMP(3) - INTERVAL ? DAY`,
          [pageId, pageCommentDeletionRetentionDays]
        );
        const deletion = await client.execute<{ affectedRows: number }>(
          "DELETE FROM page_comments WHERE page_id = ? AND id = ? AND edit_version = ?",
          [pageId, commentId, expectedVersion]
        );
        if (Number(deletion.affectedRows) !== 1) {
          throw new ApiError(
            409,
            "PAGE_COMMENT_EDIT_CONFLICT",
            "This comment changed before deletion completed. It was not deleted."
          );
        }
        await checkPageStorageGrowth(client, pageId);
      });
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  }
);

// Undo of a comment deletion: puts the original comment back (same author,
// text and time) from the copy kept when it was deleted. Author deletions
// can only be undone by the author. The owner can also undo moderation.
collaborationRouter.post(
  "/pages/:pageId/comments/:commentId/restore",
  validate({ params: pageCommentParamsSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const commentId = String(req.params.commentId);
      const admission = await capturePageCommentMutationAdmission(pageId, user.id);
      const comment = await transaction(async (client) => {
        await lockCollaborationMutationUsers(client, [user.id, admission.ownerId]);
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);
        await assertPageCommentOwnerWorkspaceGeneration(admission, user.id, client);
        const access = await getPageAccess(pageId, user.id, client, { lockPage: true, lockAccess: true });
        assertPageCommentMutationAdmission(admission, access);
        assertPageCanEdit(access, "This shared collection is read-only for your account");
        assertPageNotArchived(access.page, "Restore the page before restoring a comment");
        const deleted = await client.queryOne<{
          id: string;
          user_id: string;
          body: string;
          edit_version: number | bigint;
          created_at: string;
          updated_at: string;
          deleted_by: string;
        }>(
          `SELECT id, user_id, body, edit_version,
                  DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at,
                  DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at,
                  deleted_by
           FROM page_comment_deletions
           WHERE page_id = ? AND id = ?
             AND deleted_at >= CURRENT_TIMESTAMP(3) - INTERVAL ? DAY
           FOR UPDATE`,
          [pageId, commentId, pageCommentDeletionRetentionDays]
        );
        if (!deleted || deleted.id !== commentId) {
          throw new ApiError(404, "PAGE_COMMENT_RESTORE_UNAVAILABLE", "This deleted comment can no longer be restored");
        }
        const isAdministrator = access.role === "OWNER" || access.role === "ADMIN";
        const isModerationAction = deleted.user_id !== user.id;
        if (isModerationAction && !isAdministrator) {
          throw new ApiError(403, "PAGE_COMMENT_RESTORE_FORBIDDEN", "You cannot restore this comment");
        }
        const isModerationUndo = deleted.deleted_by !== deleted.user_id && access.role === "OWNER";
        if (deleted.deleted_by !== user.id && !isModerationUndo) {
          throw new ApiError(403, "PAGE_COMMENT_RESTORE_FORBIDDEN", "You cannot restore this comment");
        }
        const existing = await client.queryOne<{ id: string }>(
          "SELECT id FROM page_comments WHERE id = ? FOR UPDATE",
          [commentId]
        );
        if (existing) {
          throw new ApiError(409, "PAGE_COMMENT_ALREADY_RESTORED", "This comment is already back on the page");
        }
        const countRow = await client.queryOne<{ count: number }>(
          "SELECT COUNT(*) AS count FROM page_comments WHERE page_id = ?",
          [pageId]
        );
        if (Number(countRow?.count ?? 0) >= maxPageCommentsPerPage) {
          throw new ApiError(409, "PAGE_COMMENT_LIMIT_REACHED", `A page can contain up to ${maxPageCommentsPerPage} comments`);
        }
        // A new edit version: an edit or delete prepared against the comment
        // before it was deleted must not apply to the restored one unseen.
        const restoredVersion = Number(deleted.edit_version) + 1;
        await client.execute(
          `INSERT INTO page_comments (id, page_id, user_id, body, edit_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [deleted.id, pageId, deleted.user_id, deleted.body, restoredVersion, deleted.created_at, deleted.updated_at]
        );
        await client.execute(
          "DELETE FROM page_comment_deletions WHERE page_id = ? AND id = ?",
          [pageId, deleted.id]
        );
        await checkPageStorageGrowth(client, pageId);
        const restored = await getPageCommentRow(pageId, deleted.id, client);
        if (!restored) throw notFound("Page comment");
        return toPageCommentPayload(restored, { id: user.id, isOwner: isAdministrator });
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.status(201).json({ comment });
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.get(
  "/pages/:pageId/shares",
  validate({ params: idParamSchema, query: z.object({ cursor: routeIdSchema.optional() }) }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const pageId = String(req.params.pageId);
      // Keep the ownership decision and the share rows in one repeatable-read
      // snapshot. Backup restore/import preserves page IDs, so separate
      // autocommit reads could authorize an old owner generation and then read
      // shares belonging to a replacement page that reused the same ID.
      const rows = await transaction(async (client) => {
        const access = await getPageAccess(pageId, user.id, client);
        assertPageCanAdminister(access);
        assertDirectPageShareOwner(access, "Direct page shares can only be viewed by the workspace owner");
        assertShareablePage(access.page, { allowArchived: true });
        const cursor = getValidatedQuery<{ cursor?: string }>(req).cursor ?? "";
        const rows = await getShareRows(pageId, access.page.owner_id, client, cursor);
        const hasMore = rows.length > sharesPerPage;
        if (hasMore) rows.pop();
        return {
          shares: rows.map(toSharePayload),
          nextCursor: hasMore ? rows.at(-1)!.id : null,
          count: cursor || hasMore ? await countDirectShares(pageId, client) : rows.length
        };
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.json(rows);
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.post(
  "/pages/:pageId/shares",
  requireRecentAuthentication,
  collaborationShareAccountRateLimit,
  collaborationShareIpRateLimit,
  validate({ params: idParamSchema, body: shareUserSchema }),
  async (req, res, next) => {
    try {
      const actor = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const username = String(req.body.username);
      const administrationAdmission = await capturePageShareAdministrationAdmission(pageId, actor.id);
      // Resolve the target before entering the transaction so authorization,
      // workspace-generation fences, and both user foreign keys share one
      // deterministic lock order. The target identity is revalidated below.
      const targetHint = await db.queryOne<{ id: string }>(
        "SELECT id FROM users WHERE username = ? AND id <> ? AND COALESCE(registration_approved, 1) = 1",
        [username, administrationAdmission.ownerId]
      );
      let firstShare = false;
      let previousDocumentEpoch: string | null = null;

      const shareResult = await transaction(async (client) => {
        await lockCollaborationMutationUsers(client, [
          actor.id,
          administrationAdmission.ownerId,
          ...(targetHint ? [targetHint.id] : [])
        ]);
        await assertCurrentAuthSessionBoundary(actor.id, authScope, client);
        await assertPageShareAdministrationOwnerWorkspaceGeneration(administrationAdmission, actor.id, client);
        const access = await getPageAccess(pageId, actor.id, client, { lockPage: true, lockAccess: true });
        assertPageCanAdminister(access);
        assertPageShareAdministrationMutationAdmission(administrationAdmission, actor.id, access);
        assertDirectPageShareOwner(access, "Direct page shares can only be created by the workspace owner");
        const page = access.page;
        const workspaceOwnerId = page.owner_id;
        assertShareablePage(page);

        const target = await client.queryOne<ShareTargetRow>(
          `SELECT u.id, u.username, u.name, u.avatar_data, u.preferred_language, u.default_collection_icon, u.theme,
                  u.created_at, u.updated_at
           FROM users u
           WHERE u.id = ? AND u.username = ? AND u.id <> ?
             AND COALESCE(u.registration_approved, 1) = 1
             AND NOT EXISTS (
               SELECT 1 FROM page_shares ps
               WHERE ps.page_id = ? AND ps.user_id = u.id AND ps.permission = 'EDIT'
             )`,
          [targetHint?.id ?? "", username, workspaceOwnerId, pageId]
        );
        if (!target) {
          throw new ApiError(400, "SHARE_TARGET_UNAVAILABLE", "The requested account cannot be added");
        }
        if (access.collectionId && await client.queryOne(
          "SELECT user_id FROM collection_shares WHERE collection_id = ? AND user_id = ? FOR UPDATE",
          [access.collectionId, target.id]
        )) {
          throw new ApiError(409, "COLLECTION_ACCESS_EXISTS", "Manage this user's access through the collection");
        }
        firstShare = (await getEffectivePageShareCount(pageId, client, access.collectionId)) === 0;
        if (firstShare) {
          const previousState = await getCollaborationState(pageId, client, { lock: true });
          previousDocumentEpoch = previousState?.document_epoch ?? null;
          // Another browser can hold a durable direct-edit draft that this
          // browser cannot see. Preserve a server recovery admission before
          // switching this page to a fresh collaboration lineage.
          await grantDirectPageRecovery(client, {
            pageId,
            principalId: workspaceOwnerId,
            ownerId: workspaceOwnerId,
            reason: "SHARE_STARTED"
          });
          await grantLegacyYjsPageRecovery(client, {
            pageId,
            principalId: workspaceOwnerId,
            ownerId: workspaceOwnerId,
            reason: "SHARE_STARTED"
          });
          await assertNoActiveCollaborationWriteLeases(client, [pageId]);
          if (
            previousState
            && isUnsupportedCollaborationMaterializationVersion(previousState.materialization_version)
          ) {
            throw new ApiError(
              409,
              "COLLABORATION_MATERIALIZATION_VERSION_UNSUPPORTED",
              "This retained collaboration state was written by a newer BrainVault version. Upgrade this server before sharing the page again."
            );
          }
          if (previousState) {
            const quarantined = await quarantineCollaborationHistoryForOwner(client, {
              pageId,
              ownerId: workspaceOwnerId,
              documentEpoch: previousState.document_epoch,
              reason: "SHARE_STARTED"
            });
            if (!quarantined) {
              throw new ApiError(
                409,
                "COLLABORATION_RECOVERY_REQUIRED",
                "Retained collaboration history could not be moved into recovery. Free recovery capacity or retry before sharing this page again."
              );
            }
          }
          await client.execute("DELETE FROM page_yjs_updates WHERE page_id = ?", [pageId]);
          await client.execute("DELETE FROM page_collaboration_state WHERE page_id = ?", [pageId]);
          await ensureCollaborationState(pageId, client);
        }
        // A page too large for one shared document could not be opened once shared.
        await assertPagesFitSharedDocument(client, [pageId]);
        const shareGeneration = createId("share");
        await client.execute(
          `INSERT INTO page_shares (page_id, user_id, permission, shared_by, generation)
           VALUES (?, ?, 'EDIT', ?, ?)`,
          [pageId, target.id, actor.id, shareGeneration]
        );
        const created = await client.queryOne<ShareUserRow>(
          `SELECT u.id, u.username, u.name, u.avatar_data, u.preferred_language, u.default_collection_icon, u.theme,
                  u.created_at, u.updated_at, ps.permission, ps.created_at AS shared_at, ps.generation AS share_generation
           FROM page_shares ps INNER JOIN users u ON u.id = ps.user_id
           WHERE ps.page_id = ? AND ps.user_id = ? AND ps.permission = 'EDIT'`,
          [pageId, target.id]
        );
        if (!created) throw new ApiError(500, "PAGE_SHARE_FAILED", "The page share was not created");
        return { created, count: await countDirectShares(pageId, client) };
      });

      if (previousDocumentEpoch) {
        disconnectPageCollaboratorsForDocumentEpoch(
          pageId,
          previousDocumentEpoch,
          "Collaboration state was initialized"
        );
      }
      res.status(201).json({ share: toSharePayload(shareResult.created), count: shareResult.count });
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.delete(
  "/pages/:pageId/shares/:userId",
  collaborationShareIpRateLimit,
  collaborationShareAccountRateLimit,
  (req, res, next) => req.user?.id === req.params.userId ? next() : requireRecentAuthentication(req, res, next),
  validate({ params: shareParamsSchema, body: removeShareSchema }),
  async (req, res, next) => {
    try {
      const actor = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const sharedUserId = String(req.params.userId);
      const expectedGeneration = String(req.body.expectedGeneration);
      const leaving = actor.id === sharedUserId;
      const administrationAdmission = leaving
        ? await capturePageShareAdministrationAdmission(pageId, actor.id, true)
        : await capturePageShareAdministrationAdmission(pageId, actor.id);
      const result = await transaction(async (client) => {
        await lockCollaborationMutationUsers(client, [actor.id, administrationAdmission.ownerId, sharedUserId]);
        await assertCurrentAuthSessionBoundary(actor.id, authScope, client);
        await assertPageShareAdministrationOwnerWorkspaceGeneration(administrationAdmission, actor.id, client);
        const access = await getPageAccess(
          pageId,
          actor.id,
          client,
          { lockPage: true, lockAccess: true }
        );
        if (leaving) {
          if (access.page.owner_id !== administrationAdmission.ownerId) throw notFound("Page");
          // The locked direct grant below must still match the expected generation.
        } else {
          assertPageCanAdminister(access);
          assertDirectPageShareOwner(access, "Only the workspace owner can remove another user's direct share");
          assertPageShareAdministrationMutationAdmission(administrationAdmission, actor.id, access);
        }
        const page = access.page;
        const workspaceOwnerId = page.owner_id;
        // Archiving is read-only storage, not access revocation. The owner must
        // still be able to inspect and revoke existing grants without restoring.
        assertShareablePage(page, { allowArchived: true });
        await assertNoActiveCollaborationWriteLeases(client, [pageId]);
        const existingShare = await client.queryOne<{ user_id: string; generation: string }>(
          `SELECT user_id, generation FROM page_shares
           WHERE page_id = ? AND user_id = ? AND permission = 'EDIT'
           FOR UPDATE`,
          [pageId, sharedUserId]
        );
        if (!existingShare || existingShare.user_id !== sharedUserId) throw notFound("Page share");
        if (existingShare.generation !== expectedGeneration) {
          throw new ApiError(
            409,
            "PAGE_SHARE_GENERATION_CHANGED",
            "The collaborator grant changed in another session. Refresh before removing it."
          );
        }

        // Register both possible local persistence lineages before revoking
        // access. Uploads through these grants are quarantined as recovery
        // candidates and can never mutate the current page automatically.
        await grantDirectPageRecovery(client, {
          pageId,
          principalId: sharedUserId,
          ownerId: workspaceOwnerId,
          reason: "SHARE_REMOVED"
        });
        await grantLegacyYjsPageRecovery(client, {
          pageId,
          principalId: sharedUserId,
          ownerId: workspaceOwnerId,
          reason: "SHARE_REMOVED"
        });
        await grantLegacyYjsPageRecovery(client, {
          pageId,
          principalId: workspaceOwnerId,
          ownerId: workspaceOwnerId,
          reason: "SHARE_REMOVED"
        });
        const preRemovalState = await getCollaborationState(pageId, client, { lock: true });
        if (preRemovalState) {
          await grantYjsPageRecovery(client, {
            pageId,
            principalId: sharedUserId,
            ownerId: workspaceOwnerId,
            documentEpoch: preRemovalState.document_epoch,
            reason: "SHARE_REMOVED"
          });
          await grantYjsPageRecovery(client, {
            pageId,
            principalId: workspaceOwnerId,
            ownerId: workspaceOwnerId,
            documentEpoch: preRemovalState.document_epoch,
            reason: "SHARE_REMOVED"
          });
        }
        const deletion = await client.execute<{ affectedRows: number }>(
          `DELETE FROM page_shares
           WHERE page_id = ? AND user_id = ? AND permission = 'EDIT' AND generation = ?`,
          [pageId, sharedUserId, expectedGeneration]
        );
        if (Number(deletion.affectedRows) === 0) {
          throw new ApiError(
            409,
            "PAGE_SHARE_GENERATION_CHANGED",
            "The collaborator grant changed in another session. Refresh before removing it."
          );
        }
        const remaining = await getEffectivePageShareCount(pageId, client, access.collectionId);
        const collectionGrant = remaining && access.collectionId
          ? await client.queryOne<{ permission: CollectionSharePermission }>(
            "SELECT permission FROM collection_shares WHERE collection_id = ? AND user_id = ?",
            [access.collectionId, sharedUserId]
          ) : null;
        if (remaining === 0) {
          const latestUpdateRow = await client.queryOne<{ max_update_id: number | null }>(
            "SELECT id AS max_update_id FROM page_yjs_updates WHERE page_id = ? ORDER BY id DESC LIMIT 1 FOR UPDATE",
            [pageId]
          );
          const collaborationState = preRemovalState ?? await getCollaborationState(pageId, client, { lock: true });
          const latestUpdateId = Number(latestUpdateRow?.max_update_id ?? 0);
          const materializedUpdateId = Number(collaborationState?.materialized_update_id ?? 0);
          const materializationVersion = Number(collaborationState?.materialization_version ?? 0);
          if (!Number.isSafeInteger(latestUpdateId) || latestUpdateId < 0) {
            throw new ApiError(
              500,
              "INVALID_COLLABORATION_STATE",
              "Collaboration update id exceeded the supported range"
            );
          }
          if (
            collaborationState
            && isUnsupportedCollaborationMaterializationVersion(materializationVersion)
          ) {
            // Access has already been revoked. An older server cannot prove that
            // replaying a future-version lineage preserves every newer invariant,
            // so leave the durable Yjs rows/state inert for a future upgrade.
            return {
              remaining,
              removedShareGeneration: existingShare.generation,
              removedDocumentEpoch: preRemovalState?.document_epoch ?? null
            };
          }
          if (needsCollaborationMaterialization({
            latestUpdateId,
            materializedUpdateId,
            materializationVersion
          })) {
            const quarantined = collaborationState
              ? await quarantineCollaborationHistoryForOwner(client, {
                  pageId,
                  ownerId: workspaceOwnerId,
                  documentEpoch: collaborationState.document_epoch,
                  reason: "SHARE_REMOVED"
                })
              : false;
            // Access revocation is the security boundary. If recovery storage or
            // bounded replay is temporarily unavailable, keep the old history
            // inert instead of rolling the share deletion back.
            if (!quarantined) {
              return {
                remaining,
                removedShareGeneration: existingShare.generation,
                removedDocumentEpoch: preRemovalState?.document_epoch ?? null
              };
            }
          }
          await client.execute("DELETE FROM page_yjs_updates WHERE page_id = ?", [pageId]);
          await client.execute("DELETE FROM page_collaboration_state WHERE page_id = ?", [pageId]);
        }
        return {
          remaining,
          removedShareGeneration: existingShare.generation,
          remainingCollectionPermission: collectionGrant?.permission ?? null,
          removedDocumentEpoch: remaining === 0 ? (preRemovalState?.document_epoch ?? null) : null
        };
      });

      if (result.remaining === 0) {
        if (result.removedDocumentEpoch) {
          disconnectPageCollaboratorsForDocumentEpoch(
            pageId,
            result.removedDocumentEpoch,
            "Collaboration sharing ended"
          );
        }
      } else {
        disconnectSharedUserGrant(
          pageId,
          sharedUserId,
          result.removedShareGeneration,
          "Page access was removed"
        );
      }
      res.json({ removed: true, count: result.remaining, remainingCollectionPermission: result.remainingCollectionPermission ?? null });
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.post(
  "/recovery/pages/:pageId/candidates",
  validate({ params: idParamSchema, query: recoveryCandidateUploadQuerySchema }),
  recoveryCandidateUploadRateLimit,
  validateRecoveryUploadHeaders,
  admitRecoveryUpload,
  async (req, res, next) => {
    try {
      const query = getValidatedQuery<{ kind: RecoveryCandidateKind; documentEpoch?: string }>(req);
      const lineageKey = query.kind === "YJS_UPDATE" ? yjsRecoveryLineageKey(String(query.documentEpoch))
        : query.kind === "YJS_LEGACY_UPDATE" ? legacyYjsRecoveryLineageKey() : directRecoveryLineageKey();
      await assertRecoveryUploadGrant(String(req.params.pageId), requireUser(req.user).id, lineageKey);
      if (!req.aborted && !res.destroyed) next();
    } catch (error) {
      next(error);
    }
  },
  raw({ type: "application/octet-stream", limit: maxRecoveryCandidateBytes, inflate: false }),
  async (req, res, next) => {
    let releaseUpload: (() => void) | undefined;
    try {
      releaseUpload = beginRecoveryUploadProcessing(res);
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const query = getValidatedQuery<{
        kind: RecoveryCandidateKind;
        documentEpoch?: string;
        sourceId: string;
        generation: string;
      }>(req);
      if (!Buffer.isBuffer(req.body) || !req.body.length) {
        throw new ApiError(400, "RECOVERY_CANDIDATE_EMPTY", "A recovery candidate payload is required");
      }
      const lineageKey = query.kind === "YJS_UPDATE"
        ? yjsRecoveryLineageKey(String(query.documentEpoch))
        : query.kind === "YJS_LEGACY_UPDATE"
          ? legacyYjsRecoveryLineageKey()
          : directRecoveryLineageKey();
      const stored = await transaction(async (client) => {
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);
        return storeRecoveryCandidate({
          pageId,
          principalId: user.id,
          lineageKey,
          kind: query.kind,
          sourceId: query.sourceId,
          generation: query.generation,
          payload: req.body
        }, client);
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.status(stored.created ? 201 : 200).json({ candidate: stored });
    } catch (error) {
      next(error);
    } finally {
      releaseUpload?.();
    }
  }
);

collaborationRouter.get("/recovery/candidates", async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const candidates = await listRecoveryCandidates(user.id);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      candidates: candidates.map((candidate) => ({
        id: candidate.id,
        pageId: candidate.page_id,
        principalId: candidate.principal_id,
        ownerId: candidate.owner_id,
        untrusted: candidate.principal_id !== candidate.owner_id,
        lineageKey: candidate.lineage_key,
        kind: candidate.kind,
        sourceId: candidate.source_id,
        generation: candidate.generation,
        payloadSha256: candidate.payload_sha256,
        payloadBytes: Number(candidate.payload_bytes),
        createdAt: candidate.created_at
      }))
    });
  } catch (error) {
    next(error);
  }
});

collaborationRouter.get(
  "/recovery/candidates/:candidateId",
  workspaceQueryRateLimit,
  validate({ params: recoveryCandidateParamsSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const candidate = await readRecoveryDownloadInfo(String(req.params.candidateId), user.id);
      const head = req.method === "HEAD";
      if (!head) await reserveMediaDownload(user.id, candidate.bytes, res);
      const content = head ? null : await getRecoveryCandidate(candidate, user.id);
      const safeFilename = `${candidate.id}-${candidate.kind === "DIRECT_DRAFT" ? "draft.json" : "yjs.bin"}`;
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
      res.setHeader("X-BrainVault-Recovery-SHA256", candidate.sha256);
      res.setHeader("Content-Length", String(candidate.bytes));
      res.end(content?.payload);
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.delete(
  "/recovery/candidates/:candidateId",
  validate({ params: recoveryCandidateParamsSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const candidateId = String(req.params.candidateId);
      await transaction(async (client) => {
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);
        await deleteRecoveryCandidate(candidateId, user.id, client);
      });
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.post(
  "/pages/:pageId/collaboration/session",
  admitPageProjection,
  collaborationSessionPageRateLimit,
  validate({ params: idParamSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const requestedPageId = String(req.params.pageId);
      if (!collaborationSessionSchema.safeParse(req.body).success) {
        throw new ApiError(
          409,
          "COLLABORATION_CLIENT_REFRESH_REQUIRED",
          "Refresh BrainVault before reconnecting to this collaboration document"
        );
      }
      const authSessionToken = readAuthSessionCookie(req);
      if (!authSessionToken) {
        throw new ApiError(
          401,
          "COLLABORATION_COOKIE_SESSION_REQUIRED",
          "Live collaboration requires the authenticated browser session cookie"
        );
      }
      const session = await transaction(async (client) => {
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);
        const access = await getPageAccess(requestedPageId, user.id, client, { lockPage: true });
        const pageId = access.page.id;
        assertShareablePage(access.page);
        if (access.shareCount < 1) {
          throw new ApiError(409, "COLLABORATION_DISABLED", "Add at least one shared user to enable collaboration");
        }
        const collaborationState = await ensureCollaborationState(pageId, client);
        await assertStoredPageResourceBudget(client, pageId);
        // Also guards pages shared before this limit existed: a clear refusal
        // instead of a document the server rejects and the browser retries.
        await assertPagesFitSharedDocument(client, [pageId]);
        const documentBlocks = await client.query<BlockRow>(
          "SELECT * FROM blocks WHERE page_id = ? ORDER BY COALESCE(parent_block_id, ''), sort_order ASC, id ASC",
          [pageId]
        );
        return { access, collaborationState, documentBlocks };
      });
      const pageId = session.access.page.id;
      const authVersion = authScope.authVersion;
      const ticket = signCollaborationToken({
        sub: user.id,
        username: user.username,
        pageId,
        documentEpoch: session.collaborationState.document_epoch,
        shareGeneration: session.access.shareGeneration,
        authVersion,
        workspaceGeneration: authScope.workspaceGeneration,
        sessionBinding: createCollaborationSessionBinding(authSessionToken),
        scope: "page:collaborate"
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.json({
        pageId,
        documentEpoch: session.collaborationState.document_epoch,
        blockIdPrefix: collaborationBlockPrefix(session.access.page.owner_id, pageId),
        protocol: collaborationWebSocketProtocol,
        ticketProtocol: `${collaborationTicketProtocolPrefix}${ticket}`,
        path: `/api/collaboration/${encodeURIComponent(pageId)}`,
        expiresIn: collaborationTicketTtlSeconds,
        access: toAccessPayload(session.access),
        collaboration: toCollaborationPayload(session.access),
        document: {
          title: session.access.page.title,
          blocks: await toBlocksWithinPageBudget(session.documentBlocks),
          materializedUpdateId: Number(session.collaborationState.materialized_update_id ?? 0)
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

collaborationRouter.put(
  "/pages/:pageId/collaboration/snapshot",
  admitPageProjection,
  validate({ params: idParamSchema, body: materializeSchema }),
  async (req, res, next) => {
    const deletedFiles: string[] = [];
    let attachmentCleanupOwnerId: string | null = null;
    let attachmentCleanupGeneration: number | null = null;
    let attachmentCleanupCompleted = false;
    const reconcileDeletedAttachmentFiles = async () => {
      if (
        attachmentCleanupCompleted
        || !deletedFiles.length
        || attachmentCleanupOwnerId === null
        || attachmentCleanupGeneration === null
      ) return;
      await removeDeletedAttachmentFiles(
        attachmentCleanupOwnerId,
        deletedFiles,
        attachmentCleanupGeneration
      );
      attachmentCleanupCompleted = true;
    };

    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const body = req.body as z.infer<typeof materializeSchema>;

      // Resolve and authorize the owner without taking a page lock. The
      // transaction can then preserve the global user-before-page lock order
      // used by workspace restore while re-checking access under the page lock.
      const preflightAccess = await getPageAccess(pageId, user.id);
      const attachmentOwnerId = preflightAccess.page.owner_id;
      attachmentCleanupOwnerId = attachmentOwnerId;

      const lockMaterializationAccess = async (client: DbClient) => {
        // Shared editors can differ from the attachment owner. Lock every
        // participating user row deterministically before the auth/session
        // boundary and page row to preserve the global user-before-page order.
        await lockCollaborationMutationUsers(client, [user.id, attachmentOwnerId]);
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);
        const attachmentGeneration = await lockUserAttachmentGeneration(client, attachmentOwnerId);
        if (attachmentGeneration === undefined) throw notFound("Page");
        attachmentCleanupGeneration = attachmentGeneration;

        const access = await getPageAccess(pageId, user.id, client, { lockPage: true });
        if (access.page.owner_id !== attachmentOwnerId) {
          throw new ApiError(
            409,
            "PAGE_OWNER_CHANGED",
            "The page owner changed before collaboration materialization. Refresh and try again."
          );
        }
        assertShareablePage(access.page);
        assertPageCanEdit(access, "This shared collection is read-only for your account");
        if (access.shareCount < 1) {
          throw new ApiError(409, "COLLABORATION_DISABLED", "Collaboration is no longer enabled");
        }
        if (access.shareGeneration !== preflightAccess.shareGeneration) {
          throw new ApiError(
            409,
            "COLLABORATION_GRANT_REPLACED",
            "The collaboration grant changed. Refresh before materializing this page."
          );
        }
        return { access, attachmentGeneration };
      };

      const readMaterializationCheckpoint = async (client: DbClient, latestUpdateId: number) => {
        const state = await getCollaborationState(pageId, client, { lock: true });
        assertCollaborationDocumentEpoch(state, body.documentEpoch);
        const materializedUpdateId = Number(state.materialized_update_id ?? 0);
        const materializationVersion = Number(state.materialization_version ?? 0);
        if (isUnsupportedCollaborationMaterializationVersion(materializationVersion)) {
          throw new ApiError(
            409,
            "COLLABORATION_MATERIALIZATION_VERSION_UNSUPPORTED",
            "This collaboration state was written by a newer BrainVault version. Upgrade this server before materializing the page."
          );
        }
        if (materializedUpdateId > latestUpdateId) {
          throw new ApiError(
            500,
            "INVALID_COLLABORATION_STATE",
            "The collaboration materialization checkpoint is ahead of durable history"
          );
        }
        return { materializedUpdateId, materializationVersion };
      };

      const readCurrentMaterialization = async (
        client: DbClient, attachmentGeneration: number, materializedUpdateId: number
      ) => {
        const currentPage = await client.queryOne<PageRow>(
          "SELECT * FROM pages WHERE id = ? AND owner_id = ?",
          [pageId, attachmentOwnerId]
        );
        await assertStoredPageResourceBudget(client, pageId);
        const currentBlocks = await client.query<BlockRow>(
          "SELECT * FROM blocks WHERE page_id = ? ORDER BY COALESCE(parent_block_id, ''), sort_order ASC, id ASC",
          [pageId]
        );
        if (!currentPage) throw notFound("Page");
        return {
          applied: false,
          page: currentPage,
          blocks: currentBlocks,
          ownerId: currentPage.owner_id,
          attachmentGeneration,
          materializedUpdateId
        };
      };

      const replaySnapshot = await transaction(async (client) => {
        const { access, attachmentGeneration } = await lockMaterializationAccess(client);
        // Every Yjs writer first locks the page row. Holding the same lock makes
        // this bounded history immutable while it is copied. Release all locks
        // before worker replay; the commit transaction revalidates the copy.
        // Inspect aggregate metadata before selecting BLOBs so a legacy or
        // tampered log cannot force an unbounded HTTP materialization replay.
        const historyStats = await client.queryOne<CollaborationHistoryStatsRow>(
          `SELECT COUNT(*) AS history_entries,
                  COALESCE(SUM(OCTET_LENGTH(update_data)), 0) AS history_bytes
           FROM page_yjs_updates
           WHERE page_id = ?`,
          [pageId]
        );
        const historyEntries = toSafeHistoryMetric(historyStats?.history_entries, "entry count");
        const historyBytes = toSafeHistoryMetric(historyStats?.history_bytes, "byte count");
        const replayAssessment = assessCollaborationHistoryReplay({ historyEntries, historyBytes });
        if (!replayAssessment.accepted) {
          throw new ApiError(
            503,
            "COLLABORATION_HISTORY_REPLAY_LIMIT",
            "Stored collaboration history exceeds the safe replay limit"
          );
        }

        const updateRows = await client.query<CollaborationUpdateRow>(
          `SELECT id, update_data, SHA2(update_data, 256) AS update_hash
           FROM page_yjs_updates
           WHERE page_id = ?
           ORDER BY id ASC
           FOR UPDATE`,
          [pageId]
        );
        const actualHistoryBytes = updateRows.reduce(
          (total, row) => total + Buffer.from(row.update_data).length,
          0
        );
        if (updateRows.length !== historyEntries || actualHistoryBytes !== historyBytes) {
          throw new ApiError(
            500,
            "INVALID_COLLABORATION_STATE",
            "Stored collaboration history changed during bounded replay"
          );
        }
        const latestUpdateId = Number(updateRows.at(-1)?.id ?? 0);
        if (!Number.isSafeInteger(latestUpdateId) || latestUpdateId !== body.updateId) {
          throw new ApiError(
            409,
            "COLLABORATION_SNAPSHOT_STALE",
            "A newer collaboration update must be applied before materializing this page",
            { lastUpdateId: latestUpdateId }
          );
        }

        const { materializedUpdateId, materializationVersion } =
          await readMaterializationCheckpoint(client, latestUpdateId);
        if (!needsCollaborationMaterialization({ latestUpdateId, materializedUpdateId, materializationVersion })) {
          return {
            kind: "current" as const,
            result: await readCurrentMaterialization(client, attachmentGeneration, materializedUpdateId)
          };
        }
        return {
          kind: "replay" as const,
          updateRows,
          latestUpdateId,
          attachmentGeneration,
          pageEditVersion: Number(access.page.edit_version ?? 1),
          pageContentVersion: Number(access.page.content_version ?? 1)
        };
      });

      let result;
      if (replaySnapshot.kind === "current") {
        result = replaySnapshot.result;
      } else {
        const { updateRows, latestUpdateId } = replaySnapshot;
        let materialization: CollaborationMaterialization;
        try {
          // The durable Yjs log is the sole content authority. updateId is only
          // a checkpoint; browser-supplied relational content is never accepted.
          // Replay and semantic decoding stay inside a resource-capped worker.
          materialization = (await collaborationMaterializationPool.materializeHistory({
            principalKey: user.id,
            updates: updateRows.map((row) => Buffer.from(row.update_data))
          })).materialization;
        } catch (error) {
          if (error instanceof CollaborationDocumentError) {
            throw new ApiError(409, error.code, error.message);
          }
          if (
            error instanceof CollaborationValidationCapacityError
            || error instanceof CollaborationValidationResourceLimitError
            || error instanceof CollaborationHistoryTimeoutError
          ) {
            throw new ApiError(
              503,
              "COLLABORATION_MATERIALIZATION_UNAVAILABLE",
              "Collaboration materialization exceeded the available server resource budget. Retry shortly."
            );
          }
          throw error;
        }

        // No database transaction, user lock, or page lock is held during
        // the worker await above. Re-authorize and fence every mutable boundary
        // before using that replay result for any canonical write.
        result = await transaction(async (client) => {
          const { access, attachmentGeneration } = await lockMaterializationAccess(client);
          if (attachmentGeneration !== replaySnapshot.attachmentGeneration) {
            throw new ApiError(409, "COLLABORATION_LINEAGE_CHANGED", "The owner workspace changed during replay");
          }
          // Locking metadata reads see current rows even if an earlier auth
          // read established a REPEATABLE READ snapshot before the page lock.
          // Do not fetch or decode the BLOB history a second time under locks.
          // Hash the bounded payloads in SQL so a same-id, same-length compaction
          // cannot make a stale worker replay look current. One extra row detects growth.
          const currentHistory = await client.query<CollaborationUpdateActors & {
            update_bytes: number;
            update_hash: string;
          }>(
            `SELECT id, OCTET_LENGTH(update_data) AS update_bytes,
                    SHA2(update_data, 256) AS update_hash, user_id, actor_ids
             FROM page_yjs_updates
             WHERE page_id = ? ORDER BY id ASC LIMIT ? FOR UPDATE`,
            [pageId, updateRows.length + 1]
          );
          const currentUpdateId = Number(currentHistory.at(-1)?.id ?? 0);
          if (
            !Number.isSafeInteger(currentUpdateId)
            || currentUpdateId !== latestUpdateId
            || currentHistory.length !== updateRows.length
            || currentHistory.some((row, index) =>
              Number(row.id) !== Number(updateRows[index].id)
              || Number(row.update_bytes) !== updateRows[index].update_data.length
              || row.update_hash !== updateRows[index].update_hash
            )
          ) {
            throw new ApiError(
              409, "COLLABORATION_SNAPSHOT_STALE",
              "Collaboration history changed during replay. Apply the latest updates and retry.",
              { lastUpdateId: currentUpdateId }
            );
          }
          const { materializedUpdateId, materializationVersion } =
            await readMaterializationCheckpoint(client, latestUpdateId);
          if (!needsCollaborationMaterialization({ latestUpdateId, materializedUpdateId, materializationVersion })) {
            return readCurrentMaterialization(client, attachmentGeneration, materializedUpdateId);
          }
          if (
            Number(access.page.edit_version ?? 1) !== replaySnapshot.pageEditVersion
            || Number(access.page.content_version ?? 1) !== replaySnapshot.pageContentVersion
          ) {
            throw new ApiError(
              409, "COLLABORATION_MATERIALIZATION_CONFLICT",
              "The canonical page changed during replay. Refresh and retry."
            );
          }

          const orderedBlocks = materialization.blocks.map((block) => ({
            ...block,
            metadata: assertLosslessStructuredMetadata(block.type, block.metadata) as Record<string, unknown> | null
          }));
          const pageUsage = emptyPageResourceUsage();
          for (const block of orderedBlocks) {
            addPageBlockUsage(pageUsage, prepareBlockContent(block.type, block.markdown, block.metadata));
          }
          const activeIds = new Set(orderedBlocks.map((block) => block.id));
          const deletedAttachmentIds = new Set(materialization.deletedAttachmentIds);
          for (const blockId of deletedAttachmentIds) {
            if (activeIds.has(blockId)) {
              throw new ApiError(
                409,
                "ATTACHMENT_DELETE_CONFLICT",
                "An attachment cannot be active and deleted in the same collaboration document"
              );
            }
          }

          await assertStoredPageResourceBudget(client, pageId, true);
          const existingRows = await client.query<BlockRow>(
            "SELECT * FROM blocks WHERE page_id = ? ORDER BY id ASC FOR UPDATE",
            [pageId]
          );
          // Access projections intentionally hide custom cover bytes. Version diffs need the
          // raw row so an unrelated collaboration materialization does not look like a cover change.
          const versionBeforePage = await client.queryOne<PageRow>(
            "SELECT * FROM pages WHERE id = ? AND owner_id = ?",
            [pageId, attachmentOwnerId]
          );
          if (!versionBeforePage) throw notFound("Page");
          const versionBeforeRows = existingRows.map((row) => ({ ...row }));
          const existingById = new Map(existingRows.map((row) => [row.id, row]));
          const newBlockIds = orderedBlocks
            .map((block) => block.id)
            .filter((blockId) => !existingById.has(blockId));
          await reserveBackupResourceIds(client, attachmentOwnerId, "block", newBlockIds, user.id);
          for (let offset = 0; offset < newBlockIds.length; offset += 500) {
            const batch = newBlockIds.slice(offset, offset + 500);
            if (!batch.length) continue;
            const placeholders = batch.map(() => "?").join(", ");
            const conflicts = await client.query<{ id: string }>(
              `SELECT id FROM blocks WHERE id IN (${placeholders}) FOR UPDATE`,
              batch
            );
            if (conflicts.length) {
              throw new ApiError(
                409,
                "BLOCK_ID_CONFLICT",
                "A collaboration block id is already in use"
              );
            }
          }

          const addedAccordionImages = new Set<string>();
          for (const block of orderedBlocks) {
            const existing = existingById.get(block.id);
            if (block.type === "ATTACHMENT" && !existing) {
              throw new ApiError(
                400,
                "USE_ATTACHMENT_UPLOAD",
                "Attachment blocks must be created through the file upload endpoint"
              );
            }
            if (existing?.type === "ATTACHMENT" && block.type !== "ATTACHMENT") {
              throw new ApiError(400, "ATTACHMENT_TYPE_IMMUTABLE", "Attachment blocks cannot be converted");
            }
            if (existing && existing.type !== "ATTACHMENT" && block.type === "ATTACHMENT") {
              throw new ApiError(400, "ATTACHMENT_TYPE_IMMUTABLE", "Blocks cannot be converted into attachments");
            }
            for (const value of changedAccordionImages(block.type, block.metadata, existing?.metadata)) {
              addedAccordionImages.add(value);
            }
          }
          if (addedAccordionImages.size) {
            await assertMaterializedAccordionImages(addedAccordionImages, attachmentOwnerId);
          }

          // Materialization can rewrite or delete any canonical non-attachment row based
          // on the Yjs document. Validate the full raw relational set first so a
          // recoverable block omitted from orderedBlocks cannot bypass the guard and be
          // deleted below before explicit recovery or repair.
          for (const existing of existingRows) {
            if (existing.type !== "ATTACHMENT") {
              assertExistingMetadataSafeToMaterialize(existing);
            }
          }

          // The block parent FK uses ON DELETE CASCADE. Detach every row that must survive
          // before deleting an obsolete ancestor, otherwise a legitimate moved child (or a
          // canonical attachment omitted from the Yjs document) could be deleted implicitly.
          const deletedExistingIds = new Set(
            existingRows
              .filter((row) => row.type === "ATTACHMENT"
                ? deletedAttachmentIds.has(row.id)
                : !activeIds.has(row.id))
              .map((row) => row.id)
          );
          for (const row of existingRows) {
            if (deletedExistingIds.has(row.id)) continue;
            if (!row.parent_block_id || !deletedExistingIds.has(row.parent_block_id)) continue;
            const detachedSurvivor = await client.execute<{ affectedRows: number }>(
              "UPDATE blocks SET parent_block_id = NULL, last_mutation_id = NULL, last_mutation_hash = NULL, edit_version = edit_version + 1 WHERE id = ? AND page_id = ? AND edit_version < ?",
              [row.id, pageId, Number.MAX_SAFE_INTEGER]
            );
            if (Number(detachedSurvivor.affectedRows) !== 1) {
              throw new ApiError(
                409,
                "COLLABORATION_MATERIALIZATION_CONFLICT",
                "A canonical block changed before collaboration materialization completed"
              );
            }
            row.parent_block_id = null;
          }

          // Delete intended descendants before ancestors so the parent FK cascade never
          // substitutes for an explicit, page-scoped destructive write. This lets every
          // canonical deletion prove that exactly one locked row was removed.
          const parentByDeletedId = new Map(
            existingRows
              .filter((row) => deletedExistingIds.has(row.id))
              .map((row) => [row.id, row.parent_block_id] as const)
          );
          const deletedDepth = (row: BlockRow) => {
            let depth = 0;
            let currentId = row.id;
            const visited = new Set<string>();
            while (!visited.has(currentId)) {
              visited.add(currentId);
              const parentId = parentByDeletedId.get(currentId);
              if (!parentId || !deletedExistingIds.has(parentId)) break;
              depth += 1;
              currentId = parentId;
            }
            return depth;
          };
          const rowsToDelete = existingRows
            .filter((row) => deletedExistingIds.has(row.id))
            .sort((left, right) => deletedDepth(right) - deletedDepth(left) || left.id.localeCompare(right.id));

          for (const row of rowsToDelete) {
            const deletion = await client.execute<{ affectedRows: number }>(
              "DELETE FROM blocks WHERE id = ? AND page_id = ?",
              [row.id, pageId]
            );
            if (Number(deletion.affectedRows) !== 1) {
              throw new ApiError(
                409,
                "COLLABORATION_MATERIALIZATION_CONFLICT",
                "A canonical block changed before collaboration materialization completed"
              );
            }
            if (row.type === "ATTACHMENT" && deletedAttachmentIds.has(row.id)) {
              deletedFiles.push(row.id);
            }
            existingById.delete(row.id);
          }

          for (const block of orderedBlocks) {
            const existing = existingById.get(block.id);
            if (existing?.type === "ATTACHMENT") {
              const attachmentUpdate = await client.execute<{ affectedRows: number }>(
                `UPDATE blocks
                 SET parent_block_id = ?, sort_order = ?, last_mutation_id = NULL,
                     last_mutation_hash = NULL, edit_version = edit_version + 1
                 WHERE id = ? AND page_id = ? AND edit_version < ?`,
                [block.parentBlockId, block.sortOrder, block.id, pageId, Number.MAX_SAFE_INTEGER]
              );
              if (Number(attachmentUpdate.affectedRows) !== 1) {
                throw new ApiError(
                  409,
                  "COLLABORATION_MATERIALIZATION_CONFLICT",
                  "A canonical attachment changed before collaboration materialization completed"
                );
              }
              continue;
            }

            const prepared = prepareBlockContent(block.type, block.markdown, block.metadata);
            const html = renderBlockHtml(block.type, prepared.markdown, block.checked, prepared.metadata);
            const metadata = prepared.metadata ? JSON.stringify(prepared.metadata) : null;
            if (existing) {
              const blockUpdate = await client.execute<{ affectedRows: number }>(
                `UPDATE blocks
                 SET parent_block_id = ?, type = ?, markdown = ?, html_cache = ?, checked = ?, sort_order = ?,
                     metadata = ?, last_mutation_id = NULL, last_mutation_hash = NULL,
                     edit_version = edit_version + 1
                 WHERE id = ? AND page_id = ? AND edit_version < ?`,
                [
                  block.parentBlockId,
                  block.type,
                  prepared.markdown,
                  html,
                  block.checked ? 1 : 0,
                  block.sortOrder,
                  metadata,
                  block.id,
                  pageId,
                  Number.MAX_SAFE_INTEGER
                ]
              );
              if (Number(blockUpdate.affectedRows) !== 1) {
                throw new ApiError(
                  409,
                  "COLLABORATION_MATERIALIZATION_CONFLICT",
                  "A canonical block changed before collaboration materialization completed"
                );
              }
            } else {
              await client.execute(
                `INSERT INTO blocks
                   (id, page_id, parent_block_id, type, markdown, html_cache, checked, sort_order, metadata)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  block.id,
                  pageId,
                  block.parentBlockId,
                  block.type,
                  prepared.markdown,
                  html,
                  block.checked ? 1 : 0,
                  block.sortOrder,
                  metadata
                ]
              );
            }
          }

          const pageUpdate = await client.execute<{ affectedRows: number }>(
            `UPDATE pages
             SET title = ?, last_mutation_id = NULL, last_mutation_hash = NULL,
                 edit_version = edit_version + 1, content_version = content_version + 1
             WHERE id = ? AND owner_id = ? AND edit_version < ? AND content_version < ?`,
            [
              materialization.title,
              pageId,
              attachmentOwnerId,
              Number.MAX_SAFE_INTEGER,
              Number.MAX_SAFE_INTEGER
            ]
          );
          if (Number(pageUpdate.affectedRows) !== 1) {
            throw new ApiError(
              409,
              "COLLABORATION_MATERIALIZATION_CONFLICT",
              "The canonical page changed before collaboration materialization completed"
            );
          }

          // Do not advance the durable materialization checkpoint until the canonical
          // relational state exactly matches the collaboration document. Checking IDs
          // alone can certify a same-ID row whose content or hierarchy was not persisted
          // as intended. Attachments omitted from Yjs are intentionally retained unless
          // explicitly tombstoned, so verify their retained hierarchy separately.
          const currentPage = await client.queryOne<PageRow>(
            "SELECT * FROM pages WHERE id = ? AND owner_id = ?",
            [pageId, attachmentOwnerId]
          );
          await assertStoredPageResourceBudget(client, pageId, true);
          await assertStoredPageResourceBudget(client, pageId);
          const currentBlocks = await client.query<BlockRow>(
            "SELECT * FROM blocks WHERE page_id = ? ORDER BY COALESCE(parent_block_id, ''), sort_order ASC, id ASC",
            [pageId]
          );
          if (!currentPage) throw notFound("Page");
          const expectedFinalBlockIds = new Set(activeIds);
          for (const row of existingRows) {
            if (row.type === "ATTACHMENT" && !deletedAttachmentIds.has(row.id)) {
              expectedFinalBlockIds.add(row.id);
            }
          }
          assertSharedBlockCount(expectedFinalBlockIds.size);
          const currentBlockIds = new Set(currentBlocks.map((row) => row.id));
          const canonicalBlockSetMatches = currentBlockIds.size === expectedFinalBlockIds.size
            && [...expectedFinalBlockIds].every((blockId) => currentBlockIds.has(blockId));
          const currentBlocksById = new Map(currentBlocks.map((row) => [row.id, row]));
          let canonicalMaterializedStateMatches = currentPage.title === materialization.title;

          for (const block of orderedBlocks) {
            if (!canonicalMaterializedStateMatches) break;
            const current = currentBlocksById.get(block.id);
            if (
              !current
              || current.type !== block.type
              || current.parent_block_id !== block.parentBlockId
              || Number(current.sort_order) !== Number(block.sortOrder)
            ) {
              canonicalMaterializedStateMatches = false;
              break;
            }

            // Attachment payload metadata is owned by the upload route. Collaboration
            // materialization is authoritative only for its hierarchy/order.
            if (block.type === "ATTACHMENT") continue;

            const prepared = prepareBlockContent(block.type, block.markdown, block.metadata);
            const expectedHtml = renderBlockHtml(block.type, prepared.markdown, block.checked, prepared.metadata);
            if (
              current.markdown !== prepared.markdown
              || current.html_cache !== expectedHtml
              || Number(current.checked) !== (block.checked ? 1 : 0)
              || canonicalJsonForComparison(current.metadata) !== canonicalJsonForComparison(prepared.metadata)
            ) {
              canonicalMaterializedStateMatches = false;
              break;
            }
          }

          if (canonicalMaterializedStateMatches) {
            for (const row of existingRows) {
              if (
                row.type !== "ATTACHMENT"
                || deletedAttachmentIds.has(row.id)
                || activeIds.has(row.id)
              ) continue;
              const current = currentBlocksById.get(row.id);
              if (
                !current
                || current.type !== "ATTACHMENT"
                || current.parent_block_id !== row.parent_block_id
                || Number(current.sort_order) !== Number(row.sort_order)
              ) {
                canonicalMaterializedStateMatches = false;
                break;
              }
            }
          }

          if (!canonicalBlockSetMatches || !canonicalMaterializedStateMatches) {
            throw new ApiError(
              409,
              "COLLABORATION_MATERIALIZATION_CONFLICT",
              "The canonical page state did not match the collaboration document"
            );
          }

          const checkpoint = await client.execute<{ affectedRows: number }>(
            `UPDATE page_collaboration_state
             SET materialized_update_id = ?, materialization_version = ?, pending_content_growth = ?,
                 materialized_at = CURRENT_TIMESTAMP(3)
             WHERE page_id = ? AND document_epoch = ?`,
            [
              latestUpdateId,
              currentCollaborationMaterializationVersion,
              attachmentTombstoneBytes(materialization.deletedAttachmentIds),
              pageId,
              body.documentEpoch
            ]
          );
          if (Number(checkpoint.affectedRows) !== 1) {
            throw new ApiError(
              409,
              "COLLABORATION_LINEAGE_CHANGED",
              "The collaboration document was replaced before materialization completed"
            );
          }

          await client.execute("DELETE FROM pending_collaboration_blocks WHERE page_id = ?", [pageId]);
          const versionActors = await loadPageVersionActors(
            client,
            pendingCollaborationActorIds(currentHistory, materializedUpdateId)
          );
          await recordPageVersion(client, {
            pageId,
            actors: versionActors,
            source: "COLLABORATION",
            changes: [
              ...diffPageVersionPage(versionBeforePage, currentPage),
              ...diffPageVersionBlocks(versionBeforeRows, currentBlocks)
            ]
          });
          return {
            applied: true,
            page: currentPage,
            blocks: currentBlocks,
            ownerId: currentPage.owner_id,
            attachmentGeneration,
            materializedUpdateId: latestUpdateId
          };
        });
      }

      await reconcileDeletedAttachmentFiles();
      res.json({
        applied: result.applied,
        documentEpoch: body.documentEpoch,
        materializedUpdateId: result.materializedUpdateId,
        pageVersion: Number(result.page.edit_version ?? 1),
        pageContentVersion: Number(result.page.content_version ?? 1),
        pageUpdatedAt: result.page.updated_at,
        blocks: await toBlocksWithinPageBudget(result.blocks)
      });
    } catch (error) {
      try {
        // The SQL transaction may have committed even when COMMIT acknowledgement
        // was lost. Reconcile against the live canonical rows before surfacing
        // the original error so a successful attachment tombstone cannot strand
        // bytes forever. The helper is generation-scoped and reference-aware,
        // so a rollback or workspace restore keeps any still-live/new-generation file.
        await reconcileDeletedAttachmentFiles();
      } catch (cleanupError) {
        console.error("Failed to reconcile collaboration attachment cleanup after materialization failure", {
          errorName: cleanupError instanceof Error ? cleanupError.name : typeof cleanupError,
          deletedFileCount: deletedFiles.length
        });
      }
      next(error);
    }
  }
);
