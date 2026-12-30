import { createHash } from "node:crypto";
import path from "node:path";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { withUserAttachmentLock } from "./attachments.js";
import { env } from "../config/env.js";
import { dataTransferResourceLimits } from "./data-transfer-limits.js";
import { assessCustomIconStorageLimit } from "./custom-icon-storage-limit.js";
import { db, type DbClient } from "./db.js";
import { createId } from "./id.js";
import { ApiError } from "./http.js";
import { isDefinitivePathAbsenceError } from "./filesystem-presence.js";
import { imageIconPrefix, maxCustomIconBytes, normalizeIconValue } from "./icon-value.js";
import { assertImageDimensionsWithinLimit } from "./image-dimensions.js";
import { syncPath } from "./storage-sync.js";

export const customIconLibraryLimit = 36;
export const customIconUploadRoot = path.resolve(process.cwd(), "upload", "icons");
export const customIconPublicPrefix = "/upload/icons/";
export const maxCustomIconStorageBytes = BigInt(env.CUSTOM_ICON_STORAGE_MAX_MB) * 1024n * 1024n;
export const maxCustomIconFilesPerAccount = env.CUSTOM_ICON_STORAGE_MAX_FILES;

const restoreGenerationMarkerName = ".brainvault-restore-generation.json";

const localCustomIconPathPattern = /^\/upload\/icons\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,96}\.(?:png|jpg|webp|ico))$/;

type StoredCustomIconRow = {
  id: string;
  file_path: string;
  last_used_at: Date | string;
};

type CustomIconLibraryRemovalRow = {
  value_hash: string;
};

type CustomIconMutationOptions = {
  beforeMutation?: (client: DbClient) => Promise<void>;
};

function normalizeCustomIconLibraryValue(value: string) {
  const normalized = normalizeIconValue(value);
  if (!normalized?.startsWith(imageIconPrefix)) {
    throw new ApiError(400, "INVALID_CUSTOM_ICON", "Only custom image icons can be removed from the custom icon library");
  }
  return normalized;
}

function getCustomIconLibraryRemovalKey(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeStorageSegment(value: string) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new ApiError(400, "INVALID_CUSTOM_ICON_PATH", "Custom icon storage path is invalid");
  }
  return value;
}

function hasValidIcoStructure(bytes: Buffer) {
  if (bytes.length < 22 || bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) return false;
  const imageCount = bytes.readUInt16LE(4);
  const directoryEnd = 6 + imageCount * 16;
  if (!imageCount || directoryEnd > bytes.length) return false;

  for (let index = 0; index < imageCount; index += 1) {
    const entryOffset = 6 + index * 16;
    const imageSize = bytes.readUInt32LE(entryOffset + 8);
    const imageOffset = bytes.readUInt32LE(entryOffset + 12);
    if (!imageSize || imageOffset < directoryEnd || imageOffset > bytes.length || imageSize > bytes.length - imageOffset) {
      return false;
    }
  }
  return true;
}

export function detectCustomIconFileType(bytes: Buffer) {
  const type = detectCustomIconSignature(bytes);
  if (!type) return null;
  try {
    assertImageDimensionsWithinLimit(type.mimeType, bytes);
    return type;
  } catch {
    return null;
  }
}

function detectCustomIconSignature(bytes: Buffer) {
  if (!bytes.length || bytes.length > maxCustomIconBytes) return null;
  if (
    bytes.length >= 8
    && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) return { mimeType: "image/png", extension: "png" } as const;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", extension: "jpg" } as const;
  }
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return { mimeType: "image/webp", extension: "webp" } as const;
  }
  if (hasValidIcoStructure(bytes)) return { mimeType: "image/vnd.microsoft.icon", extension: "ico" } as const;
  return null;
}

export function isServerCustomIconPath(value: string) {
  return localCustomIconPathPattern.test(value);
}

export function getCustomIconFilePath(publicPath: string) {
  const match = localCustomIconPathPattern.exec(publicPath);
  if (!match) return null;
  const [, userId, filename] = match;
  return path.join(customIconUploadRoot, safeStorageSegment(userId), filename);
}

// lstat can resolve case aliases on Windows. Backup staging and publication
// references use the exact directory entry, including its original spelling.
async function hasExactIconFiles(files: readonly string[]) {
  if (!files.length) return true;
  const directory = path.dirname(files[0]);
  try {
    const names = new Set(await readdir(directory));
    for (const file of files) {
      if (path.dirname(file) !== directory || !names.has(path.basename(file)) || !(await lstat(file)).isFile()) return false;
    }
    return true;
  } catch (error) {
    if (isDefinitivePathAbsenceError(error)) return false;
    throw error;
  }
}

async function assertWorkspaceIconFiles(
  values: Iterable<string>, ownerId: string, writer?: { actorId: string; client: DbClient }
) {
  const files: string[] = [];
  for (const value of new Set(values)) {
    const publicPath = value.slice(imageIconPrefix.length);
    const file = getCustomIconFilePath(publicPath);
    if (!value.startsWith(imageIconPrefix) || !file) {
      throw new ApiError(400, "INVALID_ICON", "Upload the accordion icon before using it");
    }
    if (!publicPath.startsWith(`${customIconPublicPrefix}${ownerId}/`)
      || (writer && !await canUserReadCustomIcon(writer.actorId, publicPath, writer.client))) {
      throw new ApiError(400, "INVALID_CUSTOM_ICON", "Select an available icon from this workspace");
    }
    files.push(file);
  }
  if (!await hasExactIconFiles(files)) {
    throw new ApiError(400, "INVALID_CUSTOM_ICON", "Select an available icon from this workspace");
  }
}

export function assertNewAccordionImages(values: readonly string[], ownerId: string, actorId: string, client: DbClient) {
  return assertWorkspaceIconFiles(values, ownerId, { actorId, client });
}

// Only for server replay of accepted Yjs updates. The original writer was
// authorized on admission. Replaying the log never publishes or serves a file.
export function assertMaterializedAccordionImages(values: Iterable<string>, ownerId: string) {
  return assertWorkspaceIconFiles(values, ownerId);
}

export async function assertWorkspaceIconReference(
  value: string | null | undefined, ownerId: string, actorId: string, client: DbClient
) {
  if (!value?.trim().startsWith(imageIconPrefix)) return;
  const publicPath = value.trim().slice(imageIconPrefix.length).trim();
  if (!isServerCustomIconPath(publicPath)) return;
  await assertWorkspaceIconFiles([imageIconPrefix + publicPath], ownerId, { actorId, client });
}

export async function canUserReadCustomIcon(
  requesterId: string,
  publicPath: string,
  client: DbClient = db
) {
  const safeRequesterId = safeStorageSegment(requesterId);
  const match = localCustomIconPathPattern.exec(publicPath);
  if (!match) return false;

  const ownerId = match[1];
  if (ownerId === safeRequesterId) return true;

  // Publication precedes the editor save and can outlive an icon change
  // (including old backups). Authorize against the current document in
  // the same read as the grant. Owners retain access for version history.
  const sharedPublication = await client.queryOne<{ allowed: number }>(
    `SELECT 1 AS allowed
     FROM custom_icon_page_publications cip
     INNER JOIN pages p ON p.id = cip.page_id AND p.owner_id = cip.owner_id
     WHERE cip.owner_id = ? AND cip.file_path = ?
       AND (
         BINARY p.icon = CONCAT('image:', cip.file_path)
         OR EXISTS (
           SELECT 1 FROM blocks b WHERE b.page_id = p.id AND b.type = 'ACCORDION'
             AND JSON_CONTAINS(JSON_EXTRACT(b.metadata, '$.accordion.items[*].icon'),
                               JSON_QUOTE(CONCAT('image:', cip.file_path)))
         )
       )
       AND (
         EXISTS (
           SELECT 1 FROM page_collection_memberships pcm
           INNER JOIN collection_shares cs ON cs.collection_id = pcm.collection_id
           WHERE pcm.page_id = p.id AND cs.user_id = ?
         )
         OR EXISTS (
           SELECT 1 FROM page_shares ps
           WHERE ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
             AND NOT EXISTS (
               SELECT 1 FROM page_collection_memberships pcm2
               INNER JOIN collection_shares cs2 ON cs2.collection_id = pcm2.collection_id
               WHERE pcm2.page_id = p.id AND cs2.user_id = ?
             )
         )
       )
     LIMIT 1`,
    [ownerId, publicPath, safeRequesterId, safeRequesterId, safeRequesterId]
  );
  return Boolean(sharedPublication);
}

export async function publishCustomIconForPage(
  userId: string,
  pageId: string,
  value: string,
  { beforeMutation }: CustomIconMutationOptions = {}
) {
  const safeUserId = safeStorageSegment(userId);
  const normalized = normalizeCustomIconLibraryValue(value);
  const publicPath = normalized.slice(imageIconPrefix.length);
  if (!publicPath.startsWith(`${customIconPublicPrefix}${safeUserId}/`)) {
    throw new ApiError(403, "CUSTOM_ICON_PUBLICATION_FORBIDDEN", "Only the icon owner can publish this custom icon");
  }

  await withUserAttachmentLock(safeUserId, async (client) => {
    await beforeMutation?.(client);
    const page = await client.queryOne<{ id: string; owner_id: string }>(
      "SELECT id, owner_id FROM pages WHERE id = ?",
      [pageId]
    );
    if (!page || page.id !== pageId || page.owner_id !== safeUserId) {
      throw new ApiError(404, "PAGE_NOT_FOUND", "Page not found");
    }
    const filePath = getCustomIconFilePath(publicPath);
    if (!filePath || !await hasExactIconFiles([filePath])) {
      throw new ApiError(404, "CUSTOM_ICON_NOT_FOUND", "Custom icon not found");
    }

    await client.execute(
      `INSERT INTO custom_icon_page_publications (page_id, owner_id, file_path)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE owner_id = VALUES(owner_id)`,
      [pageId, safeUserId, publicPath]
    );
  });
}

export async function getCustomIconStorageUsage(userId: string) {
  const safeUserId = safeStorageSegment(userId);
  const ownerDirectory = path.join(customIconUploadRoot, safeUserId);
  let entries;
  try {
    entries = await readdir(ownerDirectory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { bytes: 0n, files: 0 };
    throw error;
  }

  let bytes = 0n;
  let files = 0;
  for (const entry of entries) {
    if (entry.name === restoreGenerationMarkerName) continue;
    const filePath = path.join(ownerDirectory, entry.name);
    const info = await lstat(filePath, { bigint: true });
    if (!entry.isFile() || !info.isFile()) {
      throw new ApiError(409, "CUSTOM_ICON_STORAGE_INVALID", "Custom icon storage contains an unsupported entry");
    }
    bytes += info.size;
    files += 1;
  }
  return { bytes, files };
}

export function assertCustomIconStorageLimit(
  currentBytes: bigint,
  incomingBytes: bigint,
  currentFiles: number,
  incomingFiles: number
) {
  const assessment = assessCustomIconStorageLimit(
    currentBytes,
    incomingBytes,
    currentFiles,
    incomingFiles,
    maxCustomIconStorageBytes,
    maxCustomIconFilesPerAccount
  );
  if (!assessment.accepted) {
    if (assessment.reason === "file-count-exceeded") {
      throw new ApiError(413, "CUSTOM_ICON_FILE_COUNT_LIMIT_EXCEEDED", "The account custom icon file-count limit has been reached");
    }
    throw new ApiError(413, "CUSTOM_ICON_STORAGE_QUOTA_EXCEEDED", "The account custom icon storage limit has been reached");
  }
  return assessment;
}

function toTimestamp(value: Date | string) {
  if (value instanceof Date) return value.getTime();
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export async function listCustomIcons(userId: string) {
  const safeUserId = safeStorageSegment(userId);
  return withUserAttachmentLock(safeUserId, async (client) => {
    const rows = await client.query<StoredCustomIconRow>(
      `SELECT id, file_path, last_used_at
       FROM custom_icons
       WHERE user_id = ?
       ORDER BY last_used_at DESC, created_at DESC
       LIMIT ?`,
      [safeUserId, customIconLibraryLimit]
    );

    const available = [] as Array<{ value: string; lastUsedAt: number }>;
    const missingIds: string[] = [];
    for (const row of rows) {
      const filePath = getCustomIconFilePath(row.file_path);
      if (!filePath) {
        missingIds.push(row.id);
        continue;
      }
      try {
        const fileStat = await lstat(filePath);
        if (!fileStat.isFile()) {
          missingIds.push(row.id);
          continue;
        }
        available.push({ value: `image:${row.file_path}`, lastUsedAt: toTimestamp(row.last_used_at) });
      } catch (error) {
        // Only a definitive absence proves that the library row is stale. A
        // permission, descriptor-exhaustion, I/O, or other transient filesystem
        // failure must not be converted into a durable DELETE from custom_icons.
        if (isDefinitivePathAbsenceError(error)) {
          missingIds.push(row.id);
          continue;
        }
        throw error;
      }
    }

    if (missingIds.length) {
      const placeholders = missingIds.map(() => "?").join(", ");
      await client.execute(
        `DELETE FROM custom_icons WHERE user_id = ? AND id IN (${placeholders})`,
        [safeUserId, ...missingIds]
      );
    }

    return available;
  });
}

export async function listCustomIconLibraryRemovalKeys(userId: string) {
  const safeUserId = safeStorageSegment(userId);
  const rows = await db.query<CustomIconLibraryRemovalRow>(
    `SELECT value_hash
     FROM custom_icon_library_removals
     WHERE user_id = ?
     ORDER BY removed_at DESC`,
    [safeUserId]
  );
  return rows.map((row) => row.value_hash);
}

export async function removeCustomIconFromLibrary(
  userId: string,
  value: string,
  { beforeMutation }: CustomIconMutationOptions = {}
) {
  const safeUserId = safeStorageSegment(userId);
  const normalized = normalizeCustomIconLibraryValue(value);
  const removedKey = getCustomIconLibraryRemovalKey(normalized);
  const publicPath = normalized.slice(imageIconPrefix.length);

  await withUserAttachmentLock(safeUserId, async (client) => {
    await beforeMutation?.(client);
    const usage = await client.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM custom_icon_library_removals WHERE user_id = ? AND value_hash <> ?",
      [safeUserId, removedKey]
    );
    if (Number(usage?.count) >= dataTransferResourceLimits.maxCustomIconLibraryRemovals) {
      throw new ApiError(413, "ICON_REMOVAL_LIMIT", "The workspace has reached its icon removal history limit");
    }
    await client.execute(
      `INSERT INTO custom_icon_library_removals (user_id, value_hash, removed_at)
       VALUES (?, ?, CURRENT_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE removed_at = VALUES(removed_at)`,
      [safeUserId, removedKey]
    );

    if (isServerCustomIconPath(publicPath) && publicPath.startsWith(`${customIconPublicPrefix}${safeUserId}/`)) {
      // Removing an icon from the library must not break pages or version history
      // that still reference its immutable upload URL. Keep the file on disk and
      // only remove the library record.
      await client.execute(
        "DELETE FROM custom_icons WHERE user_id = ? AND file_path = ?",
        [safeUserId, publicPath]
      );
    }
  });

  return { value: normalized, removedKey };
}

export async function restoreCustomIconToLibrary(
  userId: string,
  value: string,
  { beforeMutation }: CustomIconMutationOptions = {}
) {
  const safeUserId = safeStorageSegment(userId);
  const normalized = normalizeCustomIconLibraryValue(value);
  const removedKey = getCustomIconLibraryRemovalKey(normalized);
  const publicPath = normalized.slice(imageIconPrefix.length);

  await withUserAttachmentLock(safeUserId, async (client) => {
    await beforeMutation?.(client);
    await client.execute(
      "DELETE FROM custom_icon_library_removals WHERE user_id = ? AND value_hash = ?",
      [safeUserId, removedKey]
    );

    if (!isServerCustomIconPath(publicPath) || !publicPath.startsWith(`${customIconPublicPrefix}${safeUserId}/`)) return;
    const filePath = getCustomIconFilePath(publicPath);
    // Throw so a failed restore also rolls back removal of the tombstone.
    if (!filePath || !await hasExactIconFiles([filePath])) {
      throw new ApiError(404, "CUSTOM_ICON_NOT_FOUND", "Custom icon not found");
    }

    const filename = path.basename(publicPath);
    const iconId = safeStorageSegment(filename.slice(0, filename.lastIndexOf(".")));
    await client.execute(
      `INSERT INTO custom_icons (id, user_id, file_path, last_used_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE
         last_used_at = IF(user_id = VALUES(user_id), VALUES(last_used_at), last_used_at)`,
      [iconId, safeUserId, publicPath]
    );
  });
}

export async function rememberCustomIconPaths(
  userId: string,
  iconValues: readonly string[],
  { beforeMutation }: CustomIconMutationOptions = {}
) {
  const safeUserId = safeStorageSegment(userId);
  const paths = [...new Set(iconValues.flatMap((value) => {
    if (typeof value !== "string" || !value.startsWith("image:")) return [];
    const publicPath = value.slice("image:".length).trim();
    return isServerCustomIconPath(publicPath) ? [publicPath] : [];
  }))].slice(0, customIconLibraryLimit);

  await withUserAttachmentLock(safeUserId, async (client) => {
    await beforeMutation?.(client);
    for (const publicPath of paths) {
      await client.execute(
        `UPDATE custom_icons SET last_used_at = CURRENT_TIMESTAMP(3)
         WHERE user_id = ? AND file_path = ?`,
        [safeUserId, publicPath]
      );
    }
  });
}

export async function storeCustomIcon(
  userId: string,
  bytes: Buffer,
  { beforeMutation }: CustomIconMutationOptions = {}
) {
  const safeUserId = safeStorageSegment(userId);
  const fileType = detectCustomIconFileType(bytes);
  if (!fileType) {
    throw new ApiError(415, "INVALID_CUSTOM_ICON_FILE", "Custom icon must be a valid PNG, JPEG, WebP, or ICO image");
  }

  const iconId = createId("cicon");
  const filename = `${iconId}.${fileType.extension}`;
  const ownerDirectory = path.join(customIconUploadRoot, safeUserId);
  const filePath = path.join(ownerDirectory, filename);
  const publicPath = `${customIconPublicPrefix}${safeUserId}/${filename}`;

  return withUserAttachmentLock(safeUserId, async (client) => {
    await beforeMutation?.(client);
    const usage = await getCustomIconStorageUsage(safeUserId);
    assertCustomIconStorageLimit(usage.bytes, BigInt(bytes.length), usage.files, 1);
    await mkdir(ownerDirectory, { recursive: true });
    await writeFile(filePath, bytes, { flag: "wx", mode: 0o600 });
    try {
      await syncPath(filePath);
      await syncPath(ownerDirectory);
      await client.execute(
        `INSERT INTO custom_icons (id, user_id, file_path, last_used_at)
         VALUES (?, ?, ?, CURRENT_TIMESTAMP(3))`,
        [iconId, safeUserId, publicPath]
      );
    } catch (error) {
      await rm(filePath, { force: true }).catch(() => undefined);
      throw error;
    }

    return {
      value: `image:${publicPath}`,
      filePath: publicPath,
      mimeType: fileType.mimeType,
      lastUsedAt: Date.now()
    };
  });
}
