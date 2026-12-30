import path from "node:path";
import { storageOwnerDirectory } from "./storage-owner-path.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Dirent } from "node:fs";
import type { Writable } from "node:stream";
import { access, copyFile, link, lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import {
  pageTagBytes, readWorkspaceUsage, rebuildWorkspaceUsage, workspaceDataBudgetBytes, workspaceTagBytes, workspaceTagStorageSql
} from "./workspace-storage.js";
import { z } from "zod";
import { assertManifestValidationBudget, manifestValidationLimits } from "./backup-validation.js";
import { failFastArray as backupArray } from "./validation-errors.js";
import { syncPath } from "./storage-sync.js";
import { env } from "../config/env.js";
import {
  assertAttachmentStorageLimit,
  attachmentUploadRoot,
  getAttachmentFilePath,
  inspectStoredAttachmentContent,
  maxAttachmentStorageBytes,
  withUserAttachmentLock
} from "./attachments.js";
import {
  assertLosslessAttachmentMetadata,
  AttachmentMetadataIntegrityError
} from "./attachment-metadata-integrity.js";
import { disconnectPageCollaborators } from "./collaboration-server.js";
import {
  isUnsupportedCollaborationMaterializationVersion,
  needsCollaborationMaterialization
} from "./collaboration-protocol.js";
import {
  assertCustomIconStorageLimit,
  customIconPublicPrefix,
  customIconUploadRoot,
  detectCustomIconFileType,
  getCustomIconFilePath,
  isServerCustomIconPath,
  maxCustomIconStorageBytes
} from "./custom-icons.js";
import { db, transaction, type DbClient, type DbValue } from "./db.js";
import {
  assertCurrentAuthSession,
  assertCurrentAuthSessionBoundary,
  type AuthSessionBoundaryScope
} from "./auth-sessions.js";
import {
  readDataRestoreReceipt,
  replayDataRestoreReceipt,
  requireRestoreOperationId,
  type DataRestoreAdmission,
  type DataRestoreSummary
} from "./data-restore-operation.js";
import { ApiError } from "./http.js";
import { assertHierarchyDepth, maxBlockHierarchyDepth, maxPageHierarchyDepth } from "../utils/hierarchy.js";
import { iconValueSchema, imageIconPrefix, maxCustomIconBytes, normalizeIconValue } from "./icon-value.js";
import { assertPagesFitSharedDocument, addPageBlockUsage, emptyPageResourceUsage, type PageResourceUsage } from "./page-resource-limits.js";
import {
  createCustomCoverDataUrl,
  inspectCustomCoverBytes,
  inspectCustomCoverDataUrl,
  isCustomPageCoverValue,
  maxCustomCoverImageBytes,
  pageCoverPositionSchema,
  backupPageCoverUrlSchema,
  storedCustomPageCoverSentinel
} from "./page-cover.js";
import { backupIdConflict, reserveBackupResourceIds } from "./backup-resource-owners.js";
import { createId, windowsReservedDeviceNamePattern } from "./id.js";
import { portableIdSchema as idSchema } from "../utils/schemas.js";
import {
  getBackupPageShareIdentityMode,
  isExactBackupPageShareIdentityMatch,
  isLegacyBackupPageShareCurrentMatch,
  isRestorablePageShareTarget
} from "./page-share-integrity.js";
import { renderBlockHtml } from "./markdown.js";
import {
  parsePageVersionActorsJson,
  parsePageVersionChangesJson,
  pageVersionChangesForBackup,
  pageVersionMaxRowsPerPage,
  pageVersionMaxRetainedDeletionRowsPerPage,
  maxRestoredPageVersionRevision,
  isPageVersionOmittedValue,
  parsePageVersionSummaryJson
} from "./page-version-history.js";
import {
  backupShardRowLimits,
  dataTransferResourceLimits,
  measureJsonUtf8BytesWithinLimit
} from "./data-transfer-limits.js";
import { blockSortOrderLimits } from "./block-order-integrity.js";
import {
  maxAvatarBytes,
  normalizeAvatarDataUrl,
  supportedProfileLanguages,
  supportedProfileThemes,
  supportedDefaultPageModes,
  type SupportedDefaultPageMode,
  type SupportedProfileTheme
} from "./profile.js";
import {
  assertLosslessBackupBlockMetadata,
  validateStoredBlockMetadata,
  BackupMetadataIntegrityError
} from "./structured-metadata-integrity.js";
import {
  assertCanonicalStructuredMetadataModel,
  hasCanonicalStructuredMetadataPolicy,
  normalizeStructuredBlockMetadata,
  StructuredMetadataCanonicalityError
} from "./structured-metadata-canonical.js";
import { prepareBlockContent } from "./collaboration-block-content.js";
import {
  calculateZipArchiveSize,
  copyZipEntryToFile,
  crc32,
  readZipDirectory,
  readZipEntryBuffer,
  updateCrc32,
  ZipWriter
} from "./zip.js";
import type { BlockType, UserRow } from "../types/domain.js";
import { assertNoActiveCollaborationWriteLeases } from "./collaboration-write-lease.js";
import { preserveRecoveryGrantsForPages } from "./recovery-candidates.js";
import { rebuildOwnerPageCollectionMemberships, resolvePageCollectionMemberships } from "./collection-membership.js";
import { hasPageDeletionMembershipOutsideSubtree } from "./page-delete-snapshot.js";

export const dataTransferTempDir = path.join(attachmentUploadRoot, ".data-transfer");
export const activeDataTransferTempNames = new Set<string>();

export function releaseDataTransferTempName(entryPathOrName: string | null | undefined) {
  if (!entryPathOrName) return;
  activeDataTransferTempNames.delete(path.basename(entryPathOrName));
}
const manifestName = "brainvault-backup.json";
const backupFormat = "brainvault-backup";
const legacyBackupVersion = 1;
const pageCoverFileBackupVersion = 2;
const uploadedAssetBackupVersion = 3;
const completeWorkspaceBackupVersion = 4;
const explicitWorkspaceBackupVersion = 5;
const iconPublicationBackupVersion = 6;
// Version 7 moves the sections that grow with the workspace (blocks, history,
// comments, tag relations, icon publications) out of the manifest into
// bounded JSON shards, so no single JSON value has to hold the workspace.
// Versions 1-6 are read exactly as before.
const shardedBackupVersion = 7;
const backupVersion = shardedBackupVersion;
const maxManifestBytes = env.DATA_TRANSFER_MAX_MANIFEST_SIZE_MB * 1024 * 1024;
const baseShardedSections = ["blocks", "pageTags", "pageComments", "pageVersions", "customIconPublications"] as const;
const extendedShardVersion = 8;
// Version 9 records issuers for inspection and comparison. They never
// authorize a grant or override the issuer in the locked workspace.
const shareIssuerBackupVersion = 9;
const shardedSections = [...baseShardedSections, "tags", "pageShares", "collectionShares"] as const;
type ShardedSection = (typeof shardedSections)[number];
const shardPathPattern = /^data-shards\/(blocks|pageTags|pageComments|pageVersions|customIconPublications|tags|pageShares|collectionShares)\/\d{6}\.json$/;

/** Total backup JSON one export or restore may hold; see computeBackupDataBudgetBytes. */
export function backupDataBudgetBytes() {
  return workspaceDataBudgetBytes(env);
}

/**
 * Archive bytes a backup may have. A workspace that stays within every storage
 * quota must always be able to back itself up, so the configured transfer
 * limit is raised to what those quotas allow. Archive bytes are streamed to and
 * from disk, never held in memory.
 */
export function backupTransferBudgetBytes() {
  const configured = BigInt(env.DATA_TRANSFER_MAX_SIZE_MB) * 1024n * 1024n;
  const quotas = maxAttachmentStorageBytes + maxCustomIconStorageBytes + BigInt(backupDataBudgetBytes());
  return configured > quotas ? configured : quotas;
}
export type DataTransferOptions = Readonly<{
  /**
   * Keep the configured aggregate archive/manifest byte ceilings for ordinary
   * network backup import/export. Existing server-owned snapshots opt out when
   * read/restored; new snapshots use independent preparation byte ceilings.
   * Structural ZIP/count validation and authentication fences always apply.
   */
  enforceConfiguredSizeLimits?: boolean;
}>;

function configuredSizeLimitsEnabled(options: DataTransferOptions | undefined) {
  return options?.enforceConfiguredSizeLimits !== false;
}

// Creation limits are separate from read/restore options: lowering a quota
// must never make an already-created recovery point impossible to restore.
export type BackupPreparationOptions = DataTransferOptions & Readonly<{
  maxArchiveBytes?: bigint;
  maxManifestBytes?: number;
}>;
const databaseTimestampPattern = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;
const exportedAtTimestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

function isValidMachineTimestamp(value: string, pattern: RegExp) {
  const match = pattern.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (
    !Number.isInteger(year) || year < 1000 || year > 9999
    || month < 1 || month > 12
    || hour < 0 || hour > 23
    || minute < 0 || minute > 59
    || second < 0 || second > 59
  ) return false;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= daysInMonth[month - 1];
}

const timestampSchema = z.string().min(1).max(40)
  .refine((value) => isValidMachineTimestamp(value, databaseTimestampPattern), "Backup timestamp is invalid");
const exportedAtTimestampSchema = z.string().min(1).max(40)
  .refine((value) => isValidMachineTimestamp(value, exportedAtTimestampPattern), "Backup export timestamp is invalid");
const profileThemeSchema = z.enum(supportedProfileThemes);
const defaultPageModeSchema = z.enum(supportedDefaultPageModes);
const preferredLanguageSchema = z.enum(supportedProfileLanguages);
const nullableString = (max: number) => z.string().max(max).nullable();
const backupAvatarSchema = z
  .string()
  .max(Math.ceil((maxAvatarBytes * 4) / 3) + 128)
  .nullable()
  .refine((value) => {
    try {
      normalizeAvatarDataUrl(value);
      return true;
    } catch {
      return false;
    }
  }, "Backup avatar is invalid");
const restoreJournalPrefix = "restore-journal-";
export const dataRestoreGenerationMarkerName = ".brainvault-restore-generation.json";
const restoreGenerationMarkerSchema = z.object({
  version: z.literal(1),
  operationId: idSchema
}).strict();
const restoreJournalV1Schema = z.object({
  version: z.literal(1),
  userId: idSchema,
  operationId: idSchema,
  hadPreviousAttachments: z.boolean()
}).strict();
const restoreJournalV2Schema = z.object({
  version: z.literal(2),
  userId: idSchema,
  operationId: idSchema,
  hadPreviousAttachments: z.boolean()
}).strict();
const restoreJournalV3Schema = z.object({
  version: z.literal(3),
  userId: idSchema,
  operationId: idSchema,
  hadPreviousAttachments: z.boolean(),
  // Recovery must remain compatible with journals created before the current backup intake limits.
  restoredAttachmentIds: z.array(idSchema).max(1_000_000)
}).strict();
const customIconFilenameSchema = z.string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_-]{1,96}\.(?:png|jpg|webp|ico)$/)
  .refine((value) => {
    const extensionIndex = value.lastIndexOf(".");
    const basename = extensionIndex > 0 ? value.slice(0, extensionIndex) : value;
    return !windowsReservedDeviceNamePattern.test(basename);
  }, "Custom icon filename is reserved on Windows");
const restoreJournalV4Schema = z.object({
  version: z.literal(4),
  userId: idSchema,
  operationId: idSchema,
  hadPreviousAttachments: z.boolean(),
  hadPreviousCustomIcons: z.boolean(),
  // Recovery limits stay intentionally broad so a journal written by a future
  // intake configuration remains recoverable after an interrupted restore.
  restoredAttachmentIds: z.array(idSchema).max(1_000_000),
  restoredCustomIconFiles: z.array(customIconFilenameSchema).max(1_000_000)
}).strict();
const restoreJournalSchema = z.discriminatedUnion("version", [
  restoreJournalV1Schema,
  restoreJournalV2Schema,
  restoreJournalV3Schema,
  restoreJournalV4Schema
]);
const restoreJournalEnvelopeSchema = z.object({
  format: z.literal("brainvault-restore-journal"),
  integrityVersion: z.literal(1),
  journal: restoreJournalSchema,
  hmac: z.string().regex(/^[a-f0-9]{64}$/)
}).strict();
type RestoreJournal = z.infer<typeof restoreJournalSchema>;
type RestoreJournalV2 = z.infer<typeof restoreJournalV2Schema>;
type RestoreJournalV3 = z.infer<typeof restoreJournalV3Schema>;
type RestoreJournalV4 = z.infer<typeof restoreJournalV4Schema>;

const pageSchema = z.object({
  id: idSchema,
  title: z.string().max(160),
  icon: iconValueSchema.nullable(),
  cover_url: backupPageCoverUrlSchema.nullable(),
  cover_position_x: pageCoverPositionSchema.optional(),
  cover_position_y: pageCoverPositionSchema.optional(),
  is_archived: z.union([z.literal(0), z.literal(1)]),
  is_collection: z.union([z.literal(0), z.literal(1)]),
  parent_page_id: idSchema.nullable(),
  edit_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  content_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  created_at: timestampSchema,
  updated_at: timestampSchema
}).strict();

const blockTypes = [
  "MARKDOWN", "HEADING_1", "HEADING_2", "HEADING_3", "HEADING_4", "HEADING_5", "TODO", "UNORDERED_LIST", "ORDERED_LIST", "QUOTE", "CALLOUT", "TOGGLE", "ACCORDION", "TABLE",
  "KANBAN", "DATABASE", "TREEVIEW", "TIMETABLE", "GANTT", "BOOKMARK", "AI_CHAT", "MATH", "MERMAID", "CODE", "DIVIDER", "IMAGE", "VIDEO", "ATTACHMENT"
] as const satisfies readonly BlockType[];

const blockSchema = z.object({
  id: idSchema,
  page_id: idSchema,
  parent_block_id: idSchema.nullable(),
  type: z.enum(blockTypes),
  markdown: z.string().max(20_000),
  html_cache: z.string().nullable(),
  checked: z.union([z.literal(0), z.literal(1)]),
  sort_order: z.number().int()
    .min(blockSortOrderLimits.min)
    .max(blockSortOrderLimits.max),
  metadata: z.string().nullable(),
  edit_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  created_at: timestampSchema,
  updated_at: timestampSchema
}).strict();

const tagSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(50),
  created_at: timestampSchema
}).strict();

const pageTagSchema = z.object({ page_id: idSchema, tag_id: idSchema }).strict();
const byteCountSchema = z.string().min(1).max(20).regex(/^\d+$/);
const shareIssuerFields = {
  shared_by_user_id: idSchema.optional(),
  shared_by_username: z.string().min(3).max(50).regex(/^[a-zA-Z0-9._-]+$/).optional()
};
const pageShareSchema = z.object({
  page_id: idSchema,
  ...shareIssuerFields,
  // Optional only for backups exported before collaborator account IDs were
  // bound to sharing grants. New exports always include this field.
  shared_user_id: idSchema.optional(),
  shared_username: z.string().min(3).max(50).regex(/^[a-zA-Z0-9._-]+$/),
  permission: z.literal("EDIT"),
  created_at: timestampSchema
}).strict();
const collectionShareSchema = z.object({
  collection_id: idSchema,
  ...shareIssuerFields,
  shared_user_id: idSchema,
  shared_username: z.string().min(3).max(50).regex(/^[a-zA-Z0-9._-]+$/),
  permission: z.enum(["READ", "WRITE", "ADMIN"]),
  created_at: timestampSchema,
  // Optional only for version 4 compatibility. Version 5 exports and requires
  // this user-visible grant modification timestamp for lossless round trips.
  updated_at: timestampSchema.optional()
}).strict();
const pageCommentSchema = z.object({
  id: idSchema,
  page_id: idSchema,
  author_user_id: idSchema,
  author_username: z.string().min(3).max(50).regex(/^[a-zA-Z0-9._-]+$/),
  body: z.string().min(1).max(2_000),
  edit_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  created_at: timestampSchema,
  updated_at: timestampSchema
}).strict();
const attachmentSchema = z.object({
  blockId: idSchema,
  path: z.string().min(1).max(160),
  size: byteCountSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  crc32: z.number().int().min(0).max(0xffffffff)
}).strict();
const retainedAttachmentSchema = z.object({
  fileName: idSchema,
  path: z.string().min(1).max(160),
  size: byteCountSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  crc32: z.number().int().min(0).max(0xffffffff)
}).strict();
const pageCoverMimeTypeSchema = z.enum(["image/png", "image/jpeg", "image/webp"]);
const pageCoverFileSchema = z.object({
  pageId: idSchema,
  path: z.string().min(1).max(160),
  mimeType: pageCoverMimeTypeSchema,
  size: byteCountSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  crc32: z.number().int().min(0).max(0xffffffff)
}).strict();
const customIconMimeTypeSchema = z.enum([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/vnd.microsoft.icon"
]);
const customIconLibraryMetadataSchema = z.object({
  id: idSchema,
  last_used_at: timestampSchema,
  created_at: timestampSchema
}).strict();
const customIconFileSchema = z.object({
  fileName: customIconFilenameSchema,
  path: z.string().min(1).max(180),
  mimeType: customIconMimeTypeSchema,
  size: byteCountSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  crc32: z.number().int().min(0).max(0xffffffff),
  library: customIconLibraryMetadataSchema.nullable()
}).strict();
const customIconPublicationSchema = z.object({
  page_id: idSchema,
  fileName: customIconFilenameSchema,
  created_at: timestampSchema
}).strict();
const customIconLibraryRemovalSchema = z.object({
  value_hash: z.string().regex(/^[a-f0-9]{64}$/),
  removed_at: timestampSchema
}).strict();
function pageVersionJsonColumnSchema(label: string, validateValue: (value: string) => unknown) {
  return z.string().min(1).superRefine((value, context) => {
    try {
      validateValue(value);
    } catch (error) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : `Backup ${label} is invalid`
      });
    }
  });
}
const pageVersionSchema = z.object({
  page_id: idSchema,
  revision: z.number().int().min(1).max(maxRestoredPageVersionRevision),
  page_edit_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  page_content_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  actors: pageVersionJsonColumnSchema("page version actors", parsePageVersionActorsJson),
  source: z.string().min(1).max(32),
  change_count: z.number().int().min(0).max(0xffffffff),
  change_summary: pageVersionJsonColumnSchema("page version summary", parsePageVersionSummaryJson),
  changes: pageVersionJsonColumnSchema("page version changes", parsePageVersionChangesJson),
  created_at: timestampSchema
}).strict();

const navigationPageOrderSchema = z.object({
  page_id: idSchema,
  sort_order: z.number().int().min(0).max(dataTransferResourceLimits.maxPages - 1),
  // Optional only for version 4 compatibility. Version 5 preserves the source
  // timestamp instead of silently replacing it with restore time.
  updated_at: timestampSchema.optional()
}).strict();

const shardSchema = z.object({
  section: z.enum(shardedSections),
  path: z.string().max(80).regex(shardPathPattern),
  rows: z.number().int().min(1).max(manifestValidationLimits.maxArrayItems)
}).strict();

const shardRowSchemas = {
  tags: tagSchema,
  pageShares: pageShareSchema.required({ shared_user_id: true }),
  collectionShares: collectionShareSchema.required({ updated_at: true }),
  blocks: blockSchema,
  pageTags: pageTagSchema,
  pageComments: pageCommentSchema,
  pageVersions: pageVersionSchema,
  customIconPublications: customIconPublicationSchema
} as const;

const manifestSchema = z.object({
  format: z.literal(backupFormat),
  version: z.union([
    z.literal(legacyBackupVersion),
    z.literal(pageCoverFileBackupVersion),
    z.literal(uploadedAssetBackupVersion),
    z.literal(completeWorkspaceBackupVersion),
    z.literal(explicitWorkspaceBackupVersion),
    z.literal(iconPublicationBackupVersion),
    z.literal(shardedBackupVersion),
    z.literal(extendedShardVersion),
    z.literal(shareIssuerBackupVersion)
  ]),
  exportedAt: exportedAtTimestampSchema,
  source: z.object({ userId: idSchema, username: z.string().min(1).max(50) }).strict(),
  account: z.object({
    name: nullableString(80),
    avatar_data: backupAvatarSchema,
    preferred_language: preferredLanguageSchema.nullable(),
    default_collection_icon: iconValueSchema.nullable(),
    // Optional only for backups exported before account themes were added.
    theme: profileThemeSchema.optional(),
    // Optional for backups exported before the page-open mode preference existed;
    // restore keeps the destination account's current choice when it is absent.
    default_page_mode: defaultPageModeSchema.optional()
  }).strict(),
  data: z.object({
    pages: backupArray(pageSchema, dataTransferResourceLimits.maxPages),
    blocks: backupArray(blockSchema, dataTransferResourceLimits.maxBlocks),
    tags: backupArray(tagSchema, dataTransferResourceLimits.maxTags),
    pageTags: backupArray(pageTagSchema, dataTransferResourceLimits.maxPageTags),
    // Optional only for backward compatibility with backups exported before
    // page sharing relationships became part of the complete workspace format.
    pageShares: backupArray(pageShareSchema, dataTransferResourceLimits.maxPageShares).optional(),
    // Added compatibly to version 4, but required by version 5 so a current
    // backup cannot silently omit collection grants and still validate.
    collectionShares: backupArray(collectionShareSchema, dataTransferResourceLimits.maxPageShares).optional(),
    // Added compatibly to version 4, but required by version 5 so a current
    // backup cannot silently omit page discussions and still validate.
    pageComments: backupArray(pageCommentSchema, dataTransferResourceLimits.maxPageComments).optional(),
    // Version 4 introduced user-visible page history and navigation state.
    // Version 5 retains v4 import compatibility while making all current
    // workspace-state sections explicit and complete.
    pageVersions: backupArray(pageVersionSchema, dataTransferResourceLimits.maxPageVersions).optional(),
    navigationCollapsedPageIds: backupArray(idSchema, dataTransferResourceLimits.maxPages).optional(),
    navigationPageOrder: backupArray(navigationPageOrderSchema, dataTransferResourceLimits.maxPages).optional()
  }).strict(),
  attachments: backupArray(attachmentSchema, dataTransferResourceLimits.maxAttachments),
  // Version 3 also preserves any account attachment file that is intentionally
  // left on disk without a current ATTACHMENT block (for example after an
  // ambiguous database commit outcome), so the per-account uploads directory is
  // byte-complete rather than silently dropping retained files.
  retainedAttachments: backupArray(retainedAttachmentSchema, dataTransferResourceLimits.maxAttachments).optional(),
  // Version 2 moves custom cover bytes out of JSON so a handful of valid images
  // cannot exhaust the much smaller manifest limit. Version 1 remains importable.
  pageCovers: backupArray(pageCoverFileSchema, dataTransferResourceLimits.maxPageCovers).optional(),
  // Version 3 makes every uploaded custom icon self-contained in the archive,
  // including files removed from the picker library but intentionally retained
  // on disk for immutable icon URLs and historical references.
  customIcons: backupArray(customIconFileSchema, dataTransferResourceLimits.maxCustomIcons).optional(),
  customIconLibraryRemovals: backupArray(customIconLibraryRemovalSchema,
    dataTransferResourceLimits.maxCustomIconLibraryRemovals).optional(),
  // Version 6 preserves explicit owner-controlled icon publication grants.
  // Owner and public path are reconstructed, never trusted from the archive.
  customIconPublications: backupArray(customIconPublicationSchema,
    dataTransferResourceLimits.maxCustomIconPublications).optional(),
  // Version 7 lists the shard entries that hold its sharded sections.
  shards: backupArray(shardSchema, dataTransferResourceLimits.maxShardEntries).optional()
}).strict().superRefine((manifest, context) => {
  let issueCount = 0;
  const addIssue = (issue: Parameters<typeof context.addIssue>[0]) => {
    // Cross-version requirements can fail for every otherwise valid row too.
    if (++issueCount > 20) invalidBackup("The backup manifest is invalid");
    context.addIssue(issue);
  };
  if (manifest.version >= shardedBackupVersion) {
    if (!manifest.shards) {
      addIssue({ code: z.ZodIssueCode.custom, path: ["shards"], message: "Sharded backups must declare their data shards" });
    }
    // Sharded sections live only in their shards, never also in the manifest.
    const sections: readonly ShardedSection[] = manifest.version >= extendedShardVersion ? shardedSections : baseShardedSections;
    for (const section of sections) {
      const rows = section === "customIconPublications" ? manifest.customIconPublications : manifest.data[section];
      if (rows && rows.length) {
        addIssue({
          code: z.ZodIssueCode.custom, path: ["data", section],
          message: "This section must be stored in shards"
        });
      }
    }
    const paths = new Set<string>();
    for (const shard of manifest.shards ?? []) {
      if (!sections.includes(shard.section) || paths.has(shard.path) || !shard.path.startsWith(`data-shards/${shard.section}/`)) {
        addIssue({ code: z.ZodIssueCode.custom, path: ["shards"], message: "Shard paths must be unique and match their section" });
      }
      paths.add(shard.path);
    }
  } else if (manifest.shards !== undefined) {
    addIssue({ code: z.ZodIssueCode.custom, path: ["shards"], message: "Backups before version 7 cannot declare data shards" });
  }
  if (manifest.version >= iconPublicationBackupVersion && !manifest.customIconPublications) {
    addIssue({
      code: z.ZodIssueCode.custom, path: ["customIconPublications"],
      message: "Version 6 backups must declare custom icon publications"
    });
  }
  if (manifest.version < iconPublicationBackupVersion && manifest.customIconPublications !== undefined) {
    addIssue({
      code: z.ZodIssueCode.custom, path: ["customIconPublications"],
      message: "Backups before version 6 cannot declare custom icon publications"
    });
  }
  if (manifest.version !== legacyBackupVersion && !manifest.pageCovers) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["pageCovers"],
      message: "Version 2 and newer backups must declare page cover files"
    });
  }
  if (manifest.version === legacyBackupVersion && manifest.pageCovers) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["pageCovers"],
      message: "Version 1 backups cannot declare page cover files"
    });
  }
  if (manifest.version >= uploadedAssetBackupVersion && !manifest.retainedAttachments) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["retainedAttachments"],
      message: "Version 3 and newer backups must declare retained attachment files"
    });
  }
  if (manifest.version < uploadedAssetBackupVersion && manifest.retainedAttachments) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["retainedAttachments"],
      message: "Backups before version 3 cannot declare retained attachment files"
    });
  }
  if (manifest.version >= uploadedAssetBackupVersion && !manifest.customIcons) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["customIcons"],
      message: "Version 3 and newer backups must declare uploaded custom icon files"
    });
  }
  if (manifest.version >= uploadedAssetBackupVersion && !manifest.customIconLibraryRemovals) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["customIconLibraryRemovals"],
      message: "Version 3 and newer backups must declare custom icon library removal state"
    });
  }
  if (manifest.version < uploadedAssetBackupVersion && (manifest.customIcons || manifest.customIconLibraryRemovals)) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["customIcons"],
      message: "Backups before version 3 cannot declare uploaded custom icon state"
    });
  }
  if (manifest.version >= completeWorkspaceBackupVersion && !manifest.data.pageVersions) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["data", "pageVersions"],
      message: "Version 4 and newer backups must declare page version history"
    });
  }
  if (manifest.version >= completeWorkspaceBackupVersion && !manifest.data.navigationCollapsedPageIds) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["data", "navigationCollapsedPageIds"],
      message: "Version 4 and newer backups must declare owned-page navigation preferences"
    });
  }
  if (manifest.version >= explicitWorkspaceBackupVersion) {
    if (manifest.account.theme === undefined) {
      addIssue({
        code: z.ZodIssueCode.custom,
        path: ["account", "theme"],
        message: "Version 5 backups must declare the account theme"
      });
    }
    for (const [field, value, message] of [
      ["pageShares", manifest.data.pageShares, "Version 5 backups must declare page sharing grants"],
      ["collectionShares", manifest.data.collectionShares, "Version 5 backups must declare collection sharing grants"],
      ["pageComments", manifest.data.pageComments, "Version 5 backups must declare page comments"],
      ["navigationPageOrder", manifest.data.navigationPageOrder, "Version 5 backups must declare owned-page navigation order"]
    ] as const) {
      if (!value) {
        addIssue({
          code: z.ZodIssueCode.custom,
          path: ["data", field],
          message
        });
      }
    }
    manifest.data.pages.forEach((page, index) => {
      if (page.cover_position_x === undefined || page.cover_position_y === undefined) {
        addIssue({
          code: z.ZodIssueCode.custom,
          path: ["data", "pages", index],
          message: "Version 5 pages must preserve both cover position coordinates"
        });
      }
    });
    manifest.data.pageShares?.forEach((share, index) => {
      if (!share.shared_user_id) {
        addIssue({
          code: z.ZodIssueCode.custom,
          path: ["data", "pageShares", index, "shared_user_id"],
          message: "Version 5 page shares must bind the collaborator account ID"
        });
      }
    });
    manifest.data.collectionShares?.forEach((share, index) => {
      if (!share.updated_at) {
        addIssue({
          code: z.ZodIssueCode.custom,
          path: ["data", "collectionShares", index, "updated_at"],
          message: "Version 5 collection shares must preserve their update timestamp"
        });
      }
    });
    manifest.data.navigationPageOrder?.forEach((item, index) => {
      if (!item.updated_at) {
        addIssue({
          code: z.ZodIssueCode.custom,
          path: ["data", "navigationPageOrder", index, "updated_at"],
          message: "Version 5 navigation order entries must preserve their update timestamp"
        });
      }
    });
  }
  if (
    manifest.version < completeWorkspaceBackupVersion
    && (
      manifest.data.collectionShares
      || manifest.data.pageComments
      || manifest.data.pageVersions
      || manifest.data.navigationCollapsedPageIds
      || manifest.data.navigationPageOrder
    )
  ) {
    addIssue({
      code: z.ZodIssueCode.custom,
      path: ["data", "pageVersions"],
      message: "Backups before version 4 cannot declare collection shares, page comments, history, or navigation state"
    });
  }
});

export type BrainVaultBackup = z.infer<typeof manifestSchema>;

export function parseBackupManifest(value: unknown): BrainVaultBackup {
  assertManifestValidationBudget(value);
  try {
    return manifestSchema.parse(value);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    invalidBackup("The backup manifest is invalid");
  }
}

type BackupShard = NonNullable<BrainVaultBackup["shards"]>[number];
type ShardRows = Record<string, unknown>[];

// Old collaboration clients could create non-file IDs that cannot be used
// on Windows. Repair only ID slots in the bounded JSON, before strict parsing.
// A single map covers forward references, different shards and version history.
function repairLegacyBlockIds(value: unknown, replacements: Map<string, string>) {
  if (!Array.isArray(value)) return;
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    for (const field of ["id", "parent_block_id"]) {
      const id = row[field];
      if (typeof id !== "string" || !windowsReservedDeviceNamePattern.test(id)) continue;
      if (field === "id" && row.type === "ATTACHMENT") invalidBackup("Invalid attachment identifier");
      if (!replacements.has(id)) replacements.set(id, createId("blk"));
      row[field] = replacements.get(id);
    }
  }
}

function rebindHistoryBlockIds(manifest: BrainVaultBackup, replacements: Map<string, string>) {
  if (!replacements.size) return;
  for (const version of manifest.data.pageVersions ?? []) {
    // pageVersionSchema already checked this column. Preserve the original
    // metadata and leave unrelated history byte-for-byte unchanged.
    const changes = JSON.parse(version.changes) as ReturnType<typeof parsePageVersionChangesJson>;
    let changed = false;
    const replace = (id: string) => {
      const replacement = replacements.get(id);
      if (!replacement) return id;
      changed = true;
      return replacement;
    };
    for (const change of changes) {
      if (change.kind === "block-created" || change.kind === "block-deleted") {
        change.block.id = replace(change.block.id);
        if (change.block.parentBlockId) change.block.parentBlockId = replace(change.block.parentBlockId);
      } else if (change.kind === "block-updated") {
        change.blockId = replace(change.blockId);
        for (const field of change.fields) {
          if (field.field !== "parentBlockId") continue;
          if (typeof field.before === "string") field.before = replace(field.before);
          if (typeof field.after === "string") field.after = replace(field.after);
        }
      }
    }
    if (!changed) continue;
    version.changes = JSON.stringify(changes);
    if (!pageVersionSchema.safeParse(version).success) invalidBackup("Invalid remapped page history");
  }
}

function parseArchiveManifest(buffer: Buffer) {
  const value = JSON.parse(buffer.toString("utf8"));
  const replacements = new Map<string, string>();
  if (value?.version < shardedBackupVersion) {
    assertManifestValidationBudget(value);
    repairLegacyBlockIds(value?.data?.blocks, replacements);
  }
  const manifest = parseBackupManifest(value);
  rebindHistoryBlockIds(manifest, replacements);
  return manifest;
}

function getShardedSectionRows(manifest: BrainVaultBackup, section: ShardedSection): ShardRows {
  const rows = section === "customIconPublications" ? manifest.customIconPublications : manifest.data[section];
  return (rows ?? []) as ShardRows;
}

function setShardedSectionRows(manifest: BrainVaultBackup, section: ShardedSection, rows: ShardRows) {
  if (section === "customIconPublications") {
    manifest.customIconPublications = rows as NonNullable<BrainVaultBackup["customIconPublications"]>;
  } else {
    (manifest.data as unknown as Record<string, unknown>)[section] = rows;
  }
}

/**
 * Reads a version 7 backup's shards into its manifest. Each shard is parsed and
 * validated on its own, so peak memory is one shard plus the rows kept, and the
 * total is bounded by the data budget. Older versions have no shards.
 */
/**
 * A backup larger than this server can hold in memory at once. The archive is
 * intact and nothing was replaced; an administrator can restore it after
 * giving Node.js a larger heap or lowering the export/import concurrency.
 */
function dataRestoreMemoryBudgetError(requiredBytes: bigint, budgetBytes: bigint) {
  const mib = (bytes: bigint) => Number((bytes + 1024n * 1024n - 1n) / (1024n * 1024n));
  return new ApiError(
    413,
    "DATA_RESTORE_MEMORY_BUDGET_EXCEEDED",
    "The backup is intact, but it holds more data than this server can restore at once. Nothing was replaced.",
    {
      reason: "SERVER_MEMORY_BUDGET",
      requiredMb: mib(requiredBytes),
      maxMb: mib(budgetBytes),
      // What decides the budget (see computeBackupDataBudgetBytes).
      settings: ["NODE_OPTIONS=--max-old-space-size", "DATA_TRANSFER_MAX_DATA_SIZE_MB", "DATA_EXPORT_MAX_CONCURRENT", "DATA_IMPORT_MAX_CONCURRENT"]
    }
  );
}

export function assertBackupShardCounts(shards: readonly BackupShard[], budgetBytes: number) {
  const remaining = backupShardRowLimits(budgetBytes);
  for (const { section, rows } of shards) {
    // Each shard's decoded length must equal its declaration (parseBackupShard).
    if (rows > remaining[section]) invalidBackup(`Too many ${section} records in the backup`);
    remaining[section] -= rows;
  }
}

async function loadBackupShards(
  zipPath: string,
  entryByName: Map<string, Awaited<ReturnType<typeof readZipDirectory>>[number]>,
  manifest: BrainVaultBackup,
  manifestBytes: bigint,
  enforceConfiguredSizeLimits: boolean,
  checkProgress?: () => void
) {
  if (manifest.version < shardedBackupVersion) return;
  const dataBudget = BigInt(backupDataBudgetBytes());
  // Existing server-owned snapshots must survive a later quota reduction.
  if (enforceConfiguredSizeLimits) assertBackupShardCounts(manifest.shards ?? [], Number(dataBudget));
  // The budget follows this server's heap and concurrency settings, so a
  // backup made on a larger server can be refused here although it is intact.
  // Measure it before reading any shard, and say which setting decides it.
  let requiredBytes = manifestBytes;
  for (const shard of manifest.shards ?? []) {
    requiredBytes += entryByName.get(shard.path)?.uncompressedSize ?? 0n;
  }
  if (enforceConfiguredSizeLimits && requiredBytes > dataBudget) {
    throw dataRestoreMemoryBudgetError(requiredBytes, dataBudget);
  }
  let totalBytes = manifestBytes;
  const sections = manifest.version >= extendedShardVersion ? shardedSections : baseShardedSections;
  const collected = new Map<ShardedSection, ShardRows>(sections.map((section) => [section, []]));
  const replacements = new Map<string, string>();
  for (const shard of manifest.shards ?? []) {
    checkProgress?.();
    const entry = entryByName.get(shard.path);
    if (!entry) invalidBackup(`${shard.path} is missing`);
    if (entry.uncompressedSize > BigInt(dataTransferResourceLimits.maxShardBytes)) invalidBackup(`${shard.path} is too large`);
    totalBytes += entry.uncompressedSize;
    if (enforceConfiguredSizeLimits && totalBytes > dataBudget) {
      throw dataRestoreMemoryBudgetError(totalBytes, dataBudget);
    }
    const buffer = await readZipEntryBuffer(zipPath, entry, dataTransferResourceLimits.maxShardBytes).catch((error) => {
      if (error instanceof ApiError) throw error;
      return invalidBackup(`${shard.path} is invalid`);
    });
    const rows = parseBackupShard(shard, buffer, replacements);
    const target = collected.get(shard.section)!;
    for (const row of rows) target.push(row);
  }
  for (const [section, rows] of collected) setShardedSectionRows(manifest, section, rows);
  rebindHistoryBlockIds(manifest, replacements);
}

function parseBackupShard(shard: BackupShard, buffer: Buffer, legacyIds?: Map<string, string>) {
  try {
    const value: unknown = JSON.parse(buffer.toString("utf8"));
    assertManifestValidationBudget(value);
    if (legacyIds && shard.section === "blocks") repairLegacyBlockIds(value, legacyIds);
    const rows = backupArray(shardRowSchemas[shard.section], manifestValidationLimits.maxArrayItems).parse(value) as ShardRows;
    if (rows.length !== shard.rows) invalidBackup(`${shard.path} does not hold the declared rows`);
    return rows;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    invalidBackup(`${shard.path} is invalid`);
  }
}

/**
 * Splits a complete manifest into a compatible root manifest and its shards.
 * Rows keep their order; a shard holds whole rows up to the target size.
 */
function shardBackupManifest(manifest: BrainVaultBackup) {
  const shards: Array<BackupShard & { buffer: Buffer }> = [];
  const extended = manifest.version >= extendedShardVersion;
  const root: BrainVaultBackup = { ...manifest, data: { ...manifest.data } };
  for (const section of extended ? shardedSections : baseShardedSections) {
    const rows = getShardedSectionRows(manifest, section);
    let parts: string[] = [];
    let partBytes = 2;
    const flush = () => {
      if (!parts.length) return;
      if (shards.length >= dataTransferResourceLimits.maxShardEntries) {
        throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The workspace needs more backup shards than allowed");
      }
      const index = shards.filter((shard) => shard.section === section).length + 1;
      shards.push({
        section,
        path: `data-shards/${section}/${String(index).padStart(6, "0")}.json`,
        rows: parts.length,
        buffer: Buffer.from(`[${parts.join(",")}]`, "utf8")
      });
      parts = [];
      partBytes = 2;
    };
    for (const row of rows) {
      const json = JSON.stringify(row);
      const bytes = Buffer.byteLength(json, "utf8");
      if (bytes + 2 > dataTransferResourceLimits.maxShardBytes) {
        throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", `One ${section} record is too large for a backup`);
      }
      if (parts.length && (partBytes + bytes + 1 > dataTransferResourceLimits.shardTargetBytes
        || parts.length >= manifestValidationLimits.maxArrayItems)) flush();
      parts.push(json);
      partBytes += bytes + 1;
    }
    flush();
    setShardedSectionRows(root, section, []);
  }
  root.shards = shards.map(({ section, path: shardPath, rows }) => ({ section, path: shardPath, rows }));
  return { root, shards };
}
type BackupPage = BrainVaultBackup["data"]["pages"][number];
type BackupBlock = BrainVaultBackup["data"]["blocks"][number];
type BackupTag = BrainVaultBackup["data"]["tags"][number];
type BackupPageShare = z.infer<typeof pageShareSchema>;
type BackupCollectionShare = z.infer<typeof collectionShareSchema>;
type BackupPageComment = z.infer<typeof pageCommentSchema>;
type BackupPageVersion = z.infer<typeof pageVersionSchema>;
type BackupPageCoverFile = z.infer<typeof pageCoverFileSchema>;
type BackupRetainedAttachmentFile = z.infer<typeof retainedAttachmentSchema>;
type BackupCustomIconFile = z.infer<typeof customIconFileSchema>;

type WorkspaceRestoreAccountRow = {
  name: string | null;
  avatar_data: string | null;
  preferred_language: string | null;
  default_collection_icon: string | null;
  theme: SupportedProfileTheme;
  default_page_mode: SupportedDefaultPageMode;
};

type WorkspaceRestorePageRow = {
  id: string;
  parent_page_id: string | null;
  edit_version: number;
  content_version: number;
};

type WorkspaceRestoreCollectionMembershipRow = {
  page_id: string;
  collection_id: string;
};

type WorkspaceRestoreBlockRow = {
  id: string;
  page_id: string;
  parent_block_id: string | null;
  type: BlockType;
  edit_version: number;
};

type WorkspaceRestoreShareRow = {
  page_id: string;
  user_id: string;
  permission: "EDIT";
  shared_by: string;
  generation: string;
  shared_at: string;
};

type WorkspaceRestoreCollectionShareRow = {
  collection_id: string;
  user_id: string;
  permission: "READ" | "WRITE" | "ADMIN";
  shared_by: string;
  generation: string;
  shared_at: string;
  updated_at: string;
};

type WorkspaceRestorePageCommentRow = {
  id: string;
  page_id: string;
  user_id: string;
  body: string;
  edit_version: number;
  created_at: string;
  updated_at: string;
};

type WorkspaceRestoreCustomIconRow = {
  id: string;
  file_path: string;
  last_used_at: string;
  created_at: string;
};

type WorkspaceRestoreCustomIconRemovalRow = {
  value_hash: string;
  removed_at: string;
};

type WorkspaceRestorePageVersionRow = {
  page_id: string;
  revision: number | bigint;
  page_edit_version: number | bigint;
  page_content_version: number | bigint;
  actors: string;
  source: string;
  change_count: number;
  change_summary: string;
  changes: string;
  created_at: string;
};

type RestoredPageShare = {
  pageId: string;
  userId: string;
  sharedBy: string;
  permission: "EDIT";
  createdAt: string;
};

type RestoreSharingPlan = {
  mode: "backup" | "legacy-preserved";
  shares: RestoredPageShare[];
};

type RestoredCollectionShare = {
  collectionId: string;
  userId: string;
  sharedBy: string;
  permission: "READ" | "WRITE" | "ADMIN";
  createdAt: string;
  updatedAt: string;
};

type RestoreCollectionSharingPlan = {
  mode: "backup" | "legacy-preserved";
  shares: RestoredCollectionShare[];
};

type RestoredPageComment = {
  id: string;
  pageId: string;
  userId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
};

type CollaboratorNavigationCollapsedRow = {
  user_id: string;
  page_id: string;
  created_at: string;
};

type CollaboratorNavigationOrderRow = {
  user_id: string;
  page_id: string;
  sort_order: number;
  updated_at: string;
};

type RestoreCollaboratorNavigationPlan = {
  collapsed: CollaboratorNavigationCollapsedRow[];
  order: CollaboratorNavigationOrderRow[];
};

type WorkspaceCollaborationStateRow = {
  page_id: string;
  latest_update_id: number | bigint | null;
  materialized_update_id: number | bigint | null;
  materialization_version: number | bigint | null;
  document_epoch: string | null;
};

type RawAccountRow = {
  id: string;
  username: string;
  name: string | null;
  avatar_data: string | null;
  preferred_language: string | null;
  default_collection_icon: string | null;
  theme: SupportedProfileTheme;
  default_page_mode: SupportedDefaultPageMode;
};

type RawCustomIconRow = {
  id: string;
  file_path: string;
  last_used_at: string;
  created_at: string;
};

type RawCustomIconLibraryRemovalRow = {
  value_hash: string;
  removed_at: string;
};

type FileInspection = { size: bigint; sha256: string; crc32: number };

export async function ensureDataTransferDirectories() {
  await mkdir(dataTransferTempDir, { recursive: true });
}

async function inspectFile(filePath: string): Promise<FileInspection> {
  const hash = createHash("sha256");
  let checksum = 0;
  let size = 0n;
  for await (const chunk of createReadStream(filePath)) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(data);
    checksum = updateCrc32(checksum, data);
    size += BigInt(data.length);
  }
  return { size, sha256: hash.digest("hex"), crc32: checksum };
}

async function syncDirectoryIfPresent(value: string) {
  if (await pathExists(value)) await syncPath(value);
}

function parseCollaborationUpdateId(value: number | bigint | null | undefined) {
  const updateId = Number(value ?? 0);
  if (!Number.isSafeInteger(updateId) || updateId < 0) {
    throw new ApiError(
      500,
      "INVALID_COLLABORATION_STATE",
      "Collaboration update id exceeded the supported range"
    );
  }
  return updateId;
}

async function assertWorkspaceCollaborationMaterialized(client: DbClient, pageIds: string[], lock = false) {
  const lockClause = lock ? " FOR UPDATE" : "";
  const pending: Array<{
    pageId: string;
    latestUpdateId: number;
    materializedUpdateId: number;
    materializationVersion: number;
    documentEpoch: string | null;
  }> = [];
  for (let index = 0; index < pageIds.length; index += 500) {
    const group = pageIds.slice(index, index + 500);
    if (!group.length) continue;
    const rows = await client.query<WorkspaceCollaborationStateRow>(
      `SELECT p.id AS page_id, MAX(y.id) AS latest_update_id,
         COALESCE(s.materialized_update_id, 0) AS materialized_update_id,
         COALESCE(s.materialization_version, 0) AS materialization_version,
         s.document_epoch AS document_epoch
       FROM pages p
       LEFT JOIN page_yjs_updates y ON y.page_id = p.id
       LEFT JOIN page_collaboration_state s ON s.page_id = p.id
       WHERE p.id IN (${group.map(() => "?").join(",")})
       GROUP BY p.id, s.materialized_update_id, s.materialization_version, s.document_epoch
       ORDER BY p.id ASC${lockClause}`,
      group
    );
    for (const row of rows) {
      const latestUpdateId = parseCollaborationUpdateId(row.latest_update_id);
      const materializedUpdateId = parseCollaborationUpdateId(row.materialized_update_id);
      const materializationVersion = parseCollaborationUpdateId(row.materialization_version);
      if (isUnsupportedCollaborationMaterializationVersion(materializationVersion)) {
        throw new ApiError(
          409,
          "COLLABORATION_MATERIALIZATION_VERSION_UNSUPPORTED",
          "Collaboration state was written by a newer BrainVault version. Upgrade this server before exporting or replacing workspace data.",
          { pageId: row.page_id, materializationVersion }
        );
      }
      if (needsCollaborationMaterialization({
        latestUpdateId,
        materializedUpdateId,
        materializationVersion
      })) {
        pending.push({
          pageId: row.page_id,
          latestUpdateId,
          materializedUpdateId,
          materializationVersion,
          // Lets the owner's browser bring the saved page up to date itself
          // (PUT .../collaboration/snapshot) and retry, instead of being told
          // to find and open each page.
          documentEpoch: row.document_epoch ?? null
        });
      }
    }
  }

  if (pending.length) {
    throw new ApiError(
      409,
      "COLLABORATION_CHANGES_PENDING",
      "Synchronize every collaborative page before exporting or replacing workspace data. No data was replaced.",
      {
        pendingPageCount: pending.length,
        pages: pending.slice(0, 100),
        truncated: pending.length > 100
      }
    );
  }
}

async function listWorkspaceRestoreAssetFiles(
  directory: string,
  label: string,
  isValidName: (name: string) => boolean
) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as Array<{ name: string; size: string }>;
    throw error;
  }

  const files: Array<{ name: string; size: string }> = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name === dataRestoreGenerationMarkerName) continue;
    if (!entry.isFile() || !isValidName(entry.name)) {
      throw new ApiError(
        409,
        "DATA_RESTORE_ASSET_STORAGE_INVALID",
        `${label} storage contains an unsupported entry: ${entry.name}`
      );
    }
    const fileInfo = await stat(path.join(directory, entry.name));
    if (!fileInfo.isFile()) {
      throw new ApiError(
        409,
        "DATA_RESTORE_ASSET_STORAGE_INVALID",
        `${label} storage entry is not a regular file: ${entry.name}`
      );
    }
    files.push({ name: entry.name, size: String(fileInfo.size) });
  }
  return files;
}

async function getWorkspaceRestoreCollectionMemberships(
  client: DbClient,
  pages: readonly Pick<WorkspaceRestorePageRow, "id">[],
  lock = false
) {
  const pageIds = [...new Set(pages.map((page) => page.id).filter(Boolean))].sort();
  const membershipsByPageId = new Map<string, WorkspaceRestoreCollectionMembershipRow>();
  const remember = (rows: WorkspaceRestoreCollectionMembershipRow[]) => {
    for (const row of rows) {
      // page_id is the table's primary key, so it safely de-duplicates rows
      // returned by both the forward and reverse foreign-key lookups.
      membershipsByPageId.set(row.page_id, row);
    }
  };

  for (let offset = 0; offset < pageIds.length; offset += 500) {
    const group = pageIds.slice(offset, offset + 500);
    const pageRows = await client.query<WorkspaceRestoreCollectionMembershipRow>(
      `SELECT page_id, collection_id
       FROM page_collection_memberships
       WHERE page_id IN (${group.map(() => "?").join(", ")})
       ORDER BY page_id ASC, collection_id ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    remember(pageRows);

    // Deleting every owned page also cascades through collection_id. Lock and
    // validate that reverse edge so a malformed/legacy membership cannot make
    // this workspace restore silently mutate a surviving page in another scope.
    const collectionRows = await client.query<WorkspaceRestoreCollectionMembershipRow>(
      `SELECT page_id, collection_id
       FROM page_collection_memberships
       WHERE collection_id IN (${group.map(() => "?").join(", ")})
       ORDER BY collection_id ASC, page_id ASC${lock ? " FOR UPDATE" : ""}`,
      group
    );
    remember(collectionRows);
  }

  const memberships = [...membershipsByPageId.values()].sort(
    (left, right) =>
      left.page_id.localeCompare(right.page_id)
      || left.collection_id.localeCompare(right.collection_id)
  );
  if (!hasPageDeletionMembershipOutsideSubtree(pages, memberships)) return memberships;

  // Do not disclose the surviving page id: an inconsistent relation can cross
  // a workspace boundary, and the restore actor is authorized only here.
  throw new ApiError(
    409,
    "DATA_RESTORE_CONFLICT",
    "The workspace collection membership graph changed or is inconsistent. No data was replaced."
  );
}

async function createWorkspaceRestoreSnapshot(
  userId: string,
  client: DbClient = db,
  lock = false,
  includeCustomIconAssets = false
) {
  const lockClause = lock ? " FOR UPDATE" : "";
  const account = await client.queryOne<WorkspaceRestoreAccountRow>(
    `SELECT name, avatar_data, preferred_language, default_collection_icon, theme, default_page_mode
     FROM users WHERE id = ?${lockClause}`,
    [userId]
  );
  if (!account) throw new ApiError(404, "NOT_FOUND", "User not found");

  const pages = await client.query<WorkspaceRestorePageRow>(
    `SELECT id, parent_page_id, edit_version, content_version
     FROM pages WHERE owner_id = ? ORDER BY id ASC${lockClause}`,
    [userId]
  );
  const collectionMemberships = await getWorkspaceRestoreCollectionMemberships(client, pages, lock);
  await assertWorkspaceCollaborationMaterialized(client, pages.map((page) => page.id), lock);
  const blocks = await client.query<WorkspaceRestoreBlockRow>(
    `SELECT b.id, b.page_id, b.parent_block_id, b.type, b.edit_version
     FROM blocks b INNER JOIN pages p ON p.id = b.page_id
     WHERE p.owner_id = ? ORDER BY b.id ASC${lockClause}`,
    [userId]
  );
  // Fingerprint the same linked tag state as export. Retention can reclaim
  // unreferenced rows during upload without changing any page.
  const pageTags = await client.query<{
    page_id: string; tag_id: string; owner_id: string; name: string; created_at: string
  }>(
    `SELECT pt.page_id, pt.tag_id, t.owner_id, t.name,
            DATE_FORMAT(t.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
     FROM page_tags pt INNER JOIN pages p ON p.id = pt.page_id
     INNER JOIN tags t ON t.id = pt.tag_id
     WHERE p.owner_id = ?
     ORDER BY pt.page_id ASC, pt.tag_id ASC${lockClause}`,
    [userId]
  );
  const shares = await client.query<WorkspaceRestoreShareRow>(
    `SELECT ps.page_id, ps.user_id, ps.permission, ps.shared_by, ps.generation,
            DATE_FORMAT(ps.created_at, '%Y-%m-%d %H:%i:%s.%f') AS shared_at
     FROM page_shares ps INNER JOIN pages p ON p.id = ps.page_id
     WHERE p.owner_id = ?
     ORDER BY ps.page_id ASC, ps.user_id ASC${lockClause}`,
    [userId]
  );
  const collectionShares = await client.query<WorkspaceRestoreCollectionShareRow>(
    `SELECT cs.collection_id, cs.user_id, cs.permission, cs.shared_by, cs.generation,
            DATE_FORMAT(cs.created_at, '%Y-%m-%d %H:%i:%s.%f') AS shared_at,
            DATE_FORMAT(cs.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at
     FROM collection_shares cs INNER JOIN pages p ON p.id = cs.collection_id
     WHERE p.owner_id = ? AND p.is_collection = 1
     ORDER BY cs.collection_id ASC, cs.user_id ASC${lockClause}`,
    [userId]
  );
  const pageComments = await client.query<WorkspaceRestorePageCommentRow>(
    `SELECT pc.id, pc.page_id, pc.user_id, pc.body, pc.edit_version,
            DATE_FORMAT(pc.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at,
            DATE_FORMAT(pc.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at
     FROM page_comments pc INNER JOIN pages p ON p.id = pc.page_id
     WHERE p.owner_id = ?
     ORDER BY pc.page_id ASC, pc.created_at ASC, pc.id ASC${lockClause}`,
    [userId]
  );
  const pageVersions = await client.query<WorkspaceRestorePageVersionRow>(
    `SELECT pv.page_id, pv.revision, pv.page_edit_version, pv.page_content_version,
            CAST(pv.actors AS CHAR CHARACTER SET utf8mb4) AS actors,
            pv.source, pv.change_count,
            CAST(pv.change_summary AS CHAR CHARACTER SET utf8mb4) AS change_summary,
            CAST(pv.changes AS CHAR CHARACTER SET utf8mb4) AS changes,
            DATE_FORMAT(pv.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
     FROM page_versions pv INNER JOIN pages p ON p.id = pv.page_id
     WHERE p.owner_id = ?
     ORDER BY pv.page_id ASC, pv.revision ASC${lockClause}`,
    [userId]
  );
  const navigationCollapsedPageIds = (await client.query<{ page_id: string }>(
    `SELECT np.page_id
     FROM user_navigation_collapsed_pages np
     INNER JOIN pages p ON p.id = np.page_id
     WHERE np.user_id = ? AND p.owner_id = ?
     ORDER BY np.page_id ASC${lockClause}`,
    [userId, userId]
  )).map((row) => row.page_id);
  const navigationPageOrder = await client.query<{ page_id: string; sort_order: number; updated_at: string }>(
    `SELECT no.page_id, no.sort_order,
            DATE_FORMAT(no.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at
     FROM user_navigation_page_order no
     INNER JOIN pages p ON p.id = no.page_id
     WHERE no.user_id = ? AND p.owner_id = ?
     ORDER BY no.sort_order ASC, no.page_id ASC${lockClause}`,
    [userId, userId]
  );
  const customIcons = await client.query<WorkspaceRestoreCustomIconRow>(
    `SELECT id, file_path,
            DATE_FORMAT(last_used_at, '%Y-%m-%d %H:%i:%s.%f') AS last_used_at,
            DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
     FROM custom_icons
     WHERE user_id = ?
     ORDER BY id ASC${lockClause}`,
    [userId]
  );
  const customIconPublications = await client.query<{
    page_id: string; file_path: string; created_at: string
  }>(
    `SELECT cip.page_id, cip.file_path,
            DATE_FORMAT(cip.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
     FROM custom_icon_page_publications cip
     INNER JOIN pages p ON p.id = cip.page_id AND p.owner_id = cip.owner_id
     WHERE cip.owner_id = ? AND p.owner_id = ?
     ORDER BY cip.page_id ASC, cip.file_path ASC${lockClause}`,
    [userId, userId]
  );
  const customIconRemovals = await client.query<WorkspaceRestoreCustomIconRemovalRow>(
    `SELECT value_hash,
            DATE_FORMAT(removed_at, '%Y-%m-%d %H:%i:%s.%f') AS removed_at
     FROM custom_icon_library_removals
     WHERE user_id = ?
     ORDER BY value_hash ASC${lockClause}`,
    [userId]
  );
  const attachmentAssetFiles = await listWorkspaceRestoreAssetFiles(
    storageOwnerDirectory(attachmentUploadRoot, userId),
    "Attachment",
    (name) => idSchema.safeParse(name).success
  );
  const customIconAssetFiles = includeCustomIconAssets
    ? await listWorkspaceRestoreAssetFiles(
      storageOwnerDirectory(customIconUploadRoot, userId),
      "Custom icon",
      (name) => customIconFilenameSchema.safeParse(name).success
    )
    : [];

  const hash = createHash("sha256");
  hash.update(`account\0${JSON.stringify(account)}\n`);
  for (const page of pages) {
    hash.update(
      `page\0${page.id}\0${page.parent_page_id ?? ""}\0${Number(page.edit_version ?? 1)}\0${Number(page.content_version ?? 1)}\n`
    );
  }
  for (const membership of collectionMemberships) {
    hash.update(`collection-membership\0${membership.page_id}\0${membership.collection_id}\n`);
  }
  for (const block of blocks) {
    hash.update(
      `block\0${block.id}\0${block.page_id}\0${block.parent_block_id ?? ""}\0${block.type}\0${Number(block.edit_version ?? 1)}\n`
    );
  }
  for (const tag of pageTags) {
    hash.update(`page-tag\0${JSON.stringify(tag)}\n`);
  }
  for (const share of shares) {
    hash.update(
      `share\0${share.page_id}\0${share.user_id}\0${share.permission}\0${share.shared_by}\0${share.generation}\0${share.shared_at}\n`
    );
  }
  for (const share of collectionShares) {
    hash.update(
      `collection-share\0${share.collection_id}\0${share.user_id}\0${share.permission}\0${share.shared_by}\0${share.generation}\0${share.shared_at}\0${share.updated_at}\n`
    );
  }
  for (const comment of pageComments) {
    hash.update(`page-comment\0${JSON.stringify(comment)}\n`);
  }
  for (const version of pageVersions) {
    hash.update(
      `page-version\0${version.page_id}\0${String(version.revision)}\0${String(version.page_edit_version)}\0${String(version.page_content_version)}\0${version.actors}\0${version.source}\0${version.change_count}\0${version.change_summary}\0${version.changes}\0${version.created_at}\n`
    );
  }
  for (const pageId of navigationCollapsedPageIds) {
    hash.update(`navigation-collapsed\0${pageId}\n`);
  }
  for (const item of navigationPageOrder) {
    hash.update(`navigation-order\0${item.page_id}\0${Number(item.sort_order)}\0${item.updated_at}\n`);
  }
  for (const icon of customIcons) {
    hash.update(
      `custom-icon\0${icon.id}\0${icon.file_path}\0${icon.last_used_at}\0${icon.created_at}\n`
    );
  }
  for (const publication of customIconPublications) {
    hash.update(`custom-icon-publication\0${JSON.stringify(publication)}\n`);
  }
  for (const removal of customIconRemovals) {
    hash.update(`custom-icon-removal\0${removal.value_hash}\0${removal.removed_at}\n`);
  }
  for (const file of attachmentAssetFiles) {
    hash.update(`attachment-file\0${file.name}\0${file.size}\n`);
  }
  for (const file of customIconAssetFiles) {
    hash.update(`custom-icon-file\0${file.name}\0${file.size}\n`);
  }
  return {
    fingerprint: hash.digest("hex"),
    pageIds: pages.map((page) => page.id),
    collectionMemberships,
    shares,
    collectionShares
  };
}

function invalidBackup(message: string, details?: unknown): never {
  throw new ApiError(400, "INVALID_DATA_BACKUP", message, details);
}

function isBlockDeletionHistoryEntry(version: { change_summary: string }) {
  try {
    const summary = JSON.parse(version.change_summary) as { blocksDeleted?: unknown } | null;
    return Number(summary?.blocksDeleted ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Version history is the part of a workspace that grows on its own, and a
 * backup used to fail as a whole once history passed the backup limits. That
 * also blocked snapshots and the safety copy taken before a restore, so every
 * recovery path disappeared at once. Current content is never cut: only the
 * oldest history entries are left out until the history fits, ordinary entries
 * first and entries holding a deleted block (their only copy) last.
 *
 * Returns the kept entries in their original order and how many were left out.
 */
export function fitPageVersionsToBackupBudget<T extends { change_summary: string; created_at: string; revision: number }>(
  versions: T[],
  { maxCount, maxBytes }: { maxCount: number; maxBytes: number | null }
): { kept: T[]; omitted: number } {
  const sizes = versions.map((version) => Buffer.byteLength(JSON.stringify(version), "utf8") + 1);
  let count = versions.length;
  let bytes = sizes.reduce((total, size) => total + size, 0);
  const fits = () => count <= maxCount && (maxBytes === null || bytes <= maxBytes);
  if (fits()) return { kept: versions, omitted: 0 };

  const dropOrder = versions
    .map((version, index) => ({ index, deletion: isBlockDeletionHistoryEntry(version), version }))
    .sort((left, right) =>
      Number(left.deletion) - Number(right.deletion)
      || left.version.created_at.localeCompare(right.version.created_at)
      || left.version.revision - right.version.revision
      || left.index - right.index
    );
  const dropped = new Set<number>();
  for (const { index } of dropOrder) {
    if (fits()) break;
    dropped.add(index);
    count -= 1;
    bytes -= sizes[index];
  }
  return { kept: versions.filter((_, index) => !dropped.has(index)), omitted: dropped.size };
}

function assertExportCount(label: string, count: number, maximum: number) {
  if (count <= maximum) return;
  throw new ApiError(
    413,
    "DATA_BACKUP_TOO_LARGE",
    `The workspace contains too many ${label} for one backup`,
    { count, maximum }
  );
}

function assertUnique(values: string[], label: string) {
  const seen = new Set<string>();
  for (const value of values) {
    const comparisonKey = value.toLowerCase();
    if (seen.has(comparisonKey)) invalidBackup(`The backup contains a duplicate ${label}: ${value}`);
    seen.add(comparisonKey);
  }
}

function customIconPublicPath(userId: string, fileName: string) {
  return `${customIconPublicPrefix}${userId}/${fileName}`;
}

function customIconValue(userId: string, fileName: string) {
  return `${imageIconPrefix}${customIconPublicPath(userId, fileName)}`;
}

function customIconValueHash(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function localCustomIconPublicPath(value: string | null) {
  const normalized = value?.trim();
  if (!normalized?.startsWith(imageIconPrefix)) return null;
  const publicPath = normalized.slice(imageIconPrefix.length).trim();
  return isServerCustomIconPath(publicPath) ? publicPath : null;
}

function rebindCustomIconValue(value: string | null, sourceUserId: string, targetUserId: string) {
  const normalized = normalizeIconValue(value);
  const publicPath = localCustomIconPublicPath(normalized);
  if (!publicPath) return normalized;
  const sourcePrefix = `${customIconPublicPrefix}${sourceUserId}/`;
  if (!publicPath.startsWith(sourcePrefix)) {
    invalidBackup(`Uploaded custom icon belongs to another account: ${publicPath}`);
  }
  const fileName = publicPath.slice(sourcePrefix.length);
  return `${imageIconPrefix}${customIconPublicPath(targetUserId, fileName)}`;
}

function accordionMetadataCustomIconValues(block: BrainVaultBackup["data"]["blocks"][number]) {
  if (block.type !== "ACCORDION" || block.metadata === null) return [];
  const parsed = JSON.parse(block.metadata) as {
    accordion?: { items?: Array<{ icon?: unknown }> };
  };
  const items = Array.isArray(parsed.accordion?.items) ? parsed.accordion.items : [];
  return items.flatMap((item) => typeof item?.icon === "string" && localCustomIconPublicPath(item.icon)
    ? [item.icon]
    : []);
}

// Runs after lossless validation and before resource accounting or staging.
// Only preview fields can be discarded. Reject noncanonical authored models
// instead of silently projecting them into a different editor document.
function prepareRestoredBlock(block: BrainVaultBackup["data"]["blocks"][number]) {
  if (!hasCanonicalStructuredMetadataPolicy(block.type)) return;
  const stored = validateStoredBlockMetadata(block.type, block.metadata);
  if (!stored) invalidBackup(`Missing or invalid structured block metadata: ${block.id}`);
  const metadata = block.type === "BOOKMARK"
    ? normalizeStructuredBlockMetadata(block.type, stored)!
    : stored;
  try {
    assertCanonicalStructuredMetadataModel(block.type, metadata);
  } catch (error) {
    if (error instanceof StructuredMetadataCanonicalityError) invalidBackup(`Invalid structured block model: ${block.id}`);
    throw error;
  }
  if (block.type === "BOOKMARK") {
    if (!validateStoredBlockMetadata(block.type, metadata)) invalidBackup(`Invalid bookmark model: ${block.id}`);
    block.metadata = JSON.stringify(metadata);
  }
  block.markdown = prepareBlockContent(block.type, block.markdown, metadata).markdown;
}

function rebindBlockMetadataCustomIcons(
  block: BrainVaultBackup["data"]["blocks"][number],
  sourceUserId: string,
  targetUserId: string
) {
  if (block.type !== "ACCORDION" || block.metadata === null) return block.metadata;
  const parsed = JSON.parse(block.metadata) as {
    accordion?: { items?: Array<{ icon?: unknown }> };
  };
  const items = Array.isArray(parsed.accordion?.items) ? parsed.accordion.items : [];
  let changed = false;
  for (const item of items) {
    if (typeof item?.icon !== "string" || !localCustomIconPublicPath(item.icon)) continue;
    item.icon = rebindCustomIconValue(item.icon, sourceUserId, targetUserId);
    changed = true;
  }
  return changed ? JSON.stringify(parsed) : block.metadata;
}

function rebindPageVersionChangesJson(value: string, sourceUserId: string, targetUserId: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    invalidBackup("Page version history contains invalid JSON");
  }
  if (!Array.isArray(parsed)) invalidBackup("Page version history changes must be an array");

  const rebindHistoryIcon = (candidate: unknown) => {
    if (isPageVersionOmittedValue(candidate)) return candidate;
    if (candidate !== null && typeof candidate !== "string") {
      invalidBackup("Page version history contains an invalid icon value");
    }
    // Historical foreign references are descriptive only. Preserve their original
    // value without assigning ownership or publication rights during a restore.
    const path = localCustomIconPublicPath(candidate as string | null);
    if (path && !path.startsWith(`${customIconPublicPrefix}${sourceUserId}/`)) return candidate;
    return rebindCustomIconValue(candidate as string | null, sourceUserId, targetUserId);
  };
  const rebindHistoryBlockMetadata = (blockType: unknown, candidate: unknown) => {
    if (blockType !== "ACCORDION" || candidate === null) return candidate;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      invalidBackup("Page version history contains invalid block metadata");
    }
    const metadata = candidate as Record<string, unknown>;
    const accordion = metadata.accordion;
    if (!accordion || typeof accordion !== "object" || Array.isArray(accordion)) return candidate;
    const items = (accordion as Record<string, unknown>).items;
    if (!Array.isArray(items)) return candidate;
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const itemRecord = item as Record<string, unknown>;
      if (typeof itemRecord.icon !== "string" || !localCustomIconPublicPath(itemRecord.icon)) continue;
      itemRecord.icon = rebindHistoryIcon(itemRecord.icon);
    }
    return candidate;
  };

  for (const change of parsed) {
    if (!change || typeof change !== "object" || Array.isArray(change)) continue;
    const record = change as Record<string, unknown>;
    if (record.kind === "history-started" || record.kind === "page-created") {
      const page = record.page;
      if (page && typeof page === "object" && !Array.isArray(page) && "icon" in page) {
        const pageRecord = page as Record<string, unknown>;
        pageRecord.icon = rebindHistoryIcon(pageRecord.icon);
      }
      continue;
    }
    if (record.kind === "block-created" || record.kind === "block-deleted") {
      const block = record.block;
      if (block && typeof block === "object" && !Array.isArray(block)) {
        const blockRecord = block as Record<string, unknown>;
        if ("metadata" in blockRecord) {
          blockRecord.metadata = rebindHistoryBlockMetadata(blockRecord.type, blockRecord.metadata);
        }
      }
      continue;
    }
    if ((record.kind !== "page-updated" && record.kind !== "block-updated") || !Array.isArray(record.fields)) continue;
    for (const field of record.fields) {
      if (!field || typeof field !== "object" || Array.isArray(field)) continue;
      const fieldRecord = field as Record<string, unknown>;
      if (record.kind === "page-updated" && fieldRecord.field === "icon") {
        if ("before" in fieldRecord) fieldRecord.before = rebindHistoryIcon(fieldRecord.before);
        if ("after" in fieldRecord) fieldRecord.after = rebindHistoryIcon(fieldRecord.after);
      } else if (record.kind === "block-updated" && fieldRecord.field === "metadata") {
        if ("before" in fieldRecord) {
          fieldRecord.before = rebindHistoryBlockMetadata(record.blockType, fieldRecord.before);
        }
        if ("after" in fieldRecord) {
          fieldRecord.after = rebindHistoryBlockMetadata(record.blockType, fieldRecord.after);
        }
      }
    }
  }

  return JSON.stringify(parsed);
}

function rebindPageVersionActorsJson(
  value: string,
  sourceUserId: string,
  sourceUsername: string,
  targetUser: Pick<UserRow, "id" | "username" | "name">
) {
  const parsed = parsePageVersionActorsJson(value);
  for (const actor of parsed) {
    if (actor.id === sourceUserId && actor.username.toLowerCase() !== sourceUsername.toLowerCase()) {
      invalidBackup("Page version history contains an invalid backup-owner identity");
    }
  }
  if (!parsed.length) return "[]";

  // A user-controlled backup cannot prove that another live account authored a
  // historical change. Rebind every imported actor to the importing account
  // instead of trusting an arbitrary id/username pair from the archive. This is
  // intentionally stricter than merely checking that the other account exists
  // or was shared onto the page, neither of which proves authorship.
  return JSON.stringify([{
    id: targetUser.id,
    username: targetUser.username,
    name: targetUser.name ?? null
  }]);
}

function expectedCustomIconExtension(mimeType: BackupCustomIconFile["mimeType"]) {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "ico";
}

function orderByParent<T>(items: T[], getId: (item: T) => string, getParent: (item: T) => string | null) {
  const itemById = new Map(items.map((item) => [getId(item), item]));
  const indegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const item of items) {
    const id = getId(item);
    const parentId = getParent(item);
    indegree.set(id, parentId ? 1 : 0);
    if (parentId) {
      const group = children.get(parentId) ?? [];
      group.push(id);
      children.set(parentId, group);
    }
  }

  const queue = items.filter((item) => (indegree.get(getId(item)) ?? 0) === 0).map(getId);
  const ordered: T[] = [];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const id = queue[cursor];
    const item = itemById.get(id);
    if (!item) continue;
    ordered.push(item);
    for (const childId of children.get(id) ?? []) {
      const next = (indegree.get(childId) ?? 0) - 1;
      indegree.set(childId, next);
      if (next === 0) queue.push(childId);
    }
  }
  if (ordered.length !== items.length) invalidBackup("The backup contains a parent cycle");
  return ordered;
}

function validateManifestRelations(manifest: BrainVaultBackup) {
  const { pages, blocks, tags, pageTags } = manifest.data;
  try {
    assertHierarchyDepth(new Map(pages.map((page) => [page.id, page.parent_page_id])), maxPageHierarchyDepth, "PAGE");
    assertHierarchyDepth(new Map(blocks.map((block) => [block.id, block.parent_block_id])), maxBlockHierarchyDepth, "BLOCK");
  } catch (error) {
    if (error instanceof ApiError) invalidBackup(error.message);
    throw error;
  }
  const pageShares = manifest.data.pageShares ?? [];
  const collectionShares = manifest.data.collectionShares ?? [];
  const pageComments = manifest.data.pageComments ?? [];
  const pageVersions = manifest.data.pageVersions ?? [];
  const navigationCollapsedPageIds = manifest.data.navigationCollapsedPageIds ?? [];
  const navigationPageOrder = manifest.data.navigationPageOrder ?? [];
  const retainedAttachments = manifest.retainedAttachments ?? [];
  const pageCovers = manifest.pageCovers ?? [];
  const customIcons = manifest.customIcons ?? [];
  const customIconLibraryRemovals = manifest.customIconLibraryRemovals ?? [];
  const customIconPublications = manifest.customIconPublications ?? [];
  assertUnique(
    customIconPublications.map((item) => `${item.page_id}\u0000${item.fileName}`),
    "custom icon publication"
  );
  const publicationPageIds = new Set(pages.map((item) => item.id));
  const publicationFileNames = new Set(customIcons.map((item) => item.fileName));
  for (const publication of customIconPublications) {
    if (!publicationPageIds.has(publication.page_id) || !publicationFileNames.has(publication.fileName)) {
      invalidBackup("Custom icon publication references a page or file outside this backup");
    }
  }
  assertUnique(pages.map((item) => item.id), "page ID");
  assertUnique(blocks.map((item) => item.id), "block ID");
  assertUnique(tags.map((item) => item.id), "tag ID");
  assertUnique(tags.map((item) => item.name.toLowerCase()), "tag name");
  assertUnique(manifest.attachments.map((item) => item.blockId), "attachment block ID");
  assertUnique(manifest.attachments.map((item) => item.path), "attachment path");
  assertUnique(retainedAttachments.map((item) => item.fileName), "retained attachment filename");
  assertUnique(retainedAttachments.map((item) => item.path), "retained attachment path");
  assertUnique(
    [...manifest.attachments.map((item) => item.path), ...retainedAttachments.map((item) => item.path)],
    "uploaded attachment path"
  );
  assertUnique(pageCovers.map((item) => item.pageId), "page cover page ID");
  assertUnique(pageCovers.map((item) => item.path), "page cover path");
  assertUnique(customIcons.map((item) => item.fileName), "custom icon filename");
  assertUnique(customIcons.map((item) => item.path), "custom icon path");
  assertUnique(customIconLibraryRemovals.map((item) => item.value_hash), "custom icon removal key");
  assertUnique(
    pageShares.map((item) => `${item.page_id}\u0000${item.shared_username.toLowerCase()}`),
    "page share username"
  );
  assertUnique(
    pageShares
      .filter((item) => item.shared_user_id)
      .map((item) => `${item.page_id}\u0000${item.shared_user_id}`),
    "page share account ID"
  );
  assertUnique(
    collectionShares.map((item) => `${item.collection_id}\u0000${item.shared_username.toLowerCase()}`),
    "collection share username"
  );
  assertUnique(
    collectionShares.map((item) => `${item.collection_id}\u0000${item.shared_user_id}`),
    "collection share account ID"
  );
  assertUnique(pageComments.map((item) => item.id), "page comment ID");
  const commentCountByPage = new Map<string, number>();
  for (const comment of pageComments) {
    const count = (commentCountByPage.get(comment.page_id) ?? 0) + 1;
    if (count > 500) invalidBackup(`Page contains too many comments: ${comment.page_id}`);
    commentCountByPage.set(comment.page_id, count);
  }
  assertUnique(
    pageVersions.map((item) => `${item.page_id}\u0000${item.revision}`),
    "page version revision"
  );
  assertUnique(navigationCollapsedPageIds, "collapsed navigation page ID");
  assertUnique(navigationPageOrder.map((item) => item.page_id), "ordered navigation page ID");
  if (getBackupPageShareIdentityMode(pageShares) === "mixed") {
    invalidBackup("The backup mixes ID-bound and legacy username-only sharing grants");
  }

  const pageById = new Map(pages.map((item) => [item.id, item]));
  const blockById = new Map(blocks.map((item) => [item.id, item]));
  const tagIds = new Set(tags.map((item) => item.id));
  for (const page of pages) {
    if (page.parent_page_id && !pageById.has(page.parent_page_id)) invalidBackup(`Page parent is missing: ${page.id}`);
    if (page.parent_page_id === page.id) invalidBackup(`Page cannot parent itself: ${page.id}`);
    if (page.is_collection && page.parent_page_id) invalidBackup(`Collection has an invalid parent: ${page.id}`);
  }
  orderByParent(pages, (item) => item.id, (item) => item.parent_page_id);

  const historyCounts = new Map<string, { total: number; ordinary: number }>();
  for (const version of pageVersions) {
    const page = pageById.get(version.page_id);
    if (!page) invalidBackup(`Page version page is missing: ${version.page_id}`);
    const counts = historyCounts.get(version.page_id) ?? { total: 0, ordinary: 0 };
    counts.total++;
    if (!isBlockDeletionHistoryEntry(version)) counts.ordinary++;
    if (counts.ordinary > pageVersionMaxRowsPerPage
      || counts.total > pageVersionMaxRowsPerPage + pageVersionMaxRetainedDeletionRowsPerPage) {
      invalidBackup(`Too many page versions: ${version.page_id}`);
    }
    historyCounts.set(version.page_id, counts);
    if (version.page_edit_version > Number(page.edit_version ?? 1)) {
      invalidBackup(`Page version edit version exceeds the current page version: ${version.page_id}`);
    }
    if (version.page_content_version > Number(page.content_version ?? 1)) {
      invalidBackup(`Page version content version exceeds the current page version: ${version.page_id}`);
    }
  }
  for (const pageId of navigationCollapsedPageIds) {
    if (!pageById.has(pageId)) invalidBackup(`Collapsed navigation page is missing: ${pageId}`);
  }
  for (const item of navigationPageOrder) {
    if (!pageById.has(item.page_id)) invalidBackup(`Ordered navigation page is missing: ${item.page_id}`);
  }

  const pageCoverByPageId = new Map(pageCovers.map((item) => [item.pageId, item]));
  for (const pageCover of pageCovers) {
    const page = pageById.get(pageCover.pageId);
    if (!page) invalidBackup(`Page cover page is missing: ${pageCover.pageId}`);
    if (pageCover.path !== `page-covers/${pageCover.pageId}`) {
      invalidBackup(`Page cover path is invalid: ${pageCover.path}`);
    }
    if (page.cover_url !== null) {
      invalidBackup(`Page cover is declared both inline and as a ZIP entry: ${pageCover.pageId}`);
    }
  }
  if (manifest.version !== legacyBackupVersion) {
    for (const page of pages) {
      if (isCustomPageCoverValue(page.cover_url)) {
        invalidBackup(`Version 2 and newer page cover must be stored as a ZIP entry: ${page.id}`);
      }
    }
  } else if (pageCoverByPageId.size) {
    invalidBackup("Version 1 backups cannot contain page cover entries");
  }

  const declaredCustomIconPaths = new Set<string>();
  if (manifest.version >= uploadedAssetBackupVersion) {
    for (const icon of customIcons) {
      if (icon.path !== `custom-icons/${icon.fileName}`) {
        invalidBackup(`Custom icon path is invalid: ${icon.path}`);
      }
      const extension = icon.fileName.slice(icon.fileName.lastIndexOf(".") + 1);
      if (extension !== expectedCustomIconExtension(icon.mimeType)) {
        invalidBackup(`Custom icon extension does not match its media type: ${icon.fileName}`);
      }
      if (icon.library) {
        const expectedId = icon.fileName.slice(0, icon.fileName.lastIndexOf("."));
        if (icon.library.id !== expectedId) {
          invalidBackup(`Custom icon library ID does not match its filename: ${icon.fileName}`);
        }
      }
      declaredCustomIconPaths.add(customIconPublicPath(manifest.source.userId, icon.fileName));
    }

    for (const [label, value] of [
      ["default collection", manifest.account.default_collection_icon] as const,
      ...pages.map((page) => [`page ${page.id}`, page.icon] as const)
    ]) {
      const publicPath = localCustomIconPublicPath(value);
      if (!publicPath) continue;
      if (!publicPath.startsWith(`${customIconPublicPrefix}${manifest.source.userId}/`)) {
        invalidBackup(`The ${label} custom icon belongs to another account: ${publicPath}`);
      }
      if (!declaredCustomIconPaths.has(publicPath)) {
        invalidBackup(`The ${label} custom icon file is missing from the backup: ${publicPath}`);
      }
    }
  }

  for (const block of blocks) {
    if (!pageById.has(block.page_id)) invalidBackup(`Block page is missing: ${block.id}`);
    if (block.parent_block_id) {
      const parent = blockById.get(block.parent_block_id);
      if (!parent || parent.page_id !== block.page_id) invalidBackup(`Block parent is invalid: ${block.id}`);
    }
    if (block.parent_block_id === block.id) invalidBackup(`Block cannot parent itself: ${block.id}`);
    try {
      assertLosslessBackupBlockMetadata(block);
    } catch (error) {
      if (error instanceof BackupMetadataIntegrityError) {
        invalidBackup(`Block metadata cannot be restored without data loss: ${block.id}`, {
          path: error.path,
          reason: error.reason
        });
      }
      throw error;
    }
    for (const iconValue of accordionMetadataCustomIconValues(block)) {
      const publicPath = localCustomIconPublicPath(iconValue)!;
      const sourcePrefix = `${customIconPublicPrefix}${manifest.source.userId}/`;
      if (!publicPath.startsWith(sourcePrefix)) {
        invalidBackup(`Block ${block.id} custom icon belongs to another account: ${publicPath}`);
      }
      if (manifest.version >= uploadedAssetBackupVersion && !declaredCustomIconPaths.has(publicPath)) {
        invalidBackup(`Block ${block.id} custom icon file is missing from the backup: ${publicPath}`);
      }
    }
  }
  orderByParent(blocks, (item) => item.id, (item) => item.parent_block_id);

  const checkIssuer = (share: BackupPageShare | BackupCollectionShare) => {
    const required = manifest.version >= shareIssuerBackupVersion;
    if ((share.shared_by_user_id !== undefined) !== required || (share.shared_by_username !== undefined) !== required) {
      invalidBackup("Sharing issuer fields do not match the backup version");
    }
  };
  for (const share of pageShares) {
    checkIssuer(share);
    const page = pageById.get(share.page_id);
    if (!page) invalidBackup(`Shared page is missing: ${share.page_id}`);
    if (!isRestorablePageShareTarget(page)) {
      invalidBackup(`Shared page cannot be a collection: ${share.page_id}`);
    }
  }
  for (const share of collectionShares) {
    checkIssuer(share);
    const collection = pageById.get(share.collection_id);
    if (!collection?.is_collection) {
      invalidBackup(`Shared collection is missing or invalid: ${share.collection_id}`);
    }
    if (share.shared_user_id === manifest.source.userId) {
      invalidBackup(`Collection owner cannot be restored as its own collaborator: ${share.shared_username}`);
    }
  }
  for (const comment of pageComments) {
    if (!pageById.has(comment.page_id)) invalidBackup(`Comment page is missing: ${comment.page_id}`);
    if (
      comment.author_user_id === manifest.source.userId
      && comment.author_username.toLowerCase() !== manifest.source.username.toLowerCase()
    ) {
      invalidBackup(`Page comment owner identity is invalid: ${comment.id}`);
    }
  }

  const pageTagKeys = new Set<string>();
  for (const relation of pageTags) {
    if (!pageById.has(relation.page_id) || !tagIds.has(relation.tag_id)) invalidBackup("The backup contains an invalid page-tag relation");
    const key = `${relation.page_id}\u0000${relation.tag_id}`;
    if (pageTagKeys.has(key)) invalidBackup("The backup contains a duplicate page-tag relation");
    pageTagKeys.add(key);
  }

  const attachmentBlockIds = new Set(blocks.filter((block) => block.type === "ATTACHMENT").map((block) => block.id));
  const describedAttachmentIds = new Set(manifest.attachments.map((item) => item.blockId));
  if (attachmentBlockIds.size !== describedAttachmentIds.size) invalidBackup("Attachment files do not match attachment blocks");
  if (manifest.attachments.length + retainedAttachments.length > dataTransferResourceLimits.maxAttachments) {
    invalidBackup("The backup contains too many uploaded attachment files");
  }
  if (manifest.version < uploadedAssetBackupVersion && retainedAttachments.length) {
    invalidBackup("Backups before version 3 cannot contain retained attachment files");
  }
  for (const attachment of manifest.attachments) {
    const block = blockById.get(attachment.blockId);
    if (!block || block.type !== "ATTACHMENT") invalidBackup(`Attachment block is missing: ${attachment.blockId}`);
    if (attachment.path !== `attachments/${attachment.blockId}`) invalidBackup(`Attachment path is invalid: ${attachment.path}`);
    try {
      assertLosslessAttachmentMetadata(block.metadata, attachment.size);
    } catch (error) {
      if (error instanceof AttachmentMetadataIntegrityError) {
        invalidBackup(`Attachment metadata cannot be restored without data loss: ${attachment.blockId}`, {
          path: error.path,
          reason: error.reason
        });
      }
      throw error;
    }
  }
  for (const retained of retainedAttachments) {
    if (retained.path !== `attachments/${retained.fileName}`) {
      invalidBackup(`Retained attachment path is invalid: ${retained.path}`);
    }
    if (describedAttachmentIds.has(retained.fileName)) {
      invalidBackup(`Retained attachment duplicates an active attachment: ${retained.fileName}`);
    }
  }
}

export async function readUserDataBackupManifest(
  zipPath: string,
  options: DataTransferOptions = {}
): Promise<BrainVaultBackup> {
  const enforceConfiguredSizeLimits = configuredSizeLimitsEnabled(options);
  let entries;
  try {
    entries = await readZipDirectory(zipPath, {
      maxCentralDirectoryBytes: dataTransferResourceLimits.maxCentralDirectoryBytes,
      maxEntries: dataTransferResourceLimits.maxZipEntries + dataTransferResourceLimits.maxShardEntries
    });
  } catch (error) {
    invalidBackup(error instanceof Error ? error.message : "The ZIP archive is invalid");
  }

  const entryByName = new Map<string, (typeof entries)[number]>();
  const entryNamesCaseFolded = new Set<string>();
  let totalSize = 0n;
  for (const entry of entries) {
    if (!entry.name || path.isAbsolute(entry.name) || entry.name.includes(":") || entry.name.includes("\\") || entry.name.split("/").includes("..")) {
      invalidBackup(`ZIP entry path is unsafe: ${entry.name}`);
    }
    const caseFoldedName = entry.name.toLowerCase();
    if (entryByName.has(entry.name) || entryNamesCaseFolded.has(caseFoldedName)) {
      invalidBackup(`ZIP entry is duplicated: ${entry.name}`);
    }
    entryByName.set(entry.name, entry);
    entryNamesCaseFolded.add(caseFoldedName);
    totalSize += entry.uncompressedSize;
  }

  const maxBytes = backupTransferBudgetBytes();
  if (enforceConfiguredSizeLimits && totalSize > maxBytes) {
    throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup exceeds the configured data-transfer limit");
  }

  const manifestEntry = entryByName.get(manifestName);
  if (!manifestEntry) invalidBackup(`${manifestName} is missing`);
  if (enforceConfiguredSizeLimits && manifestEntry.uncompressedSize > BigInt(maxManifestBytes)) {
    throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup manifest exceeds the configured manifest limit");
  }

  let manifest: BrainVaultBackup;
  try {
    const buffer = await readZipEntryBuffer(
      zipPath,
      manifestEntry,
      enforceConfiguredSizeLimits ? maxManifestBytes : null
    );
    manifest = parseArchiveManifest(buffer);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    invalidBackup("The backup manifest is invalid");
  }
  await loadBackupShards(zipPath, entryByName, manifest, manifestEntry.uncompressedSize, enforceConfiguredSizeLimits);
  validateManifestRelations(manifest);

  const allowedEntries = new Set([
    manifestName,
    ...manifest.attachments.map((item) => item.path),
    ...(manifest.retainedAttachments ?? []).map((item) => item.path),
    ...(manifest.pageCovers ?? []).map((item) => item.path),
    ...(manifest.customIcons ?? []).map((item) => item.path),
    ...(manifest.shards ?? []).map((item) => item.path)
  ]);
  for (const entry of entries) {
    if (!allowedEntries.has(entry.name)) invalidBackup(`Unexpected ZIP entry: ${entry.name}`);
  }
  if (entries.length !== allowedEntries.size) invalidBackup("The ZIP archive is missing one or more declared entries");
  return manifest;
}

export async function prepareUserDataBackup(userId: string, options: BackupPreparationOptions = {}) {
  await ensureDataTransferDirectories();
  const enforceConfiguredSizeLimits = configuredSizeLimitsEnabled(options)
    || options.maxArchiveBytes !== undefined || options.maxManifestBytes !== undefined;
  const maxTransferBytes = options.maxArchiveBytes ?? backupTransferBudgetBytes();
  // The root manifest stays within the manifest limit; the shards together
  // with it stay within the data budget.
  const maxManifestBytes = options.maxManifestBytes ?? env.DATA_TRANSFER_MAX_MANIFEST_SIZE_MB * 1024 * 1024;
  const maxDataBytes = Math.max(maxManifestBytes, backupDataBudgetBytes());
  const operationId = createId("export");
  const operationRoot = path.join(dataTransferTempDir, operationId);
  activeDataTransferTempNames.add(operationId);
  const stagedAttachmentDir = path.join(operationRoot, "attachments");
  const stagedPageCoverDir = path.join(operationRoot, "page-covers");
  const stagedCustomIconDir = path.join(operationRoot, "custom-icons");
  try {
    await Promise.all([
      mkdir(stagedAttachmentDir, { recursive: true }),
      mkdir(stagedPageCoverDir, { recursive: true }),
      mkdir(stagedCustomIconDir, { recursive: true })
    ]);
  } catch (error) {
    activeDataTransferTempNames.delete(operationId);
    throw error;
  }

  try {
    const { snapshot, attachmentFiles, retainedAttachmentFiles, pageCoverFiles, customIconFiles } = await withUserAttachmentLock(userId, async (client) => {
      // Lock the complete page set before the first consistent read establishes the
      // REPEATABLE READ snapshot. Otherwise a concurrent commit can make this locking
      // read observe newer page versions while later non-locking reads still return
      // older blocks and tag relations from an earlier snapshot.
      const pages = await client.query<BackupPage>(
        `SELECT id, title, icon,
           CASE WHEN cover_url LIKE 'data:image/%;base64,%' THEN ? ELSE cover_url END AS cover_url,
           cover_position_x, cover_position_y, is_archived, is_collection, parent_page_id, edit_version, content_version,
           DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at,
           DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at
         FROM pages WHERE owner_id = ? ORDER BY created_at ASC, id ASC FOR UPDATE`,
        [storedCustomPageCoverSentinel, userId]
      );

      const account = await client.queryOne<RawAccountRow>(
        `SELECT id, username, name, avatar_data, preferred_language, default_collection_icon, theme, default_page_mode
         FROM users WHERE id = ?`,
        [userId]
      );
      if (!account) throw new ApiError(404, "NOT_FOUND", "User not found");
      await assertWorkspaceCollaborationMaterialized(client, pages.map((page) => page.id), true);
      // A restore renders every block's HTML again from its content and never
      // reads the exported copy, which roughly doubled the size of a backup's
      // text and pushed large workspaces past the manifest limit.
      const blocks = await client.query<BackupBlock>(
        `SELECT b.id, b.page_id, b.parent_block_id, b.type, b.markdown, NULL AS html_cache, b.checked, b.sort_order,
           CAST(b.metadata AS CHAR CHARACTER SET utf8mb4) AS metadata, b.edit_version,
           DATE_FORMAT(b.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at,
           DATE_FORMAT(b.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at
         FROM blocks b INNER JOIN pages p ON p.id = b.page_id
         WHERE p.owner_id = ? ORDER BY b.created_at ASC, b.id ASC`,
        [userId]
      );
      const tags = await client.query<BackupTag>(
        `SELECT DISTINCT t.id, t.name, DATE_FORMAT(t.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
         FROM tags t INNER JOIN page_tags pt ON pt.tag_id = t.id INNER JOIN pages p ON p.id = pt.page_id
         WHERE p.owner_id = ? ORDER BY t.name ASC`,
        [userId]
      );
      const pageTags = await client.query<{ page_id: string; tag_id: string }>(
        `SELECT pt.page_id, pt.tag_id FROM page_tags pt INNER JOIN pages p ON p.id = pt.page_id
         WHERE p.owner_id = ? ORDER BY pt.page_id ASC, pt.tag_id ASC`,
        [userId]
      );
      const pageShares = await client.query<BackupPageShare>(
        `SELECT ps.page_id, ps.user_id AS shared_user_id, u.username AS shared_username, ps.permission,
                ps.shared_by AS shared_by_user_id, issuer.username AS shared_by_username,
                DATE_FORMAT(ps.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
         FROM page_shares ps
         INNER JOIN pages p ON p.id = ps.page_id
         INNER JOIN users u ON u.id = ps.user_id
         INNER JOIN users issuer ON issuer.id = ps.shared_by
         WHERE p.owner_id = ?
         ORDER BY ps.page_id ASC, u.username ASC`,
        [userId]
      );
      const collectionShares = await client.query<BackupCollectionShare>(
        `SELECT cs.collection_id, cs.user_id AS shared_user_id, u.username AS shared_username, cs.permission,
                cs.shared_by AS shared_by_user_id, issuer.username AS shared_by_username,
                DATE_FORMAT(cs.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at,
                DATE_FORMAT(cs.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at
         FROM collection_shares cs
         INNER JOIN pages p ON p.id = cs.collection_id
         INNER JOIN users u ON u.id = cs.user_id
         INNER JOIN users issuer ON issuer.id = cs.shared_by
         WHERE p.owner_id = ? AND p.is_collection = 1
         ORDER BY cs.collection_id ASC, u.username ASC`,
        [userId]
      );
      const pageComments = await client.query<BackupPageComment>(
        `SELECT pc.id, pc.page_id, pc.user_id AS author_user_id, u.username AS author_username, pc.body,
                pc.edit_version,
                DATE_FORMAT(pc.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at,
                DATE_FORMAT(pc.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at
         FROM page_comments pc
         INNER JOIN pages p ON p.id = pc.page_id
         INNER JOIN users u ON u.id = pc.user_id
         WHERE p.owner_id = ?
         ORDER BY pc.page_id ASC, pc.created_at ASC, pc.id ASC`,
        [userId]
      );
      const pageVersions = await client.query<BackupPageVersion>(
        `SELECT pv.page_id, pv.revision, pv.page_edit_version, pv.page_content_version,
                CAST(pv.actors AS CHAR CHARACTER SET utf8mb4) AS actors, pv.source, pv.change_count,
                CAST(pv.change_summary AS CHAR CHARACTER SET utf8mb4) AS change_summary,
                CAST(pv.changes AS CHAR CHARACTER SET utf8mb4) AS changes,
                DATE_FORMAT(pv.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
         FROM page_versions pv INNER JOIN pages p ON p.id = pv.page_id
         WHERE p.owner_id = ?
         ORDER BY pv.page_id ASC, pv.revision ASC`,
        [userId]
      );
      for (const version of pageVersions) version.changes = pageVersionChangesForBackup(version.changes);
      const navigationCollapsedPageIds = (await client.query<{ page_id: string }>(
        `SELECT np.page_id
         FROM user_navigation_collapsed_pages np
         INNER JOIN pages p ON p.id = np.page_id
         WHERE np.user_id = ? AND p.owner_id = ?
         ORDER BY np.page_id ASC`,
        [userId, userId]
      )).map((row) => row.page_id);
      const navigationPageOrder = await client.query<{ page_id: string; sort_order: number; updated_at: string }>(
        `SELECT no.page_id, no.sort_order,
                DATE_FORMAT(no.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at
         FROM user_navigation_page_order no
         INNER JOIN pages p ON p.id = no.page_id
         WHERE no.user_id = ? AND p.owner_id = ?
         ORDER BY no.sort_order ASC, no.page_id ASC`,
        [userId, userId]
      );
      const customIconRows = await client.query<RawCustomIconRow>(
        `SELECT id, file_path,
                DATE_FORMAT(last_used_at, '%Y-%m-%d %H:%i:%s.%f') AS last_used_at,
                DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
         FROM custom_icons
         WHERE user_id = ?
         ORDER BY created_at ASC, id ASC`,
        [userId]
      );
      const customIconLibraryRemovals = await client.query<RawCustomIconLibraryRemovalRow>(
        `SELECT value_hash,
                DATE_FORMAT(removed_at, '%Y-%m-%d %H:%i:%s.%f') AS removed_at
         FROM custom_icon_library_removals
         WHERE user_id = ?
         ORDER BY removed_at ASC, value_hash ASC`,
        [userId]
      );
      const publicationRows = await client.query<{
        page_id: string; file_path: string; created_at: string
      }>(
        `SELECT cip.page_id, cip.file_path,
                DATE_FORMAT(cip.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
         FROM custom_icon_page_publications cip
         INNER JOIN pages p ON p.id = cip.page_id AND p.owner_id = cip.owner_id
         WHERE cip.owner_id = ? AND p.owner_id = ?
         ORDER BY cip.page_id ASC, cip.file_path ASC`,
        [userId, userId]
      );
      // Blocks, tag relations, comments, history and icon publications are
      // sharded: their size is bounded by the data budget, not a row count.
      const publicationPrefix = `${customIconPublicPrefix}${userId}/`;
      const customIconPublications = publicationRows.map((row) => {
        if (!row.file_path.startsWith(publicationPrefix)) {
          invalidBackup("Custom icon publication references a foreign owner");
        }
        return customIconPublicationSchema.parse({
          page_id: row.page_id,
          fileName: row.file_path.slice(publicationPrefix.length),
          created_at: row.created_at
        });
      });
      const attachmentBlocks = blocks.filter((item) => item.type === "ATTACHMENT");
      assertExportCount("pages", pages.length, dataTransferResourceLimits.maxPages);
      assertExportCount("collapsed navigation pages", navigationCollapsedPageIds.length, dataTransferResourceLimits.maxPages);
      assertExportCount("ordered navigation pages", navigationPageOrder.length, dataTransferResourceLimits.maxPages);
      assertExportCount("attachments", attachmentBlocks.length, dataTransferResourceLimits.maxAttachments);
      assertExportCount(
        "custom icon library removal records",
        customIconLibraryRemovals.length,
        dataTransferResourceLimits.maxCustomIconLibraryRemovals
      );

      const pageCoverFiles = [] as Array<{
        pageId: string;
        path: string;
        mimeType: BackupPageCoverFile["mimeType"];
        filePath: string;
        inspection: FileInspection;
      }>;
      let stagedFileBytes = 0n;
      for (const page of pages) {
        if (page.cover_url !== storedCustomPageCoverSentinel) continue;
        const raw = await client.queryOne<{ cover_url: string | null }>(
          "SELECT cover_url FROM pages WHERE id = ? AND owner_id = ?",
          [page.id, userId]
        );
        if (!raw?.cover_url) {
          throw new ApiError(409, "BACKUP_COVER_MISSING", `Custom cover is missing for page ${page.id}`);
        }
        let inspectedCover: ReturnType<typeof inspectCustomCoverDataUrl>;
        try {
          inspectedCover = inspectCustomCoverDataUrl(raw.cover_url);
        } catch (error) {
          throw new ApiError(409, "BACKUP_COVER_INVALID", `Custom cover is invalid for page ${page.id}`, {
            reason: error instanceof Error ? error.message : "invalid cover"
          });
        }
        const stagedPath = path.join(stagedPageCoverDir, page.id);
        const nextStagedBytes = stagedFileBytes + BigInt(inspectedCover.bytes.length);
        if (enforceConfiguredSizeLimits && nextStagedBytes > maxTransferBytes) {
          throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup exceeds the configured data-transfer limit");
        }
        await writeFile(stagedPath, inspectedCover.bytes, { flag: "wx", mode: 0o600 });
        const inspection = await inspectFile(stagedPath);
        stagedFileBytes = nextStagedBytes;
        page.cover_url = null;
        pageCoverFiles.push({
          pageId: page.id,
          path: `page-covers/${page.id}`,
          mimeType: inspectedCover.mimeType as BackupPageCoverFile["mimeType"],
          filePath: stagedPath,
          inspection
        });
      }

      const attachmentFiles = [] as Array<{ blockId: string; path: string; filePath: string; inspection: FileInspection }>;
      for (const block of attachmentBlocks) {
        if (!idSchema.safeParse(block.id).success) invalidBackup("Invalid attachment identifier");
        const sourcePath = getAttachmentFilePath(userId, block.id);
        const stagedPath = path.join(stagedAttachmentDir, block.id);
        try {
          const fileStat = await lstat(sourcePath);
          if (!fileStat.isFile()) throw new Error("not a file");
          if (enforceConfiguredSizeLimits && stagedFileBytes + BigInt(fileStat.size) > maxTransferBytes) {
            throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup exceeds the configured data-transfer limit");
          }
          await copyFile(sourcePath, stagedPath);
        } catch (error) {
          if (error instanceof ApiError) throw error;
          throw new ApiError(409, "BACKUP_ATTACHMENT_MISSING", `Attachment file is missing for block ${block.id}`);
        }
        const inspection = await inspectFile(stagedPath);
        stagedFileBytes += inspection.size;
        if (enforceConfiguredSizeLimits && stagedFileBytes > maxTransferBytes) {
          throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup exceeds the configured data-transfer limit");
        }
        try {
          assertLosslessAttachmentMetadata(block.metadata, inspection.size);
        } catch (error) {
          if (error instanceof AttachmentMetadataIntegrityError) {
            throw new ApiError(
              409,
              "BACKUP_ATTACHMENT_METADATA_INVALID",
              `Attachment metadata does not match the stored file for block ${block.id}`,
              { path: error.path, reason: error.reason }
            );
          }
          throw error;
        }
        attachmentFiles.push({
          blockId: block.id,
          path: `attachments/${block.id}`,
          filePath: stagedPath,
          inspection
        });
      }

      const activeAttachmentNames = new Set(attachmentFiles.map((item) => item.blockId));
      const attachmentOwnerDir = storageOwnerDirectory(attachmentUploadRoot, userId);
      let attachmentEntries: Dirent[];
      try {
        attachmentEntries = await readdir(attachmentOwnerDir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") attachmentEntries = [];
        else throw error;
      }
      attachmentEntries = attachmentEntries.filter((entry) => entry.name !== dataRestoreGenerationMarkerName);
      assertExportCount(
        "uploaded attachment files",
        attachmentEntries.length,
        dataTransferResourceLimits.maxAttachments
      );

      const retainedAttachmentFiles = [] as Array<{
        fileName: string;
        path: string;
        filePath: string;
        inspection: FileInspection;
      }>;
      for (const entry of attachmentEntries.sort((left, right) => left.name.localeCompare(right.name))) {
        if (!entry.isFile() || !idSchema.safeParse(entry.name).success) {
          throw new ApiError(
            409,
            "BACKUP_ATTACHMENT_STORAGE_INVALID",
            `Attachment storage contains an unsupported entry: ${entry.name}`
          );
        }
        if (activeAttachmentNames.has(entry.name)) continue;

        const sourcePath = getAttachmentFilePath(userId, entry.name);
        const stagedPath = path.join(stagedAttachmentDir, entry.name);
        const fileStat = await lstat(sourcePath);
        if (!fileStat.isFile()) {
          throw new ApiError(409, "BACKUP_ATTACHMENT_STORAGE_INVALID", `Retained attachment is not a file: ${entry.name}`);
        }
        if (enforceConfiguredSizeLimits && stagedFileBytes + BigInt(fileStat.size) > maxTransferBytes) {
          throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup exceeds the configured data-transfer limit");
        }
        await copyFile(sourcePath, stagedPath);
        const inspection = await inspectFile(stagedPath);
        stagedFileBytes += inspection.size;
        if (enforceConfiguredSizeLimits && stagedFileBytes > maxTransferBytes) {
          throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup exceeds the configured data-transfer limit");
        }
        retainedAttachmentFiles.push({
          fileName: entry.name,
          path: `attachments/${entry.name}`,
          filePath: stagedPath,
          inspection
        });
      }

      const customIconRowsByFileName = new Map<string, RawCustomIconRow>();
      const expectedOwnerPrefix = `${customIconPublicPrefix}${userId}/`;
      for (const row of customIconRows) {
        if (!isServerCustomIconPath(row.file_path) || !row.file_path.startsWith(expectedOwnerPrefix)) {
          throw new ApiError(
            409,
            "BACKUP_CUSTOM_ICON_PATH_INVALID",
            `Custom icon library path is invalid for icon ${row.id}`
          );
        }
        const fileName = row.file_path.slice(expectedOwnerPrefix.length);
        if (!customIconFilenameSchema.safeParse(fileName).success) {
          throw new ApiError(409, "BACKUP_CUSTOM_ICON_PATH_INVALID", `Custom icon filename is invalid: ${fileName}`);
        }
        if (row.id !== fileName.slice(0, fileName.lastIndexOf("."))) {
          throw new ApiError(409, "BACKUP_CUSTOM_ICON_PATH_INVALID", `Custom icon ID does not match its filename: ${row.id}`);
        }
        if (customIconRowsByFileName.has(fileName)) {
          throw new ApiError(409, "BACKUP_CUSTOM_ICON_DUPLICATE", `Custom icon library path is duplicated: ${fileName}`);
        }
        customIconRowsByFileName.set(fileName, row);
      }

      const customIconOwnerDir = storageOwnerDirectory(customIconUploadRoot, userId);
      let customIconEntries: Dirent[];
      try {
        customIconEntries = await readdir(customIconOwnerDir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") customIconEntries = [];
        else throw error;
      }
      customIconEntries = customIconEntries.filter((entry) => entry.name !== dataRestoreGenerationMarkerName);
      assertExportCount("uploaded custom icons", customIconEntries.length, dataTransferResourceLimits.maxCustomIcons);

      const customIconFiles = [] as Array<{
        fileName: string;
        path: string;
        mimeType: BackupCustomIconFile["mimeType"];
        library: BackupCustomIconFile["library"];
        filePath: string;
        inspection: FileInspection;
      }>;
      const stagedCustomIconNames = new Set<string>();
      for (const entry of customIconEntries.sort((left, right) => left.name.localeCompare(right.name))) {
        if (!entry.isFile() || !customIconFilenameSchema.safeParse(entry.name).success) {
          throw new ApiError(
            409,
            "BACKUP_CUSTOM_ICON_STORAGE_INVALID",
            `Custom icon storage contains an unsupported entry: ${entry.name}`
          );
        }
        const sourcePath = getCustomIconFilePath(customIconPublicPath(userId, entry.name));
        if (!sourcePath) {
          throw new ApiError(409, "BACKUP_CUSTOM_ICON_PATH_INVALID", `Custom icon path is invalid: ${entry.name}`);
        }
        const stagedPath = path.join(stagedCustomIconDir, entry.name);
        const fileStat = await lstat(sourcePath);
        if (!fileStat.isFile() || fileStat.size <= 0 || fileStat.size > maxCustomIconBytes) {
          throw new ApiError(409, "BACKUP_CUSTOM_ICON_INVALID", `Custom icon file is invalid: ${entry.name}`);
        }
        if (enforceConfiguredSizeLimits && stagedFileBytes + BigInt(fileStat.size) > maxTransferBytes) {
          throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup exceeds the configured data-transfer limit");
        }
        await copyFile(sourcePath, stagedPath);
        const bytes = await readFile(stagedPath);
        const fileType = detectCustomIconFileType(bytes);
        if (!fileType || fileType.extension !== entry.name.slice(entry.name.lastIndexOf(".") + 1)) {
          throw new ApiError(409, "BACKUP_CUSTOM_ICON_INVALID", `Custom icon file is invalid: ${entry.name}`);
        }
        const inspection = await inspectFile(stagedPath);
        stagedFileBytes += inspection.size;
        const row = customIconRowsByFileName.get(entry.name) ?? null;
        customIconFiles.push({
          fileName: entry.name,
          path: `custom-icons/${entry.name}`,
          mimeType: fileType.mimeType,
          library: row ? {
            id: row.id,
            last_used_at: row.last_used_at,
            created_at: row.created_at
          } : null,
          filePath: stagedPath,
          inspection
        });
        stagedCustomIconNames.add(entry.name);
      }
      for (const fileName of customIconRowsByFileName.keys()) {
        if (!stagedCustomIconNames.has(fileName)) {
          throw new ApiError(409, "BACKUP_CUSTOM_ICON_MISSING", `Custom icon file is missing: ${fileName}`);
        }
      }

      const snapshot = {
        account, pages, blocks, tags, pageTags, pageShares, collectionShares, pageComments, pageVersions, navigationCollapsedPageIds, navigationPageOrder,
        customIconLibraryRemovals,
        customIconPublications
      };
      return { snapshot, attachmentFiles, retainedAttachmentFiles, pageCoverFiles, customIconFiles };
    });

    const availableIconFileNames = new Set(customIconFiles.map((file) => file.fileName));
    const availableIcons = new Set(customIconFiles.map((file) => customIconPublicPath(userId, file.fileName)));
    const exportIcon = (value: string | null) => {
      const normalized = normalizeIconValue(value);
      const local = localCustomIconPublicPath(normalized);
      return local && !availableIcons.has(local) ? null : normalized;
    };
    for (const block of snapshot.blocks) {
      if (block.type !== "ACCORDION" || !block.metadata) continue;
      const model = JSON.parse(block.metadata);
      let changed = false;
      for (const item of model?.accordion?.items ?? []) {
        if (typeof item?.icon === "string" && localCustomIconPublicPath(item.icon) && exportIcon(item.icon) === null) {
          item.icon = "📄";
          changed = true;
        }
      }
      if (changed) block.metadata = JSON.stringify(model);
    }
    // Keep exports without sharing records readable on older installations.
    const manifest: BrainVaultBackup = {
      format: backupFormat,
      version: snapshot.pageShares.length || snapshot.collectionShares.length
        ? shareIssuerBackupVersion
        : snapshot.tags.length > dataTransferResourceLimits.maxTags ? extendedShardVersion : backupVersion,
      exportedAt: new Date().toISOString(),
      source: { userId: snapshot.account.id, username: snapshot.account.username },
      account: {
        name: snapshot.account.name,
        avatar_data: snapshot.account.avatar_data,
        preferred_language: preferredLanguageSchema.nullable().parse(snapshot.account.preferred_language),
        default_collection_icon: exportIcon(snapshot.account.default_collection_icon),
        theme: snapshot.account.theme,
        default_page_mode: snapshot.account.default_page_mode
      },
      data: {
        pages: snapshot.pages.map((page) => ({
          ...page,
          icon: exportIcon(page.icon)
        })),
        blocks: snapshot.blocks,
        tags: snapshot.tags,
        pageTags: snapshot.pageTags,
        pageShares: snapshot.pageShares,
        collectionShares: snapshot.collectionShares,
        pageComments: snapshot.pageComments,
        pageVersions: snapshot.pageVersions,
        navigationCollapsedPageIds: snapshot.navigationCollapsedPageIds,
        navigationPageOrder: snapshot.navigationPageOrder.map((item) => ({
          page_id: item.page_id,
          sort_order: Number(item.sort_order),
          updated_at: item.updated_at
        }))
      },
      attachments: attachmentFiles.map((item) => ({
        blockId: item.blockId,
        path: item.path,
        size: item.inspection.size.toString(),
        sha256: item.inspection.sha256,
        crc32: item.inspection.crc32
      })),
      retainedAttachments: retainedAttachmentFiles.map((item) => ({
        fileName: item.fileName,
        path: item.path,
        size: item.inspection.size.toString(),
        sha256: item.inspection.sha256,
        crc32: item.inspection.crc32
      })),
      pageCovers: pageCoverFiles.map((item) => ({
        pageId: item.pageId,
        path: item.path,
        mimeType: item.mimeType,
        size: item.inspection.size.toString(),
        sha256: item.inspection.sha256,
        crc32: item.inspection.crc32
      })),
      customIcons: customIconFiles.map((item) => ({
        fileName: item.fileName,
        path: item.path,
        mimeType: item.mimeType,
        size: item.inspection.size.toString(),
        sha256: item.inspection.sha256,
        crc32: item.inspection.crc32,
        library: item.library
      })),
      customIconLibraryRemovals: snapshot.customIconLibraryRemovals,
      // Keep publication records aligned with icons actually present on disk so
      // an out-of-band missing icon file cannot permanently break exports and
      // pre-delete/pre-restore safety snapshots.
      customIconPublications: snapshot.customIconPublications.filter((item) =>
        availableIconFileNames.has(item.fileName)
      )
    };
    // Fit the history into the backup instead of refusing the whole backup.
    let historyEntriesOmitted = 0;
    {
      // Only when the whole workspace would not fit the data budget is the
      // oldest history left out; current content is never trimmed.
      const versions = manifest.data.pageVersions ?? [];
      const overBytes = enforceConfiguredSizeLimits
        && measureJsonUtf8BytesWithinLimit(manifest, maxDataBytes - 1) === null;
      if (overBytes) {
        const withoutHistory = measureJsonUtf8BytesWithinLimit(
          { ...manifest, data: { ...manifest.data, pageVersions: [] } },
          maxDataBytes - 1
        );
        // Content alone over the budget: nothing to trim, refused below.
        const maxHistoryBytes = withoutHistory === null ? 0 : maxDataBytes - 1 - withoutHistory;
        const fitted = fitPageVersionsToBackupBudget(versions, {
          maxCount: Number.MAX_SAFE_INTEGER,
          maxBytes: maxHistoryBytes
        });
        manifest.data.pageVersions = fitted.kept;
        historyEntriesOmitted = fitted.omitted;
      }
    }
    validateManifestRelations(manifest);
    if (enforceConfiguredSizeLimits && measureJsonUtf8BytesWithinLimit(manifest, maxDataBytes - 1) === null) {
      throw new ApiError(
        413,
        "DATA_BACKUP_TOO_LARGE",
        "The workspace content exceeds what this server can back up at once"
      );
    }
    const { root: rootManifest, shards } = shardBackupManifest(manifest);
    if (enforceConfiguredSizeLimits) {
      assertBackupShardCounts(shards, maxDataBytes);
      const measuredManifestBytes = measureJsonUtf8BytesWithinLimit(rootManifest, maxManifestBytes - 1);
      if (measuredManifestBytes === null) {
        throw new ApiError(
          413,
          "DATA_BACKUP_TOO_LARGE",
          "The backup manifest exceeds the supported import limit"
        );
      }
    }
    const manifestBuffer = Buffer.from(`${JSON.stringify(rootManifest)}\n`, "utf8");
    if (enforceConfiguredSizeLimits && manifestBuffer.length > maxManifestBytes) {
      throw new ApiError(
        413,
        "DATA_BACKUP_TOO_LARGE",
        "The backup manifest exceeds the supported import limit"
      );
    }
    // A safety snapshot can authorize deletion. Validate its exact wire
    // representation with the restore parsers, one shard at a time.
    if (enforceConfiguredSizeLimits
      && shards.reduce((bytes, shard) => bytes + shard.buffer.length, manifestBuffer.length) > maxDataBytes) {
      throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The serialized workspace exceeds the restore budget");
    }
    parseBackupManifest(JSON.parse(manifestBuffer.toString("utf8")));
    for (const shard of shards) parseBackupShard(shard, shard.buffer);
    const shardFiles = shards.map((shard) => ({ name: shard.path, buffer: shard.buffer }));
    const totalUncompressedSize = [...attachmentFiles, ...retainedAttachmentFiles, ...pageCoverFiles, ...customIconFiles].reduce(
      (total, item) => total + item.inspection.size,
      shardFiles.reduce((total, shard) => total + BigInt(shard.buffer.length), BigInt(manifestBuffer.length))
    );
    if (enforceConfiguredSizeLimits && totalUncompressedSize > maxTransferBytes) {
      throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup exceeds the configured data-transfer limit");
    }
    const archiveSize = calculateZipArchiveSize([
      { name: manifestName, size: BigInt(manifestBuffer.length) },
      ...shardFiles.map((shard) => ({ name: shard.name, size: BigInt(shard.buffer.length) })),
      ...attachmentFiles.map((item) => ({ name: item.path, size: item.inspection.size })),
      ...retainedAttachmentFiles.map((item) => ({ name: item.path, size: item.inspection.size })),
      ...pageCoverFiles.map((item) => ({ name: item.path, size: item.inspection.size })),
      ...customIconFiles.map((item) => ({ name: item.path, size: item.inspection.size }))
    ]);
    if (enforceConfiguredSizeLimits && archiveSize > maxTransferBytes) {
      throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The ZIP archive exceeds the configured backup limit");
    }
    return {
      account: snapshot.account,
      manifest,
      manifestBuffer,
      shardFiles,
      attachmentFiles,
      retainedAttachmentFiles,
      pageCoverFiles,
      customIconFiles,
      archiveSize,
      operationRoot,
      historyEntriesOmitted
    };
  } catch (error) {
    await rm(operationRoot, { recursive: true, force: true }).catch(() => undefined);
    activeDataTransferTempNames.delete(operationId);
    throw error;
  }
}

export async function writeUserDataBackup(
  plan: Awaited<ReturnType<typeof prepareUserDataBackup>>,
  output: Writable,
  checkDelivery?: (bytes: number) => Promise<void>
) {
  const { account, manifest, manifestBuffer, attachmentFiles, retainedAttachmentFiles, pageCoverFiles, customIconFiles } = plan;
  const shardFiles = plan.shardFiles ?? [];
  try {
    const writer = new ZipWriter(output, checkDelivery);
    await writer.add({
      name: manifestName,
      size: BigInt(manifestBuffer.length),
      crc32: crc32(manifestBuffer),
      source: { kind: "buffer", data: manifestBuffer }
    });
    for (const shard of shardFiles) {
      await writer.add({
        name: shard.name,
        size: BigInt(shard.buffer.length),
        crc32: crc32(shard.buffer),
        source: { kind: "buffer", data: shard.buffer }
      });
    }
    for (const item of attachmentFiles) {
      await writer.add({
        name: item.path,
        size: item.inspection.size,
        crc32: item.inspection.crc32,
        sha256: item.inspection.sha256,
        source: { kind: "file", path: item.filePath }
      });
    }
    for (const item of retainedAttachmentFiles) {
      await writer.add({
        name: item.path,
        size: item.inspection.size,
        crc32: item.inspection.crc32,
        sha256: item.inspection.sha256,
        source: { kind: "file", path: item.filePath }
      });
    }
    for (const item of pageCoverFiles) {
      await writer.add({
        name: item.path,
        size: item.inspection.size,
        crc32: item.inspection.crc32,
        sha256: item.inspection.sha256,
        source: { kind: "file", path: item.filePath }
      });
    }
    for (const item of customIconFiles) {
      await writer.add({
        name: item.path,
        size: item.inspection.size,
        crc32: item.inspection.crc32,
        sha256: item.inspection.sha256,
        source: { kind: "file", path: item.filePath }
      });
    }
    await writer.finalize();
    return {
      username: account.username,
      pages: manifest.data.pages.length,
      blocks: manifest.data.blocks.length,
      attachments: manifest.attachments.length,
      retainedAttachments: manifest.retainedAttachments?.length ?? 0,
      pageCovers: manifest.pageCovers?.length ?? 0,
      customIcons: manifest.customIcons?.length ?? 0,
      pageComments: manifest.data.pageComments?.length ?? 0,
      pageVersions: manifest.data.pageVersions?.length ?? 0,
      navigationCollapsedPages: manifest.data.navigationCollapsedPageIds?.length ?? 0,
      navigationOrderedPages: manifest.data.navigationPageOrder?.length ?? 0
    };
  } finally {
    await rm(plan.operationRoot, { recursive: true, force: true }).catch(() => undefined);
    releaseDataTransferTempName(plan.operationRoot);
  }
}

function batch<T>(items: T[], size = 500) {
  const groups: T[][] = [];
  for (let index = 0; index < items.length; index += size) groups.push(items.slice(index, index + size));
  return groups;
}

async function assertNoForeignIdConflicts(userId: string, manifest: BrainVaultBackup) {
  // Check both sources before staging any files. A retired ID should fail
  // at the same point as a live ID. The transaction still locks ownership.
  for (const ids of batch(manifest.data.pages.map((item) => item.id))) {
    if (!ids.length) continue;
    const placeholders = ids.map(() => "?").join(",");
    const rows = await db.query<{ id: string; owner_id: string }>(
      `SELECT id, owner_id FROM pages WHERE id IN (${placeholders})
       UNION ALL SELECT resource_id, owner_id FROM backup_resource_owners
       WHERE kind = 'page' AND resource_id IN (${placeholders})`,
      [...ids, ...ids]
    );
    if (rows.some((row) => row.owner_id !== userId)) throw backupIdConflict();
  }
  for (const ids of batch(manifest.data.blocks.map((item) => item.id))) {
    if (!ids.length) continue;
    const placeholders = ids.map(() => "?").join(",");
    const rows = await db.query<{ id: string; owner_id: string }>(
      `SELECT b.id, p.owner_id FROM blocks b INNER JOIN pages p ON p.id = b.page_id
       WHERE b.id IN (${placeholders})
       UNION ALL SELECT resource_id, owner_id FROM backup_resource_owners
       WHERE kind = 'block' AND resource_id IN (${placeholders})`,
      [...ids, ...ids]
    );
    if (rows.some((row) => row.owner_id !== userId)) throw backupIdConflict();
  }
  for (const ids of batch((manifest.data.pageComments ?? []).map((item) => item.id))) {
    if (!ids.length) continue;
    const placeholders = ids.map(() => "?").join(",");
    const rows = await db.query<{ id: string; owner_id: string }>(
      `SELECT pc.id, p.owner_id FROM page_comments pc INNER JOIN pages p ON p.id = pc.page_id
       WHERE pc.id IN (${placeholders})
       UNION ALL SELECT resource_id, owner_id FROM backup_resource_owners
       WHERE kind = 'comment' AND resource_id IN (${placeholders})`,
      [...ids, ...ids]
    );
    if (rows.some((row) => row.owner_id !== userId)) throw backupIdConflict();
  }
}

// Preserve only the destination's own IDs and file names. A stable mapping
// avoids charging the permanent ledger again on repeat account transfers.
async function remapTransferredBlockIds(userId: string, manifest: BrainVaultBackup) {
  if (manifest.source.userId === userId) return;
  const replacements = new Map<string, string>();
  const candidates = manifest.data.blocks.filter((block) => block.type !== "ATTACHMENT").map((block) => block.id);
  for (const ids of batch(candidates)) {
    if (!ids.length) continue;
    const owned = await db.query<{ resource_id: string }>(
      `SELECT resource_id FROM backup_resource_owners WHERE kind = 'block' AND owner_id = ?
         AND resource_id IN (${ids.map(() => "?").join(", ")})`, [userId, ...ids]
    );
    const reserved = new Set(owned.map((row) => row.resource_id));
    for (const id of ids) {
      if (reserved.has(id)) continue;
      const key = JSON.stringify(["transferred-block", userId, manifest.source.userId, id]);
      replacements.set(id, "blk_" + createHash("sha256").update(key).digest("hex").slice(0, 32));
    }
  }
  if (!replacements.size) return;
  for (const row of manifest.data.blocks) {
    row.id = replacements.get(row.id) ?? row.id;
    if (row.parent_block_id) row.parent_block_id = replacements.get(row.parent_block_id) ?? row.parent_block_id;
  }
  rebindHistoryBlockIds(manifest, replacements);
  validateManifestRelations(manifest);
}

const restoreVersionGap = 1_000_000;

type RestoreUsers = Map<string, { id: string; username: string }>;

async function lockRestoreUsers(client: DbClient, admission: DataRestoreAdmission) {
  // Only lock accounts captured from this workspace. The fingerprint check
  // below rejects any changes to grants between admission and replacement.
  const ids = new Set([admission.userId, ...(admission.collaboratorIds ?? [])]);
  const approved: RestoreUsers = new Map();
  for (const group of batch([...ids].sort())) {
    const rows = await client.query<{ id: string; username: string }>(
      `SELECT id, username FROM users WHERE id IN (${group.map(() => "?").join(",")})
         AND COALESCE(registration_approved, 1) = 1 ORDER BY id ASC FOR UPDATE`, group
    );
    for (const row of rows) approved.set(row.id, row);
  }
  return approved;
}

type LockedSharing = Pick<Awaited<ReturnType<typeof createWorkspaceRestoreSnapshot>>,
  "shares" | "collectionShares" | "collectionMemberships">;

function grantKey(targetId: string, userId: string) {
  return `${targetId}\0${userId}`;
}

// ZIPs and snapshots describe past grants. Only the locked workspace can
// authorize a grant or identify its issuer, even for a server-created copy.
function prepareRestoreCollectionSharingPlan(
  approved: RestoreUsers,
  ownerId: string,
  data: BrainVaultBackup["data"],
  current: LockedSharing["collectionShares"]
): RestoreCollectionSharingPlan {
  const candidates: RestoredCollectionShare[] = [];
  if (data.collectionShares) {
    const live = new Map(current.map((row) => [grantKey(row.collection_id, row.user_id), row]));
    for (const share of data.collectionShares) {
      const row = live.get(grantKey(share.collection_id, share.shared_user_id));
      if (!row || row.permission !== share.permission || row.user_id === ownerId
        || approved.get(row.user_id)?.username.toLowerCase() !== share.shared_username.toLowerCase()) continue;
      candidates.push({
        collectionId: row.collection_id,
        userId: row.user_id,
        sharedBy: row.shared_by,
        permission: row.permission,
        createdAt: share.created_at,
        updatedAt: share.updated_at ?? share.created_at
      });
    }
  } else {
    const collections = new Set(data.pages.filter((page) => page.is_collection).map((page) => page.id));
    for (const row of current) {
      if (!collections.has(row.collection_id) || row.user_id === ownerId || !approved.has(row.user_id)) continue;
      candidates.push({
        collectionId: row.collection_id,
        userId: row.user_id,
        sharedBy: row.shared_by,
        permission: row.permission,
        createdAt: row.shared_at,
        updatedAt: row.updated_at
      });
    }
  }

  // Walk from the owner through retained ADMIN grants only. A missing or
  // downgraded ancestor invalidates its entire branch. Disconnected cycles
  // are unreachable because each collection/user pair has a single issuer.
  const shares: RestoredCollectionShare[] = [];
  const delegated = new Map<string, RestoredCollectionShare[]>();
  for (const grant of candidates) {
    if (grant.sharedBy === ownerId) {
      shares.push(grant);
    } else {
      const key = grantKey(grant.collectionId, grant.sharedBy);
      const children = delegated.get(key) ?? [];
      children.push(grant);
      delegated.set(key, children);
    }
  }
  for (let i = 0; i < shares.length; i++) {
    const grant = shares[i];
    if (grant.permission !== "ADMIN") continue;
    const children = delegated.get(grantKey(grant.collectionId, grant.userId));
    if (children) for (const child of children) shares.push(child);
  }
  return { mode: data.collectionShares ? "backup" : "legacy-preserved", shares };
}

function prepareRestoreSharingPlan(
  approved: RestoreUsers,
  ownerId: string,
  data: BrainVaultBackup["data"],
  current: LockedSharing,
  destination: ReadonlyMap<string, string | null>,
  restoredCollections: RestoredCollectionShare[]
): RestoreSharingPlan {
  const source = new Map(current.collectionMemberships.map((row) => [row.page_id, row.collection_id]));
  const readers = new Set(current.collectionShares.filter((row) => row.permission === "READ")
    .map((row) => grantKey(row.collection_id, row.user_id)));
  const restored = new Map(restoredCollections.map((row) => [grantKey(row.collectionId, row.userId), row.permission]));
  const shares: RestoredPageShare[] = [];
  const retain = (row: WorkspaceRestoreShareRow, createdAt = row.shared_at) => {
    if (row.user_id === ownerId || !approved.has(row.user_id)) return;
    const before = source.get(row.page_id);
    const after = destination.get(row.page_id);
    // Never expose a previously masked EDIT or leave a new dormant EDIT.
    if (before && readers.has(grantKey(before, row.user_id))) return;
    if (after && restored.get(grantKey(after, row.user_id)) === "READ") return;
    // Delegated page grants belong to their original collection's cascade.
    if (row.shared_by !== ownerId && (!after || before !== after
      || restored.get(grantKey(after, row.shared_by)) !== "ADMIN")) return;
    shares.push({
      pageId: row.page_id, userId: row.user_id, sharedBy: row.shared_by,
      permission: row.permission, createdAt
    });
  };

  if (!data.pageShares) {
    // Legacy manifests omitted this section. Keep grants on surviving
    // ordinary pages, including grants retained while a page is archived.
    const shareable = new Set(data.pages.filter((page) => {
      return isRestorablePageShareTarget(page);
    }).map((page) => page.id));
    for (const row of current.shares) {
      if (shareable.has(row.page_id)) retain(row);
    }
    return { mode: "legacy-preserved", shares };
  }
  if (getBackupPageShareIdentityMode(data.pageShares) === "legacy") {
    const byName = new Map<string, WorkspaceRestoreShareRow>();
    for (const row of current.shares) {
      const account = approved.get(row.user_id);
      if (account) byName.set(grantKey(row.page_id, account.username), row);
    }
    for (const share of data.pageShares) {
      const row = byName.get(grantKey(share.page_id, share.shared_username));
      if (!row || !isLegacyBackupPageShareCurrentMatch(share, row, approved.get(row.user_id))) {
        invalidBackup(`Legacy sharing grant cannot be verified against a current exact account grant: ${share.shared_username}`);
      }
      retain(row);
    }
    return { mode: "legacy-preserved", shares };
  }

  const live = new Map(current.shares.map((row) => [grantKey(row.page_id, row.user_id), row]));
  for (const share of data.pageShares) {
    const sharedUser = approved.get(share.shared_user_id!);
    if (!sharedUser || !isExactBackupPageShareIdentityMatch(share, sharedUser)) continue;
    const row = live.get(grantKey(share.page_id, sharedUser.id));
    if (row && row.permission === share.permission) retain(row, share.created_at);
  }
  return { mode: "backup", shares };
}

function prepareRestorePageComments(
  userId: string,
  manifest: BrainVaultBackup
): RestoredPageComment[] {
  const comments = manifest.data.pageComments ?? [];
  return comments.map((comment) => {
    if (
      comment.author_user_id === manifest.source.userId
      && comment.author_username.toLowerCase() !== manifest.source.username.toLowerCase()
    ) {
      invalidBackup(`Page comment owner identity is invalid: ${comment.id}`);
    }

    // Backup bytes are controlled by the importer and therefore cannot
    // authenticate another account's authorship. Rebinding every imported
    // comment to the importer prevents forged statements while retaining the
    // comment content and timestamps.
    return {
      id: comment.id,
      pageId: comment.page_id,
      userId,
      body: comment.body,
      createdAt: comment.created_at,
      updatedAt: comment.updated_at
    };
  });
}

function collaboratorNavigationKey(userId: string, pageId: string) {
  return `${userId}\u0000${pageId}`;
}

async function prepareRestoreCollaboratorNavigationPlan(
  client: DbClient,
  userId: string,
  collectionByPageId: ReadonlyMap<string, string | null>,
  pageShares: RestoredPageShare[],
  collectionShares: RestoredCollectionShare[]
): Promise<RestoreCollaboratorNavigationPlan> {
  const pageIdsByCollection = new Map<string, string[]>();
  for (const [pageId, collectionId] of collectionByPageId) {
    if (!collectionId) continue;
    const collectionPageIds = pageIdsByCollection.get(collectionId) ?? [];
    collectionPageIds.push(pageId);
    pageIdsByCollection.set(collectionId, collectionPageIds);
  }

  const restoredShareKeys = new Set(
    pageShares.map((share) => collaboratorNavigationKey(share.userId, share.pageId))
  );
  for (const share of collectionShares) {
    for (const pageId of pageIdsByCollection.get(share.collectionId) ?? []) {
      restoredShareKeys.add(collaboratorNavigationKey(share.userId, pageId));
    }
  }
  const restoredCollaboratorIds = [...new Set([
    ...pageShares.map((share) => share.userId),
    ...collectionShares.map((share) => share.userId)
  ])];
  if (!restoredShareKeys.size) return { collapsed: [], order: [] };

  // Deleting the owner's pages cascades navigation rows for every account, not
  // just the owner. Preserve preferences for every collaborator whose grant will
  // exist after restore, including dormant preferences left from an older grant
  // that the backup is restoring. The sharing-plan builders have already locked
  // each final collaborator user row, matching the navigation mutation lock
  // order, so their preference writes cannot cross this snapshot.
  const collapsed: CollaboratorNavigationCollapsedRow[] = [];
  const order: CollaboratorNavigationOrderRow[] = [];
  for (const group of batch(restoredCollaboratorIds)) {
    if (!group.length) continue;
    const placeholders = group.map(() => "?").join(",");
    collapsed.push(...await client.query<CollaboratorNavigationCollapsedRow>(
      `SELECT np.user_id, np.page_id,
              DATE_FORMAT(np.created_at, '%Y-%m-%d %H:%i:%s.%f') AS created_at
       FROM user_navigation_collapsed_pages np
       INNER JOIN pages p ON p.id = np.page_id
       WHERE p.owner_id = ? AND np.user_id IN (${placeholders})
       ORDER BY np.user_id ASC, np.page_id ASC
       FOR UPDATE`,
      [userId, ...group]
    ));
    order.push(...await client.query<CollaboratorNavigationOrderRow>(
      `SELECT no.user_id, no.page_id, no.sort_order,
              DATE_FORMAT(no.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at
       FROM user_navigation_page_order no
       INNER JOIN pages p ON p.id = no.page_id
       WHERE p.owner_id = ? AND no.user_id IN (${placeholders})
       ORDER BY no.user_id ASC, no.sort_order ASC, no.page_id ASC
       FOR UPDATE`,
      [userId, ...group]
    ));
  }

  return {
    collapsed: collapsed.filter((row) => restoredShareKeys.has(collaboratorNavigationKey(row.user_id, row.page_id))),
    order: order.filter((row) => restoredShareKeys.has(collaboratorNavigationKey(row.user_id, row.page_id)))
  };
}

function getManifestMaxEditVersion(manifest: BrainVaultBackup) {
  let maximum = 0;
  for (const page of manifest.data.pages) {
    maximum = Math.max(maximum, Number(page.edit_version ?? 1), Number(page.content_version ?? 1));
  }
  for (const block of manifest.data.blocks) maximum = Math.max(maximum, Number(block.edit_version ?? 1));
  for (const comment of manifest.data.pageComments ?? []) {
    maximum = Math.max(maximum, Number(comment.edit_version ?? 1));
  }
  for (const version of manifest.data.pageVersions ?? []) {
    maximum = Math.max(maximum, version.page_edit_version, version.page_content_version);
  }
  return maximum;
}

async function createRestoreEditVersion(client: DbClient, userId: string, manifest: BrainVaultBackup) {
  const current = await client.queryOne<{ max_edit_version: number | null }>(
    `SELECT GREATEST(
       COALESCE((SELECT MAX(edit_version) FROM pages WHERE owner_id = ?), 0),
       COALESCE((SELECT MAX(content_version) FROM pages WHERE owner_id = ?), 0),
       COALESCE((
         SELECT MAX(b.edit_version)
         FROM blocks b INNER JOIN pages p ON p.id = b.page_id
         WHERE p.owner_id = ?
       ), 0),
       COALESCE((
         SELECT MAX(pc.edit_version)
         FROM page_comments pc INNER JOIN pages p ON p.id = pc.page_id
         WHERE p.owner_id = ?
       ), 0)
     ) AS max_edit_version`,
    [userId, userId, userId, userId]
  );
  const currentMaximum = Number(current?.max_edit_version ?? 0);
  const manifestMaximum = getManifestMaxEditVersion(manifest);
  const clockFloor = Date.now() * 1000;
  const restoreVersion = Math.max(
    clockFloor,
    currentMaximum + restoreVersionGap,
    manifestMaximum + restoreVersionGap
  );
  if (!Number.isSafeInteger(restoreVersion) || restoreVersion < 1) {
    throw new ApiError(
      500,
      "DATA_RESTORE_VERSION_EXHAUSTED",
      "The workspace edit version cannot be advanced safely"
    );
  }
  return restoreVersion;
}

// Keep bound parameters and parent-first order. Large rows go alone, small
// rows share a round trip without retaining a second full copy of the section.
async function insertRestoreRows<T>(
  client: DbClient, statement: string, rows: readonly T[], project: (row: T) => DbValue[]
) {
  let params: DbValue[] = [];
  let bytes = 0;
  const groups: string[] = [];
  const flush = async () => {
    if (!groups.length) return;
    await client.execute(`${statement} VALUES ${groups.join(", ")}`, params);
    groups.length = 0;
    params = [];
    bytes = 0;
  };
  for (const row of rows) {
    const values = project(row);
    const size = values.reduce<number>((sum, value) =>
      sum + (typeof value === "string" ? Buffer.byteLength(value) : 16), 0);
    if (groups.length >= 250 || bytes + size > 512 * 1024) await flush();
    groups.push(`(${values.map(() => "?").join(", ")})`);
    params.push(...values);
    bytes += size;
  }
  await flush();
}

async function importRows(
  client: DbClient,
  userId: string,
  manifest: BrainVaultBackup,
  restoreVersion: number,
  pageShares: RestoredPageShare[],
  collectionShares: RestoredCollectionShare[],
  pageComments: RestoredPageComment[],
  collaboratorNavigation: RestoreCollaboratorNavigationPlan,
  stagedPageCoverDir: string
) {
  const restoreIconValue = (value: string | null) =>
    rebindCustomIconValue(value, manifest.source.userId, userId);
  // Page-delete receipts can replay post-COMMIT attachment cleanup. Invalidate
  // only receipts owned by the workspace being restored; a delegated actor may
  // also have receipts for another owner's workspace and those must survive.
  await client.execute(
    `DELETE FROM page_delete_mutations
     WHERE workspace_owner_id = ?
        OR (workspace_owner_id IS NULL AND EXISTS (
          SELECT 1 FROM backup_resource_owners o
          WHERE o.kind = 'page' AND o.resource_id = page_delete_mutations.page_id AND o.owner_id = ?
        ))`,
    [userId, userId]
  );
  // Block-order receipts are page-generation scoped. A full restore replaces every
  // owned page/block with a new optimistic-version generation, so a delayed
  // pre-restore reorder must conflict against restoreVersion instead of being
  // falsely acknowledged by an old receipt before version validation.
  await client.execute(
    `DELETE receipts FROM block_order_mutations receipts
     INNER JOIN pages p ON p.id = receipts.page_id WHERE p.owner_id = ?`, [userId]
  );
  // Preserve notion_import_receipts across workspace restores so a concurrent
  // Notion import locked on IN_PROGRESS cannot hit an invariant failure when
  // finalizing its receipt row after the restore transaction commits.
  // Block-move receipts are workspace-scoped as of migration 078. For legacy
  // NULL-scoped rows, remove the receipt only when a still-present endpoint
  // proves that it belongs to this restored workspace. This preserves replay
  // protection for delegated moves performed in somebody else's workspace.
  await client.execute(
    `DELETE bmm FROM block_move_mutations bmm
     LEFT JOIN pages source_page ON source_page.id = bmm.source_page_id
     LEFT JOIN pages target_page ON target_page.id = bmm.target_page_id
     WHERE bmm.workspace_owner_id = ?
        OR (
          bmm.workspace_owner_id IS NULL
          AND bmm.actor_id = ?
          AND (source_page.owner_id = ? OR target_page.owner_id = ?)
        )`,
    [userId, userId, userId, userId]
  );
  // Clear self-referencing parent pointers before deleting so MariaDB InnoDB's
  // 15-level ON DELETE CASCADE recursion cap cannot abort a restore when the
  // workspace contains valid deep block (<=128) or page (<=256) trees.
  await client.execute(
    `UPDATE blocks b
     INNER JOIN pages p ON p.id = b.page_id
     SET b.parent_block_id = NULL
     WHERE p.owner_id = ? AND b.parent_block_id IS NOT NULL`,
    [userId]
  );
  await client.execute(
    `DELETE b FROM blocks b
     INNER JOIN pages p ON p.id = b.page_id
     WHERE p.owner_id = ?`,
    [userId]
  );
  await client.execute(
    "UPDATE pages SET parent_page_id = NULL WHERE owner_id = ? AND parent_page_id IS NOT NULL",
    [userId]
  );
  await client.execute("DELETE FROM pages WHERE owner_id = ?", [userId]);
  // The page cascade removed this workspace's links. Never cascade through
  // a surviving link, even if an old row is inconsistent across owners.
  await client.execute(
    `DELETE FROM tags WHERE owner_id = ?
     AND NOT EXISTS (SELECT 1 FROM page_tags pt WHERE pt.tag_id = tags.id)`,
    [userId]
  );
  const restoredUserUpdate = await client.execute<{ affectedRows: number }>(
    `UPDATE users
     SET name = ?, avatar_data = ?, preferred_language = ?, default_collection_icon = ?,
         theme = COALESCE(?, theme), default_page_mode = COALESCE(?, default_page_mode),
         attachment_generation = attachment_generation + 1
     WHERE id = ? AND attachment_generation < ?`,
    [
      manifest.account.name,
      normalizeAvatarDataUrl(manifest.account.avatar_data),
      manifest.account.preferred_language,
      restoreIconValue(manifest.account.default_collection_icon),
      manifest.account.theme ?? null,
      manifest.account.default_page_mode ?? null,
      userId,
      Number.MAX_SAFE_INTEGER
    ]
  );
  if (Number(restoredUserUpdate.affectedRows) !== 1) {
    const existingOwner = await client.queryOne<Pick<UserRow, "id">>(
      "SELECT id FROM users WHERE id = ?",
      [userId]
    );
    if (!existingOwner) throw new ApiError(404, "USER_NOT_FOUND", "User not found");
    throw new ApiError(
      500,
      "DATA_RESTORE_VERSION_EXHAUSTED",
      "The workspace generation cannot be advanced safely"
    );
  }
  const restoredOwner = await client.queryOne<Pick<UserRow, "id" | "username" | "name">>(
    "SELECT id, username, name FROM users WHERE id = ?",
    [userId]
  );
  if (!restoredOwner) throw new ApiError(404, "USER_NOT_FOUND", "User not found");

  const pageCoverByPageId = new Map((manifest.pageCovers ?? []).map((item) => [item.pageId, item]));
  const orderedPages = orderByParent(manifest.data.pages, (item) => item.id, (item) => item.parent_page_id);
  for (const page of orderedPages) {
    const pageCover = pageCoverByPageId.get(page.id);
    const coverUrl = pageCover
      ? createCustomCoverDataUrl(
        pageCover.mimeType,
        await readFile(path.join(stagedPageCoverDir, page.id))
      )
      : page.cover_url;
    await client.execute(
      `INSERT INTO pages
       (id, title, icon, cover_url, cover_position_x, cover_position_y, is_archived, is_collection, owner_id, parent_page_id, edit_version, content_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        page.id, page.title, restoreIconValue(page.icon), coverUrl,
        page.cover_position_x ?? 50, page.cover_position_y ?? 50,
        page.is_archived, page.is_collection, userId,
        page.parent_page_id, restoreVersion, restoreVersion, page.created_at, page.updated_at
      ]
    );
  }
  await rebuildOwnerPageCollectionMemberships(client, userId);

  for (const share of collectionShares) {
    await client.execute(
      `INSERT INTO collection_shares
         (collection_id, user_id, permission, shared_by, generation, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        share.collectionId, share.userId, share.permission, share.sharedBy, createId("cshare"),
        share.createdAt, share.updatedAt
      ]
    );
  }

  // Reset/create replay tombstones have no page FK and therefore remain in
  // place across page replacement. Page-generation-scoped order/delete receipts
  // intentionally stay invalidated so stale retries must pass current version
  // checks before they can affect or acknowledge the restored workspace.
  const orderedBlocks = orderByParent(manifest.data.blocks, (item) => item.id, (item) => item.parent_block_id);
  const pageUsage = new Map<string, PageResourceUsage>();
  await insertRestoreRows(client, `INSERT INTO blocks
    (id, page_id, parent_block_id, type, markdown, html_cache, checked, sort_order, metadata, edit_version, created_at, updated_at)`,
    orderedBlocks, (block) => {
      const restoredMetadata = rebindBlockMetadataCustomIcons(
        block,
        manifest.source.userId,
        userId
      );
      const htmlCache = renderBlockHtml(block.type, block.markdown, Boolean(block.checked), restoredMetadata);
      const usage = pageUsage.get(block.page_id) ?? emptyPageResourceUsage();
      addPageBlockUsage(usage, { markdown: block.markdown, metadata: restoredMetadata, htmlCache });
      pageUsage.set(block.page_id, usage);
      return [
        block.id, block.page_id, block.parent_block_id, block.type, block.markdown, htmlCache,
        block.checked, block.sort_order, restoredMetadata, restoreVersion, block.created_at, block.updated_at
      ];
    });

  if (pageShares.length || collectionShares.length) {
    const sharedCollections = new Set(collectionShares.map((share) => share.collectionId));
    const sharedPageIds = new Set(pageShares.map((share) => share.pageId));
    const inherited = new Set(sharedCollections);
    for (const page of orderedPages) {
      if (page.parent_page_id && inherited.has(page.parent_page_id)) {
        inherited.add(page.id);
        sharedPageIds.add(page.id);
      }
    }
    await assertPagesFitSharedDocument(client, [...sharedPageIds]);
  }

  // Backup IDs are local references. Never probe another owner's tag ID.
  const referencedTags = new Set(manifest.data.pageTags.map((link) => link.tag_id));
  const tagIdMap = new Map<string, string>();
  for (const tag of manifest.data.tags) {
    if (!referencedTags.has(tag.id)) continue;
    await client.execute(
      `INSERT INTO tags (id, owner_id, name, created_at) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE id = id`,
      [createId("tag"), userId, tag.name, tag.created_at]
    );
    const row = await client.queryOne<{ id: string }>(
      "SELECT id FROM tags WHERE owner_id = ? AND name = ? FOR UPDATE", [userId, tag.name]
    );
    if (!row) invalidBackup("Tag mapping could not be restored");
    tagIdMap.set(tag.id, row.id);
  }

  await insertRestoreRows(client, "INSERT INTO page_tags (page_id, tag_id)", manifest.data.pageTags, (relation) => {
    const targetTagId = tagIdMap.get(relation.tag_id);
    if (!targetTagId) invalidBackup(`Tag mapping is missing: ${relation.tag_id}`);
    return [relation.page_id, targetTagId];
  });

  await insertRestoreRows(client,
    "INSERT INTO page_comments (id, page_id, user_id, body, edit_version, created_at, updated_at)",
    pageComments, (comment) => [
      comment.id, comment.pageId, comment.userId, comment.body, restoreVersion, comment.createdAt, comment.updatedAt
    ]);

  for (const share of pageShares) {
    await client.execute(
      `INSERT INTO page_shares (page_id, user_id, permission, shared_by, generation, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [share.pageId, share.userId, share.permission, share.sharedBy, createId("share"), share.createdAt]
    );
  }

  // The page delete above also cascades navigation preferences owned by other
  // accounts. Reinsert the preferences captured for collaborators whose EDIT
  // direct or collection grant survived the restore; the owner's own preferences are restored from
  // the backup manifest below and intentionally follow backup state instead.
  for (const row of collaboratorNavigation.collapsed) {
    await client.execute(
      `INSERT INTO user_navigation_collapsed_pages (user_id, page_id, created_at) VALUES (?, ?, ?)`,
      [row.user_id, row.page_id, row.created_at]
    );
  }
  for (const row of collaboratorNavigation.order) {
    await client.execute(
      `INSERT INTO user_navigation_page_order (user_id, page_id, sort_order, updated_at) VALUES (?, ?, ?, ?)`,
      [row.user_id, row.page_id, Number(row.sort_order), row.updated_at]
    );
  }

  if (manifest.version >= completeWorkspaceBackupVersion) {
    await insertRestoreRows(client, `INSERT INTO page_versions
      (page_id, revision, page_edit_version, page_content_version, actors, source, change_count, change_summary, changes, created_at)`,
      manifest.data.pageVersions ?? [], (version) => [
        version.page_id,
        version.revision,
        version.page_edit_version,
        version.page_content_version,
        JSON.stringify(parsePageVersionActorsJson(
          rebindPageVersionActorsJson(
            version.actors,
            manifest.source.userId,
            manifest.source.username,
            restoredOwner
          )
        )),
        version.source,
        version.change_count,
        JSON.stringify(parsePageVersionSummaryJson(version.change_summary)),
        JSON.stringify(parsePageVersionChangesJson(
          rebindPageVersionChangesJson(version.changes, manifest.source.userId, userId)
        )),
        version.created_at
      ]);
    for (const pageId of manifest.data.navigationCollapsedPageIds ?? []) {
      await client.execute(
        `INSERT INTO user_navigation_collapsed_pages (user_id, page_id) VALUES (?, ?)`,
        [userId, pageId]
      );
    }
    for (const item of manifest.data.navigationPageOrder ?? []) {
      if (item.updated_at) {
        await client.execute(
          `INSERT INTO user_navigation_page_order (user_id, page_id, sort_order, updated_at) VALUES (?, ?, ?, ?)`,
          [userId, item.page_id, item.sort_order, item.updated_at]
        );
      } else {
        await client.execute(
          `INSERT INTO user_navigation_page_order (user_id, page_id, sort_order) VALUES (?, ?, ?)`,
          [userId, item.page_id, item.sort_order]
        );
      }
    }
  }

  if (manifest.version >= uploadedAssetBackupVersion) {
    await client.execute("DELETE FROM custom_icon_page_publications WHERE owner_id = ?", [userId]);
    await client.execute("DELETE FROM custom_icons WHERE user_id = ?", [userId]);
    await client.execute("DELETE FROM custom_icon_library_removals WHERE user_id = ?", [userId]);

    for (const icon of manifest.customIcons ?? []) {
      if (!icon.library) continue;
      await client.execute(
        `INSERT INTO custom_icons (id, user_id, file_path, last_used_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [
          icon.library.id,
          userId,
          customIconPublicPath(userId, icon.fileName),
          icon.library.last_used_at,
          icon.library.created_at
        ]
      );
    }

    await restoreCustomIconPublications(client, userId, manifest);

    const localRemovalHashMap = new Map(
      (manifest.customIcons ?? []).map((icon) => [
        customIconValueHash(customIconValue(manifest.source.userId, icon.fileName)),
        customIconValueHash(customIconValue(userId, icon.fileName))
      ])
    );
    for (const removal of manifest.customIconLibraryRemovals ?? []) {
      await client.execute(
        `INSERT INTO custom_icon_library_removals (user_id, value_hash, removed_at)
         VALUES (?, ?, ?)`,
        [userId, localRemovalHashMap.get(removal.value_hash) ?? removal.value_hash, removal.removed_at]
      );
    }
  }
}

async function restoreCustomIconPublications(client: DbClient, userId: string, manifest: BrainVaultBackup) {
  const pageIds = new Set(manifest.data.pages.map((page) => page.id));
  const fileNames = new Set((manifest.customIcons ?? []).map((icon) => icon.fileName));
  await insertRestoreRows(client,
    "INSERT INTO custom_icon_page_publications (page_id, owner_id, file_path, created_at)",
    manifest.customIconPublications ?? [], (publication) => {
      // Repeat the boundary check at the write site as defense in depth. A
      // malformed grant aborts the restore transaction instead of widening access.
      if (!pageIds.has(publication.page_id) || !fileNames.has(publication.fileName)) {
        invalidBackup("Custom icon publication references a page or file outside this backup");
      }
      return [publication.page_id, userId, customIconPublicPath(userId, publication.fileName), publication.created_at];
    });
}

const restoreJournalIntegrityDomain = "brainvault:data-restore-journal:v1";

function serializeRestoreJournalForIntegrity(journal: RestoreJournal) {
  if (journal.version === 1 || journal.version === 2) {
    return JSON.stringify([
      journal.version,
      journal.userId,
      journal.operationId,
      journal.hadPreviousAttachments
    ]);
  }
  if (journal.version === 3) {
    return JSON.stringify([
      journal.version,
      journal.userId,
      journal.operationId,
      journal.hadPreviousAttachments,
      journal.restoredAttachmentIds
    ]);
  }
  return JSON.stringify([
    journal.version,
    journal.userId,
    journal.operationId,
    journal.hadPreviousAttachments,
    journal.hadPreviousCustomIcons,
    journal.restoredAttachmentIds,
    journal.restoredCustomIconFiles
  ]);
}

function restoreJournalHmac(journal: RestoreJournal) {
  return createHmac("sha256", env.MFA_ENCRYPTION_KEY)
    .update(restoreJournalIntegrityDomain, "utf8")
    .update("\0", "utf8")
    .update(serializeRestoreJournalForIntegrity(journal), "utf8")
    .digest("hex");
}

function signRestoreJournal(journal: RestoreJournal) {
  return {
    format: "brainvault-restore-journal" as const,
    integrityVersion: 1 as const,
    journal,
    hmac: restoreJournalHmac(journal)
  };
}

function verifyRestoreJournalEnvelope(value: unknown) {
  const envelope = restoreJournalEnvelopeSchema.parse(value);
  const expected = Buffer.from(restoreJournalHmac(envelope.journal), "hex");
  const actual = Buffer.from(envelope.hmac, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error("Restore journal integrity check failed");
  }
  return envelope.journal;
}

function getRestorePaths(journal: RestoreJournal) {
  const safeUserId = journal.userId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    journalPath: path.join(dataTransferTempDir, `${restoreJournalPrefix}${journal.operationId}.json`),
    operationRoot: path.join(dataTransferTempDir, journal.operationId),
    stagedAttachmentDir: path.join(dataTransferTempDir, journal.operationId, "attachments"),
    stagedPageCoverDir: path.join(dataTransferTempDir, journal.operationId, "page-covers"),
    oldAttachmentDir: path.join(attachmentUploadRoot, `.restore-previous-${safeUserId}-${journal.operationId}`),
    targetAttachmentDir: path.join(attachmentUploadRoot, safeUserId),
    stagedCustomIconDir: path.join(dataTransferTempDir, journal.operationId, "custom-icons"),
    oldCustomIconDir: path.join(customIconUploadRoot, `.restore-previous-${safeUserId}-${journal.operationId}`),
    targetCustomIconDir: path.join(customIconUploadRoot, safeUserId)
  };
}

async function writeRestoreJournal(journal: RestoreJournal) {
  await ensureDataTransferDirectories();
  const { journalPath } = getRestorePaths(journal);
  const temporaryPath = `${journalPath}.tmp-${createId("journal")}`;
  try {
    const handle = await open(temporaryPath, "wx");
    try {
      await handle.writeFile(`${JSON.stringify(signRestoreJournal(journal))}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryPath, journalPath);
    await syncPath(dataTransferTempDir);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return journalPath;
}

async function pathExists(value: string) {
  try {
    await access(value);
    return true;
  } catch {
    return false;
  }
}

type RestoreGenerationMarkerState =
  | { status: "missing" }
  | { status: "match" }
  | { status: "other"; operationId: string }
  | { status: "invalid" };

function restoreGenerationMarkerPath(directory: string) {
  return path.join(directory, dataRestoreGenerationMarkerName);
}

async function writeRestoreGenerationMarker(directory: string, operationId: string) {
  const markerPath = restoreGenerationMarkerPath(directory);
  const handle = await open(markerPath, "wx");
  try {
    await handle.writeFile(`${JSON.stringify({ version: 1, operationId })}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncPath(directory);
}

async function readRestoreGenerationMarker(
  directory: string,
  expectedOperationId: string
): Promise<RestoreGenerationMarkerState> {
  let raw: string;
  try {
    raw = await readFile(restoreGenerationMarkerPath(directory), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    throw error;
  }

  try {
    const marker = restoreGenerationMarkerSchema.parse(JSON.parse(raw));
    return marker.operationId === expectedOperationId
      ? { status: "match" }
      : { status: "other", operationId: marker.operationId };
  } catch {
    return { status: "invalid" };
  }
}

function describeRestoreGeneration(state: RestoreGenerationMarkerState) {
  if (state.status === "other") return `restore ${state.operationId}`;
  if (state.status === "invalid") return "an invalid restore marker";
  if (state.status === "missing") return "an unmarked restore generation";
  return "the current restore generation";
}

async function listTrackedRestoreEntries(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === dataRestoreGenerationMarkerName) continue;
    if (!entry.isFile()) {
      throw new Error(
        `Restore recovery found an unsupported asset entry: ${path.join(directory, entry.name)}`
      );
    }
  }
  return entries;
}

async function preserveRestoreEntry(source: string, destination: string) {
  await mkdir(path.dirname(destination), { recursive: true });
  let linked = false;
  let sourceRemoved = false;
  try {
    // Claim the destination without replacing a pre-restore file. A hard link
    // also makes this merge restart-safe if recovery is interrupted midway.
    await link(source, destination);
    linked = true;
    await syncPath(destination);
    await syncPath(path.dirname(destination));
    await rm(source);
    sourceRemoved = true;
    await syncPath(path.dirname(source));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const [sourceStats, destinationStats] = await Promise.all([stat(source), stat(destination)]);
      if (sourceStats.dev === destinationStats.dev && sourceStats.ino === destinationStats.ino) {
        // A prior recovery attempt created the hard link and crashed before
        // removing the source name. Finish that interrupted move idempotently.
        await rm(source);
        await syncPath(path.dirname(source));
        return;
      }
      throw new Error(
        `Restore recovery found conflicting asset files at ${source} and ${destination}; preserving both generations for manual recovery`
      );
    }
    // Once the source name is gone, destination is the only remaining link and
    // must never be removed even if a later directory fsync reports an error.
    if (linked && !sourceRemoved) {
      await rm(destination, { force: true }).catch(() => undefined);
      await syncPath(path.dirname(destination)).catch(() => undefined);
    }
    throw error;
  }
}

async function recoverLegacyRestoreAttachments(
  journal: RestoreJournal,
  paths: ReturnType<typeof getRestorePaths>,
  committed: boolean
) {
  if (committed) {
    if (!(await pathExists(paths.targetAttachmentDir)) && await pathExists(paths.stagedAttachmentDir)) {
      await mkdir(path.dirname(paths.targetAttachmentDir), { recursive: true });
      await rename(paths.stagedAttachmentDir, paths.targetAttachmentDir);
      await syncPath(path.dirname(paths.targetAttachmentDir));
      await syncDirectoryIfPresent(paths.operationRoot);
    }
    if (!(await pathExists(paths.targetAttachmentDir))) {
      throw new Error(`Committed restore ${journal.operationId} is missing its attachment directory`);
    }
    await rm(paths.oldAttachmentDir, { recursive: true, force: true });
    await syncPath(path.dirname(paths.oldAttachmentDir));
  } else if (journal.hadPreviousAttachments) {
    if (await pathExists(paths.oldAttachmentDir)) {
      await rm(paths.targetAttachmentDir, { recursive: true, force: true });
      await rename(paths.oldAttachmentDir, paths.targetAttachmentDir);
      await syncPath(path.dirname(paths.targetAttachmentDir));
    }
  } else if (!(await pathExists(paths.stagedAttachmentDir))) {
    // Version 1 journals predate attachment-generation markers. Keep their
    // original recovery behavior for backwards compatibility.
    await rm(paths.targetAttachmentDir, { recursive: true, force: true });
    await syncPath(path.dirname(paths.targetAttachmentDir));
  }
}

async function recoverVersionedRestoreAttachments(
  journal: RestoreJournalV2,
  paths: ReturnType<typeof getRestorePaths>,
  committed: boolean
) {
  let targetExists = await pathExists(paths.targetAttachmentDir);
  const stagedExists = await pathExists(paths.stagedAttachmentDir);

  if (committed) {
    if (!targetExists && stagedExists) {
      const stagedGeneration = await readRestoreGenerationMarker(paths.stagedAttachmentDir, journal.operationId);
      if (stagedGeneration.status !== "match") {
        throw new Error(
          `Committed restore ${journal.operationId} cannot promote ${describeRestoreGeneration(stagedGeneration)}`
        );
      }
      await mkdir(path.dirname(paths.targetAttachmentDir), { recursive: true });
      await rename(paths.stagedAttachmentDir, paths.targetAttachmentDir);
      await syncPath(path.dirname(paths.targetAttachmentDir));
      await syncDirectoryIfPresent(paths.operationRoot);
      targetExists = true;
    }
    if (!targetExists) {
      throw new Error(`Committed restore ${journal.operationId} is missing its attachment directory`);
    }
    const targetGeneration = await readRestoreGenerationMarker(paths.targetAttachmentDir, journal.operationId);
    if (targetGeneration.status !== "match") {
      throw new Error(
        `Committed restore ${journal.operationId} found ${describeRestoreGeneration(targetGeneration)}; preserving all attachment generations for manual recovery`
      );
    }
    await rm(paths.oldAttachmentDir, { recursive: true, force: true });
    await syncPath(path.dirname(paths.oldAttachmentDir));
    return;
  }

  if (journal.hadPreviousAttachments) {
    if (await pathExists(paths.oldAttachmentDir)) {
      if (targetExists) {
        const targetGeneration = await readRestoreGenerationMarker(paths.targetAttachmentDir, journal.operationId);
        if (targetGeneration.status !== "match") {
          throw new Error(
            `Restore ${journal.operationId} found ${describeRestoreGeneration(targetGeneration)} after a failed rollback; preserving both attachment generations for manual recovery`
          );
        }
        await rm(paths.targetAttachmentDir, { recursive: true, force: true });
      }
      await rename(paths.oldAttachmentDir, paths.targetAttachmentDir);
      await syncPath(path.dirname(paths.targetAttachmentDir));
      return;
    }

    if (!targetExists) {
      throw new Error(
        `Restore ${journal.operationId} is missing both the previous and current attachment directories`
      );
    }
    const targetGeneration = await readRestoreGenerationMarker(paths.targetAttachmentDir, journal.operationId);
    if (targetGeneration.status === "match") {
      throw new Error(
        `Restore ${journal.operationId} cannot roll back because its previous attachment directory is missing`
      );
    }
    // The previous directory has already been restored, or a later attachment
    // generation replaced it after an earlier recovery attempt. Never delete it.
    return;
  }

  if (!targetExists) return;
  const targetGeneration = await readRestoreGenerationMarker(paths.targetAttachmentDir, journal.operationId);
  if (targetGeneration.status === "match") {
    await rm(paths.targetAttachmentDir, { recursive: true, force: true });
    await syncPath(path.dirname(paths.targetAttachmentDir));
    return;
  }
  if (targetGeneration.status === "missing") {
    // This is a later attachment generation created after a partial recovery.
    // It is not owned by this restore and must be preserved.
    return;
  }
  throw new Error(
    `Restore ${journal.operationId} found ${describeRestoreGeneration(targetGeneration)}; preserving it for manual recovery`
  );
}

type TrackedRestoreDirectory = {
  label: string;
  operationId: string;
  hadPrevious: boolean;
  restoredEntries: readonly string[];
  stagedDirectory: string;
  oldDirectory: string;
  targetDirectory: string;
  operationRoot: string;
};

async function recoverTrackedRestoreDirectory(
  tracked: TrackedRestoreDirectory,
  committed: boolean
) {
  let targetExists = await pathExists(tracked.targetDirectory);
  const stagedExists = await pathExists(tracked.stagedDirectory);

  if (committed) {
    if (!targetExists && stagedExists) {
      const stagedGeneration = await readRestoreGenerationMarker(tracked.stagedDirectory, tracked.operationId);
      if (stagedGeneration.status !== "match") {
        throw new Error(
          `Committed restore ${tracked.operationId} cannot promote ${describeRestoreGeneration(stagedGeneration)}`
        );
      }
      await mkdir(path.dirname(tracked.targetDirectory), { recursive: true });
      await rename(tracked.stagedDirectory, tracked.targetDirectory);
      await syncPath(path.dirname(tracked.targetDirectory));
      await syncDirectoryIfPresent(tracked.operationRoot);
      targetExists = true;
    }
    if (!targetExists) {
      throw new Error(`Committed restore ${tracked.operationId} is missing its ${tracked.label} directory`);
    }
    const targetGeneration = await readRestoreGenerationMarker(tracked.targetDirectory, tracked.operationId);
    if (targetGeneration.status !== "match") {
      throw new Error(
        `Committed restore ${tracked.operationId} found ${describeRestoreGeneration(targetGeneration)}; preserving all ${tracked.label} generations for manual recovery`
      );
    }
    await rm(tracked.oldDirectory, { recursive: true, force: true });
    await syncPath(path.dirname(tracked.oldDirectory));
    return;
  }

  const restoredEntries = new Set(tracked.restoredEntries);

  if (tracked.hadPrevious) {
    if (await pathExists(tracked.oldDirectory)) {
      if (targetExists) {
        const targetGeneration = await readRestoreGenerationMarker(tracked.targetDirectory, tracked.operationId);
        if (targetGeneration.status !== "match") {
          throw new Error(
            `Restore ${tracked.operationId} found ${describeRestoreGeneration(targetGeneration)} after a failed rollback; preserving both ${tracked.label} generations for manual recovery`
          );
        }

        // A new upload can commit after the failed restore transaction releases
        // its row lock but before recovery reacquires it. Preserve every file not
        // owned by this restore before discarding the failed restore generation.
        const entries = await listTrackedRestoreEntries(tracked.targetDirectory);
        for (const entry of entries) {
          if (entry.name === dataRestoreGenerationMarkerName || restoredEntries.has(entry.name)) continue;
          await preserveRestoreEntry(
            path.join(tracked.targetDirectory, entry.name),
            path.join(tracked.oldDirectory, entry.name)
          );
        }
        await rm(tracked.targetDirectory, { recursive: true, force: true });
      }
      await rename(tracked.oldDirectory, tracked.targetDirectory);
      await syncPath(path.dirname(tracked.targetDirectory));
      return;
    }

    if (!targetExists) {
      throw new Error(
        `Restore ${tracked.operationId} is missing both the previous and current ${tracked.label} directories`
      );
    }
    const targetGeneration = await readRestoreGenerationMarker(tracked.targetDirectory, tracked.operationId);
    if (targetGeneration.status === "match") {
      throw new Error(
        `Restore ${tracked.operationId} cannot roll back because its previous ${tracked.label} directory is missing`
      );
    }
    return;
  }

  if (!targetExists) return;
  const targetGeneration = await readRestoreGenerationMarker(tracked.targetDirectory, tracked.operationId);
  if (targetGeneration.status === "match") {
    const entries = await listTrackedRestoreEntries(tracked.targetDirectory);
    for (const entry of entries) {
      if (restoredEntries.has(entry.name)) {
        await rm(path.join(tracked.targetDirectory, entry.name), { force: true });
      }
    }
    // Remove the ownership marker last. If recovery crashes earlier, a retry can
    // still identify and finish cleaning this failed restore generation.
    await rm(restoreGenerationMarkerPath(tracked.targetDirectory), { force: true });
    await syncPath(tracked.targetDirectory);
    if ((await readdir(tracked.targetDirectory)).length === 0) {
      await rm(tracked.targetDirectory, { recursive: true, force: true });
      await syncPath(path.dirname(tracked.targetDirectory));
    }
    return;
  }
  if (targetGeneration.status === "missing") return;
  throw new Error(
    `Restore ${tracked.operationId} found ${describeRestoreGeneration(targetGeneration)}; preserving it for manual recovery`
  );
}

async function recoverTrackedRestoreAttachments(
  journal: RestoreJournalV3,
  paths: ReturnType<typeof getRestorePaths>,
  committed: boolean
) {
  await recoverTrackedRestoreDirectory({
    label: "attachment",
    operationId: journal.operationId,
    hadPrevious: journal.hadPreviousAttachments,
    restoredEntries: journal.restoredAttachmentIds,
    stagedDirectory: paths.stagedAttachmentDir,
    oldDirectory: paths.oldAttachmentDir,
    targetDirectory: paths.targetAttachmentDir,
    operationRoot: paths.operationRoot
  }, committed);
}

async function recoverTrackedRestoreAssets(
  journal: RestoreJournalV4,
  paths: ReturnType<typeof getRestorePaths>,
  committed: boolean
) {
  await recoverTrackedRestoreDirectory({
    label: "attachment",
    operationId: journal.operationId,
    hadPrevious: journal.hadPreviousAttachments,
    restoredEntries: journal.restoredAttachmentIds,
    stagedDirectory: paths.stagedAttachmentDir,
    oldDirectory: paths.oldAttachmentDir,
    targetDirectory: paths.targetAttachmentDir,
    operationRoot: paths.operationRoot
  }, committed);
  await recoverTrackedRestoreDirectory({
    label: "custom icon",
    operationId: journal.operationId,
    hadPrevious: journal.hadPreviousCustomIcons,
    restoredEntries: journal.restoredCustomIconFiles,
    stagedDirectory: paths.stagedCustomIconDir,
    oldDirectory: paths.oldCustomIconDir,
    targetDirectory: paths.targetCustomIconDir,
    operationRoot: paths.operationRoot
  }, committed);
}

export async function recoverDataRestoreJournal(journalInput: unknown) {
  return recoverRestoreJournal(verifyRestoreJournalEnvelope(journalInput));
}

async function recoverRestoreJournal(journal: RestoreJournal) {
  const paths = getRestorePaths(journal);
  let committed = false;
  await withUserAttachmentLock(journal.userId, async (client) => {
    const marker = await client.queryOne<{ operation_id: string }>(
      "SELECT operation_id FROM data_restore_markers WHERE user_id = ? AND operation_id = ?",
      [journal.userId, journal.operationId]
    );
    committed = marker?.operation_id === journal.operationId;

    if (journal.version === 1) {
      await recoverLegacyRestoreAttachments(journal, paths, committed);
    } else if (journal.version === 2) {
      await recoverVersionedRestoreAttachments(journal, paths, committed);
    } else if (journal.version === 3) {
      await recoverTrackedRestoreAttachments(journal, paths, committed);
    } else {
      await recoverTrackedRestoreAssets(journal, paths, committed);
    }

    await rm(paths.operationRoot, { recursive: true, force: true });
    await rm(paths.journalPath, { force: true });
    await syncPath(dataTransferTempDir);

    if (committed && journal.version !== 1) {
      // The journal is durably gone before this best-effort marker cleanup. If
      // cleanup is interrupted, a harmless hidden marker may remain, but no
      // future recovery can mistake a later attachment generation for this one.
      try {
        await rm(restoreGenerationMarkerPath(paths.targetAttachmentDir), { force: true });
        await syncDirectoryIfPresent(paths.targetAttachmentDir);
        if (journal.version === 4) {
          await rm(restoreGenerationMarkerPath(paths.targetCustomIconDir), { force: true });
          await syncDirectoryIfPresent(paths.targetCustomIconDir);
        }
      } catch (error) {
        console.error("Committed restore generation marker cleanup failed", {
          userId: journal.userId,
          operationId: journal.operationId,
          error
        });
      }
    }
  });
  try {
    await db.execute(
      "DELETE FROM data_restore_markers WHERE user_id = ? AND operation_id = ?",
      [journal.userId, journal.operationId]
    );
  } catch (error) {
    console.error("Committed data restore marker cleanup failed", {
      userId: journal.userId,
      operationId: journal.operationId,
      error
    });
  }
}

export async function recoverInterruptedDataRestores(targetUserId?: string) {
  await ensureDataTransferDirectories();
  const entries = await readdir(dataTransferTempDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(restoreJournalPrefix) || !entry.name.endsWith(".json")) continue;
    const journalPath = path.join(dataTransferTempDir, entry.name);
    let journal: RestoreJournal;
    try {
      journal = verifyRestoreJournalEnvelope(JSON.parse(await readFile(journalPath, "utf8")));
    } catch (error) {
      console.error("Ignoring unauthenticated data restore journal", { journalPath, error });
      continue;
    }
    if (targetUserId !== undefined && journal.userId !== targetUserId) continue;

    try {
      if (getRestorePaths(journal).journalPath !== journalPath) {
        throw new Error("Restore journal filename does not match its operation ID");
      }
      await recoverRestoreJournal(journal);
      console.log(`Recovered interrupted data restore: ${journal.operationId}`);
    } catch (error) {
      console.error("Interrupted data restore requires manual recovery", { journalPath, error });
      throw error;
    }
  }
}

export async function cleanupStaleDataTransferTempFiles(nowMs = Date.now()) {
  await ensureDataTransferDirectories();
  const entries = await readdir(dataTransferTempDir, { withFileTypes: true });
  const protectedOperationIds = new Set<string>();

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(restoreJournalPrefix) || !entry.name.endsWith(".json")) continue;
    const operationId = entry.name.slice(restoreJournalPrefix.length, -".json".length);
    if (idSchema.safeParse(operationId).success) protectedOperationIds.add(operationId);
  }

  const cutoff = nowMs - env.ATTACHMENT_TEMP_MAX_AGE_MS;
  for (const entry of entries) {
    if (entry.name.startsWith(restoreJournalPrefix) && entry.name.endsWith(".json")) continue;
    if (protectedOperationIds.has(entry.name) || activeDataTransferTempNames.has(entry.name)) continue;

    const entryPath = path.join(dataTransferTempDir, entry.name);
    let metadata;
    try {
      metadata = await stat(entryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (metadata.mtimeMs > cutoff) continue;
    if (activeDataTransferTempNames.has(entry.name)) continue;

    if (entry.isDirectory()) {
      await rm(entryPath, { recursive: true, force: true });
    } else {
      await rm(entryPath, { force: true });
    }
  }
}

export type DataRestoreAuthScope = AuthSessionBoundaryScope;

async function assertCurrentDataRestoreAuthentication(
  client: DbClient,
  userId: string,
  authScope: DataRestoreAuthScope
) {
  await assertCurrentAuthSessionBoundary(userId, authScope, client);
}

type DataRestoreCommitBoundaryGuard = (client: DbClient) => Promise<void>;

// Establish the read fence before receiving/parsing an archive. Hold the owner
// and page locks only for this snapshot, never for a slow network upload.
export async function admitDataRestore(
  userId: string,
  authScope: DataRestoreAuthScope,
  operationId: string,
  sourceKey = "upload"
): Promise<DataRestoreAdmission> {
  requireRestoreOperationId(operationId);
  return transaction(async (client) => {
    await assertCurrentAuthSession(userId, authScope, client);
    const receipt = await readDataRestoreReceipt(client, userId, operationId);
    if (receipt && receipt.source_key !== sourceKey) {
      throw new ApiError(409, "RESTORE_OPERATION_ID_REUSED", "This restore operation id was already used for a different backup.");
    }
    if (receipt) return { userId, operationId, sourceKey, fingerprint: null };
    await assertCurrentDataRestoreAuthentication(client, userId, authScope);
    const snapshot = await createWorkspaceRestoreSnapshot(userId, client, true, true);
    const collaboratorIds = [...new Set([
      ...snapshot.shares.map((share) => share.user_id),
      ...snapshot.collectionShares.map((share) => share.user_id)
    ])];
    return { userId, operationId, sourceKey, fingerprint: snapshot.fingerprint, collaboratorIds };
  });
}

export async function replayCompletedDataRestore(
  userId: string,
  authScope: DataRestoreAuthScope,
  admission: DataRestoreAdmission,
  archiveSha256?: string
) {
  return transaction(async (client) => {
    await assertCurrentAuthSession(userId, authScope, client);
    const receipt = await readDataRestoreReceipt(client, userId, admission.operationId);
    if (!receipt) return null;
    const summary = replayDataRestoreReceipt(receipt, admission.sourceKey, archiveSha256 ?? receipt.archive_sha256);
    const user = await client.queryOne<UserRow>("SELECT * FROM users WHERE id = ?", [userId]);
    if (!user) throw new ApiError(404, "NOT_FOUND", "User not found after import");
    return { user, ...summary };
  });
}

export async function importUserDataBackup(
  userId: string,
  zipPath: string,
  authScope: DataRestoreAuthScope,
  commitBoundaryGuard?: DataRestoreCommitBoundaryGuard,
  options: DataTransferOptions & {
    admission?: DataRestoreAdmission;
    cancelled?: () => boolean;
    /**
     * Runs after the backup was fully read and checked, before the workspace is
     * replaced, and only when this operation has not committed already.
     */
    beforeReplace?: () => Promise<void>;
  } = {}
) {
  const deadline = performance.now() + env.DATA_IMPORT_TIMEOUT_MS;
  const checkProgress = () => {
    if (options.cancelled?.()) throw new ApiError(400, "REQUEST_ABORTED", "Restore connection closed");
    if (performance.now() >= deadline) throw new ApiError(408, "DATA_IMPORT_TIMEOUT", "Restore processing timed out");
  };
  checkProgress();
  const admission = options.admission ?? await admitDataRestore(userId, authScope, createId("restore"));
  if (admission.userId !== userId) throw new Error("Restore admission belongs to another account");
  const archiveSha256 = (await inspectFile(zipPath)).sha256;
  const completed = await replayCompletedDataRestore(userId, authScope, admission, archiveSha256);
  if (completed) return completed;
  const enforceConfiguredSizeLimits = configuredSizeLimitsEnabled(options);
  let entries;
  try {
    entries = await readZipDirectory(zipPath, {
      maxCentralDirectoryBytes: dataTransferResourceLimits.maxCentralDirectoryBytes,
      maxEntries: dataTransferResourceLimits.maxZipEntries + dataTransferResourceLimits.maxShardEntries
    });
  } catch (error) {
    invalidBackup(error instanceof Error ? error.message : "The ZIP archive is invalid");
  }

  const entryByName = new Map<string, (typeof entries)[number]>();
  const entryNamesCaseFolded = new Set<string>();
  let totalSize = 0n;
  for (const entry of entries) {
    if (!entry.name || path.isAbsolute(entry.name) || entry.name.includes(":") || entry.name.includes("\\") || entry.name.split("/").includes("..")) {
      invalidBackup(`ZIP entry path is unsafe: ${entry.name}`);
    }
    const caseFoldedName = entry.name.toLowerCase();
    if (entryByName.has(entry.name) || entryNamesCaseFolded.has(caseFoldedName)) {
      invalidBackup(`ZIP entry is duplicated: ${entry.name}`);
    }
    entryByName.set(entry.name, entry);
    entryNamesCaseFolded.add(caseFoldedName);
    totalSize += entry.uncompressedSize;
  }
  const maxBytes = backupTransferBudgetBytes();
  if (enforceConfiguredSizeLimits && totalSize > maxBytes) {
    throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup exceeds the configured data-transfer limit");
  }

  const manifestEntry = entryByName.get(manifestName);
  if (!manifestEntry) invalidBackup(`${manifestName} is missing`);
  if (enforceConfiguredSizeLimits && manifestEntry.uncompressedSize > BigInt(maxManifestBytes)) {
    throw new ApiError(413, "DATA_BACKUP_TOO_LARGE", "The backup manifest exceeds the configured manifest limit");
  }
  let manifest: BrainVaultBackup;
  try {
    const buffer = await readZipEntryBuffer(
      zipPath,
      manifestEntry,
      enforceConfiguredSizeLimits ? maxManifestBytes : null
    );
    manifest = parseArchiveManifest(buffer);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    invalidBackup("The backup manifest is invalid");
  }
  await loadBackupShards(zipPath, entryByName, manifest, manifestEntry.uncompressedSize, enforceConfiguredSizeLimits, checkProgress);
  validateManifestRelations(manifest);
  for (const block of manifest.data.blocks) prepareRestoredBlock(block);
  checkProgress();
  await remapTransferredBlockIds(userId, manifest);
  // Check source/count limits before staging files or deleting existing data.
  // Generated HTML is measured incrementally inside importRows' transaction.
  const incomingPageUsage = new Map<string, PageResourceUsage>();
  for (const block of manifest.data.blocks) {
    const usage = incomingPageUsage.get(block.page_id) ?? emptyPageResourceUsage();
    addPageBlockUsage(usage, { markdown: block.markdown, metadata: block.metadata });
    incomingPageUsage.set(block.page_id, usage);
  }
  const restoreBlockById = new Map(manifest.data.blocks.map((block) => [block.id, block]));
  const restoresCustomIcons = manifest.version >= uploadedAssetBackupVersion;
  const retainedAttachments = manifest.retainedAttachments ?? [];
  const restoredAttachmentBytes = [...manifest.attachments, ...retainedAttachments].reduce(
    (total, attachment) => total + BigInt(attachment.size),
    0n
  );
  if (enforceConfiguredSizeLimits) {
    assertAttachmentStorageLimit(
      0n,
      restoredAttachmentBytes,
      0,
      manifest.attachments.length + retainedAttachments.length
    );
    const links = manifest.data.pageTags;
    const tagBytes = links.length * pageTagBytes + new Set(links.map((link) => link.tag_id)).size * workspaceTagBytes;
    const limit = workspaceDataBudgetBytes(env);
    // Preserve the existing allowance for shrinking an oversized workspace.
    if (tagBytes > limit && tagBytes > (await readWorkspaceUsage(db, userId)).content) {
      throw new ApiError(413, "WORKSPACE_STORAGE_LIMIT", "Restored tags exceed the workspace storage budget");
    }
    if (restoresCustomIcons) {
      const restoredCustomIconBytes = (manifest.customIcons ?? []).reduce(
        (total, icon) => total + BigInt(icon.size),
        0n
      );
      assertCustomIconStorageLimit(
        0n,
        restoredCustomIconBytes,
        0,
        manifest.customIcons?.length ?? 0
      );
    }
  }

  const allowedEntries = new Set([
    manifestName,
    ...manifest.attachments.map((item) => item.path),
    ...retainedAttachments.map((item) => item.path),
    ...(manifest.pageCovers ?? []).map((item) => item.path),
    ...(manifest.customIcons ?? []).map((item) => item.path),
    ...(manifest.shards ?? []).map((item) => item.path)
  ]);
  for (const entry of entries) {
    if (!allowedEntries.has(entry.name)) invalidBackup(`Unexpected ZIP entry: ${entry.name}`);
  }
  if (entries.length !== allowedEntries.size) invalidBackup("The ZIP archive is missing one or more declared entries");

  await assertNoForeignIdConflicts(userId, manifest);
  const initialWorkspaceSnapshot = { fingerprint: admission.fingerprint };
  await ensureDataTransferDirectories();
  // Settle any pending restore journal for this workspace before staging a new
  // restore so an older committed journal cannot remain stranded past a newer
  // generation swap and fail the next server startup.
  await recoverInterruptedDataRestores(userId);
  const operationId = createId("restore");
  const restoredAttachmentIds = [
    ...manifest.attachments.map((attachment) => attachment.blockId),
    ...retainedAttachments.map((attachment) => attachment.fileName)
  ];
  const restoredCustomIconFiles = (manifest.customIcons ?? []).map((icon) => icon.fileName);
  const journalSeed: RestoreJournal = restoresCustomIcons
    ? {
      version: 4,
      userId,
      operationId,
      hadPreviousAttachments: false,
      hadPreviousCustomIcons: false,
      restoredAttachmentIds,
      restoredCustomIconFiles
    }
    : {
      version: 3,
      userId,
      operationId,
      hadPreviousAttachments: false,
      restoredAttachmentIds
    };
  const derivedPaths = getRestorePaths(journalSeed);
  const {
    operationRoot,
    stagedAttachmentDir,
    stagedPageCoverDir,
    stagedCustomIconDir,
    oldAttachmentDir,
    targetAttachmentDir,
    oldCustomIconDir,
    targetCustomIconDir,
    journalPath
  } = derivedPaths;
  let journalWritten = false;
  let restoreJournal: RestoreJournal | null = null;
  let summary: DataRestoreSummary | null = null;
  activeDataTransferTempNames.add(operationId);
  try {
    await Promise.all([
      mkdir(stagedAttachmentDir, { recursive: true }),
      mkdir(stagedPageCoverDir, { recursive: true }),
      ...(restoresCustomIcons ? [mkdir(stagedCustomIconDir, { recursive: true })] : [])
    ]);
    for (const attachment of manifest.attachments) {
      checkProgress();
      const entry = entryByName.get(attachment.path);
      if (!entry) invalidBackup(`Attachment entry is missing: ${attachment.path}`);
      if (entry.uncompressedSize.toString() !== attachment.size || entry.crc32 !== attachment.crc32) {
        invalidBackup(`Attachment size or CRC does not match: ${attachment.blockId}`);
      }
      const outputPath = path.join(stagedAttachmentDir, attachment.blockId);
      const attachmentEntryLimit = enforceConfiguredSizeLimits
        ? env.MAX_ATTACHMENT_SIZE_MB * 1024 * 1024
        : Number(entry.uncompressedSize);
      try {
        await copyZipEntryToFile(zipPath, entry, outputPath, attachmentEntryLimit);
        await syncPath(outputPath);
      } catch (error) {
        invalidBackup(error instanceof Error ? error.message : `Attachment is corrupt: ${attachment.blockId}`);
      }
      const inspection = await inspectFile(outputPath);
      if (inspection.sha256 !== attachment.sha256 || inspection.size.toString() !== attachment.size) {
        invalidBackup(`Attachment SHA-256 does not match: ${attachment.blockId}`);
      }
      const block = restoreBlockById.get(attachment.blockId);
      if (!block || block.type !== "ATTACHMENT") invalidBackup(`Attachment block is missing: ${attachment.blockId}`);
      const attachmentInfo = assertLosslessAttachmentMetadata(block.metadata, attachment.size);
      try {
        await inspectStoredAttachmentContent(outputPath, attachmentInfo.mimeType);
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 503) throw error;
        invalidBackup(`Attachment content is not allowed: ${attachment.blockId}`, {
          reason: error instanceof Error ? error.message : "invalid attachment content"
        });
      }
    }
    for (const retained of retainedAttachments) {
      checkProgress();
      const entry = entryByName.get(retained.path);
      if (!entry) invalidBackup(`Retained attachment entry is missing: ${retained.path}`);
      if (entry.uncompressedSize.toString() !== retained.size || entry.crc32 !== retained.crc32) {
        invalidBackup(`Retained attachment size or CRC does not match: ${retained.fileName}`);
      }
      const outputPath = path.join(stagedAttachmentDir, retained.fileName);
      const retainedEntryLimit = enforceConfiguredSizeLimits
        ? env.MAX_ATTACHMENT_SIZE_MB * 1024 * 1024
        : Number(entry.uncompressedSize);
      try {
        await copyZipEntryToFile(zipPath, entry, outputPath, retainedEntryLimit);
        await syncPath(outputPath);
      } catch (error) {
        invalidBackup(error instanceof Error ? error.message : `Retained attachment is corrupt: ${retained.fileName}`);
      }
      const inspection = await inspectFile(outputPath);
      if (inspection.sha256 !== retained.sha256 || inspection.size.toString() !== retained.size) {
        invalidBackup(`Retained attachment SHA-256 does not match: ${retained.fileName}`);
      }
      try {
        // Retained files no longer have live metadata, but they still must not
        // be usable as a restore-only executable smuggling channel.
        await inspectStoredAttachmentContent(outputPath, "application/octet-stream");
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 503) throw error;
        invalidBackup(`Retained attachment content is not allowed: ${retained.fileName}`, {
          reason: error instanceof Error ? error.message : "invalid attachment content"
        });
      }
    }
    for (const pageCover of manifest.pageCovers ?? []) {
      checkProgress();
      const entry = entryByName.get(pageCover.path);
      if (!entry) invalidBackup(`Page cover entry is missing: ${pageCover.path}`);
      if (
        entry.uncompressedSize.toString() !== pageCover.size
        || entry.uncompressedSize > BigInt(maxCustomCoverImageBytes)
        || entry.crc32 !== pageCover.crc32
      ) {
        invalidBackup(`Page cover size or CRC does not match: ${pageCover.pageId}`);
      }
      const outputPath = path.join(stagedPageCoverDir, pageCover.pageId);
      try {
        await copyZipEntryToFile(zipPath, entry, outputPath, maxCustomCoverImageBytes);
        await syncPath(outputPath);
      } catch (error) {
        invalidBackup(error instanceof Error ? error.message : `Page cover is corrupt: ${pageCover.pageId}`);
      }
      const inspection = await inspectFile(outputPath);
      if (inspection.sha256 !== pageCover.sha256 || inspection.size.toString() !== pageCover.size) {
        invalidBackup(`Page cover SHA-256 does not match: ${pageCover.pageId}`);
      }
      try {
        inspectCustomCoverBytes(pageCover.mimeType, await readFile(outputPath));
      } catch (error) {
        invalidBackup(`Page cover content is invalid: ${pageCover.pageId}`, {
          reason: error instanceof Error ? error.message : "invalid cover"
        });
      }
    }
    for (const customIcon of manifest.customIcons ?? []) {
      checkProgress();
      const entry = entryByName.get(customIcon.path);
      if (!entry) invalidBackup(`Custom icon entry is missing: ${customIcon.path}`);
      if (
        entry.uncompressedSize.toString() !== customIcon.size
        || entry.uncompressedSize > BigInt(maxCustomIconBytes)
        || entry.crc32 !== customIcon.crc32
      ) {
        invalidBackup(`Custom icon size or CRC does not match: ${customIcon.fileName}`);
      }
      const outputPath = path.join(stagedCustomIconDir, customIcon.fileName);
      try {
        await copyZipEntryToFile(zipPath, entry, outputPath, maxCustomIconBytes);
        await syncPath(outputPath);
      } catch (error) {
        invalidBackup(error instanceof Error ? error.message : `Custom icon is corrupt: ${customIcon.fileName}`);
      }
      const inspection = await inspectFile(outputPath);
      if (inspection.sha256 !== customIcon.sha256 || inspection.size.toString() !== customIcon.size) {
        invalidBackup(`Custom icon SHA-256 does not match: ${customIcon.fileName}`);
      }
      const fileType = detectCustomIconFileType(await readFile(outputPath));
      if (
        !fileType
        || fileType.mimeType !== customIcon.mimeType
        || fileType.extension !== expectedCustomIconExtension(customIcon.mimeType)
      ) {
        invalidBackup(`Custom icon content is invalid: ${customIcon.fileName}`);
      }
    }
    await writeRestoreGenerationMarker(stagedAttachmentDir, operationId);
    if (restoresCustomIcons) await writeRestoreGenerationMarker(stagedCustomIconDir, operationId);
    await syncPath(operationRoot);
    // A malformed backup has been rejected by now, so this does not save a
    // safety snapshot for an import that could never have run.
    checkProgress();
    await options.beforeReplace?.();
    checkProgress();

    let movedOldAttachments = false;
    let movedOldCustomIcons = false;
    try {
      await transaction(async (client) => {
        const approved = await lockRestoreUsers(client, admission);
        // Retry lookup must precede the workspace-generation fence: this very
        // operation may already have advanced that generation on another process.
        // Credential/session revocation still rejects every replay.
        await assertCurrentAuthSession(userId, authScope, client);
        const receipt = await readDataRestoreReceipt(client, userId, admission.operationId);
        if (receipt) {
          summary = replayDataRestoreReceipt(receipt, admission.sourceKey, archiveSha256);
          return;
        }
        // A backup upload and its integrity checks can outlive the login generation
        // that admitted the request. Lock the credential and device-session boundary
        // before taking workspace locks so a revoked request cannot replace data.
        await assertCurrentDataRestoreAuthentication(client, userId, authScope);
        // A server-side restore source can disappear while its archive is being
        // validated and staged. Revalidate/lock that source at the same durable
        // boundary as the workspace replacement so a superseding delete wins.
        await commitBoundaryGuard?.(client);
        const lockedWorkspaceSnapshot = await createWorkspaceRestoreSnapshot(
          userId,
          client,
          true,
          true
        );
        if (lockedWorkspaceSnapshot.fingerprint !== initialWorkspaceSnapshot.fingerprint) {
          throw new ApiError(
            409,
            "DATA_RESTORE_CONFLICT",
            "The workspace changed while the backup was being prepared. No data was replaced."
          );
        }
        await reserveBackupResourceIds(client, userId, "page", manifest.data.pages.map((row) => row.id), userId);
        await reserveBackupResourceIds(client, userId, "block", manifest.data.blocks.map((row) => row.id), userId);
        await reserveBackupResourceIds(client, userId, "comment", (manifest.data.pageComments ?? []).map((row) => row.id), userId);
        const destination = resolvePageCollectionMemberships(manifest.data.pages);
        const restoreCollectionSharingPlan = prepareRestoreCollectionSharingPlan(
          approved, userId, manifest.data, lockedWorkspaceSnapshot.collectionShares
        );
        const restoreSharingPlan = prepareRestoreSharingPlan(
          approved, userId, manifest.data, lockedWorkspaceSnapshot, destination, restoreCollectionSharingPlan.shares
        );
        const skippedShares = (manifest.data.pageShares ?? lockedWorkspaceSnapshot.shares).length
          + (manifest.data.collectionShares ?? lockedWorkspaceSnapshot.collectionShares).length
          - restoreSharingPlan.shares.length - restoreCollectionSharingPlan.shares.length;
        const restorePageComments = prepareRestorePageComments(userId, manifest);
        const restoreCollaboratorNavigation = await prepareRestoreCollaboratorNavigationPlan(
          client,
          userId,
          destination,
          restoreSharingPlan.shares,
          restoreCollectionSharingPlan.shares
        );
        // The workspace snapshot above holds the owned page-row locks. Fence
        // any collaboration write already admitted on another process, then
        // preserve recovery admissions for browsers that are still offline.
        await assertNoActiveCollaborationWriteLeases(client, lockedWorkspaceSnapshot.pageIds);
        await preserveRecoveryGrantsForPages(
          client,
          userId,
          lockedWorkspaceSnapshot.pageIds,
          "WORKSPACE_RESTORED"
        );
        // Invalidate every live in-memory Yjs room while the owned page rows are
        // still locked. Otherwise an old owner session can append its pre-restore
        // document after commit and later materialize it over the restored backup.
        for (const pageId of lockedWorkspaceSnapshot.pageIds) {
          disconnectPageCollaborators(pageId, "Workspace data is being restored");
        }

        // The user row lock is shared by attachment and custom-icon writes. Record
        // both live filesystem generations only after acquiring that lock, so any
        // later write either belongs to the previous generation or waits until the
        // restore transaction releases it.
        restoreJournal = restoresCustomIcons
          ? {
            version: 4,
            userId,
            operationId,
            hadPreviousAttachments: await pathExists(targetAttachmentDir),
            hadPreviousCustomIcons: await pathExists(targetCustomIconDir),
            restoredAttachmentIds,
            restoredCustomIconFiles
          }
          : {
            version: 3,
            userId,
            operationId,
            hadPreviousAttachments: await pathExists(targetAttachmentDir),
            restoredAttachmentIds
          };
        await writeRestoreJournal(restoreJournal);
        journalWritten = true;
        const restoreVersion = await createRestoreEditVersion(client, userId, manifest);
        // Re-check at the destructive boundary as well. The row locks acquired
        // above serialize explicit revocation/credential rotation, while this
        // second check also catches a session that expired during restore planning.
        await assertCurrentDataRestoreAuthentication(client, userId, authScope);
        const priorUsage = enforceConfiguredSizeLimits ? await readWorkspaceUsage(client, userId) : null;
        // A cancellation here still rolls back the transaction. Once directory
        // replacement starts, finish the journal/commit protocol uninterrupted.
        const guardedClient: DbClient = {
          ...client,
          execute(sql, params) {
            checkProgress();
            return client.execute(sql, params);
          }
        };
        await importRows(
          guardedClient,
          userId,
          manifest,
          restoreVersion,
          restoreSharingPlan.shares,
          restoreCollectionSharingPlan.shares,
          restorePageComments,
          restoreCollaboratorNavigation,
          stagedPageCoverDir
        );
        await rebuildWorkspaceUsage(client, userId);
        if (priorUsage) {
          const restored = await readWorkspaceUsage(client, userId);
          const limit = workspaceDataBudgetBytes(env);
          if (restored.content > Math.max(limit, priorUsage.content) || restored.history > Math.max(limit, priorUsage.history)) {
            throw new ApiError(413, "WORKSPACE_STORAGE_LIMIT", "Restored content or version history exceeds the workspace storage budget");
          }
        }

        checkProgress();
        await mkdir(path.dirname(targetAttachmentDir), { recursive: true });
        if (await pathExists(targetAttachmentDir)) {
          await rename(targetAttachmentDir, oldAttachmentDir);
          movedOldAttachments = true;
        }
        await rename(stagedAttachmentDir, targetAttachmentDir);
        await syncPath(attachmentUploadRoot);

        if (restoresCustomIcons) {
          await mkdir(path.dirname(targetCustomIconDir), { recursive: true });
          if (await pathExists(targetCustomIconDir)) {
            await rename(targetCustomIconDir, oldCustomIconDir);
            movedOldCustomIcons = true;
          }
          await rename(stagedCustomIconDir, targetCustomIconDir);
          await syncPath(customIconUploadRoot);
        }
        await syncPath(operationRoot);
        await client.execute(
          `INSERT INTO data_restore_markers (user_id, operation_id, committed_at)
           VALUES (?, ?, CURRENT_TIMESTAMP(3))`,
          [userId, operationId]
        );
        summary = {
          counts: {
            pages: manifest.data.pages.length,
            blocks: manifest.data.blocks.length,
            attachments: manifest.attachments.length,
            retainedAttachments: retainedAttachments.length,
            pageCovers: manifest.pageCovers?.length ?? 0,
            customIcons: manifest.customIcons?.length ?? 0,
            tags: new Set(manifest.data.pageTags.map((link) => link.tag_id)).size,
            shares: restoreSharingPlan.shares.length,
            skippedShares,
            collectionShares: restoreCollectionSharingPlan.shares.length,
            pageComments: restorePageComments.length,
            pageVersions: manifest.data.pageVersions?.length ?? 0,
            navigationCollapsedPages: manifest.data.navigationCollapsedPageIds?.length ?? 0,
            navigationOrderedPages: manifest.data.navigationPageOrder?.length ?? 0
          },
          sharing: { mode: restoreSharingPlan.mode, count: restoreSharingPlan.shares.length },
          collectionSharing: { mode: restoreCollectionSharingPlan.mode, count: restoreCollectionSharingPlan.shares.length }
        };
        // This receipt commits atomically with SQL replacement and the asset
        // marker. Journal cleanup must never remove it or a delayed retry could
        // destructively apply the same archive over newer edits.
        await client.execute(
          `INSERT INTO data_restore_receipts (user_id, operation_id, source_key, archive_sha256, result_json)
           VALUES (?, ?, ?, ?, ?)`,
          [userId, admission.operationId, admission.sourceKey, archiveSha256, JSON.stringify(summary)]
        );
      });
    } catch (error) {
      if (!restoreJournal || !journalWritten) throw error;
      let marker: { operation_id: string } | undefined;
      try {
        marker = await db.queryOne<{ operation_id: string }>(
          "SELECT operation_id FROM data_restore_markers WHERE user_id = ? AND operation_id = ?",
          [userId, operationId]
        );
      } catch (verificationError) {
        console.error("Data restore commit outcome is unknown; preserving asset generations", {
          userId,
          operationId,
          targetAttachmentDir,
          preservedAttachmentDir: movedOldAttachments ? oldAttachmentDir : null,
          targetCustomIconDir: restoresCustomIcons ? targetCustomIconDir : null,
          preservedCustomIconDir: movedOldCustomIcons ? oldCustomIconDir : null,
          journalPath,
          verificationError
        });
        throw new ApiError(
          500,
          "DATA_RESTORE_OUTCOME_UNKNOWN",
          "The restore outcome could not be verified. Asset generations were preserved for startup recovery."
        );
      }

      const committed = marker?.operation_id === operationId;
      await recoverRestoreJournal(restoreJournal).catch((recoveryError) => {
        console.error("Asset restore reconciliation requires manual recovery", {
          userId,
          operationId,
          committed,
          targetAttachmentDir,
          preservedAttachmentDir: movedOldAttachments ? oldAttachmentDir : null,
          targetCustomIconDir: restoresCustomIcons ? targetCustomIconDir : null,
          preservedCustomIconDir: movedOldCustomIcons ? oldCustomIconDir : null,
          journalPath,
          recoveryError
        });
        throw new ApiError(
          500,
          "DATA_RESTORE_RECOVERY_FAILED",
          "The restore outcome was identified, but asset reconciliation requires manual recovery."
        );
      });
      journalWritten = false;
      if (!committed) throw error;
      console.warn("Data restore commit succeeded despite a transaction response error", {
        userId,
        operationId,
        error
      });
    }

    if (journalWritten && restoreJournal) {
      await recoverRestoreJournal(restoreJournal).catch((recoveryError) => {
        console.error("Post-commit restore journal cleanup requires retry or startup recovery", {
          userId,
          operationId,
          journalPath,
          recoveryError
        });
        throw new ApiError(
          500,
          "DATA_RESTORE_RECOVERY_FAILED",
          "The restore committed, but post-commit cleanup could not finish. Retry or restart recovery before restoring again."
        );
      });
      journalWritten = false;
    }
    const user = await db.queryOne<UserRow>("SELECT * FROM users WHERE id = ?", [userId]);
    if (!user) throw new ApiError(404, "NOT_FOUND", "User not found after import");
    if (!summary) throw new Error("Restore completed without a durable result");
    const result = summary as DataRestoreSummary;
    console.info(JSON.stringify({
      event: "workspace_sharing_restored", ownerId: userId, operationId: admission.operationId,
      pageShares: result.sharing.count, collectionShares: result.collectionSharing.count,
      skippedShares: result.counts.skippedShares ?? 0
    }));
    return { user, ...result };
  } finally {
    if (!journalWritten) {
      await rm(operationRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    activeDataTransferTempNames.delete(operationId);
  }
}

/**
 * How close a workspace is to what one backup can hold. Past either limit no
 * backup, snapshot, or safety copy before a restore or deletion can be made, so
 * the snapshot settings warn well before that. `contentBytes` estimates the
 * page content that a backup always keeps in full (version history is trimmed
 * to fit instead, so it is left out).
 */
export async function getWorkspaceBackupCapacity(userId: string) {
  const row = await db.queryOne<{ page_count: number | string; content_bytes: number | string | null }>(
    `SELECT
       (SELECT COUNT(*) FROM pages WHERE owner_id = ?) AS page_count,
       (SELECT COALESCE(SUM(content_bytes), 0) FROM page_storage_usage WHERE owner_id = ?)
         + ${workspaceTagStorageSql(false)} AS content_bytes`,
    [userId, userId, userId]
  );
  return {
    pages: Number(row?.page_count ?? 0),
    maxPages: dataTransferResourceLimits.maxPages,
    contentBytes: Number(row?.content_bytes ?? 0),
    maxContentBytes: backupDataBudgetBytes()
  };
}
