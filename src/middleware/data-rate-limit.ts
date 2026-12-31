import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { checkpointedRateLimitStore } from "../lib/rate-limit-checkpoints.js";
import { env } from "../config/env.js";
import { DataImportAdmissionGate, DataImportAdmissionLease } from "../lib/data-import-admission.js";
import { ApiError } from "../lib/http.js";
import { limitUploadIdleTime } from "../lib/stream-idle-timeout.js";

function dataKey(scope: "export" | "import", req: Request) {
  const userId = typeof req.user?.id === "string" ? req.user.id : "";
  if (userId) {
    const digest = createHash("sha256").update(userId, "utf8").digest("hex");
    return `data-${scope}-user:${digest}`;
  }
  return `data-${scope}-ip:${ipKeyGenerator(req.ip || req.socket.remoteAddress || "unknown")}`;
}

export const dataExportRateLimit = rateLimit({
  store: checkpointedRateLimitStore("dataExport"),
  windowMs: env.DATA_EXPORT_WINDOW_MS,
  limit: env.DATA_EXPORT_MAX,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => dataKey("export", req),
  handler: (_req: Request, res: Response) => {
    res.status(429).json({
      error: {
        code: "DATA_EXPORT_RATE_LIMITED",
        message: "Too many data export requests. Try again later."
      }
    });
  }
});


const activeDataExportPrincipals = new Set<string>();
let activeDataExportCount = 0;
const exportCompletions = new WeakMap<Response, () => void>();

export function finishDataExportProcessing(res: Response) {
  exportCompletions.get(res)?.();
  exportCompletions.delete(res);
}

export function dataExportConcurrencyLimit(req: Request, res: Response, next: NextFunction) {
  if (req.aborted || req.socket?.destroyed === true || res.closed || res.destroyed || res.writableEnded) {
    return;
  }
  const principal = dataKey("export", req);
  if (activeDataExportPrincipals.has(principal)) {
    res.status(429).json({
      error: {
        code: "DATA_EXPORT_IN_PROGRESS",
        message: "Another data export or snapshot is already active for this account."
      }
    });
    return;
  }
  // Snapshot creation already owns separate standard and safety slots.
  if (activeDataExportCount >= env.DATA_EXPORT_MAX_CONCURRENT) {
    res.setHeader("Retry-After", "5");
    res.status(503).json({
      error: {
        code: "DATA_EXPORT_BUSY",
        message: "The server is already processing the maximum number of data exports. Try again later."
      }
    });
    return;
  }

  activeDataExportPrincipals.add(principal);
  activeDataExportCount += 1;
  let processingComplete = false;
  let responseComplete: boolean = Boolean(res.closed || res.destroyed);
  const release = () => {
    if (res.closed || res.destroyed) responseComplete = true;
    if (processingComplete && responseComplete && activeDataExportPrincipals.delete(principal)) {
      activeDataExportCount--;
    }
  };
  const onResponseEnd = () => {
    res.off("finish", onResponseEnd);
    res.off("close", onResponseEnd);
    responseComplete = true;
    release();
  };
  exportCompletions.set(res, () => {
    processingComplete = true;
    release();
  });
  res.once("finish", onResponseEnd);
  res.once("close", onResponseEnd);
  next();
}

export const dataImportRateLimit = rateLimit({
  store: checkpointedRateLimitStore("dataImport"),
  windowMs: env.DATA_IMPORT_WINDOW_MS,
  limit: env.DATA_IMPORT_MAX,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => dataKey("import", req),
  handler: (_req: Request, res: Response) => {
    res.status(429).json({
      error: {
        code: "DATA_IMPORT_RATE_LIMITED",
        message: "Too many data import requests. Try again later."
      }
    });
  }
});

const dataImportAdmissionGate = new DataImportAdmissionGate(env.DATA_IMPORT_MAX_CONCURRENT);
type DataImportLeaseRecord = { principal: string; lease: DataImportAdmissionLease };
const dataImportAdmissionLeases = new WeakMap<Response, DataImportLeaseRecord>();

export function beginDataImportProcessing(res: Response) {
  const record = dataImportAdmissionLeases.get(res);
  if (!record) {
    if (res.closed || res.destroyed) {
      throw new ApiError(400, "REQUEST_ABORTED", "Data import connection closed before processing started");
    }
    throw new Error("Data import admission lease is unavailable");
  }

  const processingAdmission = dataImportAdmissionGate.tryBeginProcessing(record.principal);
  if (!processingAdmission.accepted) {
    if (record.lease.releaseBeforeProcessing()) dataImportAdmissionLeases.delete(res);
    if (processingAdmission.reason === "server-capacity") {
      res.setHeader("Retry-After", "5");
      throw new ApiError(503, "DATA_IMPORT_BUSY", "The server is already processing the maximum number of data imports. Try again later.");
    }
    if (res.closed || res.destroyed) {
      throw new ApiError(400, "REQUEST_ABORTED", "Data import connection closed before processing started");
    }
    throw new Error("Data import admission principal is unavailable");
  }

  if (!record.lease.beginProcessing()) {
    dataImportAdmissionGate.release(record.principal);
    dataImportAdmissionLeases.delete(res);
    if (res.closed || res.destroyed) {
      throw new ApiError(400, "REQUEST_ABORTED", "Data import connection closed before processing started");
    }
    throw new Error("Data import admission lease is unavailable");
  }

  return () => {
    if (record.lease.release()) dataImportAdmissionLeases.delete(res);
  };
}

export function dataImportConcurrencyLimit(req: Request, res: Response, next: NextFunction) {
  if (req.aborted || req.socket?.destroyed === true || res.closed || res.destroyed || res.writableEnded) {
    return;
  }
  const principal = dataKey("import", req);
  const needsUpload = req.route?.path === "/import" || req.route?.path === "/notion-import";
  const admission = dataImportAdmissionGate.tryAcquire(principal, needsUpload);
  if (!admission.accepted) {
    if (admission.reason === "server-capacity") {
      res.setHeader("Retry-After", "5");
      next(new ApiError(503, "DATA_IMPORT_BUSY", "The server has reached its concurrent backup upload limit"));
      return;
    }
    res.status(429).json({
      error: {
        code: "DATA_IMPORT_IN_PROGRESS",
        message: "Another data import is already active for this account."
      }
    });
    return;
  }

  const lease = new DataImportAdmissionLease(() => dataImportAdmissionGate.release(principal));
  dataImportAdmissionLeases.set(res, { principal, lease });
  const releaseBeforeProcessing = () => {
    if (lease.releaseBeforeProcessing()) dataImportAdmissionLeases.delete(res);
  };
  res.once("finish", releaseBeforeProcessing);
  res.once("close", releaseBeforeProcessing);
  req.once("aborted", releaseBeforeProcessing);
  if (needsUpload) limitUploadIdleTime(req, res);
  next();
}
