import express from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";
import { cancelActiveBackupExports } from "../src/lib/active-backup-exports.js";
import { ApiError } from "../src/lib/http.js";
import { errorHandler } from "../src/middleware/error.js";
import { snapshotRouter } from "../src/routes/snapshot.routes.js";

const state = vi.hoisted(() => ({
  userId: "user_owner",
  auth: { authVersion: 7, workspaceGeneration: 3, sessionId: "session_one" },
  client: {},
  fence: vi.fn(),
  diff: vi.fn(),
  restore: vi.fn()
}));
vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: (req, _res, next) => { req.user = { id: state.userId }; next(); },
  requireRecentAuthentication: (_req, _res, next) => next(),
  requireSameOriginCookieRequest: (_req, _res, next) => next(),
  requireRequestAuthScope: () => state.auth
}));
vi.mock("../src/lib/db.js", () => ({ transaction: (run) => run(state.client) }));
vi.mock("../src/lib/auth-sessions.js", () => ({ assertCurrentAuthSessionBoundary: state.fence }));
vi.mock("../src/lib/data-transfer.js", () => ({ getWorkspaceBackupCapacity: vi.fn() }));
vi.mock("../src/lib/workspace-snapshots.js", () => ({
  diffWorkspaceSnapshot: state.diff,
  restoreWorkspaceSnapshot: state.restore,
  wantsRestoreWithoutSafetySnapshot: () => false,
  restoreSafetySnapshotSkipHeader: "X-Skip-Safety-Snapshot"
}));

const app = express().use("/api/snapshots", snapshotRouter).use(errorHandler);
const diff = () => request(app).get("/api/snapshots/snapshot_one/diff");
const result = { identical: false, pages: [{ snapshotTitle: "confidential" }] };

beforeEach(() => {
  vi.resetAllMocks();
  state.diff.mockResolvedValue(result);
});

it("rechecks session and generation after preparing a diff and before returning its contents", async () => {
  state.fence.mockRejectedValueOnce(new ApiError(401, "SESSION_REVOKED", "Revoked"));
  const response = await diff().expect(401);
  expect(state.diff).toHaveBeenCalledBefore(state.fence);
  expect(state.fence).toHaveBeenCalledWith(state.userId, state.auth, state.client);
  expect(response.body.error.code).toBe("SESSION_REVOKED");
  expect(response.text).not.toContain("confidential");
});

it("cancels an in-flight diff only for the revoked device and releases the export slot", async () => {
  state.diff.mockImplementationOnce(async () => {
    cancelActiveBackupExports(state.userId, state.auth.sessionId);
    return result;
  });
  await expect(diff()).rejects.toMatchObject({ code: "ECONNRESET" });
  expect(state.fence).not.toHaveBeenCalled();
  state.diff.mockImplementationOnce(async () => {
    cancelActiveBackupExports(state.userId, "session_two");
    return result;
  });
  await diff().expect(200, { diff: result });
});

it("does not leave the export slot occupied when a snapshot id is invalid", async () => {
  await request(app).get("/api/snapshots/invalid%20id/diff").expect(400);
  await diff().expect(200, { diff: result });
});

it("reports collection grant mode and count independently of direct sharing on restore", async () => {
  const sharing = { mode: "backup", count: 1 };
  const collectionSharing = { mode: "legacy-preserved", count: 2 };
  state.restore.mockResolvedValue({ user: { id: state.userId }, sharing, collectionSharing });
  const response = await request(app).post("/api/snapshots/snapshot_one/restore")
    .set("X-Restore-Operation-Id", "restore_one").expect(200);
  expect(response.body).toMatchObject({ sharing, collectionSharing });
});
