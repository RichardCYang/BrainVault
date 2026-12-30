import path from "node:path";
import { access, stat } from "node:fs/promises";
import { createAttachmentMetadata } from "./attachment-metadata-integrity.js";
import {
  assertAttachmentStorageLimit,
  createAttachmentFileHash,
  getAttachmentStorageUsage,
  inspectAttachmentUpload,
  moveAttachmentFile,
  removeDeletedAttachmentFiles
} from "./attachments.js";
import { assertCurrentAuthSessionBoundary, type AuthSessionBoundaryScope } from "./auth-sessions.js";
import { reserveBackupResourceIds } from "./backup-resource-owners.js";
import { dataTransferResourceLimits } from "./data-transfer-limits.js";
import { transaction, TransactionCommitOutcomeUnknownError, type DbClient, type DbValue } from "./db.js";
import { ApiError } from "./http.js";
import { createId } from "./id.js";
import { renderBlockHtml } from "./markdown.js";
import { extractNotionAsset, planNotionImport, type NotionPage } from "./notion-archive.js";
import { diffPageVersionBlocks, diffPageVersionPage, recordPageVersion, toPageVersionActor } from "./page-version-history.js";
import { addPageBlockUsage, emptyPageResourceUsage, mapPageBlocks } from "./page-resource-limits.js";
import type { BlockRow, PageRow } from "../types/domain.js";

type ImportResult = { firstPageId: string; pageCount: number; attachmentCount: number };
type ImportReceipt = {
  first_page_id: string;
  page_count: number;
  attachment_count: number;
  archive_sha256: string;
  workspace_generation: number | bigint;
};
type ImportBlock = {
  id: string;
  type: "MARKDOWN" | "ATTACHMENT";
  markdown: string;
  html: string;
  metadata: string | null;
};

export function requireNotionOperationId(value: string | undefined) {
  if (!value || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
    throw new ApiError(400, "NOTION_OPERATION_ID_REQUIRED", "A valid X-Notion-Import-Id is required.");
  }
  return value;
}

async function readReceipt(
  client: DbClient, userId: string, scope: AuthSessionBoundaryScope, operationId: string, digest: string
): Promise<ImportResult | null> {
  await assertCurrentAuthSessionBoundary(userId, scope, client);
  const receipt = await client.queryOne<ImportReceipt>(
    `SELECT first_page_id, page_count, attachment_count, archive_sha256, workspace_generation
     FROM notion_import_receipts WHERE user_id = ? AND operation_id = ? FOR UPDATE`,
    [userId, operationId]
  );
  if (!receipt) return null;
  if (receipt.archive_sha256 !== digest) {
    throw new ApiError(409, "NOTION_OPERATION_ID_REUSED", "This import operation was already used with a different ZIP file.");
  }
  if (Number(receipt.workspace_generation) !== scope.workspaceGeneration) {
    throw new ApiError(409, "WORKSPACE_RESTORED", "The workspace was restored after this import.");
  }
  return { firstPageId: receipt.first_page_id, pageCount: receipt.page_count, attachmentCount: receipt.attachment_count };
}

async function assertCapacity(client: DbClient, ownerId: string, pages: number, blocks: number) {
  const usage = await client.queryOne<{ pages: number; blocks: number }>(
    `SELECT (SELECT COUNT(*) FROM pages WHERE owner_id = ?) AS pages,
            (SELECT COUNT(*) FROM blocks b JOIN pages p ON p.id = b.page_id WHERE p.owner_id = ?) AS blocks`,
    [ownerId, ownerId]
  );
  if (Number(usage?.pages ?? 0) + pages > dataTransferResourceLimits.maxPages) {
    throw new ApiError(409, "WORKSPACE_PAGE_LIMIT_EXCEEDED", "This import would exceed the workspace page limit.");
  }
  if (Number(usage?.blocks ?? 0) + blocks > dataTransferResourceLimits.maxBlocks) {
    throw new ApiError(413, "NOTION_ZIP_TOO_LARGE", "This import would exceed the workspace block limit.");
  }
}

function makeBlock(id: string, type: ImportBlock["type"], markdown: string, metadata: unknown = null): ImportBlock {
  return {
    id, type, markdown, html: renderBlockHtml(type, markdown, false, metadata),
    metadata: metadata === null ? null : JSON.stringify(metadata)
  };
}

async function insertBlocks(client: DbClient, pageId: string, blocks: ImportBlock[]) {
  for (let start = 0; start < blocks.length; start += 25) {
    const batch = blocks.slice(start, start + 25);
    const values: DbValue[] = batch.flatMap((block, index) => [
      block.id, pageId, block.type, block.markdown, block.html, start + index, block.metadata
    ]);
    await client.execute(
      `INSERT INTO blocks (id, page_id, type, markdown, html_cache, sort_order, metadata)
       VALUES ${batch.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")}`,
      values
    );
  }
}

export async function importNotionZip(
  user: Parameters<typeof toPageVersionActor>[0], scope: AuthSessionBoundaryScope,
  operationId: string, zipPath: string, stagingPath: string
): Promise<ImportResult> {
  const digest = await createAttachmentFileHash(zipPath);
  const replay = await transaction((client) => readReceipt(client, user.id, scope, operationId, digest));
  if (replay) return replay;

  const { pages, attachmentCount, totalAssetBytes } = await planNotionImport(zipPath, () => path.join(stagingPath, createId("part")));
  const blockCount = pages.reduce((sum, page) => sum + page.blocks.length + page.assets.length, 0);
  if (blockCount > dataTransferResourceLimits.maxBlocks) {
    throw new ApiError(413, "NOTION_ZIP_TOO_LARGE", "The Notion ZIP contains too many blocks.");
  }
  if (attachmentCount) {
    const preflightUsage = await getAttachmentStorageUsage(user.id);
    assertAttachmentStorageLimit(preflightUsage.bytes, BigInt(totalAssetBytes), preflightUsage.files, attachmentCount);
  }
  const stagedAssets = new Map<string, string>();
  const prepared: { page: NotionPage; blocks: ImportBlock[] }[] = [];
  let actualTotalAssetBytes = 0n;
  for (const page of pages) {
    const usage = emptyPageResourceUsage();
    const blocks = await mapPageBlocks(page.blocks, (source) => {
      const block = makeBlock(createId("blk"), "MARKDOWN", source);
      addPageBlockUsage(usage, { ...block, htmlCache: block.html });
      return block;
    });
    for (const asset of page.assets) {
      const filePath = path.join(stagingPath, asset.id);
      await extractNotionAsset(asset, filePath);
      const [info, fileStat] = await Promise.all([
        inspectAttachmentUpload(filePath, asset.name, asset.mimeType),
        stat(filePath)
      ]);
      actualTotalAssetBytes += BigInt(fileStat.size);
      const metadata = createAttachmentMetadata(info, fileStat.size);
      const block = makeBlock(asset.id, "ATTACHMENT", metadata.attachment.originalName, metadata);
      addPageBlockUsage(usage, { ...block, htmlCache: block.html });
      stagedAssets.set(asset.id, filePath);
      blocks.push(block);
    }
    prepared.push({ page, blocks });
  }

  const result = { firstPageId: pages[0].id, pageCount: pages.length, attachmentCount };
  const movedAssets: string[] = [];
  let keepAssets = false;
  try {
    const imported = await transaction(async (client) => {
      const alreadyImported = await readReceipt(client, user.id, scope, operationId, digest);
      if (alreadyImported) return alreadyImported;
      await assertCapacity(client, user.id, pages.length, blockCount);
      if (attachmentCount) {
        const usage = await getAttachmentStorageUsage(user.id);
        assertAttachmentStorageLimit(usage.bytes, actualTotalAssetBytes, usage.files, attachmentCount);
      }
      await reserveBackupResourceIds(client, user.id, "page", pages.map((page) => page.id), user.id);
      await reserveBackupResourceIds(client, user.id, "block", prepared.flatMap(({ blocks }) => blocks.map((block) => block.id)), user.id);
      for (const { page, blocks } of prepared) {
        await client.execute("INSERT INTO pages (id, owner_id, parent_page_id, title) VALUES (?, ?, ?, ?)",
          [page.id, user.id, page.parentId, page.title]);
        await insertBlocks(client, page.id, blocks);
        const created = await client.queryOne<PageRow>("SELECT * FROM pages WHERE id = ?", [page.id]);
        if (!created) throw new Error("Imported page could not be read");
        const createdBlocks = await client.query<BlockRow>("SELECT * FROM blocks WHERE page_id = ? ORDER BY sort_order", [page.id]);
        await recordPageVersion(client, {
          pageId: page.id,
          actors: [toPageVersionActor(user)],
          source: "CREATE",
          changes: [...diffPageVersionPage(null, created, [], []), ...diffPageVersionBlocks([], createdBlocks)]
        });
      }
      for (const [id, filePath] of stagedAssets) {
        try {
          await moveAttachmentFile(filePath, user.id, id);
          movedAssets.push(id);
        } catch (error) {
          // The final name already exists if the source was removed before a sync failed.
          const sourceRemoved = await access(filePath).then(() => false, (failure: NodeJS.ErrnoException) => failure.code === "ENOENT");
          if (sourceRemoved) movedAssets.push(id);
          throw error;
        }
      }
      await client.execute(
        `INSERT INTO notion_import_receipts
           (user_id, operation_id, archive_sha256, workspace_generation, first_page_id, page_count, attachment_count)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [user.id, operationId, digest, scope.workspaceGeneration, result.firstPageId, result.pageCount, result.attachmentCount]
      );
      return result;
    });
    keepAssets = true;
    return imported;
  } catch (error) {
    if (error instanceof TransactionCommitOutcomeUnknownError) {
      // A retry with the same operation ID can recover the receipt. Leave files
      // in place until the rows' commit state is known.
      keepAssets = true;
      const confirmed = await transaction((client) => readReceipt(client, user.id, scope, operationId, digest))
        .then((receipt) => { keepAssets = Boolean(receipt); return receipt; }, () => null);
      if (confirmed) return confirmed;
    }
    throw error;
  } finally {
    if (!keepAssets && movedAssets.length) {
      await removeDeletedAttachmentFiles(user.id, movedAssets, scope.workspaceGeneration).catch(() => undefined);
    }
  }
}
