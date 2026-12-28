import { createHash } from "node:crypto";
import type { BrainVaultBackup } from "./data-transfer.js";

const textContextLength = 180;

export type DiffValue = string | number | boolean | null | string[] | {
  length: number;
  sha256: string;
  excerpt: string;
};

export type FieldDifference = {
  field: string;
  snapshot: DiffValue;
  current: DiffValue;
};

export type BlockDifference = {
  blockId: string;
  status: "added" | "removed" | "modified";
  snapshotType: string | null;
  currentType: string | null;
  fields: FieldDifference[];
};

export type PageDifference = {
  pageId: string;
  status: "added" | "removed" | "modified";
  snapshotTitle: string | null;
  currentTitle: string | null;
  fields: FieldDifference[];
  blocks: BlockDifference[];
  blockSummary: { added: number; removed: number; modified: number };
};

function sortedUnique(values: string[]) {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function stableJson(value: unknown) {
  return JSON.stringify(value) ?? "null";
}

function stableStringList(values: unknown[]) {
  return values.map((value) => stableJson(value)).sort((left, right) => left.localeCompare(right));
}

function summarizeTextDifference(before: string | null, after: string | null) {
  const left = before ?? "";
  const right = after ?? "";
  let firstDifference = 0;
  const commonLength = Math.min(left.length, right.length);
  while (firstDifference < commonLength && left[firstDifference] === right[firstDifference]) firstDifference += 1;
  const start = Math.max(0, firstDifference - Math.floor(textContextLength / 2));
  const summarize = (text: string) => ({
    length: text.length,
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    excerpt: text.slice(start, start + textContextLength)
  });
  return { snapshot: summarize(left), current: summarize(right) };
}

function fieldDifference(field: string, snapshot: DiffValue, current: DiffValue): FieldDifference | null {
  if (JSON.stringify(snapshot) === JSON.stringify(current)) return null;
  return { field, snapshot, current };
}

function compactFieldDifferences(values: Array<FieldDifference | null>) {
  return values.filter((value): value is FieldDifference => Boolean(value));
}

function includeContextualDifferences(
  semantic: Array<FieldDifference | null>,
  contextual: () => Array<FieldDifference | null>,
  hasRelatedSemanticChange = false
) {
  const semanticDifferences = compactFieldDifferences(semantic);
  if (!semanticDifferences.length && !hasRelatedSemanticChange) return [];
  // Context is display-only: avoid hashing regenerated HTML that will be
  // discarded when canonical user data has not changed.
  return [...semanticDifferences, ...compactFieldDifferences(contextual())];
}

function longTextFieldDifference(field: string, snapshot: string | null, current: string | null): FieldDifference | null {
  if ((snapshot ?? "") === (current ?? "")) return null;
  const summary = summarizeTextDifference(snapshot, current);
  return { field, snapshot: summary.snapshot, current: summary.current };
}

type WorkspaceDiffIndex = {
  pageCoverByPageId: Map<string, NonNullable<BrainVaultBackup["pageCovers"]>[number]>;
  attachmentByBlockId: Map<string, BrainVaultBackup["attachments"][number]>;
  tagsByPageId: Map<string, BrainVaultBackup["data"]["tags"][number][]>;
  sharesByPageId: Map<string, NonNullable<BrainVaultBackup["data"]["pageShares"]>[number][]>;
  collectionShares: Map<string, Set<string>>;
  customIconPublications: Map<string, Set<string>>;
  commentsByPageId: Map<string, NonNullable<BrainVaultBackup["data"]["pageComments"]>[number][]>;
  versionsByPageId: Map<string, NonNullable<BrainVaultBackup["data"]["pageVersions"]>[number][]>;
  navigationOrderByPageId: Map<string, number>;
};

function rowsByPage<T extends { page_id: string }>(rows: T[] | undefined) {
  const byPage = new Map<string, T[]>();
  for (const row of rows ?? []) {
    const items = byPage.get(row.page_id);
    if (items) items.push(row);
    else byPage.set(row.page_id, [row]);
  }
  return byPage;
}

function addGrant(byPage: Map<string, Set<string>>, pageId: string, record: string) {
  const grants = byPage.get(pageId);
  if (grants) grants.add(record);
  else byPage.set(pageId, new Set([record]));
}

// Show every changed grant, even when a long list of unchanged collaborators
// would push a privilege change past the text excerpt shown by the UI.
function grantDifference(field: string, before?: Set<string>, after?: Set<string>): FieldDifference | null {
  if (!before && !after) return null;
  const snapshot = [...(before ?? [])].filter((grant) => !after?.has(grant)).sort();
  const current = [...(after ?? [])].filter((grant) => !before?.has(grant)).sort();
  return snapshot.length || current.length ? { field, snapshot, current } : null;
}

function buildWorkspaceDiffIndex(manifest: BrainVaultBackup): WorkspaceDiffIndex {
  const tagById = new Map(manifest.data.tags.map((tag) => [tag.id, tag]));
  const tagsByPageId = new Map<string, BrainVaultBackup["data"]["tags"][number][]>();
  for (const relation of manifest.data.pageTags ?? []) {
    const tag = tagById.get(relation.tag_id);
    if (!tag) continue;
    const tags = tagsByPageId.get(relation.page_id);
    if (tags) tags.push(tag);
    else tagsByPageId.set(relation.page_id, [tag]);
  }
  for (const tags of tagsByPageId.values()) {
    tags.sort((left, right) => left.id.localeCompare(right.id));
  }

  const collectionShares = new Map<string, Set<string>>();
  for (const share of manifest.data.collectionShares ?? []) {
    const issuer = share.shared_by_user_id ? `${share.shared_by_username} (${share.shared_by_user_id}) → ` : "";
    addGrant(collectionShares, share.collection_id,
      `${issuer}${share.shared_username} (${share.permission}) · ${share.shared_user_id} · ${share.created_at} → ${share.updated_at ?? share.created_at}`);
  }
  const customIconPublications = new Map<string, Set<string>>();
  for (const publication of manifest.customIconPublications ?? []) {
    addGrant(customIconPublications, publication.page_id, `${publication.fileName} · ${publication.created_at}`);
  }

  const commentsByPageId = rowsByPage(manifest.data.pageComments);
  for (const comments of commentsByPageId.values()) {
    comments.sort((left, right) => left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id));
  }

  const versionsByPageId = rowsByPage(manifest.data.pageVersions);
  for (const versions of versionsByPageId.values()) {
    versions.sort((left, right) => left.revision - right.revision);
  }

  return {
    pageCoverByPageId: new Map((manifest.pageCovers ?? []).map((cover) => [cover.pageId, cover])),
    attachmentByBlockId: new Map(manifest.attachments.map((attachment) => [attachment.blockId, attachment])),
    tagsByPageId,
    sharesByPageId: rowsByPage(manifest.data.pageShares),
    collectionShares,
    customIconPublications,
    commentsByPageId,
    versionsByPageId,
    navigationOrderByPageId: new Map(
      (manifest.data.navigationPageOrder ?? []).map((item) => [item.page_id, item.sort_order])
    )
  };
}

function pageCoverDescription(index: WorkspaceDiffIndex, pageId: string, coverUrl: string | null) {
  const storedCover = index.pageCoverByPageId.get(pageId);
  if (storedCover) {
    return [storedCover.path, storedCover.mimeType, storedCover.size, storedCover.sha256, storedCover.crc32].join(":");
  }
  return coverUrl;
}

function attachmentDescription(index: WorkspaceDiffIndex, blockId: string) {
  const attachment = index.attachmentByBlockId.get(blockId);
  if (!attachment) return null;
  return [attachment.path, attachment.size, attachment.sha256, attachment.crc32].join(":");
}

function pageBlockMap<T extends { id: string; page_id: string }>(blocks: T[]) {
  const byPage = new Map<string, T[]>();
  for (const block of blocks) {
    const items = byPage.get(block.page_id) ?? [];
    items.push(block);
    byPage.set(block.page_id, items);
  }
  return byPage;
}

function tagsForPage(index: WorkspaceDiffIndex, pageId: string) {
  return index.tagsByPageId.get(pageId) ?? [];
}

function tagStateForPage(tags: BrainVaultBackup["data"]["tags"]) {
  return tags.map((tag) => stableJson({
    id: tag.id,
    name: tag.name,
    createdAt: tag.created_at
  }));
}

function tagNamesForPage(tags: BrainVaultBackup["data"]["tags"]) {
  return tags.map((tag) => tag.name).sort((a, b) => a.localeCompare(b));
}

function sharingStateForPage(shares: NonNullable<BrainVaultBackup["data"]["pageShares"]>) {
  return shares
    .map((share) => stableJson({
      sharedUserId: share.shared_user_id ?? null,
      username: share.shared_username,
      sharedByUserId: share.shared_by_user_id ?? null,
      sharedByUsername: share.shared_by_username ?? null,
      permission: share.permission,
      createdAt: share.created_at
    }))
    .sort((left, right) => left.localeCompare(right));
}

function sharedUsernamesForPage(shares: NonNullable<BrainVaultBackup["data"]["pageShares"]>) {
  return sortedUnique(shares.map((share) => share.shared_username));
}

function pageCommentState(index: WorkspaceDiffIndex, pageId: string) {
  return (index.commentsByPageId.get(pageId) ?? []).map((comment) => ({
    id: comment.id,
    authorUserId: comment.author_user_id,
    authorUsername: comment.author_username,
    body: comment.body,
    createdAt: comment.created_at,
    updatedAt: comment.updated_at
  }));
}

function pageVersionState(index: WorkspaceDiffIndex, pageId: string) {
  return (index.versionsByPageId.get(pageId) ?? []).map((version) => ({
    revision: version.revision,
    pageEditVersion: version.page_edit_version,
    pageContentVersion: version.page_content_version,
    actors: version.actors,
    source: version.source,
    changeCount: version.change_count,
    changeSummary: version.change_summary,
    changes: version.changes,
    createdAt: version.created_at
  }));
}

function navigationOrder(index: WorkspaceDiffIndex, pageId: string) {
  return index.navigationOrderByPageId.get(pageId) ?? null;
}

function workspaceDifferences(snapshot: BrainVaultBackup, current: BrainVaultBackup) {
  const differences = [
    fieldDifference("accountName", snapshot.account.name, current.account.name),
    longTextFieldDifference("accountAvatar", snapshot.account.avatar_data, current.account.avatar_data),
    fieldDifference("preferredLanguage", snapshot.account.preferred_language, current.account.preferred_language),
    fieldDifference("defaultCollectionIcon", snapshot.account.default_collection_icon, current.account.default_collection_icon),
    fieldDifference("theme", snapshot.account.theme ?? null, current.account.theme ?? null),
    // Snapshots taken before this preference existed restore without touching
    // it, so their missing value compares as the current one.
    fieldDifference(
      "defaultPageMode",
      snapshot.account.default_page_mode ?? current.account.default_page_mode ?? null,
      current.account.default_page_mode ?? null
    ),
    fieldDifference("sourceUsername", snapshot.source.username, current.source.username),
    fieldDifference("retainedAttachmentCount", snapshot.retainedAttachments?.length ?? 0, current.retainedAttachments?.length ?? 0),
    longTextFieldDifference(
      "retainedAttachments",
      stableJson(stableStringList((snapshot.retainedAttachments ?? []).map((item) => ({
        fileName: item.fileName,
        path: item.path,
        size: item.size,
        sha256: item.sha256,
        crc32: item.crc32
      })))),
      stableJson(stableStringList((current.retainedAttachments ?? []).map((item) => ({
        fileName: item.fileName,
        path: item.path,
        size: item.size,
        sha256: item.sha256,
        crc32: item.crc32
      }))))
    ),
    fieldDifference("customIconCount", snapshot.customIcons?.length ?? 0, current.customIcons?.length ?? 0),
    longTextFieldDifference(
      "customIcons",
      stableJson(stableStringList((snapshot.customIcons ?? []).map((item) => ({
        fileName: item.fileName,
        path: item.path,
        mimeType: item.mimeType,
        size: item.size,
        sha256: item.sha256,
        crc32: item.crc32,
        library: item.library
      })))),
      stableJson(stableStringList((current.customIcons ?? []).map((item) => ({
        fileName: item.fileName,
        path: item.path,
        mimeType: item.mimeType,
        size: item.size,
        sha256: item.sha256,
        crc32: item.crc32,
        library: item.library
      }))))
    ),
    longTextFieldDifference(
      "customIconRemovals",
      stableJson(stableStringList(snapshot.customIconLibraryRemovals ?? [])),
      stableJson(stableStringList(current.customIconLibraryRemovals ?? []))
    )
  ].filter((value): value is FieldDifference => Boolean(value));
  return differences;
}

export function diffWorkspaceManifests(snapshot: BrainVaultBackup, current: BrainVaultBackup) {
  const snapshotPages = new Map(snapshot.data.pages.map((page) => [page.id, page]));
  const currentPages = new Map(current.data.pages.map((page) => [page.id, page]));
  const snapshotBlocks = new Map(snapshot.data.blocks.map((block) => [block.id, block]));
  const currentBlocks = new Map(current.data.blocks.map((block) => [block.id, block]));
  const snapshotBlocksByPage = pageBlockMap(snapshot.data.blocks);
  const currentBlocksByPage = pageBlockMap(current.data.blocks);
  const snapshotIndex = buildWorkspaceDiffIndex(snapshot);
  const currentIndex = buildWorkspaceDiffIndex(current);
  const snapshotCollapsed = new Set(snapshot.data.navigationCollapsedPageIds ?? []);
  const currentCollapsed = new Set(current.data.navigationCollapsedPageIds ?? []);
  const workspace = workspaceDifferences(snapshot, current);

  const pageSummary = { added: 0, removed: 0, modified: 0 };
  const blockSummary = { added: 0, removed: 0, modified: 0 };
  const pageDifferences: PageDifference[] = [];

  const pageIds = sortedUnique([...snapshotPages.keys(), ...currentPages.keys()]);
  for (const pageId of pageIds) {
    const beforePage = snapshotPages.get(pageId);
    const afterPage = currentPages.get(pageId);
    const beforePageBlocks = snapshotBlocksByPage.get(pageId) ?? [];
    const afterPageBlocks = currentBlocksByPage.get(pageId) ?? [];
    const localBlockSummary = { added: 0, removed: 0, modified: 0 };
    const blockDifferences: BlockDifference[] = [];

    const blockIds = sortedUnique([
      ...beforePageBlocks.map((block) => block.id),
      ...afterPageBlocks.map((block) => block.id)
    ]);
    for (const blockId of blockIds) {
      const beforeBlock = snapshotBlocks.get(blockId);
      const afterBlock = currentBlocks.get(blockId);
      let difference: BlockDifference | null = null;
      if (!beforeBlock && afterBlock) {
        localBlockSummary.added += 1;
        blockSummary.added += 1;
        difference = { blockId, status: "added", snapshotType: null, currentType: afterBlock.type, fields: [] };
      } else if (beforeBlock && !afterBlock) {
        localBlockSummary.removed += 1;
        blockSummary.removed += 1;
        difference = { blockId, status: "removed", snapshotType: beforeBlock.type, currentType: null, fields: [] };
      } else if (beforeBlock && afterBlock) {
        // html_cache is regenerated from the canonical block payload during a
        // restore, and edit_version is deliberately rebased to the restore
        // generation so stale optimistic writes cannot cross that boundary.
        // Neither value alone means the user's block state changed. Keep them
        // as useful context when a semantic block field changed, but do not let
        // restore-only operational metadata mark every block as modified.
        const fields = includeContextualDifferences([
          fieldDifference("type", beforeBlock.type, afterBlock.type),
          fieldDifference("parentBlockId", beforeBlock.parent_block_id, afterBlock.parent_block_id),
          longTextFieldDifference("markdown", beforeBlock.markdown, afterBlock.markdown),
          fieldDifference("checked", Boolean(beforeBlock.checked), Boolean(afterBlock.checked)),
          fieldDifference("sortOrder", Number(beforeBlock.sort_order), Number(afterBlock.sort_order)),
          longTextFieldDifference("metadata", beforeBlock.metadata, afterBlock.metadata),
          fieldDifference("attachmentFile", attachmentDescription(snapshotIndex, blockId), attachmentDescription(currentIndex, blockId)),
          fieldDifference("createdAt", beforeBlock.created_at, afterBlock.created_at),
          fieldDifference("updatedAt", beforeBlock.updated_at, afterBlock.updated_at)
        ], () => [
          longTextFieldDifference("htmlCache", beforeBlock.html_cache, afterBlock.html_cache),
          fieldDifference("editVersion", beforeBlock.edit_version ?? null, afterBlock.edit_version ?? null)
        ]);
        if (fields.length) {
          localBlockSummary.modified += 1;
          blockSummary.modified += 1;
          difference = {
            blockId,
            status: "modified",
            snapshotType: beforeBlock.type,
            currentType: afterBlock.type,
            fields
          };
        }
      }
      if (difference) {
        blockDifferences.push(difference);
      }
    }

    // Legacy backups preserve existing grants for surviving collections.
    // An explicit empty list, however, revokes them on restore.
    const grantFields = compactFieldDifferences([
      !snapshot.data.collectionShares && beforePage?.is_collection ? null : grantDifference(
        "collectionShares", snapshotIndex.collectionShares.get(pageId), currentIndex.collectionShares.get(pageId)
      ),
      grantDifference(
        "customIconPublications", snapshotIndex.customIconPublications.get(pageId), currentIndex.customIconPublications.get(pageId)
      )
    ]);
    let pageDifference: PageDifference | null = null;
    if (!beforePage && afterPage) {
      pageSummary.added += 1;
      pageDifference = {
        pageId,
        status: "added",
        snapshotTitle: null,
        currentTitle: afterPage.title,
        fields: grantFields,
        blocks: blockDifferences,
        blockSummary: localBlockSummary
      };
    } else if (beforePage && !afterPage) {
      pageSummary.removed += 1;
      pageDifference = {
        pageId,
        status: "removed",
        snapshotTitle: beforePage.title,
        currentTitle: null,
        fields: grantFields,
        blocks: blockDifferences,
        blockSummary: localBlockSummary
      };
    } else if (beforePage && afterPage) {
      const beforeHistory = pageVersionState(snapshotIndex, pageId);
      const afterHistory = pageVersionState(currentIndex, pageId);
      const beforeComments = pageCommentState(snapshotIndex, pageId);
      const afterComments = pageCommentState(currentIndex, pageId);
      const beforeTags = tagsForPage(snapshotIndex, pageId);
      const afterTags = tagsForPage(currentIndex, pageId);
      const beforeShares = snapshotIndex.sharesByPageId.get(pageId) ?? [];
      const afterShares = currentIndex.sharesByPageId.get(pageId) ?? [];
      const hasBlockChanges = Boolean(
        localBlockSummary.added || localBlockSummary.removed || localBlockSummary.modified
      );
      // Restore intentionally assigns a fresh common optimistic-concurrency
      // generation to every page's edit/content versions. Treat those tokens as
      // contextual metadata: expose them when the page really changed, but do
      // not let a restore fence by itself turn an otherwise identical page into
      // a user-visible modification.
      const fields = includeContextualDifferences([
        fieldDifference("title", beforePage.title, afterPage.title),
        fieldDifference("icon", beforePage.icon, afterPage.icon),
        fieldDifference("cover", pageCoverDescription(snapshotIndex, pageId, beforePage.cover_url), pageCoverDescription(currentIndex, pageId, afterPage.cover_url)),
        fieldDifference("coverPositionX", Number(beforePage.cover_position_x ?? 50), Number(afterPage.cover_position_x ?? 50)),
        fieldDifference("coverPositionY", Number(beforePage.cover_position_y ?? 50), Number(afterPage.cover_position_y ?? 50)),
        fieldDifference("archived", Boolean(beforePage.is_archived), Boolean(afterPage.is_archived)),
        fieldDifference("collection", Boolean(beforePage.is_collection), Boolean(afterPage.is_collection)),
        fieldDifference("parentPageId", beforePage.parent_page_id, afterPage.parent_page_id),
        fieldDifference("tags", tagNamesForPage(beforeTags), tagNamesForPage(afterTags)),
        longTextFieldDifference("tagState", stableJson(tagStateForPage(beforeTags)), stableJson(tagStateForPage(afterTags))),
        fieldDifference("sharedWith", sharedUsernamesForPage(beforeShares), sharedUsernamesForPage(afterShares)),
        longTextFieldDifference("sharingState", stableJson(sharingStateForPage(beforeShares)), stableJson(sharingStateForPage(afterShares))),
        ...grantFields,
        fieldDifference("commentCount", beforeComments.length, afterComments.length),
        longTextFieldDifference("commentState", stableJson(beforeComments), stableJson(afterComments)),
        fieldDifference("navigationCollapsed", snapshotCollapsed.has(pageId), currentCollapsed.has(pageId)),
        fieldDifference("navigationOrder", navigationOrder(snapshotIndex, pageId), navigationOrder(currentIndex, pageId)),
        fieldDifference("historyEntries", beforeHistory.length, afterHistory.length),
        longTextFieldDifference("historyData", stableJson(beforeHistory), stableJson(afterHistory)),
        fieldDifference("createdAt", beforePage.created_at, afterPage.created_at),
        fieldDifference("updatedAt", beforePage.updated_at, afterPage.updated_at)
      ], () => [
        fieldDifference("editVersion", beforePage.edit_version ?? null, afterPage.edit_version ?? null),
        fieldDifference("contentVersion", beforePage.content_version ?? null, afterPage.content_version ?? null)
      ], hasBlockChanges);
      if (fields.length || hasBlockChanges) {
        pageSummary.modified += 1;
        pageDifference = {
          pageId,
          status: "modified",
          snapshotTitle: beforePage.title,
          currentTitle: afterPage.title,
          fields,
          blocks: blockDifferences,
          blockSummary: localBlockSummary
        };
      }
    }

    if (pageDifference) pageDifferences.push(pageDifference);
  }

  return {
    identical: pageSummary.added === 0
      && pageSummary.removed === 0
      && pageSummary.modified === 0
      && workspace.length === 0,
    summary: { pages: pageSummary, blocks: blockSummary, workspace: workspace.length },
    workspace,
    pages: pageDifferences
  };
}
