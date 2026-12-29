import type { BlockRow, PageRow, TagRow, UserRow } from "../types/domain.js";
import { sanitizeDisplayLabel } from "../utils/display-label.js";
import { renderBlockHtml, sanitizeRenderedBlockHtml } from "./markdown.js";
import { isCurrentAiChatHtmlCache } from "./ai-chat-cache.js";
import { validateStoredBlockMetadata } from "./structured-metadata-integrity.js";
import { normalizeBookmarkMetadata, summarizeBookmarkData } from "./bookmark.js";
import { boundedPublicProfileImage } from "./public-profile-summary.js";
import { mapPageBlocks, addPageBlockUsage, emptyPageResourceUsage, assertPageResponseBudget } from "./page-resource-limits.js";
import { toPublicPageCoverUrl } from "./page-cover.js";

export function toPublicUser(
  row: Pick<
    UserRow,
    | "id"
    | "username"
    | "name"
    | "avatar_data"
    | "preferred_language"
    | "default_collection_icon"
    | "theme"
    | "default_page_mode"
    | "attachment_generation"
    | "created_at"
    | "updated_at"
  >
) {
  const theme: "light" | "dark" | "system" = row.theme === "dark" || row.theme === "system" ? row.theme : "light";
  const workspaceGeneration = row.attachment_generation === undefined
    ? null
    : Number(row.attachment_generation);
  if (
    workspaceGeneration !== null
    && (!Number.isSafeInteger(workspaceGeneration) || workspaceGeneration < 1)
  ) {
    throw new Error("Invalid workspace generation");
  }
  return {
    id: row.id,
    username: row.username,
    name: typeof row.name === "string" ? sanitizeDisplayLabel(row.name) : row.name,
    avatarData: row.avatar_data ?? null,
    preferredLanguage: row.preferred_language ?? null,
    defaultCollectionIcon: row.default_collection_icon ?? null,
    theme,
    // Only the signed-in account's own projections select this column.
    ...(row.default_page_mode === undefined
      ? {}
      : { defaultPageMode: row.default_page_mode === "write" ? "write" as const : "read" as const }),
    ...(workspaceGeneration === null ? {} : { workspaceGeneration }),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function toPublicUserFanout(row: Parameters<typeof toPublicUser>[0]) {
  return {
    ...toPublicUser(row),
    avatarData: boundedPublicProfileImage(row.avatar_data, "avatar"),
    defaultCollectionIcon: boundedPublicProfileImage(row.default_collection_icon, "icon")
  };
}

export function toPage(row: PageRow) {
  return {
    id: row.id,
    title: sanitizeDisplayLabel(row.title),
    icon: row.icon,
    coverUrl: toPublicPageCoverUrl(row.id, row.cover_url, Number(row.edit_version ?? 1)),
    coverPositionX: Math.min(100, Math.max(0, Number(row.cover_position_x ?? 50))),
    coverPositionY: Math.min(100, Math.max(0, Number(row.cover_position_y ?? 50))),
    isArchived: Boolean(row.is_archived),
    isCollection: Boolean(row.is_collection),
    ownerId: row.owner_id,
    parentPageId: row.parent_page_id,
    version: Number(row.edit_version ?? 1),
    contentVersion: Number(row.content_version ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function toBlock(row: BlockRow) {
  const stored = validateStoredBlockMetadata(row.type, row.metadata);
  // Preview signatures are server-specific. Never trust a cached preview
  // after a restore, key rotation or public-origin change.
  const bookmark = row.type === "BOOKMARK" && stored ? normalizeBookmarkMetadata(stored) : null;
  const metadata = bookmark ?? stored;
  const markdown = bookmark ? summarizeBookmarkData(bookmark.bookmark) : row.markdown;
  // Regenerate AI chat HTML when its cache lacks the current renderer version.
  // Fresh caches still undergo type-scoped HTML sanitization on every read.
  const renderedHtml = row.type === "BOOKMARK" || (row.type === "AI_CHAT" && !isCurrentAiChatHtmlCache(row.html_cache)) || row.html_cache === null
    ? renderBlockHtml(row.type, markdown, Boolean(row.checked), metadata)
    : sanitizeRenderedBlockHtml(row.type, row.html_cache);
  return {
    id: row.id,
    pageId: row.page_id,
    parentBlockId: row.parent_block_id,
    type: row.type,
    markdown,
    htmlCache: renderedHtml,
    checked: Boolean(row.checked),
    sortOrder: row.sort_order,
    metadata,
    version: Number(row.edit_version ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function toTag(row: TagRow) {
  return {
    id: row.id,
    name: sanitizeDisplayLabel(row.name),
    createdAt: row.created_at
  };
}

export async function toBlocksWithinPageBudget(rows: BlockRow[]) {
  const usage = emptyPageResourceUsage();
  const blocks = await mapPageBlocks(rows, (row) => {
    const block = toBlock(row);
    // Re-rendering a legacy/missing cache can expand beyond its stored size.
    // Check incrementally so we never retain an unbounded mapped block array.
    addPageBlockUsage(usage, block);
    return block;
  });
  assertPageResponseBudget({ blocks });
  return blocks;
}
