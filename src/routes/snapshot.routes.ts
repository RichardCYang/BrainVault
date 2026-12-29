import { Router } from "express";
import { abortOnIdleStream } from "../lib/stream-idle-timeout.js";
import { z } from "zod";
import {
  createWorkspaceSnapshot,
  deleteWorkspaceSnapshot,
  diffWorkspaceSnapshot,
  listWorkspaceSnapshots,
  restoreSafetySnapshotSkipHeader,
  restoreWorkspaceSnapshot,
  wantsRestoreWithoutSafetySnapshot
} from "../lib/workspace-snapshots.js";
import { getWorkspaceBackupCapacity } from "../lib/data-transfer.js";
import { registerActiveBackupExport } from "../lib/active-backup-exports.js";
import { assertCurrentAuthSessionBoundary } from "../lib/auth-sessions.js";
import { transaction } from "../lib/db.js";
import { toPublicUser } from "../lib/mappers.js";
import { requireRestoreOperationId } from "../lib/data-restore-operation.js";
import { requireRecentAuthentication, requireAuth, requireRequestAuthScope } from "../middleware/auth.js";
import { requireSameOriginCookieRequest } from "../middleware/auth.js";
import {
  beginDataImportProcessing,
  finishDataExportProcessing,
  dataExportConcurrencyLimit,
  dataExportRateLimit,
  dataImportConcurrencyLimit,
  dataImportRateLimit
} from "../middleware/data-rate-limit.js";
import { validate } from "../middleware/validate.js";
import { requireUser, routeIdSchema } from "../utils/schemas.js";

type SnapshotRouteParams = { snapshotId: string };
const snapshotParamsSchema = z.object({ snapshotId: routeIdSchema });

export const snapshotRouter = Router();
snapshotRouter.use(requireAuth);

snapshotRouter.get("/", async (req, res) => {
  const user = requireUser(req.user);
  const [snapshots, capacity] = await Promise.all([
    listWorkspaceSnapshots(user.id),
    getWorkspaceBackupCapacity(user.id)
  ]);
  res.json({ snapshots, capacity });
});

snapshotRouter.post("/", requireRecentAuthentication, dataExportRateLimit, async (req, res) => {
  const user = requireUser(req.user);
  const authScope = requireRequestAuthScope(req);
  const snapshot = await createWorkspaceSnapshot(user.id, authScope);
  res.status(201).json({ snapshot });
});

snapshotRouter.get<SnapshotRouteParams>("/:snapshotId/diff",
  requireRecentAuthentication,
  requireSameOriginCookieRequest,
  dataExportRateLimit,
  validate({ params: snapshotParamsSchema }),
  dataExportConcurrencyLimit,
  async (req, res) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const unregister = registerActiveBackupExport(user.id, authScope.sessionId, () => res.destroy());
      // Keep cancellation active until the response has actually drained.
      res.once("finish", unregister);
      res.once("close", unregister);
      const diff = await diffWorkspaceSnapshot(user.id, req.params.snapshotId);
      if (res.destroyed) return;
      await transaction((client) => assertCurrentAuthSessionBoundary(user.id, authScope, client));
      if (!res.destroyed) {
        const socket = res.socket;
        if (socket) {
          const stop = abortOnIdleStream(() => socket.bytesWritten, () => res.destroy(), 8 * 1024);
          res.once("finish", stop);
          res.once("close", stop);
        }
        res.json({ diff });
      }
    } finally {
      finishDataExportProcessing(res);
    }
  }
);

snapshotRouter.post<SnapshotRouteParams>(
  "/:snapshotId/restore",
  requireRecentAuthentication,
  dataImportRateLimit,
  dataImportConcurrencyLimit,
  validate({ params: snapshotParamsSchema }),
  async (req, res) => {
    let releaseDataImport: (() => void) | null = null;
    try {
      if (req.aborted || req.socket?.destroyed === true || res.closed || res.destroyed) return;
      releaseDataImport = beginDataImportProcessing(res);
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const operationId = requireRestoreOperationId(req.header("X-Restore-Operation-Id"));
      const result = await restoreWorkspaceSnapshot(user.id, req.params.snapshotId, authScope, operationId, {
        safetySnapshot: !wantsRestoreWithoutSafetySnapshot(req.header(restoreSafetySnapshotSkipHeader))
      });
      res.json({
        user: toPublicUser(result.user),
        counts: result.counts,
        sharing: result.sharing,
        collectionSharing: result.collectionSharing,
        safetySnapshotId: "safetySnapshotId" in result ? result.safetySnapshotId : null
      });
    } finally {
      releaseDataImport?.();
    }
  }
);

snapshotRouter.delete<SnapshotRouteParams>("/:snapshotId", requireRecentAuthentication, validate({ params: snapshotParamsSchema }), async (req, res) => {
  const user = requireUser(req.user);
  const authScope = requireRequestAuthScope(req);
  await deleteWorkspaceSnapshot(user.id, req.params.snapshotId, authScope);
  res.status(204).end();
});
