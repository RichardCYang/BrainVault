import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { Router, type NextFunction, type Request, type Response } from "express";
import multer, { MulterError } from "multer";
import { env } from "../config/env.js";
import { registerActiveBackupExport } from "../lib/active-backup-exports.js";
import { abortOnIdleStream } from "../lib/stream-idle-timeout.js";
import {
  activeDataTransferTempNames,
  admitDataRestore,
  backupTransferBudgetBytes,
  dataTransferTempDir,
  ensureDataTransferDirectories,
  importUserDataBackup,
  prepareUserDataBackup,
  releaseDataTransferTempName,
  writeUserDataBackup
} from "../lib/data-transfer.js";
import { requireRestoreOperationId, type DataRestoreAdmission } from "../lib/data-restore-operation.js";
import {
  authScopeAfterRestore,
  createPreRestoreSafetySnapshot,
  pruneAutomaticSnapshots,
  restoreSafetySnapshotSkipHeader,
  wantsRestoreWithoutSafetySnapshot
} from "../lib/workspace-snapshots.js";
import { assertCurrentAuthSessionBoundary } from "../lib/auth-sessions.js";
import { transaction } from "../lib/db.js";
import { createId } from "../lib/id.js";
import { ApiError } from "../lib/http.js";
import { notionZipMaxBytes } from "../lib/notion-archive.js";
import { importNotionZip, requireNotionOperationId } from "../lib/notion-import.js";
import { toPublicUser } from "../lib/mappers.js";
import { requireRecentAuthentication, requireAuth, requireRequestAuthScope, requireSameOriginCookieRequest } from "../middleware/auth.js";
import {
  beginDataImportProcessing,
  finishDataExportProcessing,
  dataExportConcurrencyLimit,
  dataExportRateLimit,
  dataImportConcurrencyLimit,
  dataImportRateLimit
} from "../middleware/data-rate-limit.js";
import { requireUser } from "../utils/schemas.js";

export const dataRouter = Router();
dataRouter.use(requireAuth);

// The same archive budget an export may produce, so every backup this server
// creates can be uploaded back. Bytes stream to disk, never into memory.
const maxBackupUploadBytes = Number(backupTransferBudgetBytes());
const maxMultipartOverheadBytes = 1024 * 1024;

function enforceBackupUploadRequestSize(req: Request, _res: Response, next: NextFunction) {
  const rawContentLength = req.headers["content-length"];
  if (rawContentLength === undefined) {
    next();
    return;
  }
  const contentLength = Number(rawContentLength);
  if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
    next(new ApiError(400, "INVALID_CONTENT_LENGTH", "Content-Length is invalid"));
    return;
  }
  if (contentLength > maxBackupUploadBytes + maxMultipartOverheadBytes) {
    next(new ApiError(413, "DATA_BACKUP_TOO_LARGE", "Backup exceeds the configured data-transfer limit"));
    return;
  }
  next();
}

const backupUploadLimits = {
  fileSize: maxBackupUploadBytes,
  files: 1,
  fields: 0,
  parts: 2,
  fieldNameSize: 64,
  headerPairs: 32,
  fieldNestingDepth: 1,
  fieldArrayIndexLimit: 0
};

const backupUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      ensureDataTransferDirectories()
        .then(() => callback(null, dataTransferTempDir))
        .catch((error) => callback(error, dataTransferTempDir));
    },
    filename: (req, _file, callback) => {
      const name = createId("backup-upload");
      activeDataTransferTempNames.add(name);
      req.res?.once("close", () => {
        if (!req.file) activeDataTransferTempNames.delete(name);
      });
      callback(null, name);
    }
  }),
  limits: backupUploadLimits,
  preservePath: false,
  defParamCharset: "utf8"
});

const notionUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      ensureDataTransferDirectories()
        .then(() => callback(null, dataTransferTempDir))
        .catch((error) => callback(error, dataTransferTempDir));
    },
    filename: (req, _file, callback) => {
      const name = createId("notion-upload");
      activeDataTransferTempNames.add(name);
      req.res?.once("close", () => {
        if (!req.file) activeDataTransferTempNames.delete(name);
      });
      callback(null, name);
    }
  }),
  limits: { ...backupUploadLimits, fileSize: notionZipMaxBytes },
  preservePath: false,
  defParamCharset: "utf8"
}).single("archive");

function acceptNotionUpload(req: Request, res: Response, next: NextFunction) {
  try {
    requireNotionOperationId(req.header("X-Notion-Import-Id"));
    const length = req.header("Content-Length");
    if (length !== undefined && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) {
      throw new ApiError(400, "INVALID_CONTENT_LENGTH", "Content-Length is invalid");
    }
    if (Number(length) > notionZipMaxBytes + maxMultipartOverheadBytes) {
      throw new ApiError(413, "NOTION_ZIP_TOO_LARGE", "The Notion ZIP exceeds the upload limit.");
    }
    notionUpload(req, res, (error) => {
      if (error instanceof MulterError) {
        return next(error.code === "LIMIT_FILE_SIZE"
          ? new ApiError(413, "NOTION_ZIP_TOO_LARGE", "The Notion ZIP exceeds the upload limit.")
          : new ApiError(400, "INVALID_NOTION_ZIP", "Upload one Notion ZIP archive."));
      }
      next(error);
    });
  } catch (error) {
    next(error);
  }
}

const restoreAdmissions = new WeakMap<Request, DataRestoreAdmission>();
async function admitBackupRestore(req: Request, _res: Response, next: NextFunction) {
  try {
    const user = requireUser(req.user);
    const authScope = requireRequestAuthScope(req);
    const operationId = requireRestoreOperationId(req.header("X-Restore-Operation-Id"));
    restoreAdmissions.set(req, await admitDataRestore(user.id, authScope, operationId));
    if (!req.destroyed) next();
  } catch (error) {
    next(error);
  }
}

dataRouter.get(
  "/export",
  requireRecentAuthentication,
  requireSameOriginCookieRequest,
  dataExportRateLimit,
  dataExportConcurrencyLimit,
  async (req, res, next) => {
    const exportDeadline = setTimeout(() => {
      res.destroy(new Error("Data export response deadline exceeded"));
    }, env.DATA_EXPORT_TIMEOUT_MS);
    exportDeadline.unref?.();
    let unregisterExport: (() => void) | undefined;
    let stopIdleTimeout: (() => void) | undefined;
    const socket = res.socket;
    const finishDelivery = () => {
      clearTimeout(exportDeadline);
      unregisterExport?.();
      stopIdleTimeout?.();
      res.off("finish", finishDelivery);
      res.off("close", finishDelivery);
    };
    res.once("finish", finishDelivery);
    res.once("close", finishDelivery);
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      unregisterExport = registerActiveBackupExport(user.id, authScope.sessionId, () => res.destroy());
      const plan = await prepareUserDataBackup(user.id);
      if (res.destroyed) {
        await rm(plan.operationRoot, { recursive: true, force: true });
        releaseDataTransferTempName(plan.operationRoot);
        return;
      }
      const date = new Date().toISOString().slice(0, 10);
      const safeUsername = plan.account.username.replace(/[^a-zA-Z0-9._-]/g, "_");
      const filename = `BrainVault-${safeUsername}-${date}.zip`;

      let nextCheck = 0;
      let remainingBytes = 0;
      await writeUserDataBackup(plan, res, async (bytes) => {
        if (res.destroyed) throw new Error("Export connection closed");
        if (remainingBytes < bytes || performance.now() >= nextCheck) {
          await transaction((client) => assertCurrentAuthSessionBoundary(user.id, authScope, client));
          if (res.destroyed) throw new Error("Export connection closed");
          if (!res.headersSent && nextCheck === 0) {
            if (socket) stopIdleTimeout = abortOnIdleStream(() => socket.bytesWritten, () => res.destroy(), 8 * 1024);
            res.status(200);
            res.setHeader("Content-Type", "application/zip");
            res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
            res.setHeader("Content-Length", plan.archiveSize.toString());
            res.setHeader("Cache-Control", "private, no-store, no-transform");
            res.setHeader("X-Content-Type-Options", "nosniff");
            // Oldest version history entries left out so the backup fits its limits
            // (current content is always complete); the browser tells the person.
            if (plan.historyEntriesOmitted > 0) {
              res.setHeader("X-Backup-History-Entries-Omitted", String(plan.historyEntriesOmitted));
            }
            res.strictContentLength = true;
          }
          nextCheck = performance.now() + 1000;
          remainingBytes = 1024 * 1024;
        }
        remainingBytes -= bytes;
      });
      res.end();
    } catch (error) {
      if (res.headersSent) {
        res.destroy(error instanceof Error ? error : undefined);
        return;
      }
      next(error);
    } finally {
      finishDataExportProcessing(res);
    }
  }
);

dataRouter.post(
  "/notion-import",
  requireSameOriginCookieRequest,
  requireRecentAuthentication,
  dataImportRateLimit,
  dataImportConcurrencyLimit,
  acceptNotionUpload,
  async (req, res, next) => {
    const file = req.file;
    let stagingDirectory: string | undefined;
    let release: (() => void) | undefined;
    try {
      release = beginDataImportProcessing(res);
      const user = requireUser(req.user);
      const scope = requireRequestAuthScope(req);
      const operationId = requireNotionOperationId(req.header("X-Notion-Import-Id"));
      if (!file || path.extname(file.originalname).toLowerCase() !== ".zip") {
        throw new ApiError(400, "INVALID_NOTION_ZIP", "Select a ZIP file exported from Notion.");
      }
      stagingDirectory = await mkdtemp(path.join(dataTransferTempDir, "notion-stage-"));
      activeDataTransferTempNames.add(path.basename(stagingDirectory));
      const result = await importNotionZip(user, scope, operationId, file.path, stagingDirectory);
      res.status(201).json(result);
    } catch (error) {
      next(error);
    } finally {
      if (file) {
        await rm(file.path, { force: true }).catch(() => undefined);
        releaseDataTransferTempName(file.path);
      }
      if (stagingDirectory && path.dirname(stagingDirectory) === dataTransferTempDir) {
        await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
        releaseDataTransferTempName(stagingDirectory);
      }
      release?.();
    }
  }
);

dataRouter.post(
  "/import",
  requireRecentAuthentication,
  dataImportRateLimit,
  enforceBackupUploadRequestSize,
  dataImportConcurrencyLimit,
  admitBackupRestore,
  backupUpload.single("backup"),
  async (req, res, next) => {
    const uploadPath = req.file?.path ?? null;
    let releaseDataImport: (() => void) | null = null;
    try {
      releaseDataImport = beginDataImportProcessing(res);
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      if (!uploadPath) throw new ApiError(400, "DATA_BACKUP_REQUIRED", "Select a BrainVault backup ZIP file");
      const extension = path.extname(req.file?.originalname ?? "").toLowerCase();
      if (extension && extension !== ".zip") {
        throw new ApiError(400, "INVALID_DATA_BACKUP", "Select a .zip backup exported by BrainVault");
      }

      const admission = restoreAdmissions.get(req);
      if (!admission) throw new Error("Restore admission is unavailable");
      let safetyCopy: Awaited<ReturnType<typeof createPreRestoreSafetySnapshot>> | null = null;
      const safetySnapshot = !wantsRestoreWithoutSafetySnapshot(req.header(restoreSafetySnapshotSkipHeader));
      const result = await importUserDataBackup(user.id, uploadPath, authScope, undefined, {
        admission,
        cancelled: () => res.destroyed,
        beforeReplace: safetySnapshot
          ? async () => { safetyCopy = await createPreRestoreSafetySnapshot(user.id, authScope); }
          : undefined
      });
      const safetySnapshotId = (safetyCopy as { id: string } | null)?.id ?? null;
      if (safetySnapshotId) {
        await pruneAutomaticSnapshots(user.id, authScopeAfterRestore(authScope, result.user), [safetySnapshotId]);
      }
      res.json({
        user: toPublicUser(result.user),
        counts: result.counts,
        sharing: result.sharing,
        collectionSharing: result.collectionSharing,
        safetySnapshotId
      });
    } catch (error) {
      next(error);
    } finally {
      if (uploadPath) {
        await rm(uploadPath, { force: true }).catch(() => undefined);
        releaseDataTransferTempName(uploadPath);
      }
      releaseDataImport?.();
    }
  }
);
