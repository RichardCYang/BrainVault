import { createHash } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { hmacKeys } from "../lib/hmac-keys.js";
import { assertHierarchyDepth, maxPageHierarchyDepth } from "../utils/hierarchy.js";
import { db, transaction, type DbClient, type DbValue } from "../lib/db.js";
import { dataTransferResourceLimits } from "../lib/data-transfer-limits.js";
import { assertCurrentAuthSessionBoundary } from "../lib/auth-sessions.js";
import { reserveMediaDownload, workspaceQueryRateLimit } from "../middleware/workspace-read-limits.js";
import { reserveBackupResourceIds } from "../lib/backup-resource-owners.js";
import { createId } from "../lib/id.js";
import { lockUserAttachmentGeneration, removeDeletedAttachmentFiles } from "../lib/attachments.js";
import { renderBlockHtml, sanitizeRenderedBlockHtml } from "../lib/markdown.js";
import { isCurrentAiChatHtmlCache } from "../lib/ai-chat-cache.js";
import { mapPageBlocks, admitPageDeletionSnapshot, admitPageProjection, assertPagesFitSharedDocument, assertStoredPageResourceBudget, assertPageResponseBudget, assertPageRenderBudget } from "../lib/page-resource-limits.js";
import { createMutationRequestHash, isMatchingMutationReplay } from "../lib/mutation.js";
import { assessPageCreateMutationReceipt, type PageCreateMutationReceipt } from "../lib/page-create-mutation.js";
import { assessPageDeleteMutationReceipt, type PageDeleteMutationReceipt } from "../lib/page-delete-mutation.js";
import {
  createPageDeletionSnapshot,
  type PageDeletionSnapshotDeletedComment,
  hasPageDeletionMembershipOutsideCollectionScope,
  hasPageDeletionMembershipOutsideSubtree
} from "../lib/page-delete-snapshot.js";
import {
  assessPageVersionResetMutationReceipt,
  type PageVersionResetMutationReceipt
} from "../lib/page-version-reset-mutation.js";
import { toBlock, toBlocksWithinPageBudget, toPage, toPublicUserFanout, toTag } from "../lib/mappers.js";
import { publicProfileSummaryProjection } from "../lib/public-profile-summary.js";
import {
  assertPageCanAdminister,
  assertPageNotArchived,
  assertPageOwner,
  canAdministerPageAccess,
  getEffectivePageShareCount,
  getPageAccess,
  getPageCollectionId,
  pageSummaryProjection,
  toAccessPayload,
  toCollaborationPayload,
  type CollectionSharePermission,
  type PageAccess,
  type PageAccessRole,
  type PageAccessScope
} from "../lib/page-access.js";
import {
  replacePageSubtreeCollectionMembership,
  setPageCollectionMembershipForCreate
} from "../lib/collection-membership.js";
import {
  disconnectPageCollaborators,
  disconnectPageCollaboratorsForDocumentEpoch
} from "../lib/collaboration-server.js";
import { ensureCollaborationState, getCollaborationState } from "../lib/collaboration-lineage.js";
import { quarantineCollaborationHistoryForOwner } from "../lib/collaboration-quarantine.js";
import {
  isUnsupportedCollaborationMaterializationVersion,
  needsCollaborationMaterialization
} from "../lib/collaboration-protocol.js";
import { ApiError, notFound } from "../lib/http.js";
import { assertWorkspaceIconReference } from "../lib/custom-icons.js";
import { iconMutationValueSchema, isInlineImageIconValue, normalizeIconValue } from "../lib/icon-value.js";
import {
  inspectCustomCoverDataUrl,
  pageCoverPositionSchema,
  pageCoverUrlSchema,
  storedCustomPageCoverSentinel
} from "../lib/page-cover.js";
import { toSqlLikeContainsPattern } from "../lib/sql-like.js";
import {
  diffPageVersionBlocks,
  diffPageVersionPage,
  mapPageVersionDetailRow,
  mapPageVersionListRow,
  recordPageVersion,
  resetPageVersionHistory as resetPageVersionHistoryRecords,
  toPageVersionActor,
  type PageVersionRow
} from "../lib/page-version-history.js";
import { requireRecentAuthentication, requireAuth, requireRequestAuthScope } from "../middleware/auth.js";
import { getValidatedQuery, validate } from "../middleware/validate.js";
import { buildBlockTree } from "../utils/blockTree.js";
import { displayLabelSchema, idParamSchema, requireUser, routeIdSchema, safeVersionSchema } from "../utils/schemas.js";
import type { BlockRow, PageRow, TagRow, UserRow } from "../types/domain.js";
import { assertNoActiveCollaborationWriteLeases } from "../lib/collaboration-write-lease.js";
import {
  createPreDeleteSafetySnapshot,
  deleteSafetySnapshotIdHeader,
  deleteSafetySnapshotOwnerHeader,
  deleteSafetySnapshotSkipHeader,
  pruneAutomaticSnapshots
} from "../lib/workspace-snapshots.js";
import {
  grantDirectPageRecovery,
  grantLegacyYjsPageRecovery,
  preserveRecoveryGrantsForPages
} from "../lib/recovery-candidates.js";

// A backup holds at most this many pages, so a workspace may not grow past it.
const workspaceMaxPages = dataTransferResourceLimits.maxPages;

export const pageRouter = Router();

async function withRawCoverUrlForHistory(client: DbClient, page: PageRow): Promise<PageRow> {
  if (page.cover_url !== storedCustomPageCoverSentinel) return page;
  const raw = await client.queryOne<{ cover_url: string | null }>(
    "SELECT cover_url FROM pages WHERE id = ?",
    [page.id]
  );
  return raw ? { ...page, cover_url: raw.cover_url } : page;
}

pageRouter.use(requireAuth);

const mutationIdSchema = z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/);

const pageListCursorSchema = z.object({
  createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/),
  id: z.string().min(1).max(64)
});

const tagNameSchema = displayLabelSchema(50)
  .transform((name) => name.normalize("NFC").toLowerCase())
  .pipe(z.string().min(1).max(50));

const listPagesQuerySchema = z.object({
  q: z.string().trim().min(1).max(100).optional(),
  archived: z
    .enum(["true", "false", "all"])
    .optional()
    .transform((value) => (value === "all" ? "all" : value ? value === "true" : false)),
  tag: tagNameSchema.optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  compact: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true"),
  navigation: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true")
});

function decodePageListCursor(value: string) {
  try {
    return pageListCursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    throw new ApiError(400, "INVALID_PAGE_CURSOR", "The page cursor is invalid");
  }
}

function encodePageListCursor(row: { id: string; cursor_created_at: string }) {
  return Buffer.from(JSON.stringify({ createdAt: row.cursor_created_at, id: row.id }), "utf8").toString("base64url");
}

const createPageSchema = z.object({
  title: displayLabelSchema(160),
  icon: iconMutationValueSchema.optional(),
  coverUrl: pageCoverUrlSchema.optional(),
  coverPositionX: pageCoverPositionSchema.optional(),
  coverPositionY: pageCoverPositionSchema.optional(),
  parentPageId: routeIdSchema.optional(),
  isCollection: z.boolean().optional().default(false),
  initialMarkdown: z.string().max(20_000).optional(),
  tags: z.array(tagNameSchema).max(20).optional(),
  mutationId: mutationIdSchema.optional()
});

const updatePageSchema = z.object({
  title: displayLabelSchema(160).optional(),
  icon: iconMutationValueSchema.nullable().optional(),
  coverUrl: pageCoverUrlSchema.nullable().optional(),
  coverPositionX: pageCoverPositionSchema.optional(),
  coverPositionY: pageCoverPositionSchema.optional(),
  isArchived: z.boolean().optional(),
  parentPageId: routeIdSchema.nullable().optional(),
  tags: z.array(tagNameSchema).max(20).optional(),
  expectedVersion: safeVersionSchema,
  expectedContentVersion: safeVersionSchema.optional(),
  mutationId: mutationIdSchema.optional()
});

const tagSchema = z.object({
  tags: z.array(tagNameSchema).max(20),
  expectedVersion: safeVersionSchema
});

const deletePageQuerySchema = z.object({
  permanent: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true")
});

const deletePageBodySchema = z
  .object({
    expectedSnapshot: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    expectedVersion: safeVersionSchema.optional(),
    expectedContentVersion: safeVersionSchema.optional(),
    mutationId: mutationIdSchema.optional()
  })
  .prefault({});

const maxUnsignedBigIntString = "18446744073709551615";
const unsignedBigIntStringSchema = z
  .string()
  .max(maxUnsignedBigIntString.length)
  .regex(/^\d+$/)
  .refine(
    (value) => value.length < maxUnsignedBigIntString.length || value <= maxUnsignedBigIntString,
    "Value exceeds an unsigned BIGINT"
  );

const pageVersionListQuerySchema = z.object({
  cursor: unsignedBigIntStringSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50)
});

const pageVersionParamsSchema = z.object({
  pageId: routeIdSchema,
  versionId: unsignedBigIntStringSchema
});

const pageVersionResetSchema = z.object({
  mutationId: mutationIdSchema,
  expectedVersion: safeVersionSchema,
  expectedContentVersion: safeVersionSchema,
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
});

function isDuplicateEntryError(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ER_DUP_ENTRY";
}

async function getPageDeletionWorkspaceGeneration(client: DbClient, ownerId: string) {
  const row = await client.queryOne<{ attachment_generation: number | string | bigint }>(
    "SELECT attachment_generation FROM users WHERE id = ?",
    [ownerId]
  );
  if (!row) throw notFound("Page owner");
  const generation = Number(row.attachment_generation);
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new Error(`Invalid attachment generation for page owner: ${ownerId}`);
  }
  return generation;
}

async function lockPageDeleteUsers(client: DbClient, userIds: string[]) {
  const uniqueIds = [...new Set(userIds)].sort();
  if (!uniqueIds.length) return;
  // A collection administrator and the workspace owner can be different users.
  // Lock every participating user in one deterministic order before any page
  // lock so reciprocal cross-workspace deletes cannot form an A->B / B->A cycle.
  await client.query<{ id: string }>(
    `SELECT id FROM users
     WHERE id IN (${uniqueIds.map(() => "?").join(", ")})
     ORDER BY id ASC
     FOR UPDATE`,
    uniqueIds
  );
}

type PageDeletionPageRow = {
  id: string;
  parent_page_id: string | null;
  edit_version: number;
  content_version: number;
  is_archived: 0 | 1;
  is_collection: 0 | 1;
};

type PageDeletionBlockRow = {
  id: string;
  page_id: string;
  type: string;
  edit_version: number;
};

type PageDeletionCollectionMembershipRow = {
  page_id: string;
  collection_id: string;
};

type PageDeletionShareRow = {
  page_id: string;
  user_id: string;
  permission: string;
  generation: string;
};

type PageDeletionCollaborationRow = {
  page_id: string;
  document_epoch: string;
};

type PageDeletionCustomIconPublicationRow = {
  page_id: string;
  owner_id: string;
  file_path: string;
};

type PageDeletionNavigationCollapsedRow = {
  page_id: string;
};

type PageDeletionNavigationOrderRow = {
  page_id: string;
  sort_order: number;
};

type PageDeletionCommentRow = {
  id: string;
  page_id: string;
  user_id: string;
  edit_version: number;
  body_hash: string;
};

type PageDeletionVersionHistoryRow = {
  id: string;
  page_id: string;
  revision: string;
  row_hash: string;
};

async function getOwnedPageTreeRows(ownerId: string, client: DbClient = db, lock = false) {
  return client.query<PageDeletionPageRow>(
    `SELECT id, parent_page_id, edit_version, content_version, is_archived, is_collection
     FROM pages
     WHERE owner_id = ?
     ORDER BY id ASC${lock ? " FOR UPDATE" : ""}`,
    [ownerId]
  );
}

function getPageSubtreeRows(pageId: string, rows: PageDeletionPageRow[]) {
  const rowById = new Map(rows.map((row) => [row.id, row]));
  if (!rowById.has(pageId)) throw notFound("Page");

  const children = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.parent_page_id) continue;
    const group = children.get(row.parent_page_id) ?? [];
    group.push(row.id);
    children.set(row.parent_page_id, group);
  }

  const ordered: PageDeletionPageRow[] = [];
  const pending = [pageId];
  const visited = new Set<string>();
  while (pending.length) {
    const currentId = pending.pop();
    if (!currentId || visited.has(currentId)) continue;
    visited.add(currentId);
    const current = rowById.get(currentId);
    if (!current) continue;
    ordered.push(current);
    const childIds = children.get(currentId) ?? [];
    for (let index = childIds.length - 1; index >= 0; index -= 1) pending.push(childIds[index]);
  }
  return ordered;
}

async function assertWorkspacePageCapacity(client: DbClient, ownerId: string) {
  const usage = await client.queryOne<{ page_count: number | string }>(
    "SELECT COUNT(*) AS page_count FROM pages WHERE owner_id = ?",
    [ownerId]
  );
  if (Number(usage?.page_count ?? 0) >= workspaceMaxPages) {
    throw new ApiError(
      409,
      "WORKSPACE_PAGE_LIMIT_EXCEEDED",
      "This workspace already has the most pages a backup can hold. Nothing was created."
    );
  }
}

async function assertWorkspaceBlockCapacity(client: DbClient, ownerId: string, additionalBlocks: number) {
  const usage = await client.queryOne<{ block_count: number | string }>(
    "SELECT COUNT(*) AS block_count FROM blocks b INNER JOIN pages p ON p.id = b.page_id WHERE p.owner_id = ?",
    [ownerId]
  );
  if (Number(usage?.block_count ?? 0) + additionalBlocks > dataTransferResourceLimits.maxBlocks) {
    throw new ApiError(
      409,
      "WORKSPACE_BLOCK_LIMIT_EXCEEDED",
      "This workspace already has the most blocks a backup can hold. Nothing was created."
    );
  }
}

/**
 * Every first delegated deletion needs an owner recovery copy, including a
 * single ordinary page. Owner deletions need one for collections or subtrees.
 * These are plain reads; snapshot creation and deletion re-check under locks.
 */
async function needsPreDeleteSafetySnapshot(ownerId: string, actorId: string, mutationId: string, pageId: string) {
  // Receipts are keyed by whoever sent the deletion, the owner or a delegate.
  const replay = await db.queryOne<{ mutation_id: string }>(
    "SELECT mutation_id FROM page_delete_mutations WHERE actor_id = ? AND mutation_id = ?",
    [actorId, mutationId]
  );
  if (replay) return false;
  // An owner hint is only a lock-order hint. Reject strangers/readers/editors
  // before scanning the owner's tree or reserving snapshot writer capacity.
  // Both archive boundaries repeat authorization using current locking reads.
  const access = await getPageAccess(pageId, actorId);
  assertPageCanAdminister(access);
  if (access.page.owner_id !== ownerId) {
    throw new ApiError(409, "PAGE_OWNER_CHANGED", "The page owner changed before deletion completed");
  }
  const rows = await getOwnedPageTreeRows(ownerId);
  const target = rows.find((row) => row.id === pageId);
  if (!target) return false;
  if (actorId !== ownerId) return true;
  return Boolean(target.is_collection) || getPageSubtreeRows(pageId, rows).length > 1;
}

function assertPageParentFromLockedRows(
  pageId: string,
  parentPageId: string | null | undefined,
  rows: PageDeletionPageRow[]
) {
  if (!parentPageId) return;
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const parent = rowById.get(parentPageId);
  if (!parent) {
    throw new ApiError(400, "INVALID_PARENT_PAGE", "Parent page does not exist");
  }
  if (parent.is_archived) {
    throw new ApiError(409, "PARENT_PAGE_ARCHIVED", "Restore the destination page before moving this page");
  }
  const parents = new Map(rows.map((row) => [row.id, row.parent_page_id]));
  parents.set(pageId, parentPageId);
  assertHierarchyDepth(parents, maxPageHierarchyDepth, "PAGE");
  let currentId: string | null = parentPageId;
  const visited = new Set<string>();
  while (currentId) {
    if (rowById.get(currentId)?.is_archived) throw new ApiError(409, "PARENT_PAGE_ARCHIVED", "Restore the destination before moving this page");
    if (currentId === pageId || visited.has(currentId)) {
      throw new ApiError(400, "INVALID_PARENT_PAGE", "Page hierarchy cannot contain a cycle");
    }
    visited.add(currentId);
    currentId = rowById.get(currentId)?.parent_page_id ?? null;
  }
}

async function getPageDeletionBlocks(
  client: DbClient,
  subtreeRows: PageDeletionPageRow[],
  lock = false
) {
  const blocks: PageDeletionBlockRow[] = [];
  for (const page of subtreeRows) {
    const rows = await client.query<PageDeletionBlockRow>(
      `SELECT id, page_id, type, edit_version
       FROM blocks
       WHERE page_id = ?
       ORDER BY id ASC${lock ? " FOR UPDATE" : ""}`,
      [page.id]
    );
    blocks.push(...rows);
  }
  return blocks;
}

async function getPageDeletionCollectionMemberships(
  client: DbClient,
  subtreeRows: PageDeletionPageRow[],
  lock = false
) {
  const pageIds = [...new Set(subtreeRows.map((page) => page.id).filter(Boolean))].sort();
  const membershipsByPageId = new Map<string, PageDeletionCollectionMembershipRow>();
  const remember = (rows: PageDeletionCollectionMembershipRow[]) => {
    for (const row of rows) {
      // page_id is the table's primary key, so it safely de-duplicates rows
      // returned by both the forward and reverse foreign-key lookups.
      membershipsByPageId.set(row.page_id, row);
    }
  };

  for (let offset = 0; offset < pageIds.length; offset += 500) {
    const group = pageIds.slice(offset, offset + 500);
    const pageRows = await client.query<PageDeletionCollectionMembershipRow>(
      `SELECT page_id, collection_id
       FROM page_collection_memberships
       WHERE page_id IN (${group.map(() => "?").join(", ")})
       ORDER BY page_id ASC, collection_id ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    remember(pageRows);

    // The membership table also cascades on collection_id. Read that reverse
    // edge so deleting a collection can never silently mutate a surviving page
    // whose stale or inconsistent membership points at the deleted subtree.
    const collectionRows = await client.query<PageDeletionCollectionMembershipRow>(
      `SELECT page_id, collection_id
       FROM page_collection_memberships
       WHERE collection_id IN (${group.map(() => "?").join(", ")})
       ORDER BY collection_id ASC, page_id ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    remember(collectionRows);
  }
  return [...membershipsByPageId.values()];
}

function assertPageDeletionMembershipClosure(
  subtreeRows: PageDeletionPageRow[],
  memberships: PageDeletionCollectionMembershipRow[]
) {
  if (!hasPageDeletionMembershipOutsideSubtree(subtreeRows, memberships)) return;
  // Do not disclose the surviving page id: the malformed relation can cross a
  // workspace boundary, and the caller is authorized only for this subtree.
  throw new ApiError(
    409,
    "PAGE_EDIT_CONFLICT",
    "The page collection membership graph changed or is inconsistent. Nothing was deleted."
  );
}

function assertPageDeletionAuthorizationScope(
  access: Pick<PageAccess, "role" | "scope" | "collectionId" | "collectionArchived">,
  subtreeRows: PageDeletionPageRow[],
  memberships: PageDeletionCollectionMembershipRow[]
) {
  if (access.role !== "ADMIN") return;
  if (access.collectionArchived) throw new ApiError(409, "PAGE_ARCHIVED", "Restore the collection before deleting a member page");
  // A delegated collection grant authorizes member-page administration, not
  // destruction of the container that defines the grant's own security scope.
  if (access.collectionId && subtreeRows.some((page) => page.id === access.collectionId)) {
    throw new ApiError(403, "COLLECTION_OWNER_REQUIRED", "Only the workspace owner can permanently delete a collection root");
  }
  if (
    access.scope === "COLLECTION"
    && access.collectionId
    && !hasPageDeletionMembershipOutsideCollectionScope(
      subtreeRows,
      memberships,
      access.collectionId
    )
  ) {
    return;
  }

  // A collection administrator is authorized only for pages materialized in
  // that collection. Fail closed if a malformed/legacy parent edge would pull
  // a differently scoped descendant into the hierarchy-based delete subtree.
  throw new ApiError(
    409,
    "PAGE_EDIT_CONFLICT",
    "The page collection membership graph changed or is inconsistent. Nothing was deleted."
  );
}

function hasPageMoveMembershipOutsideSourceScope(
  subtreeRows: PageDeletionPageRow[],
  memberships: PageDeletionCollectionMembershipRow[],
  collectionId: string | null
) {
  if (collectionId) {
    return hasPageDeletionMembershipOutsideCollectionScope(
      subtreeRows,
      memberships,
      collectionId
    );
  }

  const subtreeIds = new Set(subtreeRows.map((row) => row.id));
  return memberships.some((membership) => subtreeIds.has(membership.page_id));
}

function assertPageMoveAuthorizationScope(
  access: { role: PageAccessRole; scope: PageAccessScope; collectionId: string | null },
  subtreeRows: PageDeletionPageRow[],
  memberships: PageDeletionCollectionMembershipRow[]
) {
  if (
    hasPageMoveMembershipOutsideSourceScope(
      subtreeRows,
      memberships,
      access.collectionId
    )
  ) {
    // Even an owner move must fail closed here. The later collaboration fence
    // derives each descendant's pre-move sharing state from this source
    // collection id, so a mixed/legacy subtree could otherwise skip
    // materialization, active-write, and recovery-grant protection for a
    // differently materialized descendant before its scope is rewritten.
    throw new ApiError(
      409,
      "PAGE_EDIT_CONFLICT",
      "The page collection membership graph changed or is inconsistent. Nothing was moved."
    );
  }

  if (access.role !== "ADMIN") return;
  if (access.scope === "COLLECTION" && access.collectionId) return;

  // Collection administrators must also remain inside the collection that
  // authorized the mutation.
  throw new ApiError(
    409,
    "PAGE_EDIT_CONFLICT",
    "The page collection membership graph changed or is inconsistent. Nothing was moved."
  );
}

async function getPageDeletionShares(
  client: DbClient,
  subtreeRows: PageDeletionPageRow[],
  lock = false
) {
  const shares: PageDeletionShareRow[] = [];
  for (const page of subtreeRows) {
    const rows = await client.query<PageDeletionShareRow>(
      `SELECT page_id, user_id, permission, generation
       FROM page_shares
       WHERE page_id = ?
       ORDER BY user_id ASC${lock ? " FOR UPDATE" : ""}`,
      [page.id]
    );
    // collection_shares cascades directly through collection_id -> pages(id).
    // A legacy/inconsistent collection can be missing its self-membership row,
    // so collection-root grants must not depend on the membership join or a
    // stale deletion snapshot could miss a newly committed cascading grant.
    const collectionRows = page.is_collection
      ? await client.query<PageDeletionShareRow>(
          `SELECT cs.collection_id AS page_id, cs.user_id,
                  CONCAT('COLLECTION:', cs.permission) AS permission, cs.generation
           FROM collection_shares cs
           WHERE cs.collection_id = ?
           ORDER BY cs.user_id ASC, cs.permission ASC${lock ? " FOR UPDATE" : ""}`,
          [page.id]
        )
      : await client.query<PageDeletionShareRow>(
          `SELECT pcm.page_id, cs.user_id,
                  CONCAT('COLLECTION:', cs.permission) AS permission, cs.generation
           FROM page_collection_memberships pcm
           INNER JOIN collection_shares cs ON cs.collection_id = pcm.collection_id
           WHERE pcm.page_id = ?
           ORDER BY cs.user_id ASC, cs.permission ASC${lock ? " FOR UPDATE" : ""}`,
          [page.id]
        );
    shares.push(...rows, ...collectionRows);
  }
  return shares;
}

async function getPageDeletionCollaborationStates(
  client: DbClient,
  subtreeRows: PageDeletionPageRow[],
  lock = false
) {
  const pageIds = [...new Set(subtreeRows.map((page) => page.id).filter(Boolean))];
  const states: PageDeletionCollaborationRow[] = [];
  for (let offset = 0; offset < pageIds.length; offset += 500) {
    const group = pageIds.slice(offset, offset + 500);
    const rows = await client.query<PageDeletionCollaborationRow>(
      `SELECT page_id, document_epoch
       FROM page_collaboration_state
       WHERE page_id IN (${group.map(() => "?").join(", ")})
       ORDER BY page_id ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    states.push(...rows);
  }
  return states;
}

async function getPageDeletionCustomIconPublications(
  client: DbClient,
  subtreeRows: PageDeletionPageRow[],
  lock = false
) {
  const pageIds = [...new Set(subtreeRows.map((page) => page.id).filter(Boolean))];
  const publications: PageDeletionCustomIconPublicationRow[] = [];
  for (let offset = 0; offset < pageIds.length; offset += 500) {
    const group = pageIds.slice(offset, offset + 500);
    const rows = await client.query<PageDeletionCustomIconPublicationRow>(
      `SELECT page_id, owner_id, file_path
       FROM custom_icon_page_publications
       WHERE page_id IN (${group.map(() => "?").join(", ")})
       ORDER BY page_id ASC, owner_id ASC, file_path ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    publications.push(...rows);
  }
  return publications;
}

async function getPageDeletionOwnerNavigationPreferences(
  client: DbClient,
  subtreeRows: PageDeletionPageRow[],
  ownerId: string,
  lock = false
) {
  const pageIds = [...new Set(subtreeRows.map((page) => page.id).filter(Boolean))];
  const collapsed: PageDeletionNavigationCollapsedRow[] = [];
  const order: PageDeletionNavigationOrderRow[] = [];
  for (let offset = 0; offset < pageIds.length; offset += 500) {
    const group = pageIds.slice(offset, offset + 500);
    const placeholders = group.map(() => "?").join(", ");
    const collapsedRows = await client.query<PageDeletionNavigationCollapsedRow>(
      `SELECT page_id
       FROM user_navigation_collapsed_pages
       WHERE user_id = ? AND page_id IN (${placeholders})
       ORDER BY page_id ASC${lock ? " FOR UPDATE" : ""}`,
      [ownerId, ...group]
    );
    const orderRows = await client.query<PageDeletionNavigationOrderRow>(
      `SELECT page_id, sort_order
       FROM user_navigation_page_order
       WHERE user_id = ? AND page_id IN (${placeholders})
       ORDER BY page_id ASC${lock ? " FOR UPDATE" : ""}`,
      [ownerId, ...group]
    );
    collapsed.push(...collapsedRows);
    order.push(...orderRows);
  }
  return { collapsed, order };
}

async function getPageDeletionComments(
  client: DbClient,
  subtreeRows: PageDeletionPageRow[],
  lock = false
) {
  const pageIds = [...new Set(subtreeRows.map((page) => page.id).filter(Boolean))];
  const comments: PageDeletionCommentRow[] = [];
  for (let offset = 0; offset < pageIds.length; offset += 500) {
    const group = pageIds.slice(offset, offset + 500);
    const rows = await client.query<PageDeletionCommentRow>(
      `SELECT id, page_id, user_id, edit_version, SHA2(body, 256) AS body_hash
       FROM page_comments
       WHERE page_id IN (${group.map(() => "?").join(", ")})
       ORDER BY page_id ASC, id ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    comments.push(...rows);
  }
  return comments;
}

// Recovery rows cascade too. Bind them to the confirmation without revealing
// their contents or counting them as visible comments in the preview.
async function getPageDeletionDeletedComments(
  client: DbClient,
  subtreeRows: PageDeletionPageRow[],
  lock = false
) {
  const pageIds = [...new Set(subtreeRows.map((page) => page.id))];
  const deleted: PageDeletionSnapshotDeletedComment[] = [];
  for (let offset = 0; offset < pageIds.length; offset += 500) {
    const group = pageIds.slice(offset, offset + 500);
    const rows = await client.query<PageDeletionSnapshotDeletedComment>(
      `SELECT id, page_id,
              SHA2(JSON_ARRAY(user_id, SHA2(body, 256), CAST(edit_version AS CHAR),
                DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f'),
                DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s.%f'),
                deleted_by, DATE_FORMAT(deleted_at, '%Y-%m-%d %H:%i:%s.%f')), 256) AS row_hash
       FROM page_comment_deletions
       WHERE page_id IN (${group.map(() => "?").join(", ")})
       ORDER BY page_id ASC, id ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    deleted.push(...rows);
  }
  return deleted;
}

async function getPageDeletionVersionHistory(
  client: DbClient,
  subtreeRows: PageDeletionPageRow[],
  lock = false
) {
  const pageIds = [...new Set(subtreeRows.map((page) => page.id).filter(Boolean))];
  const versions: PageDeletionVersionHistoryRow[] = [];
  for (let offset = 0; offset < pageIds.length; offset += 500) {
    const group = pageIds.slice(offset, offset + 500);
    const rows = await client.query<PageDeletionVersionHistoryRow>(
      `SELECT CAST(id AS CHAR) AS id,
              page_id,
              CAST(revision AS CHAR) AS revision,
              SHA2(
                JSON_ARRAY(
                  CAST(id AS CHAR),
                  page_id,
                  CAST(revision AS CHAR),
                  CAST(page_edit_version AS CHAR),
                  CAST(page_content_version AS CHAR),
                  actors,
                  source,
                  CAST(change_count AS CHAR),
                  change_summary,
                  changes,
                  DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f')
                ),
                256
              ) AS row_hash
       FROM page_versions
       WHERE page_id IN (${group.map(() => "?").join(", ")})
       ORDER BY page_id ASC, id ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    versions.push(...rows);
  }
  return versions;
}

function assertPageDeletionSnapshot(
  expectedSnapshot: string,
  pages: PageDeletionPageRow[],
  blocks: PageDeletionBlockRow[],
  shares: PageDeletionShareRow[],
  collaborationStates: PageDeletionCollaborationRow[],
  customIconPublications: PageDeletionCustomIconPublicationRow[],
  ownerNavigationCollapsed: PageDeletionNavigationCollapsedRow[],
  ownerNavigationOrder: PageDeletionNavigationOrderRow[],
  comments: PageDeletionCommentRow[],
  deletedComments: PageDeletionSnapshotDeletedComment[],
  collectionMemberships: PageDeletionCollectionMembershipRow[],
  versionHistory: PageDeletionVersionHistoryRow[],
  workspaceOwnerId: string,
  workspaceGeneration: number
) {
  if (
    createPageDeletionSnapshot(
      hmacKeys.pageDeletion,
      pages,
      blocks,
      shares,
      collaborationStates,
      comments,
      collectionMemberships,
      versionHistory,
      { ownerId: workspaceOwnerId, generation: workspaceGeneration },
      customIconPublications,
      ownerNavigationCollapsed,
      ownerNavigationOrder,
      deletedComments
    ) === expectedSnapshot
  ) return;
  throw new ApiError(
    409,
    "PAGE_EDIT_CONFLICT",
    "This page subtree changed in another session. It was not deleted."
  );
}

async function assertPageDeleteReplayNotSuperseded(client: DbClient, pageIds: readonly string[]) {
  const uniquePageIds = [...new Set(pageIds.filter(Boolean))];
  for (let offset = 0; offset < uniquePageIds.length; offset += 500) {
    const group = uniquePageIds.slice(offset, offset + 500);
    const rows = await client.query<{ id: string }>(
      `SELECT id FROM pages
       WHERE id IN (${group.map(() => "?").join(", ")})
       FOR UPDATE`,
      group
    );
    if (!rows.length) continue;
    throw new ApiError(
      409,
      "PAGE_DELETE_REPLAY_SUPERSEDED",
      "This deletion was already completed for an older page generation. A page with the same id now exists and was not deleted. Refresh before deleting again."
    );
  }
}

async function archiveScopePageIds(client: DbClient, page: Pick<PageRow, "id" | "is_collection">) {
  if (!page.is_collection) return [page.id];
  const members = await client.query<{ page_id: string }>(
    "SELECT page_id FROM page_collection_memberships WHERE collection_id = ? AND page_id <> ? ORDER BY page_id FOR UPDATE",
    [page.id, page.id]
  );
  return [page.id, ...members.map((row) => row.page_id)];
}

async function disconnectArchivedPageCollaboratorsIfCurrent(
  pageId: string,
  ownerId: string,
  archivedVersion: number
) {
  try {
    await transaction(async (client) => {
      // Keep the generation check and process-local room invalidation under the
      // same page-row lock. Without the lock, the SELECT can observe the
      // archived generation, a concurrent restore can commit, and this stale
      // handler can then disconnect collaborators from the restored page.
      const currentPage = await client.queryOne<Pick<PageRow, "is_archived" | "edit_version" | "is_collection">>(
        `SELECT is_archived, edit_version, is_collection
         FROM pages
         WHERE id = ? AND owner_id = ?
         FOR UPDATE`,
        [pageId, ownerId]
      );
      if (
        !currentPage
        || !currentPage.is_archived
        || Number(currentPage.edit_version ?? 1) !== archivedVersion
      ) {
        return;
      }

      // Restore and collaboration-session admission both need this page row.
      // They cannot cross this synchronous disconnect until the lock releases.
      for (const id of await archiveScopePageIds(client, { id: pageId, is_collection: currentPage.is_collection })) {
        disconnectPageCollaborators(id, "Page was archived");
      }
    });
  } catch (error) {
    // A failed post-COMMIT verification must not guess that this page id still
    // denotes the archived generation; skipping the disconnect is safer than
    // evicting collaborators from a page that may already have been restored.
    console.error("Failed to verify archived page before disconnecting collaborators", { pageId, error });
  }
}

type PageCollaborationDocumentEpoch = {
  pageId: string;
  documentEpoch: string;
};

async function getPageCollaborationDocumentEpochs(
  client: DbClient,
  pageIds: readonly string[],
  { lock = false }: { lock?: boolean } = {}
): Promise<PageCollaborationDocumentEpoch[]> {
  const uniquePageIds = [...new Set(pageIds.filter(Boolean))].sort();
  const lineages: PageCollaborationDocumentEpoch[] = [];
  for (let offset = 0; offset < uniquePageIds.length; offset += 500) {
    const group = uniquePageIds.slice(offset, offset + 500);
    const rows = await client.query<{ page_id: string; document_epoch: string }>(
      `SELECT page_id, document_epoch
       FROM page_collaboration_state
       WHERE page_id IN (${group.map(() => "?").join(", ")})
       ORDER BY page_id ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    lineages.push(...rows.map((row) => ({
      pageId: row.page_id,
      documentEpoch: row.document_epoch
    })));
  }
  return lineages;
}

async function assertCollaborationMaterialized(client: DbClient, pageIds: string[]) {
  for (const pageId of pageIds) {
    // These must be locking/current reads, not plain consistent reads. Permanent
    // subtree deletion can establish a REPEATABLE READ snapshot while authorizing
    // the root, then wait for a descendant page lock behind a collaboration write.
    // Once every descendant page row is locked, a plain SELECT could still read
    // the older snapshot and miss that now-committed durable Yjs update.
    const state = await client.queryOne<{
      materialized_update_id: number | bigint | null;
      materialization_version: number | bigint | null;
    }>(
      `SELECT materialized_update_id, materialization_version
       FROM page_collaboration_state
       WHERE page_id = ?
       FOR UPDATE`,
      [pageId]
    );
    const latestUpdate = await client.queryOne<{ latest_update_id: number | bigint | null }>(
      `SELECT id AS latest_update_id
       FROM page_yjs_updates
       WHERE page_id = ?
       ORDER BY id DESC
       LIMIT 1
       FOR UPDATE`,
      [pageId]
    );
    const latestUpdateId = Number(latestUpdate?.latest_update_id ?? 0);
    const materializedUpdateId = Number(state?.materialized_update_id ?? 0);
    const materializationVersion = Number(state?.materialization_version ?? 0);
    if (
      !Number.isSafeInteger(latestUpdateId)
      || latestUpdateId < 0
      || !Number.isSafeInteger(materializedUpdateId)
      || materializedUpdateId < 0
      || !Number.isSafeInteger(materializationVersion)
      || materializationVersion < 0
    ) {
      throw new ApiError(
        500,
        "INVALID_COLLABORATION_STATE",
        "Collaboration update id exceeded the supported range"
      );
    }
    if (isUnsupportedCollaborationMaterializationVersion(materializationVersion)) {
      throw new ApiError(
        409,
        "COLLABORATION_MATERIALIZATION_VERSION_UNSUPPORTED",
        "This collaboration state was written by a newer BrainVault version. Upgrade this server before archiving or deleting the page.",
        { pageId, materializationVersion }
      );
    }
    if (needsCollaborationMaterialization({
      latestUpdateId,
      materializedUpdateId,
      materializationVersion
    })) {
      throw new ApiError(
        409,
        "COLLABORATION_CHANGES_PENDING",
        "Synchronize the latest collaborative edits before archiving or deleting this page",
        { pageId, latestUpdateId, materializedUpdateId, materializationVersion }
      );
    }
  }
}

type PageCreateParentAdmission = Readonly<{
  pageId: string;
  ownerId: string;
  ownerWorkspaceGeneration: number;
  collectionId: string | null;
  shareGeneration: string | null;
}>;

async function capturePageCreateParentAdmission(
  parentPageId: string | null | undefined,
  userId: string
): Promise<PageCreateParentAdmission | null> {
  if (!parentPageId) return null;
  // Capture the page, owner workspace generation, collection membership, and
  // effective administrator grant in one statement. The owner generation is
  // authoritative even if a restore recreates stable page/share identifiers.
  const row = await db.queryOne<{
    page_id: string;
    owner_id: string;
    attachment_generation: number | bigint | string;
    collection_id: string | null;
    collection_permission: CollectionSharePermission | null;
    share_generation: string | null;
  }>(
    `SELECT p.id AS page_id,
            p.owner_id,
            u.attachment_generation,
            pcm.collection_id,
            cs.permission AS collection_permission,
            cs.generation AS share_generation
     FROM pages p
     INNER JOIN users u ON u.id = p.owner_id
     LEFT JOIN page_collection_memberships pcm ON pcm.page_id = p.id
     LEFT JOIN collection_shares cs
       ON cs.collection_id = pcm.collection_id AND cs.user_id = ?
     WHERE p.id = ?`,
    [userId, parentPageId]
  );
  if (!row || row.page_id !== parentPageId) return null;
  if (row.owner_id !== userId && row.collection_permission !== "ADMIN") return null;
  const ownerWorkspaceGeneration = Number(row.attachment_generation);
  if (!Number.isSafeInteger(ownerWorkspaceGeneration) || ownerWorkspaceGeneration < 1) {
    throw new Error(`Invalid workspace generation for page owner: ${row.owner_id}`);
  }
  return Object.freeze({
    pageId: row.page_id,
    ownerId: row.owner_id,
    ownerWorkspaceGeneration,
    collectionId: row.collection_id,
    shareGeneration: row.owner_id === userId ? null : row.share_generation
  });
}

async function assertPageCreateOwnerWorkspaceGeneration(
  admission: PageCreateParentAdmission | null,
  actorId: string,
  client: DbClient
) {
  if (!admission || admission.ownerId === actorId) return;
  const currentGeneration = await lockUserAttachmentGeneration(client, admission.ownerId);
  if (currentGeneration === undefined) throw notFound("Page");
  if (currentGeneration === admission.ownerWorkspaceGeneration) return;
  throw new ApiError(
    409,
    "WORKSPACE_RESTORED",
    "The page owner's workspace was restored while this page was being created. Refresh before retrying."
  );
}

function assertPageCreateParentAdmission(
  admission: PageCreateParentAdmission | null,
  currentAccess: PageAccess
) {
  if (
    admission
    && admission.pageId === currentAccess.page.id
    && admission.ownerId === currentAccess.page.owner_id
    && admission.collectionId === currentAccess.collectionId
    && admission.shareGeneration === currentAccess.shareGeneration
  ) return;
  throw new ApiError(
    409,
    "PAGE_CREATE_ACCESS_CHANGED",
    "The destination access changed while this page was being created. Refresh before retrying."
  );
}

type PageAdministrationMutationAdmission = Readonly<{
  ownerId: string;
  ownerWorkspaceGeneration: number;
  collectionId: string | null;
  shareGeneration: string | null;
}>;

async function capturePageAdministrationMutationAdmission(
  pageId: string,
  userId: string
): Promise<PageAdministrationMutationAdmission> {
  // Capture the owner workspace lineage and the exact administrator grant in
  // one statement. A restore can legitimately recreate the same stable page,
  // membership, version, and share-generation identifiers.
  const row = await db.queryOne<{
    id: string;
    owner_id: string;
    attachment_generation: number | bigint | string;
    collection_id: string | null;
    collection_permission: CollectionSharePermission | null;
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

  if (row.owner_id !== userId) {
    if (!row.collection_permission && !row.direct_share_user_id) throw notFound("Page");
    if (row.collection_permission !== "ADMIN") {
      throw new ApiError(403, "PAGE_ADMIN_REQUIRED", "Administrator permission is required for this operation");
    }
    if (!row.collection_share_generation) {
      throw new Error(`Missing collection administrator generation for page: ${pageId}`);
    }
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

async function assertPageAdministrationOwnerWorkspaceGeneration(
  admission: PageAdministrationMutationAdmission,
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
    "The page owner's workspace was restored while this page administration request was in progress. Refresh before retrying."
  );
}

function assertPageAdministrationMutationAdmission(
  admission: PageAdministrationMutationAdmission,
  actorId: string,
  currentAccess: PageAccess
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
    "PAGE_ADMIN_ACCESS_CHANGED",
    "Page administration access changed while this request was in progress. Refresh before retrying."
  );
}

async function assertOwnedParentPage(
  parentPageId: string | null | undefined,
  ownerId: string,
  client: DbClient = db,
  lock = false
) {
  if (!parentPageId) return null;
  let access;
  try {
    access = await getPageAccess(parentPageId, ownerId, client, { lockPage: lock });
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 404) {
      throw new ApiError(400, "INVALID_PARENT_PAGE", "Parent page does not exist");
    }
    throw error;
  }
  assertPageCanAdminister(access, "Administrator permission is required to add pages here");
  if (access.page.is_archived) {
    throw new ApiError(409, "PARENT_PAGE_ARCHIVED", "Restore the destination page before creating a subpage");
  }
  const rows = await client.query<{ id: string; parent_page_id: string | null }>(
    "SELECT id, parent_page_id FROM pages WHERE owner_id = ?", [access.page.owner_id]
  );
  const parents = new Map(rows.map((row) => [row.id, row.parent_page_id]));
  parents.set("\u0000new-page", parentPageId);
  assertHierarchyDepth(parents, maxPageHierarchyDepth, "PAGE");
  return access.page;
}

async function getPageTags(pageId: string, client: DbClient = db) {
  const rows = await client.query<TagRow>(
    `SELECT t.* FROM tags t
     INNER JOIN page_tags pt ON pt.tag_id = t.id
     WHERE pt.page_id = ?
     ORDER BY t.name ASC`,
    [pageId]
  );
  return rows.map(toTag);
}

// The tag ID and creation time belong to the owner's entire workspace.
function pageTagsForRole(tags: ReturnType<typeof toTag>[], role: PageAccessRole) {
  return role === "OWNER" ? tags : tags.map(({ name }) => ({ name }));
}

type PageListRow = PageRow & {
  cursor_created_at: string;
  block_count?: number | bigint | string;
  child_count?: number | bigint | string;
};

type PageListAccessMetadataRow = {
  page_id: string;
  collection_id: string;
  collection_permission: CollectionSharePermission | null;
  collection_generation: string | null;
  collection_archived?: number | boolean | null;
};

type PageListShareCountRow = {
  page_id: string;
  direct_generation: string | null;
  share_count: number | bigint | string;
};

type PageListTagRow = TagRow & { page_id: string };

type PageListOwnerRow = Pick<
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

async function buildPageListSummaries(
  client: DbClient,
  pageRows: PageListRow[],
  userId: string,
  { compact = false, omitTags = false }: { compact?: boolean; omitTags?: boolean } = {}
) {
  if (!pageRows.length) return [];

  const pageIds = pageRows.map((row) => row.id);
  const placeholders = pageIds.map(() => "?").join(", ");

  // Resolve collection membership and the current user's collection grant once
  // for the whole batch. The list WHERE clause already proves direct-page access,
  // so a non-owner without a collection grant is necessarily a direct editor.
  const accessRows = await client.query<PageListAccessMetadataRow>(
    `SELECT pcm.page_id, pcm.collection_id, cs.permission AS collection_permission,
            cs.generation AS collection_generation,
            COALESCE(col.is_archived, 0) AS collection_archived
     FROM page_collection_memberships pcm
     LEFT JOIN pages col ON col.id = pcm.collection_id
     LEFT JOIN collection_shares cs
       ON cs.collection_id = pcm.collection_id AND cs.user_id = ?
     WHERE pcm.page_id IN (${placeholders})`,
    [userId, ...pageIds]
  );
  const accessByPageId = new Map(accessRows.map((row) => [row.page_id, row]));

  // Collaboration status is the union of direct page editors and collection
  // members. Aggregate it for the complete page batch instead of issuing one
  // COUNT query per page.
  const shareCountRows = await client.query<PageListShareCountRow>(
    `SELECT effective_shares.page_id, COUNT(DISTINCT effective_shares.user_id) AS share_count,
            MAX(effective_shares.direct_generation) AS direct_generation
     FROM (
       SELECT ps.page_id, ps.user_id, IF(ps.user_id = ?, ps.generation, NULL) AS direct_generation
       FROM page_shares ps
       WHERE ps.permission = 'EDIT' AND ps.page_id IN (${placeholders})
       UNION ALL
       SELECT pcm.page_id, cs.user_id, NULL AS direct_generation
       FROM page_collection_memberships pcm
       INNER JOIN collection_shares cs ON cs.collection_id = pcm.collection_id
       WHERE pcm.page_id IN (${placeholders})
     ) effective_shares
     GROUP BY effective_shares.page_id`,
    [userId, ...pageIds, ...pageIds]
  );
  const shareCountByPageId = new Map(
    shareCountRows.map((row) => [row.page_id, row])
  );

  const tagsByPageId = new Map<string, ReturnType<typeof toTag>[]>();
  if (!omitTags) {
    // Preserve the historical per-page tag ordering for compact and default API
    // responses. The internal navigation scan can explicitly omit this relation
    // because tag filtering is already applied by the page-list WHERE clause.
    const tagRows = await client.query<PageListTagRow>(
      `SELECT pt.page_id, t.id, t.name, t.created_at
       FROM page_tags pt
       INNER JOIN tags t ON t.id = pt.tag_id
       WHERE pt.page_id IN (${placeholders})
       ORDER BY pt.page_id ASC, t.name ASC`,
      pageIds
    );
    for (const row of tagRows) {
      const tags = tagsByPageId.get(row.page_id) ?? [];
      tags.push(toTag(row));
      tagsByPageId.set(row.page_id, tags);
    }
  }

  // The workspace navigation never renders owner profile data. In compact mode
  // omit it entirely so a large avatar is not duplicated once per page. The
  // default API response remains backward compatible and includes owner data.
  const ownerById = new Map<string, ReturnType<typeof toPublicUserFanout>>();
  if (!compact) {
    const ownerIds = [...new Set(pageRows.map((row) => row.owner_id))];
    const ownerPlaceholders = ownerIds.map(() => "?").join(", ");
    const ownerRows = await client.query<PageListOwnerRow>(
      `SELECT ${publicProfileSummaryProjection()}
       FROM users
       WHERE id IN (${ownerPlaceholders})`,
      ownerIds
    );
    for (const owner of ownerRows) ownerById.set(owner.id, toPublicUserFanout(owner));
  }

  return pageRows.map((row) => {
    const accessMetadata = accessByPageId.get(row.id);
    const collectionId = accessMetadata?.collection_id ?? null;
    const collectionPermission = accessMetadata?.collection_permission ?? null;
    let role: PageAccessRole;
    let scope: PageAccessScope;

    if (row.owner_id === userId) {
      role = "OWNER";
      scope = "OWNER";
    } else if (collectionPermission) {
      scope = "COLLECTION";
      role = collectionPermission === "ADMIN"
        ? "ADMIN"
        : collectionPermission === "WRITE"
          ? "EDITOR"
          : "READER";
    } else {
      // The list membership predicate only admits this branch when a direct
      // EDIT grant exists and no collection grant overrides it.
      role = "EDITOR";
      scope = "PAGE";
    }

    const effectiveRow = Boolean(accessMetadata?.collection_archived) ? { ...row, is_archived: 1 as const } : row;
    const page = toPage(effectiveRow);
    if (scope === "PAGE") page.parentPageId = null;
    const shares = shareCountByPageId.get(row.id);
    const shareCount = Number(shares?.share_count ?? 0);
    const result = {
      ...page,
      access: toAccessPayload({
        page: row, role, scope, collectionId, collectionPermission,
        shareGeneration: scope === "COLLECTION" ? accessMetadata?.collection_generation
          : scope === "PAGE" ? shares?.direct_generation : null
      }),
      collaboration: toCollaborationPayload({ shareCount }),
      tags: pageTagsForRole(tagsByPageId.get(row.id) ?? [], role)
    };

    if (compact) return result;
    const owner = ownerById.get(row.owner_id);
    if (!owner) throw notFound("Page owner");
    return {
      ...result,
      owner,
      counts: {
        blocks: Number(row.block_count ?? 0),
        children: Number(row.child_count ?? 0)
      }
    };
  });
}

async function replaceTags(
  client: DbClient, ownerId: string, pageId: string, tagNames: string[], previous: readonly { id: string }[] = []
) {
  const uniqueNames = [...new Set(tagNames)];
  await client.execute("DELETE FROM page_tags WHERE page_id = ?", [pageId]);

  let tagCountDelta = 0;
  for (const name of uniqueNames) {
    const inserted = await client.execute("INSERT IGNORE INTO tags (id, owner_id, name) VALUES (?, ?, ?)", [createId("tag"), ownerId, name]);
    tagCountDelta += inserted.affectedRows;
    // INSERT IGNORE uses current duplicate-key checks, while an ordinary SELECT under
    // REPEATABLE READ can still be pinned to an older read view. Use a locking/current
    // read so a tag concurrently created after this transaction snapshot is not lost.
    const tag = await client.queryOne<TagRow>("SELECT * FROM tags WHERE owner_id = ? AND name = ? FOR UPDATE", [ownerId, name]);
    if (!tag || tag.name !== name) throw new ApiError(409, "TAG_NAME_CONFLICT", "Tag name could not be stored exactly");
    await client.execute("INSERT IGNORE INTO page_tags (page_id, tag_id) VALUES (?, ?)", [pageId, tag.id]);
  }
  for (let offset = 0; offset < previous.length; offset += 500) {
    const batch = previous.slice(offset, offset + 500);
    const deleted = await client.execute(
      `DELETE FROM tags WHERE owner_id = ? AND id IN (${batch.map(() => "?").join(", ")})
       AND NOT EXISTS (SELECT 1 FROM page_tags pt WHERE pt.tag_id = tags.id)`,
      [ownerId, ...batch.map((tag) => tag.id)]
    );
    tagCountDelta -= deleted.affectedRows;
  }
  return tagCountDelta;
}

async function getBlocks(pageId: string, client: DbClient = db) {
  await assertStoredPageResourceBudget(client, pageId);
  const rows = await client.query<BlockRow>(
    "SELECT * FROM blocks WHERE page_id = ? ORDER BY COALESCE(parent_block_id, ''), sort_order ASC, id ASC",
    [pageId]
  );
  return toBlocksWithinPageBudget(rows);
}

async function getPageResponse(pageId: string, userId: string, client: DbClient = db) {
  const access = await getPageAccess(pageId, userId, client);
  const childRows = await client.query<PageRow>(
    `SELECT ${pageSummaryProjection("c")} FROM pages c
     WHERE c.parent_page_id = ?
       AND (c.owner_id = ? OR EXISTS (
         SELECT 1 FROM page_shares child_share
         WHERE child_share.page_id = c.id AND child_share.user_id = ? AND child_share.permission = 'EDIT'
       ) OR EXISTS (
         SELECT 1
         FROM page_collection_memberships child_membership
         INNER JOIN collection_shares child_collection_share
           ON child_collection_share.collection_id = child_membership.collection_id
          AND child_collection_share.user_id = ?
         WHERE child_membership.page_id = c.id
       ))
     ORDER BY c.updated_at DESC`,
    [pageId, userId, userId, userId]
  );
  const page = toPage(access.page);
  if (access.scope === "PAGE") page.parentPageId = null;

  const response = {
    ...page,
    owner: access.owner,
    access: toAccessPayload(access),
    collaboration: toCollaborationPayload(access),
    tags: pageTagsForRole(await getPageTags(pageId, client), access.role),
    blocks: buildBlockTree(await getBlocks(pageId, client)),
    children: childRows.map((row) => {
      const child = toPage(row);
      // Direct page shares intentionally keep the legacy isolated-page view.
      // A collection share, however, must preserve hierarchy so the recipient
      // can navigate the complete shared collection.
      if (row.owner_id !== userId && access.scope === "PAGE") child.parentPageId = null;
      return child;
    })
  };
  assertPageResponseBudget({ page: response });
  return response;
}

pageRouter.get("/", workspaceQueryRateLimit, validate({ query: listPagesQuerySchema }), async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const query = getValidatedQuery<z.infer<typeof listPagesQuerySchema>>(req);
    const where = [
      `(p.owner_id = ?
        OR EXISTS (
          SELECT 1 FROM page_collection_memberships current_membership
          INNER JOIN collection_shares current_collection_share
            ON current_collection_share.collection_id = current_membership.collection_id
           AND current_collection_share.user_id = ?
          WHERE current_membership.page_id = p.id
        )
        OR EXISTS (
          SELECT 1 FROM page_shares current_share
          WHERE current_share.page_id = p.id
            AND current_share.user_id = ?
            AND current_share.permission = 'EDIT'
            AND NOT EXISTS (
              SELECT 1 FROM page_collection_memberships override_membership
              INNER JOIN collection_shares override_collection_share
                ON override_collection_share.collection_id = override_membership.collection_id
               AND override_collection_share.user_id = current_share.user_id
              WHERE override_membership.page_id = p.id
            )
        ))`,
    ];
    const whereParams: DbValue[] = [user.id, user.id, user.id];

    // Workspace-wide draft/recovery fencing must not split the scan by archive
    // state. A remote archive/unarchive between two independent list requests can
    // otherwise make the same owned page absent from both snapshots.
    if (query.archived !== "all") {
      where.push("p.is_archived = ?");
      whereParams.push(query.archived ? 1 : 0);
      if (!query.archived) {
        where.push(
          `NOT EXISTS (
            SELECT 1 FROM page_collection_memberships pcm_arch
            INNER JOIN pages col_arch ON col_arch.id = pcm_arch.collection_id
            WHERE pcm_arch.page_id = p.id AND col_arch.is_archived = 1
          )`
        );
      }
    }

    if (query.q) {
      where.push(
        `(p.title LIKE ? ESCAPE '!' OR EXISTS (
          SELECT 1 FROM blocks b WHERE b.page_id = p.id AND b.markdown LIKE ? ESCAPE '!'
        ))`
      );
      const search = toSqlLikeContainsPattern(query.q);
      whereParams.push(search, search);
    }

    if (query.tag) {
      where.push(
        `EXISTS (
          SELECT 1 FROM page_tags pt
          INNER JOIN tags t ON t.id = pt.tag_id
          WHERE pt.page_id = p.id AND t.name = ?
        )`
      );
      whereParams.push(query.tag);
    }

    if (query.cursor) {
      const cursor = decodePageListCursor(query.cursor);
      where.push("(p.created_at < ? OR (p.created_at = ? AND p.id < ?))");
      whereParams.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }

    const result = await transaction(async (client) => {
      // Keep the list membership decision, per-page authorization, and tags in
      // one REPEATABLE READ snapshot. Workspace restore can reuse stable page
      // ids; separate autocommit reads could otherwise combine authorization
      // from the old shared generation with tags from a restored private one.
      const countProjection = query.compact
        ? ""
        : `,
          (SELECT COUNT(*) FROM blocks b WHERE b.page_id = p.id) AS block_count,
          (SELECT COUNT(*) FROM pages c
            WHERE c.parent_page_id = p.id
              AND (c.owner_id = ? OR EXISTS (
                SELECT 1 FROM page_shares child_share
                WHERE child_share.page_id = c.id AND child_share.user_id = ? AND child_share.permission = 'EDIT'
              ) OR EXISTS (
                SELECT 1 FROM page_collection_memberships child_membership
                INNER JOIN collection_shares child_collection_share
                  ON child_collection_share.collection_id = child_membership.collection_id
                 AND child_collection_share.user_id = ?
                WHERE child_membership.page_id = c.id
              ))) AS child_count`;
      const countParams: DbValue[] = query.compact ? [] : [user.id, user.id, user.id];
      const rows = await client.query<PageListRow>(
        `SET STATEMENT max_statement_time=5 FOR SELECT ${pageSummaryProjection("p")},
          DATE_FORMAT(p.created_at, '%Y-%m-%d %H:%i:%s.%f') AS cursor_created_at${countProjection}
         FROM pages p
         WHERE ${where.join(" AND ")}
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT ?`,
        [...countParams, ...whereParams, query.limit + 1]
      );

      const pageRows = rows.slice(0, query.limit);
      const pages = await buildPageListSummaries(client, pageRows, user.id, {
        compact: query.compact,
        omitTags: query.navigation
      });
      const nextCursor = rows.length > query.limit
        ? encodePageListCursor(pageRows[pageRows.length - 1])
        : null;
      return { pages, nextCursor };
    });

    res.setHeader("Cache-Control", "private, no-store");
    assertPageResponseBudget(result);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

pageRouter.post("/", admitPageProjection, validate({ body: createPageSchema }), async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const authScope = requireRequestAuthScope(req);
    const body = req.body as z.infer<typeof createPageSchema>;
    const { mutationId, ...creation } = body;
    const mutationHash = mutationId ? createMutationRequestHash(creation) : undefined;
    if (creation.isCollection && creation.parentPageId) {
      throw new ApiError(400, "INVALID_COLLECTION_PARENT", "A collection cannot have a parent page");
    }
    if (creation.isCollection && creation.initialMarkdown !== undefined) {
      throw new ApiError(400, "COLLECTION_BLOCKS_UNSUPPORTED", "Collections cannot contain direct block content");
    }

    // Capture only the request-generation grant. Authorization remains
    // authoritative inside the mutation transaction below.
    const parentAdmission = await capturePageCreateParentAdmission(creation.parentPageId, user.id);

    const page = await transaction(async (client) => {
      // A delegated collection administrator and the workspace owner may be
      // different users. Lock both rows in the same deterministic order used
      // by other cross-workspace page mutations before any per-user fence.
      await lockPageDeleteUsers(client, [user.id, parentAdmission?.ownerId ?? user.id]);
      await assertCurrentAuthSessionBoundary(user.id, authScope, client);
      // A delegated collection ADMIN's own workspace generation is independent
      // of the page owner's restore generation. Lock/fence the owner before any
      // receipt reservation or page insertion so a stale request cannot cross it.
      await assertPageCreateOwnerWorkspaceGeneration(parentAdmission, user.id, client);
      // The actor generation alone is insufficient for delegated creates: the
      // destination owner can restore independently and recreate stable page IDs.
      // Persist both workspace lineages so an old receipt cannot acknowledge a
      // restored reincarnation of the originally-created page.
      const receiptWorkspaceOwnerId = parentAdmission?.ownerId ?? user.id;
      const receiptOwnerWorkspaceGeneration = parentAdmission?.ownerId === user.id || !parentAdmission
        ? authScope.workspaceGeneration
        : parentAdmission.ownerWorkspaceGeneration;
      const id = createId("pag");
      if (mutationId && mutationHash) {
        let reserved = true;
        try {
          await client.execute(
            `INSERT INTO page_create_mutations
               (owner_id, mutation_id, page_id, request_hash, workspace_generation,
                workspace_owner_id, owner_workspace_generation)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              user.id,
              mutationId,
              id,
              mutationHash,
              authScope.workspaceGeneration,
              receiptWorkspaceOwnerId,
              receiptOwnerWorkspaceGeneration
            ]
          );
        } catch (error) {
          if (!isDuplicateEntryError(error)) throw error;
          reserved = false;
        }
        if (!reserved) {
          const receipt = await client.queryOne<PageCreateMutationReceipt>(
            `SELECT page_id, request_hash, workspace_generation,
                    workspace_owner_id, owner_workspace_generation
             FROM page_create_mutations
             WHERE owner_id = ? AND mutation_id = ?
             FOR UPDATE`,
            [user.id, mutationId]
          );
          const assessment = assessPageCreateMutationReceipt(
            receipt,
            mutationHash,
            authScope.workspaceGeneration,
            receiptWorkspaceOwnerId,
            receiptOwnerWorkspaceGeneration
          );
          if (assessment.kind === "collision") {
            throw new ApiError(
              409,
              "MUTATION_ID_REUSED",
              "This mutation id was already used for a different page creation request. No additional page was created."
            );
          }
          if (assessment.kind === "superseded") {
            throw new ApiError(
              409,
              "PAGE_CREATE_REPLAY_SUPERSEDED",
              "This page creation receipt belongs to an earlier workspace generation. No additional page was created."
            );
          }
          if (assessment.kind !== "replay") {
            throw new ApiError(500, "PAGE_CREATE_RECEIPT_MISSING", "The page creation receipt is unavailable");
          }
          const replayPage = await client.queryOne<{ id: string }>(
            "SELECT id FROM pages WHERE id = ?",
            [assessment.pageId]
          );
          if (!replayPage) {
            throw new ApiError(
              409,
              "PAGE_CREATE_REPLAY_UNAVAILABLE",
              "This page creation was already completed, but the created page is no longer available. No additional page was created."
            );
          }
          // Materialize the replay acknowledgement while the owner/session lock is still held.
          // A post-COMMIT read could otherwise observe a later edit or deletion and make the
          // already-committed create look as though it returned that unrelated state.
          return getPageResponse(assessment.pageId, user.id, client);
        }
      }

      // Exact idempotent replays must be resolved before validating mutable
      // hierarchy state. For a fresh create, lock and revalidate the parent
      // in this transaction so deletion/reparenting races cannot make the
      // insert depend on a stale pre-transaction existence check.
      const parentPage = await assertOwnedParentPage(creation.parentPageId, user.id, client, true);
      const pageOwnerId = parentPage?.owner_id ?? user.id;
      if (parentPage && pageOwnerId !== user.id) {
        const currentParentAccess = await getPageAccess(parentPage.id, user.id, client, { lockPage: true });
        assertPageCanAdminister(currentParentAccess, "Administrator permission is required to add pages here");
        assertPageCreateParentAdmission(parentAdmission, currentParentAccess);
      }
      // A workspace must always fit in its own backup: past this many pages no
      // backup, snapshot or safety copy before a restore or deletion could be
      // made, and every later recovery point would silently stop existing.
      await assertWorkspacePageCapacity(client, pageOwnerId);
      if (creation.initialMarkdown) await assertWorkspaceBlockCapacity(client, pageOwnerId, 1);
      await reserveBackupResourceIds(client, pageOwnerId, "page", [id], user.id);
      await assertWorkspaceIconReference(creation.icon, pageOwnerId, user.id, client);

      await client.execute(
        `INSERT INTO pages
           (id, title, icon, cover_url, cover_position_x, cover_position_y, is_collection, owner_id, parent_page_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          creation.title,
          normalizeIconValue(creation.icon ?? null),
          creation.coverUrl ?? null,
          creation.coverPositionX ?? 50,
          creation.coverPositionY ?? 50,
          creation.isCollection ? 1 : 0,
          pageOwnerId,
          creation.parentPageId ?? null
        ]
      );

      await setPageCollectionMembershipForCreate(client, {
        pageId: id,
        isCollection: Boolean(creation.isCollection),
        parentPageId: creation.parentPageId ?? null
      });

      if (creation.initialMarkdown) {
        const blockId = createId("blk");
        await reserveBackupResourceIds(client, pageOwnerId, "block", [blockId], user.id);
        await client.execute(
          `INSERT INTO blocks (id, page_id, type, markdown, html_cache, sort_order)
           VALUES (?, ?, 'MARKDOWN', ?, ?, 0)`,
          [blockId, id, creation.initialMarkdown, renderBlockHtml("MARKDOWN", creation.initialMarkdown)]
        );
      }

      if (creation.tags?.length) await replaceTags(client, pageOwnerId, id, creation.tags);
      const createdPage = await client.queryOne<PageRow>("SELECT * FROM pages WHERE id = ?", [id]);
      if (!createdPage) throw new ApiError(500, "PAGE_CREATE_FAILED", "Page was not created");
      const createdTags = (await getPageTags(id, client)).map((tag) => tag.name);
      const createdBlocks = await client.query<BlockRow>(
        "SELECT * FROM blocks WHERE page_id = ? ORDER BY id ASC",
        [id]
      );
      await recordPageVersion(client, {
        pageId: id,
        actors: [toPageVersionActor(user)],
        source: "CREATE",
        changes: [
          ...diffPageVersionPage(null, createdPage, [], createdTags),
          ...diffPageVersionBlocks([], createdBlocks)
        ]
      });
      // Keep the 201 acknowledgement causally bound to the create transaction. If another
      // session edits, archives, or deletes the page immediately after COMMIT, that later
      // mutation must not donate its state (or a false 404) to this successful create.
      return getPageResponse(id, user.id, client);
    });

    res.status(201).json({ page });
  } catch (error) {
    next(error);
  }
});

pageRouter.get("/:pageId/icon", validate({ params: idParamSchema }), async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const { page } = await transaction((client) => getPageAccess(String(req.params.pageId), user.id, client));
    if (!page.icon || !isInlineImageIconValue(page.icon)) throw notFound("Page icon");
    let icon: string | null;
    try {
      icon = normalizeIconValue(page.icon);
    } catch {
      throw new ApiError(409, "INVALID_PAGE_ICON", "Stored page icon failed integrity verification");
    }
    if (!icon?.startsWith("image:data:")) throw notFound("Page icon");
    const separator = icon.indexOf(";base64,");
    if (separator <= "image:data:".length) {
      throw new ApiError(409, "INVALID_PAGE_ICON", "Stored page icon failed integrity verification");
    }
    const mimeType = icon.slice("image:data:".length, separator);
    const bytes = Buffer.from(icon.slice(separator + 8), "base64");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Vary", "Cookie, Authorization");
    if (req.method === "GET") await reserveMediaDownload(user.id, bytes.length, res);
    res.setHeader("Content-Type", mimeType);
    res.setHeader("Content-Length", String(bytes.length));
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(bytes);
  } catch (error) {
    next(error);
  }
});

pageRouter.get("/:pageId/cover", validate({ params: idParamSchema }), async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const pageId = String(req.params.pageId);
    // Authorize against the effective page access policy (collection grant first,
    // direct page grant second) and read the raw cover from the same snapshot.
    const row = await transaction(async (client) => {
      await getPageAccess(pageId, user.id, client);
      return client.queryOne<{ cover_url: string | null }>(
        "SELECT cover_url FROM pages WHERE id = ?",
        [pageId]
      );
    });
    if (!row?.cover_url?.startsWith("data:")) throw notFound("Page cover");

    // Charge the decoded size before image validation, including HEAD and 304.
    await reserveMediaDownload(user.id, Math.ceil(row.cover_url.length * 3 / 4), res);
    let inspectedCover: ReturnType<typeof inspectCustomCoverDataUrl>;
    try {
      inspectedCover = inspectCustomCoverDataUrl(row.cover_url);
    } catch {
      throw new ApiError(409, "INVALID_PAGE_COVER", "Stored page cover failed integrity verification");
    }
    const { mimeType, bytes } = inspectedCover;
    const etag = `"${createHash("sha256").update(bytes).digest("hex")}"`;
    res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
    res.setHeader("ETag", etag);
    res.setHeader("Vary", "Cookie, Authorization");
    if (req.headers["if-none-match"] === etag) {
      res.status(304).end();
      return;
    }

    res.setHeader("Content-Type", mimeType);
    res.setHeader("Content-Length", String(bytes.length));
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(bytes);
  } catch (error) {
    next(error);
  }
});

pageRouter.get("/:pageId", admitPageProjection, validate({ params: idParamSchema }), async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const pageId = String(req.params.pageId);
    // Keep the access decision and every page-generation-dependent read in one
    // REPEATABLE READ snapshot. A workspace restore can delete/recreate the same
    // page id; without a shared snapshot, a collaborator authorized on the old
    // generation could otherwise receive blocks from the restored private one.
    const page = await transaction((client) => getPageResponse(pageId, user.id, client));
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ page });
  } catch (error) {
    next(error);
  }
});

pageRouter.get(
  "/:pageId/versions",
  requireRecentAuthentication,
  workspaceQueryRateLimit,
  admitPageProjection,
  validate({ params: idParamSchema, query: pageVersionListQuerySchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const pageId = String(req.params.pageId);
      const query = getValidatedQuery<z.infer<typeof pageVersionListQuerySchema>>(req);
      // Bind ownership and history reads to one database generation. Workspace
      // restore can delete/recreate a stable page id; separate autocommit reads
      // could otherwise authorize the old owned page and return replacement history.
      const result = await transaction(async (client) => {
        const access = await getPageAccess(pageId, user.id, client);
        assertPageOwner(access);
        const page = access.page;
        const rows = await client.query<PageVersionRow>(
          `SELECT id, page_id, revision, page_edit_version, page_content_version,
                  actors, source, change_count, change_summary, created_at
           FROM page_versions
           WHERE page_id = ?${query.cursor ? " AND id < ?" : ""}
           ORDER BY id DESC
           LIMIT ?`,
          query.cursor ? [pageId, query.cursor, query.limit + 1] : [pageId, query.limit + 1]
        );
        const pageRows = rows.slice(0, query.limit);
        const latest = await client.queryOne<{ revision: number | bigint | null }>(
          "SELECT MAX(revision) AS revision FROM page_versions WHERE page_id = ?",
          [pageId]
        );
        return { page, rows, pageRows, latest };
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.json({
        current: {
          revision: Number(result.latest?.revision ?? 0),
          pageVersion: Number(result.page.edit_version ?? 1),
          contentVersion: Number(result.page.content_version ?? 1)
        },
        versions: result.pageRows.map(mapPageVersionListRow),
        nextCursor:
          result.rows.length > query.limit ? String(result.pageRows.at(-1)?.id ?? "") : null
      });
    } catch (error) {
      next(error);
    }
  }
);

pageRouter.delete(
  "/:pageId/versions",
  requireRecentAuthentication,
  validate({ params: idParamSchema, body: pageVersionResetSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const { mutationId, expectedVersion, expectedContentVersion, expectedRevision } =
        req.body as z.infer<typeof pageVersionResetSchema>;
      const requestHash = createMutationRequestHash({
        pageId,
        expectedVersion,
        expectedContentVersion,
        expectedRevision
      });
      const reset = await transaction(async (client) => {
        // Match the owner-before-page lock order used by restores and attachment cleanup.
        const lockedOwner = await client.queryOne<{ id: string }>(
          "SELECT id FROM users WHERE id = ? FOR UPDATE",
          [user.id]
        );
        if (!lockedOwner) throw notFound("User");
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);

        const pageAccess = await getPageAccess(pageId, user.id, client, { lockPage: true });
        assertPageOwner(pageAccess);
        const page = pageAccess.page;
        assertPageNotArchived(page);

        let reserved = true;
        try {
          await client.execute(
            `INSERT INTO page_version_reset_mutations
               (owner_id, mutation_id, page_id, request_hash, workspace_generation)
             VALUES (?, ?, ?, ?, ?)`,
            [user.id, mutationId, pageId, requestHash, authScope.workspaceGeneration]
          );
        } catch (error) {
          if (!isDuplicateEntryError(error)) throw error;
          reserved = false;
        }

        if (!reserved) {
          const receipt = await client.queryOne<PageVersionResetMutationReceipt>(
            `SELECT page_id, request_hash, workspace_generation, revision, deleted_count
             FROM page_version_reset_mutations
             WHERE owner_id = ? AND mutation_id = ?
             FOR UPDATE`,
            [user.id, mutationId]
          );
          const assessment = assessPageVersionResetMutationReceipt(receipt, {
            pageId,
            requestHash,
            workspaceGeneration: authScope.workspaceGeneration
          });
          if (assessment.kind === "collision") {
            throw new ApiError(
              409,
              "MUTATION_ID_REUSED",
              "This mutation id was already used for a different page-version reset request. The history was not reset again."
            );
          }
          if (assessment.kind === "superseded") {
            throw new ApiError(
              409,
              "PAGE_VERSION_RESET_REPLAY_SUPERSEDED",
              "This page-version reset receipt belongs to an earlier workspace generation. The restored history was not acknowledged as reset."
            );
          }
          if (assessment.kind === "incomplete") {
            throw new ApiError(
              500,
              "PAGE_VERSION_RESET_RECEIPT_INCOMPLETE",
              "The page-version reset receipt is incomplete. The history was not reset again."
            );
          }
          if (assessment.kind !== "replay") {
            throw new ApiError(
              500,
              "PAGE_VERSION_RESET_RECEIPT_MISSING",
              "The page-version reset receipt is unavailable"
            );
          }
          return {
            revision: assessment.revision,
            deletedCount: assessment.deletedCount,
            replayed: true
          };
        }

        const latestVersion = await client.queryOne<{ revision: number | bigint | null }>(
          "SELECT MAX(revision) AS revision FROM page_versions WHERE page_id = ?",
          [pageId]
        );
        const currentRevision = Number(latestVersion?.revision ?? 0);
        if (!Number.isSafeInteger(currentRevision) || currentRevision < 0) {
          throw new ApiError(
            500,
            "PAGE_VERSION_REVISION_INVALID",
            "The current page-version revision is invalid"
          );
        }
        if (
          Number(page.edit_version ?? 1) !== expectedVersion
          || Number(page.content_version ?? 1) !== expectedContentVersion
          || currentRevision !== expectedRevision
        ) {
          throw new ApiError(
            409,
            "PAGE_VERSION_RESET_CONFLICT",
            "This page or its version history changed in another session. The newer history was not reset."
          );
        }

        const pageForHistory = await withRawCoverUrlForHistory(client, page);
        const resetHistory = await resetPageVersionHistoryRecords(client, {
          page: pageForHistory,
          actor: toPageVersionActor(user)
        });
        if (!resetHistory.version || resetHistory.version.revision !== 1) {
          throw new ApiError(500, "PAGE_VERSION_RESET_FAILED", "Page version history was not reset");
        }
        const receiptUpdate = await client.execute<{ affectedRows: number }>(
          `UPDATE page_version_reset_mutations
           SET revision = ?, deleted_count = ?
           WHERE owner_id = ? AND mutation_id = ?`,
          [resetHistory.version.revision, resetHistory.deletedCount, user.id, mutationId]
        );
        if (Number(receiptUpdate.affectedRows ?? 0) !== 1) {
          throw new ApiError(
            500,
            "PAGE_VERSION_RESET_RECEIPT_UPDATE_FAILED",
            "The page-version reset receipt could not be completed"
          );
        }
        return {
          revision: resetHistory.version.revision,
          deletedCount: resetHistory.deletedCount,
          replayed: false
        };
      });

      res.setHeader("Cache-Control", "private, no-store");
      res.json(reset);
    } catch (error) {
      next(error);
    }
  }
);

pageRouter.get(
  "/:pageId/versions/:versionId",
  requireRecentAuthentication,
  workspaceQueryRateLimit,
  admitPageProjection,
  validate({ params: pageVersionParamsSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const pageId = String(req.params.pageId);
      const versionId = String(req.params.versionId);
      // Keep the owner check and version lookup in the same repeatable-read
      // snapshot so a delete/restore id reuse cannot cross the authorization boundary.
      const row = await transaction(async (client) => {
        const access = await getPageAccess(pageId, user.id, client);
        assertPageOwner(access);
        return client.queryOne<PageVersionRow>(
          `SELECT id, page_id, revision, page_edit_version, page_content_version,
                  actors, source, change_count, change_summary, changes, created_at
           FROM page_versions
           WHERE page_id = ? AND id = ?`,
          [pageId, versionId]
        );
      });
      if (!row) throw notFound("Page version");
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ version: mapPageVersionDetailRow(row) });
    } catch (error) {
      next(error);
    }
  }
);

pageRouter.get(
  "/:pageId/deletion-snapshot",
  requireRecentAuthentication,
  admitPageDeletionSnapshot,
  validate({ params: idParamSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const pageId = String(req.params.pageId);
      const result = await transaction(async (client) => {
        const access = await getPageAccess(pageId, user.id, client);
        assertPageCanAdminister(access);
        // This plain read joins the same REPEATABLE READ snapshot as the page/tree
        // preview. A later owner restore increments attachment_generation, making
        // this opaque deletion snapshot stale even if all restored rows are identical.
        const workspaceGeneration = await getPageDeletionWorkspaceGeneration(client, access.page.owner_id);
        const treeRows = await getOwnedPageTreeRows(access.page.owner_id, client);
        const subtreeRows = getPageSubtreeRows(pageId, treeRows);
        const blockRows = await getPageDeletionBlocks(client, subtreeRows);
        const membershipRows = await getPageDeletionCollectionMemberships(client, subtreeRows);
        assertPageDeletionMembershipClosure(subtreeRows, membershipRows);
        assertPageDeletionAuthorizationScope(access, subtreeRows, membershipRows);
        const shareRows = await getPageDeletionShares(client, subtreeRows);
        const collaborationRows = await getPageDeletionCollaborationStates(client, subtreeRows);
        const customIconPublicationRows = await getPageDeletionCustomIconPublications(client, subtreeRows);
        const ownerNavigation = await getPageDeletionOwnerNavigationPreferences(
          client,
          subtreeRows,
          access.page.owner_id
        );
        const commentRows = await getPageDeletionComments(client, subtreeRows);
        const deletedComments = await getPageDeletionDeletedComments(client, subtreeRows);
        const versionHistoryRows = await getPageDeletionVersionHistory(client, subtreeRows);
        return {
          snapshot: createPageDeletionSnapshot(
            hmacKeys.pageDeletion,
            subtreeRows,
            blockRows,
            shareRows,
            collaborationRows,
            commentRows,
            membershipRows,
            versionHistoryRows,
            { ownerId: access.page.owner_id, generation: workspaceGeneration },
            customIconPublicationRows,
            ownerNavigation.collapsed,
            ownerNavigation.order,
            deletedComments
          ),
          pageIds: subtreeRows.map((page) => page.id).sort((left, right) => left.localeCompare(right)),
          pages: subtreeRows
            .map((page) => ({
              id: page.id,
              version: Number(page.edit_version ?? 1),
              contentVersion: Number(page.content_version ?? 1)
            }))
            .sort((left, right) => left.id.localeCompare(right.id)),
          counts: { pages: subtreeRows.length, blocks: blockRows.length, comments: commentRows.length }
        };
      });
      res.setHeader("Cache-Control", "private, no-store");
      res.json(result);
    } catch (error) {
      next(error);
    }
  }
);

pageRouter.patch("/:pageId", admitPageProjection, validate({ params: idParamSchema, body: updatePageSchema }), async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const authScope = requireRequestAuthScope(req);
    const pageId = String(req.params.pageId);
    const body = req.body as z.infer<typeof updatePageSchema>;
    const { tags, expectedVersion, expectedContentVersion, mutationId, ...updates } = body;
    const contentVersionFenceRequired =
      updates.isArchived === true || updates.parentPageId !== undefined;
    const mutationExpectedContentVersion =
      contentVersionFenceRequired ? expectedContentVersion : undefined;
    if (contentVersionFenceRequired && mutationExpectedContentVersion === undefined) {
      throw new ApiError(
        400,
        "PAGE_EDIT_VERSION_REQUIRED",
        updates.isArchived === true
          ? "The last observed page and content versions are required before archiving this page."
          : "The last observed page and content versions are required before moving this page."
      );
    }
    const administrationAdmission = await capturePageAdministrationMutationAdmission(pageId, user.id);
    const mutationHash = mutationId
      ? createMutationRequestHash({
          expectedVersion,
          expectedContentVersion: mutationExpectedContentVersion,
          tags,
          updates
        })
      : undefined;
    const fields: string[] = [];
    const values: DbValue[] = [];

    if (updates.title !== undefined) {
      fields.push("title = ?");
      values.push(updates.title);
    }
    if (updates.icon !== undefined) {
      fields.push("icon = ?");
      values.push(normalizeIconValue(updates.icon));
    }
    if (updates.coverUrl !== undefined) {
      fields.push("cover_url = ?");
      values.push(updates.coverUrl);
    }
    if (updates.coverPositionX !== undefined) {
      fields.push("cover_position_x = ?");
      values.push(updates.coverPositionX);
    }
    if (updates.coverPositionY !== undefined) {
      fields.push("cover_position_y = ?");
      values.push(updates.coverPositionY);
    }
    if (updates.isArchived !== undefined) {
      fields.push("is_archived = ?");
      values.push(updates.isArchived ? 1 : 0);
    }
    if (updates.parentPageId !== undefined) {
      fields.push("parent_page_id = ?");
      values.push(updates.parentPageId);
    }

    let collaborationMembershipChangedLineages: PageCollaborationDocumentEpoch[] = [];
    const page = await transaction(async (client) => {
      await lockPageDeleteUsers(client, [user.id, administrationAdmission.ownerId]);
      await assertCurrentAuthSessionBoundary(user.id, authScope, client);
      await assertPageAdministrationOwnerWorkspaceGeneration(administrationAdmission, user.id, client);
      const initialAccess = await getPageAccess(
        pageId,
        user.id,
        client,
        { lockPage: true, lockAccess: true }
      );
      assertPageCanAdminister(initialAccess);
      assertPageAdministrationMutationAdmission(administrationAdmission, user.id, initialAccess);
      if (initialAccess.page.is_collection && updates.isArchived !== undefined) assertPageOwner(initialAccess);
      const workspaceOwnerId = initialAccess.page.owner_id;
      let existingPage: PageRow = initialAccess.page;
      let lockedRows: PageDeletionPageRow[] | undefined;
      if (updates.parentPageId !== undefined) {
        lockedRows = await getOwnedPageTreeRows(workspaceOwnerId, client, true);
      }

      if (
        isMatchingMutationReplay(
          existingPage.last_mutation_id,
          existingPage.last_mutation_hash,
          mutationId,
          mutationHash
        )
      ) {
        return getPageResponse(pageId, user.id, client);
      }

      // Exact response-loss replays must be resolved before validating the
      // destination's current mutable state. The original move may have
      // committed before the destination was archived or otherwise changed.
      let destinationCollectionId: string | null = null;
      if (updates.parentPageId !== undefined) {
        if (!lockedRows) {
          throw new ApiError(500, "PAGE_HIERARCHY_LOCK_MISSING", "Page hierarchy validation is unavailable");
        }
        // Only inspect parents in the locked workspace. Check the current
        // membership before returning any details about the destination.
        const parentId = updates.parentPageId;
        if (parentId && lockedRows.some((row) => row.id === parentId)) {
          destinationCollectionId = await getPageCollectionId(parentId, client, { lock: true });
        } else if (!parentId && existingPage.is_collection) {
          destinationCollectionId = pageId;
        }
        if (initialAccess.role === "ADMIN" && destinationCollectionId !== initialAccess.collectionId) {
          throw new ApiError(
            403,
            "COLLECTION_ADMIN_SCOPE_REQUIRED",
            "A collection administrator can only move pages within the shared collection"
          );
        }
        assertPageParentFromLockedRows(pageId, updates.parentPageId, lockedRows);
        const subtreeRows = getPageSubtreeRows(pageId, lockedRows);
        // Use a locking/current membership read after the owner-wide hierarchy
        // locks for every actor, including the workspace owner. A pre-lock
        // REPEATABLE READ view could miss a membership change that committed
        // while this transaction was waiting for a descendant, and an owner
        // move still relies on this source scope for collaboration durability.
        const membershipRows = await getPageDeletionCollectionMemberships(
          client,
          subtreeRows,
          true
        );
        assertPageMoveAuthorizationScope(initialAccess, subtreeRows, membershipRows);
      }

      if (initialAccess.collectionArchived) throw new ApiError(409, "PAGE_ARCHIVED", "Restore the collection before editing this page");
      await assertWorkspaceIconReference(updates.icon, workspaceOwnerId, user.id, client);
      const isArchivedRestoreOnly =
        updates.isArchived === false && tags === undefined && Object.keys(updates).length === 1;
      if (existingPage.is_archived && !isArchivedRestoreOnly) {
        assertPageNotArchived(existingPage);
      }

      const existingPageForHistory = await withRawCoverUrlForHistory(client, existingPage);
      const previousTags = await getPageTags(pageId, client);
      const beforeTags = previousTags.map((tag) => tag.name);

      if (updates.title !== undefined && !existingPage.is_collection) {
        if (await getEffectivePageShareCount(pageId, client, initialAccess.collectionId) > 0) {
          throw new ApiError(
            409,
            "COLLABORATION_REQUIRED",
            "Shared page titles must be changed through the live collaboration session"
          );
        }
      }

      if (updates.isArchived === true) {
        const pageIds = await archiveScopePageIds(client, existingPage);
        await assertCollaborationMaterialized(client, pageIds);
        await assertNoActiveCollaborationWriteLeases(client, pageIds);
      }

      if (existingPage.is_collection && updates.parentPageId) {
        throw new ApiError(400, "INVALID_COLLECTION_PARENT", "A collection cannot have a parent page");
      }

      if (fields.length || tags !== undefined) {
        const updateFields = [...fields];
        const updateValues = [...values];
        if (mutationId && mutationHash) {
          updateFields.push("last_mutation_id = ?", "last_mutation_hash = ?");
          updateValues.push(mutationId, mutationHash);
        } else {
          // Any later edit that does not carry a mutation id must invalidate the
          // previous replay marker. Otherwise a delayed retry can be mistaken
          // for the latest page mutation and inherit an unrelated edit version.
          updateFields.push("last_mutation_id = NULL", "last_mutation_hash = NULL");
        }
        const contentVersionPredicate =
          mutationExpectedContentVersion === undefined ? "" : " AND content_version = ?";
        const contentVersionValues: DbValue[] =
          mutationExpectedContentVersion === undefined ? [] : [mutationExpectedContentVersion];
        const result = await client.execute<{ affectedRows: number }>(
          `UPDATE pages SET ${[...updateFields, "edit_version = edit_version + 1"].join(", ")} WHERE id = ? AND owner_id = ? AND edit_version = ?${contentVersionPredicate} AND edit_version < ?`,
          [
            ...updateValues,
            pageId,
            workspaceOwnerId,
            expectedVersion,
            ...contentVersionValues,
            Number.MAX_SAFE_INTEGER
          ]
        );
        if (Number(result.affectedRows) === 0) {
          throw new ApiError(
            409,
            "PAGE_EDIT_CONFLICT",
            "This page was changed in another session. Your local edits were not overwritten."
          );
        }
      } else if (
        Number(existingPage.edit_version ?? 1) !== expectedVersion ||
        (mutationExpectedContentVersion !== undefined &&
          Number(existingPage.content_version ?? 1) !== mutationExpectedContentVersion)
      ) {
        throw new ApiError(
          409,
          "PAGE_EDIT_CONFLICT",
          "This page was changed in another session. Your local edits were not overwritten."
        );
      }
      if (updates.parentPageId !== undefined && lockedRows) {
        const sourceCollectionId = initialAccess.collectionId;
        const subtreeRows = getPageSubtreeRows(pageId, lockedRows);

        if (destinationCollectionId !== sourceCollectionId) {
          const documentRows = subtreeRows.filter((row) => !row.is_collection);
          const beforeShareCounts = new Map<string, number>();
          for (const row of documentRows) {
            beforeShareCounts.set(
              row.id,
              await getEffectivePageShareCount(row.id, client, sourceCollectionId, { lock: true })
            );
          }
          const previouslySharedPageIds = documentRows
            .filter((row) => (beforeShareCounts.get(row.id) ?? 0) > 0)
            .map((row) => row.id);
          // The root access check can establish a REPEATABLE READ snapshot before
          // this transaction waits for descendant page locks. Capture collaboration
          // lineages with a locking/current read so a room admitted while we waited
          // is retired after this collection-scope transition.
          const previousCollaborationLineages = await getPageCollaborationDocumentEpochs(
            client,
            documentRows.map((row) => row.id),
            { lock: true }
          );
          const previousLineageByPageId = new Map(
            previousCollaborationLineages.map((lineage) => [lineage.pageId, lineage])
          );

          if (previouslySharedPageIds.length) {
            // Moving a page can revoke a whole collection's collaborators or
            // reduce a direct editor to a destination collection's READ grant.
            // Fence server-admitted writes and preserve every old lineage before
            // changing the authoritative collection membership.
            await assertCollaborationMaterialized(client, previouslySharedPageIds);
            await assertNoActiveCollaborationWriteLeases(client, previouslySharedPageIds);
            await preserveRecoveryGrantsForPages(
              client,
              workspaceOwnerId,
              previouslySharedPageIds,
              "SHARE_REMOVED"
            );
          }

          // Preserve recovery against the old grants first. The post-commit
          // epoch disconnect retires all sessions for the old membership.
          for (let offset = 0; offset < documentRows.length; offset += 500) {
            const ids = documentRows.slice(offset, offset + 500).map((row) => row.id);
            if (sourceCollectionId) {
              // Historical delegated grants belong to the old collection.
              // Recovery for those editors was preserved before this deletion.
              await client.execute(
                `DELETE FROM page_shares WHERE shared_by <> ? AND page_id IN (${ids.map(() => "?").join(", ")})`,
                [workspaceOwnerId, ...ids]
              );
            }
            // READ replaces EDIT both when leaving a legacy overlap and when
            // entering the new collection. Never leave a dormant write grant.
            for (const collectionId of [sourceCollectionId, destinationCollectionId]) {
              if (!collectionId) continue;
              await client.execute(
                `DELETE ps FROM page_shares ps
                 INNER JOIN collection_shares cs ON cs.user_id = ps.user_id
                 WHERE cs.collection_id = ? AND cs.permission = 'READ'
                   AND ps.permission = 'EDIT' AND ps.page_id IN (${ids.map(() => "?").join(", ")})`,
                [collectionId, ...ids]
              );
            }
          }

          await replacePageSubtreeCollectionMembership(
            client,
            subtreeRows.map((row) => row.id),
            destinationCollectionId
          );

          for (const row of documentRows) {
            const beforeShareCount = beforeShareCounts.get(row.id) ?? 0;
            const afterShareCount = await getEffectivePageShareCount(row.id, client, destinationCollectionId, { lock: true });
            if (beforeShareCount === 0 && afterShareCount > 0) {
              await assertPagesFitSharedDocument(client, [row.id]);
              const previousState = await getCollaborationState(row.id, client, { lock: true });
              // A page entering a shared collection starts a fresh Yjs lineage
              // from its canonical SQL snapshot, matching first direct-share
              // behavior and protecting any browser-local owner draft.
              await grantDirectPageRecovery(client, {
                pageId: row.id,
                principalId: workspaceOwnerId,
                ownerId: workspaceOwnerId,
                reason: "SHARE_STARTED"
              });
              await grantLegacyYjsPageRecovery(client, {
                pageId: row.id,
                principalId: workspaceOwnerId,
                ownerId: workspaceOwnerId,
                reason: "SHARE_STARTED"
              });
              if (
                previousState
                && isUnsupportedCollaborationMaterializationVersion(previousState.materialization_version)
              ) {
                throw new ApiError(
                  409,
                  "COLLABORATION_MATERIALIZATION_VERSION_UNSUPPORTED",
                  "This retained collaboration state was written by a newer BrainVault version. Upgrade this server before moving the page into a shared collection."
                );
              }
              if (previousState) {
                const quarantined = await quarantineCollaborationHistoryForOwner(client, {
                  pageId: row.id,
                  ownerId: workspaceOwnerId,
                  documentEpoch: previousState.document_epoch,
                  reason: "SHARE_STARTED"
                });
                if (!quarantined) {
                  throw new ApiError(
                    409,
                    "COLLABORATION_RECOVERY_REQUIRED",
                    "Retained collaboration history could not be moved into recovery. Free recovery capacity or retry before moving this page into a shared collection."
                  );
                }
              } else {
                const strayUpdate = await client.queryOne<{ id: number | bigint }>(
                  "SELECT id FROM page_yjs_updates WHERE page_id = ? LIMIT 1 FOR UPDATE",
                  [row.id]
                );
                if (strayUpdate) {
                  throw new ApiError(
                    409,
                    "COLLABORATION_RECOVERY_REQUIRED",
                    "Retained collaboration history could not be verified for recovery. Resolve it before moving this page into a shared collection."
                  );
                }
              }
            }

            if (beforeShareCount > 0 || afterShareCount > 0) {
              // Collection membership is part of collaboration authorization.
              // Replace the document epoch in the same transaction so a delayed
              // post-COMMIT cleanup can retire only the old room, never a room
              // admitted under the new collection grant set.
              await client.execute("DELETE FROM page_yjs_updates WHERE page_id = ?", [row.id]);
              await client.execute("DELETE FROM page_collaboration_state WHERE page_id = ?", [row.id]);
              if (afterShareCount > 0) await ensureCollaborationState(row.id, client);

              const previousLineage = previousLineageByPageId.get(row.id);
              if (previousLineage) collaborationMembershipChangedLineages.push(previousLineage);
            }
          }
        } else {
          await replacePageSubtreeCollectionMembership(
            client,
            subtreeRows.map((row) => row.id),
            destinationCollectionId
          );
        }
      }
      const tagCountDelta = tags === undefined ? 0 : await replaceTags(client, workspaceOwnerId, pageId, tags, previousTags);
      const updatedPage = await client.queryOne<PageRow>("SELECT * FROM pages WHERE id = ?", [pageId]);
      if (!updatedPage) throw notFound("Page");
      const afterTags = (await getPageTags(pageId, client)).map((tag) => tag.name);
      await recordPageVersion(client, {
        pageId,
        actors: [toPageVersionActor(user)],
        tagCountDelta,
        source: updates.isArchived === true ? "ARCHIVE" : "PAGE_UPDATE",
        changes: diffPageVersionPage(existingPageForHistory, updatedPage, beforeTags, afterTags)
      });

      // Materialize the response while the page row is still locked. Returning
      // a post-COMMIT read would let an intervening writer donate its newer
      // edit_version to this mutation's acknowledgement.
      return getPageResponse(pageId, user.id, client);
    });

    if (updates.isArchived === true) {
      await disconnectArchivedPageCollaboratorsIfCurrent(pageId, page.ownerId, Number(page.version ?? 1));
    }
    if (updates.parentPageId !== undefined) {
      for (const lineage of collaborationMembershipChangedLineages) {
        disconnectPageCollaboratorsForDocumentEpoch(
          lineage.pageId,
          lineage.documentEpoch,
          "Page collection membership changed"
        );
      }
    }
    res.json({ page });
  } catch (error) {
    next(error);
  }
});

pageRouter.delete(
  "/:pageId",
  validate({ params: idParamSchema, query: deletePageQuerySchema, body: deletePageBodySchema }),
  (req, res, next) => getValidatedQuery<z.infer<typeof deletePageQuerySchema>>(req).permanent
    ? requireRecentAuthentication(req, res, next) : next(),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const pageId = String(req.params.pageId);
      const query = getValidatedQuery<z.infer<typeof deletePageQuerySchema>>(req);
      const body = req.body as z.infer<typeof deletePageBodySchema>;

      if (query.permanent) {
        if (!body.expectedSnapshot) {
          throw new ApiError(
            400,
            "PAGE_DELETE_SNAPSHOT_REQUIRED",
            "Refresh the page deletion snapshot before permanently deleting this page."
          );
        }
        const mutationId = body.mutationId;
        if (!mutationId) {
          throw new ApiError(
            400,
            "MUTATION_ID_REQUIRED",
            "A mutation id is required for permanent page deletion."
          );
        }

        const expectedSnapshot = body.expectedSnapshot;
        const mutationHash = createMutationRequestHash({
          kind: "PAGE_DELETE",
          pageId,
          expectedSnapshot
        });
        // Resolve only a non-authoritative lock-order hint before opening the
        // REPEATABLE READ transaction. A plain owner lookup inside the transaction
        // would pin an old grant snapshot before waiting for the owner/page locks.
        const pageOwnerHint = await db.queryOne<{ owner_id: string }>(
          "SELECT owner_id FROM pages WHERE id = ?",
          [pageId]
        );
        // Used at both snapshot boundaries and again before deleting any rows.
        async function validateDeletion(client: DbClient, attachmentGeneration: number) {
          const deletionAccess = await getPageAccess(pageId, user.id, client, { lockPage: true, lockAccess: true });
          assertPageCanAdminister(deletionAccess);
          const workspaceOwnerId = deletionAccess.page.owner_id;
          if (workspaceOwnerId !== pageOwnerHint?.owner_id) {
            throw new ApiError(409, "PAGE_OWNER_CHANGED", "The page owner changed before deletion completed");
          }

          const treeRows = await getOwnedPageTreeRows(workspaceOwnerId, client, true);
          const subtreeRows = getPageSubtreeRows(pageId, treeRows);
          await assertCollaborationMaterialized(client, subtreeRows.map((page) => page.id));
          const blockRows = await getPageDeletionBlocks(client, subtreeRows, true);
          // Moving an ancestor can replace collection membership for every
          // descendant without advancing each descendant page version. Lock and
          // hash the authoritative membership rows so a stale confirmation cannot
          // delete a subtree after it moved into or out of another collection.
          const membershipRows = await getPageDeletionCollectionMemberships(client, subtreeRows, true);
          assertPageDeletionMembershipClosure(subtreeRows, membershipRows);
          assertPageDeletionAuthorizationScope(deletionAccess, subtreeRows, membershipRows);
          // Share creation/removal also serializes on the owned page row. Hash
          // the exact grant generations while those page locks are held so a
          // stale delete cannot erase a page whose sharing lineage changed.
          const shareRows = await getPageDeletionShares(client, subtreeRows, true);
          // A restored shared page can legitimately have no collaboration-state
          // row until its first post-restore session is opened. Session admission
          // creates a fresh document epoch without changing page/block/share
          // versions, so bind permanent deletion to that lineage as well.
          const collaborationRows = await getPageDeletionCollaborationStates(client, subtreeRows, true);
          // Owner-controlled icon publication is authorization state introduced after
          // the original deletion snapshot design. It cascades with the page but
          // does not advance page/block versions, so lock and hash it explicitly.
          const customIconPublicationRows = await getPageDeletionCustomIconPublications(client, subtreeRows, true);
          // The owner's navigation state is durable user-visible workspace data.
          // It cascades with the page but does not advance page/block versions,
          // so bind the destructive confirmation to the current preference rows.
          // Only owner preferences participate: collaborator-only UI churn must
          // not become an authorization-independent denial of owner deletion.
          const ownerNavigation = await getPageDeletionOwnerNavigationPreferences(
            client,
            subtreeRows,
            workspaceOwnerId,
            true
          );
          // Discussions are user-authored page data and cascade with the page.
          // Bind and lock them too, so a comment committed after the preview
          // invalidates this stale destructive request instead of being erased.
          const commentRows = await getPageDeletionComments(client, subtreeRows, true);
          const deletedComments = await getPageDeletionDeletedComments(client, subtreeRows, true);
          // Resetting history deliberately keeps page edit/content versions
          // monotonic and unchanged. Lock and hash every cascading history row
          // so an old confirmation cannot erase a newer reset or appended entry.
          const versionHistoryRows = await getPageDeletionVersionHistory(client, subtreeRows, true);
          assertPageDeletionSnapshot(
            expectedSnapshot,
            subtreeRows,
            blockRows,
            shareRows,
            collaborationRows,
            customIconPublicationRows,
            ownerNavigation.collapsed,
            ownerNavigation.order,
            commentRows,
            deletedComments,
            membershipRows,
            versionHistoryRows,
            workspaceOwnerId,
            attachmentGeneration
          );

          return { workspaceOwnerId, subtreeRows, blockRows };
        }
        // A collection, or a page with nested pages, takes many pages, their
        // history and files with it, and there is no archive for collections.
        // Save the owner's workspace first so the deletion can be undone. The
        // deletion below still checks the confirmed preview hash, so anything
        // that changed after this copy was taken stops the deletion instead.
        //
        // A collection administrator deleting someone else's pages always saves
        // a copy in the owner's workspace, even for a single ordinary page.
        // Only the owner may decide to delete without that copy, so the skip
        // header is ignored for anyone else.
        let safetySnapshotId: string | null = null;
        const workspaceOwnerId = pageOwnerHint?.owner_id ?? null;
        const delegatedDeletion = workspaceOwnerId !== null && workspaceOwnerId !== user.id;
        if (
          workspaceOwnerId
          && (delegatedDeletion || req.header(deleteSafetySnapshotSkipHeader) !== "1")
          && await needsPreDeleteSafetySnapshot(workspaceOwnerId, user.id, mutationId, pageId)
        ) {
          try {
            safetySnapshotId = (await createPreDeleteSafetySnapshot(
              workspaceOwnerId,
              authScope,
              {
                userId: user.id,
                authorize: async (client) => {
                  const generation = await lockUserAttachmentGeneration(client, workspaceOwnerId);
                  if (generation === undefined) throw notFound("Page owner");
                  await validateDeletion(client, generation);
                }
              }
            )).id;
          } catch (error) {
            if (delegatedDeletion && error instanceof ApiError && error.code === "DELETE_SAFETY_SNAPSHOT_FAILED") {
              throw new ApiError(
                409,
                "OWNER_DELETE_SAFETY_SNAPSHOT_FAILED",
                "The owner's workspace could not be saved as a snapshot first, so nothing was deleted. Ask the owner to delete these pages."
              );
            }
            throw error;
          }
        }
        const deletion = await transaction(async (client) => {
          await lockPageDeleteUsers(
            client,
            pageOwnerHint ? [user.id, pageOwnerHint.owner_id] : [user.id]
          );
          // Serialize receipt creation for this actor before taking page locks.
          // The receipt deliberately has no FK to pages so it survives deletion
          // and can reconcile an unknown COMMIT outcome.
          const actorAttachmentGeneration = await lockUserAttachmentGeneration(client, user.id);
          if (actorAttachmentGeneration === undefined) {
            throw new ApiError(401, "UNAUTHENTICATED", "Authentication is required");
          }
          await assertCurrentAuthSessionBoundary(user.id, authScope, client);

          const receipt = await client.queryOne<PageDeleteMutationReceipt>(
            `SELECT page_id, request_hash, page_ids, attachment_ids, attachment_generation, workspace_owner_id
             FROM page_delete_mutations
             WHERE actor_id = ? AND mutation_id = ?
             FOR UPDATE`,
            [user.id, mutationId]
          );
          if (receipt) {
            const assessment = assessPageDeleteMutationReceipt(receipt, {
              pageId,
              requestHash: mutationHash
            });
            if (assessment.kind === "collision") {
              throw new ApiError(
                409,
                "MUTATION_ID_REUSED",
                "This mutation id was already used for a different page deletion request. No additional page was deleted."
              );
            }
            if (assessment.kind === "incomplete") {
              throw new ApiError(
                500,
                "PAGE_DELETE_RECEIPT_INCOMPLETE",
                "The page deletion receipt is incomplete. The deletion was not repeated."
              );
            }
            // Receipts deliberately survive page deletion. A restore can later
            // recreate the same IDs, so an old response-loss retry must not be
            // acknowledged as deleting the new generation.
            await assertPageDeleteReplayNotSuperseded(client, assessment.pageIds);
            return {
              attachmentIds: assessment.attachmentIds,
              pageIds: assessment.pageIds,
              attachmentGeneration: assessment.attachmentGeneration,
              ownerId: assessment.workspaceOwnerId ?? user.id,
              replayed: true as const
            };
          }

          if (!pageOwnerHint) throw notFound("Page");
          const attachmentGeneration = pageOwnerHint.owner_id === user.id
            ? actorAttachmentGeneration
            : await lockUserAttachmentGeneration(client, pageOwnerHint.owner_id);
          if (attachmentGeneration === undefined) throw notFound("Page owner");

          const { workspaceOwnerId, subtreeRows, blockRows } = await validateDeletion(client, attachmentGeneration);

          const pageIds = subtreeRows.map((row) => row.id);
          // Capture the durable collaboration lineage while the owned page rows
          // are still locked. Post-COMMIT cleanup can then invalidate only the
          // room belonging to this deleted generation, even if restore has
          // already recreated the same page id with a new document epoch.
          const collaborationDocumentEpochs = await getPageCollaborationDocumentEpochs(client, pageIds);

          // Page rows are already locked by getOwnedPageTreeRows(..., true).
          // Reject deletion while a server-admitted collaboration write is
          // validating, and preserve late-upload grants for offline browsers.
          await assertNoActiveCollaborationWriteLeases(client, pageIds);
          await preserveRecoveryGrantsForPages(client, workspaceOwnerId, pageIds, "PAGE_DELETED");

          // Detach and delete blocks explicitly before deleting pages so
          // MariaDB InnoDB's 15-level ON DELETE CASCADE limit cannot reject
          // permanent deletion of pages containing deep block trees.
          for (let offset = 0; offset < pageIds.length; offset += 500) {
            const batch = pageIds.slice(offset, offset + 500);
            const placeholders = batch.map(() => "?").join(", ");
            await client.execute(
              `UPDATE blocks SET parent_block_id = NULL WHERE page_id IN (${placeholders}) AND parent_block_id IS NOT NULL`,
              batch
            );
            await client.execute(
              `DELETE FROM blocks WHERE page_id IN (${placeholders})`,
              batch
            );
          }

          for (const page of [...subtreeRows].reverse()) {
            const deleteResult = await client.execute<{ affectedRows: number }>(
              "DELETE FROM pages WHERE id = ? AND owner_id = ?",
              [page.id, workspaceOwnerId]
            );
            if (Number(deleteResult.affectedRows) !== 1) {
              throw new ApiError(
                409,
                "PAGE_EDIT_CONFLICT",
                "The page tree changed before deletion completed. Nothing was deleted."
              );
            }
          }

          const attachmentIds = blockRows
            .filter((row) => row.type === "ATTACHMENT")
            .map((row) => row.id);
          await client.execute(
            `INSERT INTO page_delete_mutations
               (actor_id, mutation_id, page_id, request_hash, page_ids, attachment_ids, attachment_generation, workspace_owner_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              user.id,
              mutationId,
              pageId,
              mutationHash,
              JSON.stringify(pageIds),
              JSON.stringify(attachmentIds),
              attachmentGeneration,
              workspaceOwnerId
            ]
          );
          return {
            attachmentIds,
            pageIds,
            attachmentGeneration,
            ownerId: workspaceOwnerId,
            collaborationDocumentEpochs,
            replayed: false as const
          };
        });

        // A receipt replay never owns a fresh collaboration cleanup. For a new
        // delete, invalidate only the exact document lineage captured before
        // the rows were removed. A restore reusing the same page id gets a new
        // epoch and its room is therefore preserved.
        if (!deletion.replayed) {
          for (const lineage of deletion.collaborationDocumentEpochs) {
            disconnectPageCollaboratorsForDocumentEpoch(
              lineage.pageId,
              lineage.documentEpoch,
              "Page was deleted"
            );
          }
        }
        // Filesystem cleanup is idempotent and may repeat on receipt replay,
        // but only with the generation captured by the original destructive
        // transaction. Legacy receipts intentionally skip filesystem cleanup.
        if (deletion.attachmentGeneration !== undefined) {
          await removeDeletedAttachmentFiles(
            deletion.ownerId,
            deletion.attachmentIds,
            deletion.attachmentGeneration
          );
        }
        if (safetySnapshotId && workspaceOwnerId) {
          if (!delegatedDeletion) {
            await pruneAutomaticSnapshots(workspaceOwnerId, authScope, [safetySnapshotId]);
          }
          // The owner restores it from their own snapshot list; an administrator
          // cannot open the owner's snapshots, so only the owner is told its id.
          if (delegatedDeletion) res.setHeader(deleteSafetySnapshotOwnerHeader, "1");
          else res.setHeader(deleteSafetySnapshotIdHeader, safetySnapshotId);
        }
        res.status(204).send();
        return;
      }

      const administrationAdmission = await capturePageAdministrationMutationAdmission(pageId, user.id);
      if (!body.expectedVersion || !body.expectedContentVersion) {
        throw new ApiError(
          400,
          "PAGE_EDIT_VERSION_REQUIRED",
          "The last observed page and content versions are required before archiving this page."
        );
      }
      const expectedVersion = body.expectedVersion;
      const expectedContentVersion = body.expectedContentVersion;
      const archivedPage = await transaction(async (client) => {
        await lockPageDeleteUsers(client, [user.id, administrationAdmission.ownerId]);
        await assertCurrentAuthSessionBoundary(user.id, authScope, client);
        await assertPageAdministrationOwnerWorkspaceGeneration(administrationAdmission, user.id, client);
        const access = await getPageAccess(
          pageId,
          user.id,
          client,
          { lockPage: true, lockAccess: true }
        );
        assertPageCanAdminister(access);
        assertPageAdministrationMutationAdmission(administrationAdmission, user.id, access);
        const page = access.page;
        if (page.is_collection) assertPageOwner(access);
        if (access.collectionArchived) throw new ApiError(409, "PAGE_ARCHIVED", "Restore the collection before editing this page");
        const workspaceOwnerId = page.owner_id;
        const pageIds = await archiveScopePageIds(client, page);
        await assertCollaborationMaterialized(client, pageIds);
        await assertNoActiveCollaborationWriteLeases(client, pageIds);
        const pageForHistory = await withRawCoverUrlForHistory(client, page);
        const updateResult = await client.execute<{ affectedRows: number }>(
          `UPDATE pages
           SET is_archived = 1,
               edit_version = edit_version + 1,
               last_mutation_id = NULL,
               last_mutation_hash = NULL
           WHERE id = ? AND owner_id = ? AND edit_version = ? AND content_version = ? AND edit_version < ?`,
          [pageId, workspaceOwnerId, expectedVersion, expectedContentVersion, Number.MAX_SAFE_INTEGER]
        );
        if (Number(updateResult.affectedRows) === 0) {
          throw new ApiError(
            409,
            "PAGE_EDIT_CONFLICT",
            "This page was changed in another session. It was not archived."
          );
        }
        const updatedPage = await client.queryOne<PageRow>("SELECT * FROM pages WHERE id = ?", [pageId]);
        if (!updatedPage) throw notFound("Page");
        await recordPageVersion(client, {
          pageId,
          actors: [toPageVersionActor(user)],
          source: "ARCHIVE",
          changes: diffPageVersionPage(pageForHistory, updatedPage)
        });
        // Keep the acknowledgement causally bound to this archive transaction.
        // A post-COMMIT read could otherwise return a later restore or edit.
        return updatedPage;
      });
      await disconnectArchivedPageCollaboratorsIfCurrent(
        pageId,
        archivedPage.owner_id,
        Number(archivedPage.edit_version ?? 1)
      );
      res.json({ page: toPage(archivedPage) });
    } catch (error) {
      next(error);
    }
  }
);

pageRouter.put("/:pageId/tags", validate({ params: idParamSchema, body: tagSchema }), async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const authScope = requireRequestAuthScope(req);
    const pageId = String(req.params.pageId);
    const { tags, expectedVersion } = req.body as z.infer<typeof tagSchema>;
    const administrationAdmission = await capturePageAdministrationMutationAdmission(pageId, user.id);
    const result = await transaction(async (client) => {
      await lockPageDeleteUsers(client, [user.id, administrationAdmission.ownerId]);
      await assertCurrentAuthSessionBoundary(user.id, authScope, client);
      await assertPageAdministrationOwnerWorkspaceGeneration(administrationAdmission, user.id, client);
      const access = await getPageAccess(
        pageId,
        user.id,
        client,
        { lockPage: true, lockAccess: true }
      );
      assertPageCanAdminister(access);
      assertPageAdministrationMutationAdmission(administrationAdmission, user.id, access);
      const existingPage = access.page;
      const workspaceOwnerId = existingPage.owner_id;
      assertPageNotArchived(existingPage);
      const existingPageForHistory = await withRawCoverUrlForHistory(client, existingPage);
      const previousTags = await getPageTags(pageId, client);
      const beforeTags = previousTags.map((tag) => tag.name);
      const updateResult = await client.execute<{ affectedRows: number }>(
        `UPDATE pages
         SET edit_version = edit_version + 1,
             last_mutation_id = NULL,
             last_mutation_hash = NULL
         WHERE id = ? AND owner_id = ? AND edit_version = ? AND edit_version < ?`,
        [pageId, workspaceOwnerId, expectedVersion, Number.MAX_SAFE_INTEGER]
      );
      if (Number(updateResult.affectedRows) === 0) {
        throw new ApiError(
          409,
          "PAGE_EDIT_CONFLICT",
          "This page was changed in another session. Your local edits were not overwritten."
        );
      }
      const tagCountDelta = await replaceTags(client, workspaceOwnerId, pageId, tags, previousTags);
      const updatedPage = await client.queryOne<PageRow>("SELECT * FROM pages WHERE id = ?", [pageId]);
      if (!updatedPage) throw notFound("Page");
      const afterTags = (await getPageTags(pageId, client)).map((tag) => tag.name);
      await recordPageVersion(client, {
        pageId,
        actors: [toPageVersionActor(user)],
        tagCountDelta,
        source: "TAGS",
        changes: diffPageVersionPage(existingPageForHistory, updatedPage, beforeTags, afterTags)
      });
      return { tags: afterTags, version: Number(updatedPage.edit_version ?? 1) };
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

function escapeHtmlAttribute(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

pageRouter.get("/:pageId/render", admitPageProjection, validate({ params: idParamSchema }), async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const pageId = String(req.params.pageId);
    const html = await transaction(async (client) => {
      // Keep collaborator authorization and rendered block reads on the same
      // page generation when a workspace restore reuses stable page ids.
      await getPageAccess(pageId, user.id, client);
      await assertStoredPageResourceBudget(client, pageId);
      const rows = await client.query<BlockRow>(
        "SELECT * FROM blocks WHERE page_id = ? ORDER BY COALESCE(parent_block_id, ''), sort_order ASC, id ASC",
        [pageId]
      );

      let renderedBytes = 0;
      const sections = await mapPageBlocks(rows, (block) => {
        // AI chat citation rendering is version-sensitive. Only use html_cache
        // when it bears the current renderer marker; legacy caches regenerate
        // safely under the AI rendering budget, while current ones are reused
        // after their type-scoped sanitizer is reapplied at the read boundary.
        const blockHtml = block.type === "CALLOUT" || (block.type === "AI_CHAT" && !isCurrentAiChatHtmlCache(block.html_cache)) || block.html_cache === null
          ? renderBlockHtml(block.type, block.markdown, Boolean(block.checked), block.metadata)
          : sanitizeRenderedBlockHtml(block.type, block.html_cache);
        const section = `<section data-block-id="${escapeHtmlAttribute(block.id)}" data-block-type="${escapeHtmlAttribute(block.type)}">${blockHtml}</section>`;
        renderedBytes += Buffer.byteLength(section, "utf8") + 1;
        assertPageRenderBudget(renderedBytes);
        return section;
      });
      return sections.join("\n");
    });

    res.setHeader("Cache-Control", "private, no-store");
    assertPageResponseBudget({ html });
    res.json({ html });
  } catch (error) {
    next(error);
  }
});
