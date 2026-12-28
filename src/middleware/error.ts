import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { MulterError } from "multer";
import { ApiError } from "../lib/http.js";
import { boundedValidationDetails } from "../lib/validation-errors.js";

function getDbError(error: unknown) {
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as { code?: unknown; errno?: unknown; sqlState?: unknown };
  return {
    code: candidate.code ? String(candidate.code) : null,
    errno: candidate.errno ? Number(candidate.errno) : null,
    sqlState: candidate.sqlState ? String(candidate.sqlState) : null
  };
}

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction) {
  next(new ApiError(404, "ROUTE_NOT_FOUND", "Route not found"));
}

export function errorHandler(error: unknown, req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (res.closed || res.destroyed) {
    return;
  }

  if (error instanceof URIError) {
    res.status(400).json({
      error: {
        code: "INVALID_REQUEST_URI",
        message: "Request URL contains malformed percent-encoding"
      }
    });
    return;
  }

  if (typeof error === "object" && error !== null) {
    const httpStatus = Number(
      (error as { status?: unknown; statusCode?: unknown }).status ??
        (error as { statusCode?: unknown }).statusCode ??
        0
    );
    const errorType = "type" in error ? String((error as { type?: unknown }).type) : "";
    const errorCode = "code" in error ? String((error as { code?: unknown }).code) : "";
    if (errorType === "entity.too.large" || errorType === "parameters.too.many" || (httpStatus === 413 && !errorCode)) {
      res.status(413).json({
        error: {
          code: "REQUEST_BODY_TOO_LARGE",
          message: "Request body exceeds the permitted size"
        }
      });
      return;
    }
    if (errorType === "encoding.unsupported" || errorType === "charset.unsupported") {
      res.status(415).json({
        error: {
          code: "UNSUPPORTED_MEDIA_ENCODING",
          message: "Unsupported content encoding or character set"
        }
      });
      return;
    }
    if (
      errorType === "request.aborted"
      || errorType === "request.size.invalid"
      || errorType === "entity.parse.failed"
      || errorCode === "Z_DATA_ERROR"
      || errorCode === "Z_BUF_ERROR"
    ) {
      res.status(400).json({
        error: {
          code: errorType === "entity.parse.failed" ? "INVALID_JSON" : "BAD_REQUEST_BODY",
          message: errorType === "entity.parse.failed"
            ? "Request body contains invalid JSON"
            : "Malformed or incomplete request body"
        }
      });
      return;
    }
    if (httpStatus === 416) {
      res.status(416).json({
        error: {
          code: "RANGE_NOT_SATISFIABLE",
          message: "Requested byte range is not satisfiable"
        }
      });
      return;
    }
    if (httpStatus === 404 && errorCode === "ENOENT") {
      res.status(404).json({
        error: {
          code: "ROUTE_NOT_FOUND",
          message: "Route not found"
        }
      });
      return;
    }
  }

  if (error instanceof MulterError) {
    const tooLarge = error.code === "LIMIT_FILE_SIZE";
    const dataTransfer = (req.originalUrl ?? "").startsWith("/api/data/import");
    res.status(tooLarge ? 413 : 400).json({
      error: {
        code: dataTransfer
          ? (tooLarge ? "DATA_BACKUP_TOO_LARGE" : "DATA_BACKUP_UPLOAD_FAILED")
          : (tooLarge ? "ATTACHMENT_TOO_LARGE" : "ATTACHMENT_UPLOAD_FAILED"),
        message: dataTransfer
          ? (tooLarge ? "Backup exceeds the configured data-transfer limit" : "Backup upload failed")
          : (tooLarge ? "Attachment exceeds the configured size limit" : "Attachment upload failed"),
        details: { multerCode: error.code }
      }
    });
    return;
  }
  if (error instanceof SyntaxError && "body" in error) {
    res.status(400).json({
      error: {
        code: "INVALID_JSON",
        message: "Request body contains invalid JSON"
      }
    });
    return;
  }

  if (error instanceof ZodError) {
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: boundedValidationDetails(error)
      }
    });
    return;
  }

  // Use the same response as a duplicate key. Ownership of a conflicting
  // resource (including a retired one) is internal to the transaction.
  if (error instanceof ApiError && ["BACKUP_ID_CONFLICT", "BLOCK_ID_CONFLICT"].includes(error.code)) {
    res.status(409).json({ error: { code: "DATABASE_CONSTRAINT_FAILED", message: "Database constraint failed" } });
    return;
  }

  if (error instanceof ApiError) {
    res.status(error.statusCode).json({
      error: {
        code: error.code,
        message: error.message,
        details: error.details
      }
    });
    return;
  }

  if (
    typeof error === "object" &&
    error !== null &&
    "commitOutcomeUnknown" in error &&
    error.commitOutcomeUnknown === true
  ) {
    res.status(503).json({
      error: {
        code: "TRANSACTION_COMMIT_OUTCOME_UNKNOWN",
        message: "The database commit may have succeeded; retry the same mutation id to confirm the result"
      }
    });
    return;
  }

  const dbError = getDbError(error);
  if (dbError?.sqlState === "23000" || dbError?.code === "ER_DUP_ENTRY") {
    res.status(409).json({
      error: {
        code: "DATABASE_CONSTRAINT_FAILED",
        message: "Database constraint failed"
      }
    });
    return;
  }

  const descriptor = typeof error === "object" && error !== null
    ? {
      name: "name" in error ? String(error.name) : error.constructor?.name ?? "Error",
      code: "code" in error ? String(error.code) : dbError?.code,
      errno: dbError?.errno,
      sqlState: dbError?.sqlState
    }
    : { name: typeof error, code: null, errno: null, sqlState: null };
  console.error("Unexpected request failure", {
    method: req.method,
    path: req.path,
    ...descriptor
  });
  res.status(500).json({
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "Unexpected server error"
    }
  });
}
