import { routeIdSchema } from "../utils/schemas.js";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Server as HttpsServer } from "node:https";
import type { Socket } from "node:net";
import { createHash } from "node:crypto";
import { assertSharedBlockCount, assertStoredPageResourceBudget } from "./page-resource-limits.js";
import { cancelActiveBackupExports } from "./active-backup-exports.js";
import { z } from "zod";
import { createId } from "./id.js";
import { CollaborationMemoryBudget, type CollaborationMemoryReservation } from "./collaboration-memory-budget.js";
import { corsOrigins, env } from "../config/env.js";
import { createExactHttpOriginSet, parseExactHttpOrigin } from "./request-origin.js";
import { db, transaction, type DbClient } from "./db.js";
import {
  assertPageCanEdit,
  canEditPageAccess,
  getPageAccess,
  type PageAccess
} from "./page-access.js";
import { createCollaborationSessionBinding, verifyCollaborationToken } from "./collaboration-token.js";
import {
  assertCollaborationDocumentEpoch,
  getCollaborationState
} from "./collaboration-lineage.js";
import { ApiError } from "./http.js";
import { verifyAuthToken } from "./auth.js";
import { isAuthSessionActive, resolveAuthSessionId } from "./auth-sessions.js";
import { authSessionCookieName } from "./session-cookie.js";
import { readUniqueCookieValue } from "./session-cookie-policy.js";
import { enforceCountryLoginPolicy } from "./country-login-policy.js";
import {
  acceptWebSocketUpgrade,
  parseWebSocketProtocols,
  rejectWebSocketUpgrade,
  type WebSocketConnection,
  type WebSocketMessage
} from "./websocket.js";
import type { BlockRow, UserRow } from "../types/domain.js";
import { InvalidYjsUpdateError } from "./yjs-validation.js";
import {
  assessCollaborationWriteCheckpoint,
  maxCollaborationDocumentBytes,
  maxCollaborationUpdateBytes,
  type CollaborationWriteRejectionReason
} from "./collaboration-protocol.js";
import { reserveCollaborationBlocks } from "./collaboration-block-reservations.js";
import { loadPendingCollaborationActorIds } from "./collaboration-actors.js";
import { reserveCollaborationStorage } from "./workspace-storage.js";
import { assertNewAccordionImages } from "./custom-icons.js";
import { CollaborationDocumentError } from "./collaboration-document.js";
import { getClientIpAddressFromTrustedProxyRequest, isHttpsRequestFromTrustedProxy } from "./reverse-proxy.js";
import {
  assessInitialCollaborationBootstrap,
  type CollaborationBootstrapMismatchSummary
} from "./collaboration-bootstrap.js";
import {
  collaborationResourceLimits,
  assessCollaborationConnectionAdmission,
  assessCollaborationUpgradeAdmission,
  assessCollaborationWriteAdmission
} from "./collaboration-resource-limits.js";
import { getCollaborationAvatarData } from "./collaboration-presence.js";
import {
  CollaborationValidationCapacityError,
  CollaborationValidationPool,
  CollaborationValidationResourceLimitError,
  CollaborationValidationTimeoutError,
  type CollaborationValidationResult
} from "./collaboration-update-worker-pool.js";
import {
  assessCollaborationHistoryReplay,
  assessCollaborationUpdatePersistence,
  maxCollaborationRetainedHistoryBytes,
  maxCollaborationHistoryReplayBytes,
  maxCollaborationHistoryReplayEntries,
  shouldCompactCollaborationHistory
} from "./collaboration-update-policy.js";
import {
  releaseCollaborationWriteLease,
  reserveCollaborationWriteLease
} from "./collaboration-write-lease.js";

type CollaborationNetworkServer = HttpServer | HttpsServer;

export const collaborationWebSocketProtocol = "brainvault-yjs-v2";
export const collaborationTicketProtocolPrefix = "brainvault-ticket.";

const maxTextMessageBytes = 16 * 1024;
const maxFramesPerMinute = 600;
const maxBytesPerMinute = 64 * 1024 * 1024;
const heartbeatIntervalMs = 25_000;
const heartbeatTimeoutMs = 75_000;
const accessRecheckIntervalMs = 30_000;
const accessRevalidationCacheMs = 2_000;
const bootstrapLeaderTimeoutMs = 15_000;
const idleRoomTtlMs = 30_000;

type YjsUpdateRow = {
  id: number;
  update_data: Buffer;
  update_hash: string;
  is_snapshot: 0 | 1;
};

type YjsHistoryEntry = Pick<YjsUpdateRow, "id" | "is_snapshot">;

type CollaborationHistoryStatsRow = {
  history_entries: number | string | bigint | null;
  history_bytes: number | string | bigint | null;
  max_update_id?: number | string | bigint | null;
};

type CollaborationProfile = Pick<UserRow, "id" | "username" | "name" | "avatar_data">;

const awarenessSelectionSchema = z.object({
  anchor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  head: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
}).strict();

const awarenessStateSchema = z.object({
  blockId: routeIdSchema.nullable(),
  field: z.string().max(32).nullable(),
  control: z.string().max(32).nullable(),
  selection: awarenessSelectionSchema.nullable()
}).strict();

const awarenessMessageSchema = z.object({
  type: z.literal("awareness"),
  state: awarenessStateSchema
}).strict();

type AwarenessState = z.infer<typeof awarenessStateSchema>;

type ClientContext = {
  id: string;
  socket: WebSocketConnection;
  user: CollaborationProfile;
  authVersion: number;
  workspaceGeneration: number;
  shareGeneration: string | null;
  canEdit: boolean;
  authSessionId: string;
  ipAddress: string;
  documentEpoch: string;
  synced: boolean;
  awareness: AwarenessState;
  awarenessWindowStartedAt: number;
  awarenessCount: number;
  rateWindowStartedAt: number;
  frameCount: number;
  byteCount: number;
  accessValidatedAt: number;
  accessValidationPromise: Promise<boolean> | null;
};

async function assertCurrentCollaborationAuthentication(
  client: ClientContext,
  dbClient: DbClient = db,
  { lock = false }: { lock?: boolean } = {}
) {
  const user = await dbClient.queryOne<{
    auth_version?: number;
    attachment_generation?: number | bigint | string;
    registration_approved?: number | boolean | string;
  }>(
    `SELECT auth_version, attachment_generation, registration_approved FROM users WHERE id = ?${lock ? " FOR UPDATE" : ""}`,
    [client.user.id]
  );
  if (!user || Number(user.auth_version ?? 1) !== client.authVersion) {
    throw new ApiError(401, "SESSION_REVOKED", "Authentication session was revoked");
  }
  if (Number(user.registration_approved ?? 1) !== 1) {
    throw new ApiError(403, "ACCOUNT_NOT_APPROVED", "This account is not approved for access");
  }
  const currentWorkspaceGeneration = Number(user.attachment_generation ?? 1);
  if (!Number.isSafeInteger(currentWorkspaceGeneration) || currentWorkspaceGeneration < 1) {
    throw new Error(`Invalid workspace generation for collaboration user: ${client.user.id}`);
  }
  if (currentWorkspaceGeneration !== client.workspaceGeneration) {
    throw new ApiError(
      409,
      "WORKSPACE_RESTORED",
      "The workspace was restored after this collaboration session started. Reconnect before editing again."
    );
  }
  if (!await isAuthSessionActive(
    client.user.id,
    client.authSessionId,
    client.authVersion,
    dbClient,
    { lock }
  )) {
    throw new ApiError(401, "SESSION_REVOKED", "Authentication session was revoked");
  }
}

function assertCurrentCollaborationGrant(
  access: Pick<PageAccess, "role" | "shareGeneration">,
  expectedShareGeneration: string | null
) {
  if (access.role === "OWNER") {
    if (expectedShareGeneration === null) return;
  } else if (
    expectedShareGeneration !== null
    && access.shareGeneration === expectedShareGeneration
  ) {
    return;
  }
  throw new ApiError(
    403,
    "COLLABORATION_GRANT_REPLACED",
    "This collaboration grant is no longer current. Request a new collaboration session."
  );
}

type Room = {
  pageId: string;
  documentEpoch: string;
  memoryReservation: CollaborationMemoryReservation;
  memoryReleaseScheduled: boolean;
  clients: Map<string, ClientContext>;
  history: YjsHistoryEntry[];
  historyBytes: number;
  stateUpdate: Buffer;
  maxUpdateId: number;
  maxUpdateHash: string | null;
  loaded: boolean;
  loadFailed: boolean;
  invalidated: boolean;
  loadPromise: Promise<void>;
  bootstrapLeaderId: string | null;
  bootstrapLeaderTimer: NodeJS.Timeout | null;
  waitingForBootstrap: Set<string>;
  idleRemovalTimer: NodeJS.Timeout | null;
  requiresDurableRecheck: boolean;
  writeQueue: Promise<void>;
  pendingWrites: number;
  pendingWriteBytes: number;
  bootstrapWritePending: boolean;
};

const activeHubs = new Set<PageCollaborationHub>();
// Reserve worst-case canonical state and metadata for every resident room,
// plus the full bounded replay payload while loading. This avoids races when
// a validated update grows a document after another room has been admitted.
const residentRoomReservationBytes = maxCollaborationDocumentBytes
  + maxCollaborationHistoryReplayEntries * 128 + 64 * 1024;
const loadingRoomReservationBytes = residentRoomReservationBytes + maxCollaborationHistoryReplayBytes;
const sharedRoomMemoryBudget = new CollaborationMemoryBudget(env.COLLABORATION_ROOM_MEMORY_MAX_BYTES);

const explicitOrigins = createExactHttpOriginSet(corsOrigins);

// Never derive the expected browser host from X-Forwarded-Host or other client-controlled forwarding headers.
function isAllowedOrigin(request: IncomingMessage) {
  const originHeader = request.headers.origin;
  if (typeof originHeader !== "string" || !originHeader) return false;
  const parsedOrigin = parseExactHttpOrigin(originHeader);
  return parsedOrigin !== null && explicitOrigins.has(parsedOrigin);
}

function parsePageId(request: IncomingMessage) {
  try {
    const url = new URL(request.url ?? "/", "http://brainvault.invalid");
    const match = /^\/api\/collaboration\/([^/]+)$/.exec(url.pathname);
    if (!match) return null;
    const pageId = decodeURIComponent(match[1]);
    return pageId && pageId.length <= 64 ? pageId : null;
  } catch {
    return null;
  }
}

function updateEnvelope(updateId: number, update: Buffer) {
  const envelope = Buffer.allocUnsafe(9 + update.length);
  envelope[0] = 1;
  envelope.writeBigUInt64BE(BigInt(updateId), 1);
  update.copy(envelope, 9);
  return envelope;
}

function toSafeUpdateId(value: unknown) {
  const id = Number(value ?? 0);
  if (!Number.isSafeInteger(id) || id < 0) {
    throw new ApiError(500, "INVALID_COLLABORATION_STATE", "Collaboration update id exceeded the supported range");
  }
  return id;
}

function toSafeHistoryMetric(value: unknown, label: string) {
  const metric = Number(value ?? 0);
  if (!Number.isSafeInteger(metric) || metric < 0) {
    throw new InvalidYjsUpdateError(`Stored collaboration ${label} is invalid`);
  }
  return metric;
}


function isAdmittedClient(room: Room, client: ClientContext) {
  // Both states are entered only after the post-registration access checks.
  // Bootstrap waiters must receive the first update before sync-complete.
  return client.synced || room.waitingForBootstrap.has(client.id);
}

function publicPresence(client: ClientContext, includeIdentity = true) {
  const presence = {
    connectionId: client.id,
    state: client.awareness,
    synced: client.synced
  };
  if (!includeIdentity) return presence;
  return {
    ...presence,
    user: {
      id: client.user.id,
      username: client.user.username,
      name: client.user.name,
      avatarData: client.user.avatar_data
    }
  };
}

export class PageCollaborationHub {
  private readonly server: CollaborationNetworkServer;
  private readonly rooms = new Map<string, Room>();
  private readonly heartbeatTimer: NodeJS.Timeout;
  private readonly accessTimer: NodeJS.Timeout;
  private closed = false;
  private accessRecheckRunning = false;
  private activeConnectionCount = 0;
  private readonly pageConnectionCounts = new Map<string, number>();
  private readonly userConnectionCounts = new Map<string, number>();
  private readonly ipConnectionCounts = new Map<string, number>();
  private readonly unauthenticatedUpgradeWindows = new Map<string, { startedAt: number; attempts: number }>();
  private pendingUpgradeCount = 0;
  private readonly pendingUpgradeUserCounts = new Map<string, number>();
  private readonly pendingUpgradeIpCounts = new Map<string, number>();
  private pendingWriteBytes = 0;
  private readonly pendingWriteUserBytes = new Map<string, number>();
  private readonly upgradedSockets = new WeakSet<Socket>();
  private readonly validationPool = new CollaborationValidationPool();
  private readonly upgradeHandler: (request: IncomingMessage, socket: Socket, head: Buffer) => void;

  constructor(server: CollaborationNetworkServer) {
    this.server = server;
    this.upgradeHandler = (request, socket, head) => {
      // Node hands ownership of an upgraded socket to the application before
      // any asynchronous authorization work begins. Contain transport errors
      // locally so an aborted handshake cannot become an uncaught process error.
      socket.on("error", () => socket.destroy());
      void this.handleUpgrade(request, socket, head).catch((error) => {
        console.error("Collaboration WebSocket upgrade failed", error);
        if (this.upgradedSockets.has(socket)) socket.destroy();
        else rejectWebSocketUpgrade(socket, error instanceof ApiError ? error.statusCode : 500, "Collaboration connection failed");
      });
    };
    server.on("upgrade", this.upgradeHandler);
    this.heartbeatTimer = setInterval(() => this.runHeartbeat(), heartbeatIntervalMs);
    this.heartbeatTimer.unref();
    this.accessTimer = setInterval(() => void this.recheckAccess(), accessRecheckIntervalMs);
    this.accessTimer.unref();
    activeHubs.add(this);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    activeHubs.delete(this);
    clearInterval(this.heartbeatTimer);
    clearInterval(this.accessTimer);
    this.server.off("upgrade", this.upgradeHandler);

    const rooms = [...this.rooms.values()];
    for (const room of rooms) {
      this.clearRoomTimers(room);
      for (const client of room.clients.values()) client.socket.close(1001, "Server is shutting down");
    }
    await Promise.allSettled(rooms.map((room) => room.writeQueue));
    await this.validationPool.close();
    for (const room of rooms) {
      room.invalidated = true;
      this.releaseRoomMemoryWhenSettled(room);
    }
    await Promise.allSettled(rooms.map((room) => room.loadPromise));
    this.rooms.clear();
  }

  disconnectUser(pageId: string, userId: string, reason = "Page access was removed") {
    const room = this.rooms.get(pageId);
    if (!room) return;
    for (const client of room.clients.values()) {
      if (client.user.id === userId) client.socket.close(4003, reason);
    }
  }

  disconnectUserGrant(
    pageId: string,
    userId: string,
    shareGeneration: string,
    reason = "Page access was removed"
  ) {
    const room = this.rooms.get(pageId);
    if (!room) return;
    for (const client of room.clients.values()) {
      if (client.user.id === userId && client.shareGeneration === shareGeneration) {
        client.socket.close(4003, reason);
      }
    }
  }

  disconnectUserEverywhere(userId: string, reason = "Authentication session was revoked") {
    for (const room of this.rooms.values()) {
      for (const client of room.clients.values()) {
        if (client.user.id === userId) client.socket.close(4003, reason);
      }
    }
  }

  disconnectAuthSessionEverywhere(userId: string, sessionId: string, reason = "Authentication session was revoked") {
    for (const room of this.rooms.values()) {
      for (const client of room.clients.values()) {
        if (client.user.id === userId && client.authSessionId === sessionId) client.socket.close(4003, reason);
      }
    }
  }

  disconnectIpEverywhere(ipAddress: string, reason = "Access from this IP is blocked") {
    for (const room of this.rooms.values()) {
      for (const client of room.clients.values()) {
        if (client.ipAddress === ipAddress) client.socket.close(4003, reason);
      }
    }
  }

  disconnectPage(pageId: string, reason = "Collaboration is no longer available") {
    const room = this.rooms.get(pageId);
    if (!room) return;
    room.invalidated = true;
    this.rooms.delete(pageId);
    this.releaseRoomMemoryWhenSettled(room);
    this.clearRoomTimers(room);
    room.bootstrapLeaderId = null;
    room.waitingForBootstrap.clear();
    for (const client of room.clients.values()) client.socket.close(4010, reason);
  }

  disconnectPageDocumentEpoch(
    pageId: string,
    documentEpoch: string,
    reason = "Collaboration is no longer available"
  ) {
    const room = this.rooms.get(pageId);
    if (!room || room.invalidated || room.documentEpoch !== documentEpoch) return;
    this.disconnectPage(pageId, reason);
  }

  private invalidateRoom(room: Room, code: number, reason: string) {
    if (room.invalidated || this.rooms.get(room.pageId) !== room) return;
    room.invalidated = true;
    this.rooms.delete(room.pageId);
    this.releaseRoomMemoryWhenSettled(room);
    this.clearRoomTimers(room);
    room.bootstrapLeaderId = null;
    room.waitingForBootstrap.clear();
    for (const client of room.clients.values()) {
      if (client.socket.isOpen) client.socket.close(code, reason);
    }
    // Already-queued writers re-check room invalidation before committing. A
    // reconnect builds a fresh room from the durable update log.
  }

  private invalidateRoomForReload(room: Room, reason: string) {
    this.invalidateRoom(room, 1011, reason);
  }

  private invalidateRoomForLineageChange(room: Room) {
    this.invalidateRoom(room, 4011, "The collaboration document was replaced");
  }

  async notifyCanonicalAttachment(pageId: string, documentEpoch: string, block: unknown) {
    const room = this.rooms.get(pageId);
    if (
      !room
      || room.invalidated
      || this.rooms.get(pageId) !== room
      || room.documentEpoch !== documentEpoch
    ) return;
    await Promise.all([...room.clients.values()].map(async (client) => {
      if (!await this.revalidateClientPageAccess(room, client)) return;
      // Access revalidation awaits the database. The page can be replaced and
      // a new room installed during that gap, so re-check both identity and lineage
      // immediately before publishing the canonical block.
      if (
        room.invalidated
        || this.rooms.get(pageId) !== room
        || room.documentEpoch !== documentEpoch
        || client.documentEpoch !== documentEpoch
        || !client.synced
      ) return;
      if (client.socket.isOpen) client.socket.sendJson({ type: "canonical-attachment", block });
    }));
  }

  private consumeUnauthenticatedUpgradeBudget(sourceIp: string) {
    const now = Date.now();
    const windowMs = 60_000;
    const limit = collaborationResourceLimits.unauthenticatedUpgradesPerIpPerMinute;
    const existing = this.unauthenticatedUpgradeWindows.get(sourceIp);
    if (existing && now - existing.startedAt < windowMs) {
      if (existing.attempts >= limit) return false;
      existing.attempts += 1;
      return true;
    }

    // Keep insertion order aligned with window start time. Replacing an expired
    // existing entry without deleting it first would leave the key at its old
    // Map position and break the oldest-first eviction invariant below.
    if (existing) this.unauthenticatedUpgradeWindows.delete(sourceIp);

    // Map insertion order now matches startedAt order, so a full table only
    // needs to inspect the oldest entry. If it is still fresh, every later entry
    // is fresh too and the new unauthenticated IP can be rejected in O(1)
    // instead of rescanning all tracked IPs on every probe. When entries have
    // expired, remove only the expired prefix until there is room.
    while (this.unauthenticatedUpgradeWindows.size >= collaborationResourceLimits.trackedUnauthenticatedUpgradeIps) {
      const oldest = this.unauthenticatedUpgradeWindows.entries().next().value;
      if (!oldest) break;
      const [ip, entry] = oldest;
      if (now - entry.startedAt < windowMs) return false;
      this.unauthenticatedUpgradeWindows.delete(ip);
    }
    this.unauthenticatedUpgradeWindows.set(sourceIp, { startedAt: now, attempts: 1 });
    return true;
  }

  private reserveUpgrade(userId: string, pageId: string, sourceIp: string) {
    const connectionAdmission = assessCollaborationConnectionAdmission({
      activeConnections: this.activeConnectionCount,
      pageConnections: this.pageConnectionCounts.get(pageId) ?? 0,
      userConnections: this.userConnectionCounts.get(userId) ?? 0,
      ipConnections: this.ipConnectionCounts.get(sourceIp) ?? 0
    });
    const upgradeAdmission = assessCollaborationUpgradeAdmission({
      pendingUpgrades: this.pendingUpgradeCount,
      pendingUserUpgrades: this.pendingUpgradeUserCounts.get(userId) ?? 0,
      pendingIpUpgrades: this.pendingUpgradeIpCounts.get(sourceIp) ?? 0
    });
    if (!connectionAdmission.accepted || !upgradeAdmission.accepted) return false;

    this.pendingUpgradeIpCounts.set(sourceIp, (this.pendingUpgradeIpCounts.get(sourceIp) ?? 0) + 1);
    this.pendingUpgradeCount += 1;
    this.pendingUpgradeUserCounts.set(
      userId,
      (this.pendingUpgradeUserCounts.get(userId) ?? 0) + 1
    );
    return true;
  }

  private releaseUpgrade(userId: string, sourceIp: string) {
    const nextIp = Math.max(0, (this.pendingUpgradeIpCounts.get(sourceIp) ?? 0) - 1);
    if (nextIp) this.pendingUpgradeIpCounts.set(sourceIp, nextIp);
    else this.pendingUpgradeIpCounts.delete(sourceIp);
    this.pendingUpgradeCount = Math.max(0, this.pendingUpgradeCount - 1);
    const next = Math.max(0, (this.pendingUpgradeUserCounts.get(userId) ?? 0) - 1);
    if (next) this.pendingUpgradeUserCounts.set(userId, next);
    else this.pendingUpgradeUserCounts.delete(userId);
  }

  private trackClient(pageId: string, userId: string, sourceIp: string) {
    this.activeConnectionCount += 1;
    this.pageConnectionCounts.set(pageId, (this.pageConnectionCounts.get(pageId) ?? 0) + 1);
    this.userConnectionCounts.set(userId, (this.userConnectionCounts.get(userId) ?? 0) + 1);
    this.ipConnectionCounts.set(sourceIp, (this.ipConnectionCounts.get(sourceIp) ?? 0) + 1);
  }

  private untrackClient(pageId: string, userId: string, sourceIp: string) {
    this.activeConnectionCount = Math.max(0, this.activeConnectionCount - 1);
    const nextPageCount = Math.max(0, (this.pageConnectionCounts.get(pageId) ?? 0) - 1);
    if (nextPageCount) this.pageConnectionCounts.set(pageId, nextPageCount);
    else this.pageConnectionCounts.delete(pageId);
    const nextUserCount = Math.max(0, (this.userConnectionCounts.get(userId) ?? 0) - 1);
    if (nextUserCount) this.userConnectionCounts.set(userId, nextUserCount);
    else this.userConnectionCounts.delete(userId);
    const nextIpCount = Math.max(0, (this.ipConnectionCounts.get(sourceIp) ?? 0) - 1);
    if (nextIpCount) this.ipConnectionCounts.set(sourceIp, nextIpCount);
    else this.ipConnectionCounts.delete(sourceIp);
  }

  private rejectConnectionLimit(socket: Socket) {
    rejectWebSocketUpgrade(socket, 429, "Collaboration connection limit exceeded");
  }

  private async handleUpgrade(request: IncomingMessage, socket: Socket, head: Buffer) {
    if (this.closed) {
      rejectWebSocketUpgrade(socket, 503, "Collaboration server is shutting down");
      return;
    }

    if (
      env.HTTPS_MODE === "proxy" &&
      !isHttpsRequestFromTrustedProxy(request, env.TRUST_PROXY_ADDRESSES)
    ) {
      rejectWebSocketUpgrade(socket, 426, "HTTPS reverse proxy is required");
      return;
    }

    const sourceIp = getClientIpAddressFromTrustedProxyRequest(
      request,
      env.HTTPS_MODE === "proxy" ? env.TRUST_PROXY_ADDRESSES : [],
      env.TRUST_PROXY_ALLOW_PRIVATE_CLIENTS
    );
    if (sourceIp === "unknown") {
      rejectWebSocketUpgrade(socket, 400, "A valid client network address is required");
      return;
    }
    const pageId = parsePageId(request);
    if (!pageId) {
      rejectWebSocketUpgrade(socket, 404, "WebSocket endpoint not found");
      return;
    }
    if (!isAllowedOrigin(request)) {
      rejectWebSocketUpgrade(socket, 403, "WebSocket origin is not allowed");
      return;
    }

    const rejectInvalidUpgradeHandshake = (reason: string) => {
      if (!this.consumeUnauthenticatedUpgradeBudget(`unauth\0${sourceIp}`)) {
        rejectWebSocketUpgrade(socket, 429, "Too many collaboration upgrade attempts");
        return;
      }
      rejectWebSocketUpgrade(socket, 401, reason);
    };

    const protocols = parseWebSocketProtocols(request.headers["sec-websocket-protocol"]);
    const ticketProtocol = protocols.find((value) => value.startsWith(collaborationTicketProtocolPrefix));
    if (!protocols.includes(collaborationWebSocketProtocol) || !ticketProtocol) {
      rejectInvalidUpgradeHandshake("A collaboration ticket is required");
      return;
    }

    const authSessionToken = readUniqueCookieValue(request.headers.cookie, authSessionCookieName);
    if (!authSessionToken) {
      rejectInvalidUpgradeHandshake("The authenticated browser session cookie is required");
      return;
    }

    const ticket = ticketProtocol.slice(collaborationTicketProtocolPrefix.length);
    let payload: ReturnType<typeof verifyCollaborationToken>;
    try {
      payload = verifyCollaborationToken(ticket);
    } catch {
      rejectInvalidUpgradeHandshake("The collaboration ticket is invalid or expired");
      return;
    }
    if (payload.pageId !== pageId) {
      rejectInvalidUpgradeHandshake("The collaboration ticket does not match this page");
      return;
    }
    let authPayload;
    try {
      authPayload = verifyAuthToken(authSessionToken);
    } catch {
      rejectInvalidUpgradeHandshake("The authenticated browser session is invalid or expired");
      return;
    }
    if (
      authPayload.sub !== payload.sub
      || authPayload.authVersion !== payload.authVersion
      || createCollaborationSessionBinding(authSessionToken) !== payload.sessionBinding
    ) {
      rejectInvalidUpgradeHandshake("The collaboration ticket is not bound to this browser session");
      return;
    }
    const authSessionId = resolveAuthSessionId(authSessionToken, authPayload);
    // Charge the coarse upgrade budget only after cryptographic browser-session
    // binding. This prevents unauthenticated junk traffic from exhausting a
    // shared NAT/IP budget before legitimate users reach authenticated limits.
    const upgradeBudgetKey = `${sourceIp}\0${payload.sub}`;
    if (!this.consumeUnauthenticatedUpgradeBudget(upgradeBudgetKey)) {
      rejectWebSocketUpgrade(socket, 429, "Too many collaboration upgrade attempts");
      return;
    }
    if (!this.reserveUpgrade(payload.sub, pageId, sourceIp)) {
      this.rejectConnectionLimit(socket);
      return;
    }

    let upgradeReserved = true;
    try {
      const access = await getPageAccess(pageId, payload.sub);
      assertCurrentCollaborationGrant(access, payload.shareGeneration);
      if (access.page.is_collection || access.page.is_archived || access.shareCount < 1) {
        rejectWebSocketUpgrade(socket, 403, "Collaboration is not enabled for this page");
        return;
      }
      const collaborationState = await getCollaborationState(pageId);
      assertCollaborationDocumentEpoch(collaborationState, payload.documentEpoch);
      const user = await db.queryOne<CollaborationProfile & {
        auth_version?: number;
        attachment_generation?: number | bigint | string;
        registration_approved?: number | boolean | string;
        country_login_mode?: UserRow["country_login_mode"];
      }>(
        "SELECT id, username, name, avatar_data, auth_version, attachment_generation, registration_approved, country_login_mode FROM users WHERE id = ?",
        [payload.sub]
      );
      if (!user) {
        rejectWebSocketUpgrade(socket, 401, "User no longer exists");
        return;
      }
      const currentAuthVersion = Number(user.auth_version ?? 1);
      if (!Number.isSafeInteger(currentAuthVersion) || currentAuthVersion < 1 || currentAuthVersion !== payload.authVersion) {
        rejectWebSocketUpgrade(socket, 401, "Authentication session was revoked");
        return;
      }
      if (Number(user.registration_approved ?? 1) !== 1) {
        rejectWebSocketUpgrade(socket, 403, "Account is not approved for access");
        return;
      }
      const currentWorkspaceGeneration = Number(user.attachment_generation ?? 1);
      if (
        !Number.isSafeInteger(currentWorkspaceGeneration)
        || currentWorkspaceGeneration < 1
        || currentWorkspaceGeneration !== payload.workspaceGeneration
      ) {
        rejectWebSocketUpgrade(socket, 409, "Workspace was restored; request a new collaboration session");
        return;
      }
      if (!await isAuthSessionActive(user.id, authSessionId, currentAuthVersion)) {
        rejectWebSocketUpgrade(socket, 401, "Authentication session was revoked");
        return;
      }
      await enforceCountryLoginPolicy(user.id, user.country_login_mode, sourceIp);

      if (this.closed) {
        rejectWebSocketUpgrade(socket, 503, "Collaboration server is shutting down");
        return;
      }

      const connectionAdmission = assessCollaborationConnectionAdmission({
        activeConnections: this.activeConnectionCount,
        pageConnections: this.pageConnectionCounts.get(pageId) ?? 0,
        userConnections: this.userConnectionCounts.get(payload.sub) ?? 0,
        ipConnections: this.ipConnectionCounts.get(sourceIp) ?? 0
      });
      if (!connectionAdmission.accepted) {
        this.rejectConnectionLimit(socket);
        return;
      }

      // Admit room memory before sending HTTP 101; exhaustion is retryable 503.
      const room = this.getOrCreateRoom(pageId, payload.documentEpoch);
      const connection = acceptWebSocketUpgrade(request, socket, {
        selectedProtocol: collaborationWebSocketProtocol,
        maxMessageBytes: maxCollaborationUpdateBytes + 64 * 1024
      });
      if (!connection) {
        this.removeRoomWhenIdle(room);
        return;
      }
      this.upgradedSockets.add(socket);

      const client: ClientContext = {
        id: createId("con"),
        socket: connection,
        // Validate once at admission instead of decoding on every broadcast.
        user: { ...user, avatar_data: getCollaborationAvatarData(user.avatar_data) },
        authVersion: payload.authVersion,
        workspaceGeneration: payload.workspaceGeneration,
        shareGeneration: payload.shareGeneration,
        canEdit: canEditPageAccess(access),
        authSessionId,
        ipAddress: sourceIp,
        documentEpoch: payload.documentEpoch,
        synced: false,
        awareness: { blockId: null, field: null, control: null, selection: null },
        awarenessWindowStartedAt: 0,
        awarenessCount: 0,
        rateWindowStartedAt: Date.now(),
        frameCount: 0,
        byteCount: 0,
        // A revocation before registration could have missed this connection.
        accessValidatedAt: 0,
        accessValidationPromise: null
      };
      room.clients.set(client.id, client);
      this.trackClient(room.pageId, client.user.id, client.ipAddress);
      connection.onMessage((message) => this.handleMessage(room, client, message));
      connection.onClose(() => this.handleClientClose(room, client));
      connection.start(head);
      this.releaseUpgrade(payload.sub, sourceIp);
      upgradeReserved = false;

      await room.loadPromise;
      if (
        room.loadFailed
        || room.invalidated
        || this.rooms.get(pageId) !== room
        || !connection.isOpen
        || !room.clients.has(client.id)
      ) return;

      if (room.requiresDurableRecheck) {
        const cursor = await db.queryOne<{
          max_update_id: number | bigint | string | null;
          update_hash: string | null;
        }>(
          `SELECT id AS max_update_id, SHA2(update_data, 256) AS update_hash
           FROM page_yjs_updates
           WHERE page_id = ?
           ORDER BY id DESC
           LIMIT 1`,
          [pageId]
        );
        const durableUpdateId = toSafeUpdateId(cursor?.max_update_id ?? 0);
        const durableUpdateHash = cursor?.update_hash ?? null;
        if (durableUpdateId !== room.maxUpdateId || durableUpdateHash !== room.maxUpdateHash) {
          this.invalidateRoomForReload(
            room,
            "Collaboration state changed while the room was idle; reloading durable history"
          );
          return;
        }
        room.requiresDurableRecheck = false;
      }

      try {
        const currentUser = await db.queryOne<{
          auth_version?: number;
          attachment_generation?: number | bigint | string;
          registration_approved?: number | boolean | string;
          country_login_mode?: UserRow["country_login_mode"];
        }>(
          "SELECT auth_version, attachment_generation, registration_approved, country_login_mode FROM users WHERE id = ?",
          [payload.sub]
        );
        if (!currentUser || Number(currentUser.auth_version ?? 1) !== payload.authVersion) {
          connection.close(4003, "Authentication session was revoked");
          return;
        }
        if (Number(currentUser.registration_approved ?? 1) !== 1) {
          connection.close(4003, "Account is not approved for access");
          return;
        }
        if (Number(currentUser.attachment_generation ?? 1) !== payload.workspaceGeneration) {
          connection.close(4003, "Workspace was restored; reconnect before editing again");
          return;
        }
        if (!await isAuthSessionActive(payload.sub, authSessionId, payload.authVersion)) {
          connection.close(4003, "Authentication session was revoked");
          return;
        }
        await enforceCountryLoginPolicy(payload.sub, currentUser.country_login_mode, sourceIp);
        const currentAccess = await getPageAccess(pageId, payload.sub);
        assertCurrentCollaborationGrant(currentAccess, payload.shareGeneration);
        if (currentAccess.page.is_collection || currentAccess.page.is_archived || currentAccess.shareCount < 1) {
          connection.close(4010, "Collaboration is no longer available");
          return;
        }
        client.canEdit = canEditPageAccess(currentAccess);
        const currentState = await getCollaborationState(pageId);
        assertCollaborationDocumentEpoch(currentState, payload.documentEpoch);
      } catch (error) {
        if (error instanceof ApiError && error.code === "COLLABORATION_LINEAGE_CHANGED") {
          connection.close(4011, "The collaboration document was replaced");
          return;
        }
        if (error instanceof ApiError && error.code === "COUNTRY_LOGIN_BLOCKED") {
          connection.close(4003, "Access from this IP country is blocked");
          return;
        }
        if (error instanceof ApiError && (error.statusCode === 403 || error.statusCode === 404)) {
          connection.close(4003, "Page access was removed");
          return;
        }
        throw error;
      }
      if (
        room.invalidated
        || this.rooms.get(pageId) !== room
        || !connection.isOpen
        || !room.clients.has(client.id)
      ) return;

      client.accessValidatedAt = Date.now();
      if (room.maxUpdateId > 0) {
        // A reconnect needs the canonical state and durable cursor, not every
        // historical frame. This keeps synchronization work bounded even when
        // an obsolete client delayed cooperative compaction.
        connection.sendBinary(updateEnvelope(room.maxUpdateId, room.stateUpdate));
      }
      connection.sendJson({
        type: "presence",
        clients: [...room.clients.values()]
          .filter((item) => item.id !== client.id && isAdmittedClient(room, item))
          .map((item) => publicPresence(item, true))
      });

      if (room.history.length || room.maxUpdateId > 0) {
        client.synced = true;
        connection.sendJson({
          type: "sync-complete",
          connectionId: client.id,
          bootstrap: false,
          lastUpdateId: room.maxUpdateId
        });
      } else if (!client.canEdit) {
        // A read-only collaborator can bootstrap its local Yjs document from the
        // canonical HTTP snapshot and immediately receive later server updates,
        // but must never become responsible for writing the initial Yjs state.
        client.synced = true;
        connection.sendJson({
          type: "sync-complete",
          connectionId: client.id,
          bootstrap: true,
          readOnly: true,
          lastUpdateId: 0
        });
      } else if (!room.bootstrapLeaderId) {
        room.bootstrapLeaderId = client.id;
        client.synced = true;
        connection.sendJson({
          type: "sync-complete",
          connectionId: client.id,
          bootstrap: true,
          lastUpdateId: 0
        });
        this.ensureBootstrapLeaderTimeout(room);
      } else {
        room.waitingForBootstrap.add(client.id);
        connection.sendJson({ type: "bootstrap-wait", connectionId: client.id });
        this.ensureBootstrapLeaderTimeout(room);
      }
      this.broadcastPresenceUpdate(room, client, { includeIdentity: true });
    } finally {
      if (upgradeReserved) this.releaseUpgrade(payload.sub, sourceIp);
    }
  }

  private releaseRoomMemoryWhenSettled(room: Room) {
    if (room.memoryReleaseScheduled) return;
    room.memoryReleaseScheduled = true;
    // Never release while an asynchronous loader/writer still retains the room.
    void Promise.allSettled([room.loadPromise, room.writeQueue]).then(() => {
      room.stateUpdate = Buffer.alloc(0);
      room.history = [];
      room.memoryReservation?.release();
    });
  }

  private getOrCreateRoom(pageId: string, documentEpoch: string) {
    const existing = this.rooms.get(pageId);
    if (existing && !existing.invalidated && existing.documentEpoch === documentEpoch) {
      if (existing.idleRemovalTimer) existing.requiresDurableRecheck = true;
      this.cancelIdleRoomRemoval(existing);
      return existing;
    }
    if (existing && !existing.invalidated) {
      this.invalidateRoomForLineageChange(existing);
    } else if (existing) {
      this.rooms.delete(pageId);
      this.releaseRoomMemoryWhenSettled(existing);
      this.clearRoomTimers(existing);
    }

    const memoryReservation = sharedRoomMemoryBudget.reserve(loadingRoomReservationBytes);
    if (!memoryReservation) {
      // Idle rooms are safe to evict. Reservations are returned only after
      // their tasks settle; the caller retries rather than overcommitting.
      for (const idle of this.rooms.values()) {
        if (idle.loaded && !idle.clients.size && !idle.pendingWrites && !idle.bootstrapWritePending) {
          this.invalidateRoom(idle, 1013, "Collaboration memory pressure");
        }
      }
      throw new ApiError(503, "COLLABORATION_MEMORY_LIMIT", "Collaboration capacity is busy. Retry shortly.");
    }
    const room = {} as Room;
    Object.assign(room, {
      memoryReservation,
      memoryReleaseScheduled: false,
      pageId,
      documentEpoch,
      clients: new Map<string, ClientContext>(),
      history: [],
      historyBytes: 0,
      stateUpdate: Buffer.alloc(0),
      maxUpdateId: 0,
      maxUpdateHash: null,
      loaded: false,
      loadFailed: false,
      invalidated: false,
      bootstrapLeaderId: null,
      bootstrapLeaderTimer: null,
      waitingForBootstrap: new Set<string>(),
      idleRemovalTimer: null,
      requiresDurableRecheck: false,
      writeQueue: Promise.resolve(),
      pendingWrites: 0,
      pendingWriteBytes: 0,
      bootstrapWritePending: false
    });
    room.loadPromise = (async () => {
      // Replay can take up to the worker timeout on a large retained history.
      // Read a bounded immutable candidate under the page lock, release that
      // lock for CPU replay, then re-acquire it only to prove the lineage and
      // durable cursor are still identical before admitting the room.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const snapshot = await transaction(async (dbClient) => {
          const page = await dbClient.queryOne<{ id: string }>(
            "SELECT id FROM pages WHERE id = ? FOR UPDATE",
            [pageId]
          );
          if (!page) throw new ApiError(404, "PAGE_NOT_FOUND", "Page not found");

          const collaborationState = await getCollaborationState(pageId, dbClient, { lock: true });
          assertCollaborationDocumentEpoch(collaborationState, documentEpoch);

          const statsRow = await dbClient.queryOne<CollaborationHistoryStatsRow>(
            `SELECT COUNT(*) AS history_entries,
                    COALESCE(SUM(OCTET_LENGTH(update_data)), 0) AS history_bytes
             FROM page_yjs_updates
             WHERE page_id = ?`,
            [pageId]
          );
          const historyEntries = toSafeHistoryMetric(statsRow?.history_entries, "entry count");
          const historyBytes = toSafeHistoryMetric(statsRow?.history_bytes, "byte count");
          const replayAssessment = assessCollaborationHistoryReplay({ historyEntries, historyBytes });
          if (!replayAssessment.accepted) {
            throw new InvalidYjsUpdateError(
              `Stored collaboration history exceeds the safe replay ${replayAssessment.reason}`
            );
          }

          const rows = await dbClient.query<YjsUpdateRow>(
            `SELECT id, update_data, SHA2(update_data, 256) AS update_hash, is_snapshot
             FROM page_yjs_updates
             WHERE page_id = ?
             ORDER BY id ASC`,
            [pageId]
          );
          const history = rows.map((row) => ({
            id: toSafeUpdateId(row.id),
            update_data: Buffer.from(row.update_data),
            update_hash: row.update_hash,
            is_snapshot: row.is_snapshot === 1 ? 1 as const : 0 as const
          }));
          const actualHistoryBytes = history.reduce((total, row) => total + row.update_data.length, 0);
          if (history.length !== historyEntries || actualHistoryBytes !== historyBytes) {
            throw new InvalidYjsUpdateError("Stored collaboration history changed during bounded replay");
          }

          return {
            history,
            historyBytes: actualHistoryBytes,
            maxUpdateId: history.length ? history[history.length - 1].id : 0,
            replayAssessment
          };
        });

        // Persisted Yjs history can be expensive to decode even though its byte
        // and entry counts are bounded. Rebuild it without holding the page row
        // lock so a read-only reconnect cannot stall same-page writes.
        const replay = await this.validationPool.replayHistory({
          principalKey: `history:${pageId}`,
          updates: snapshot.history.map((row) => row.update_data),
          maxStateBytes: maxCollaborationDocumentBytes
        });
        const stateUpdate = Buffer.from(replay.stateUpdate);
        const historyMetadata: YjsHistoryEntry[] = snapshot.history.map(({ id, is_snapshot }) => ({ id, is_snapshot }));

        const loaded = await transaction(async (dbClient) => {
          const page = await dbClient.queryOne<{ id: string }>(
            "SELECT id FROM pages WHERE id = ? FOR UPDATE",
            [pageId]
          );
          if (!page) throw new ApiError(404, "PAGE_NOT_FOUND", "Page not found");

          const collaborationState = await getCollaborationState(pageId, dbClient, { lock: true });
          assertCollaborationDocumentEpoch(collaborationState, documentEpoch);

          // Revalidate the exact durable payloads, not only aggregate metadata.
          // A concurrent compaction can replace update_data in-place while keeping
          // the same row id and byte length; accepting a replay from the replaced
          // bytes would seed this process-local room with stale collaboration state.
          const currentHistory = await dbClient.query<{
            id: number;
            update_bytes: number;
            update_hash: string;
          }>(
            `SELECT id, OCTET_LENGTH(update_data) AS update_bytes,
                    SHA2(update_data, 256) AS update_hash
             FROM page_yjs_updates
             WHERE page_id = ? ORDER BY id ASC LIMIT ? FOR UPDATE`,
            [pageId, snapshot.history.length + 1]
          );
          const currentMaxUpdateId = toSafeUpdateId(currentHistory.at(-1)?.id ?? 0);
          if (
            currentHistory.length !== snapshot.history.length
            || currentMaxUpdateId !== snapshot.maxUpdateId
            || currentHistory.some((row, index) =>
              Number(row.id) !== snapshot.history[index].id
              || Number(row.update_bytes) !== snapshot.history[index].update_data.length
              || row.update_hash !== snapshot.history[index].update_hash
            )
          ) {
            return null;
          }

          if (!snapshot.replayAssessment.compact || !snapshot.history.length) {
            return {
              history: historyMetadata,
              historyBytes: snapshot.historyBytes,
              stateUpdate,
              maxUpdateId: snapshot.maxUpdateId,
              maxUpdateHash: snapshot.history.at(-1)?.update_hash ?? null
            };
          }

          // Histories from older builds that only moderately exceed the retained
          // caps are repaired after the replay, once stability is proven under
          // the page lock. The replacement is server-encoded canonical state.
          if (stateUpdate.length > maxCollaborationRetainedHistoryBytes) {
            throw new InvalidYjsUpdateError("The compacted collaboration state exceeds the retained history limit");
          }
          const updateId = snapshot.history.at(-1)?.id;
          if (updateId === undefined) {
            throw new InvalidYjsUpdateError("Stored collaboration history has no compaction checkpoint");
          }
          const actorIds = await loadPendingCollaborationActorIds(dbClient, pageId, collaborationState.materialized_update_id);
          const replacement = await dbClient.execute<{ affectedRows: number }>(
            `UPDATE page_yjs_updates
             SET update_data = ?, is_snapshot = 1, actor_ids = ?
             WHERE page_id = ? AND id = ?`,
            [stateUpdate, JSON.stringify(actorIds), pageId, updateId]
          );
          if (replacement.affectedRows !== 1) {
            throw new InvalidYjsUpdateError("Stored collaboration history could not be compacted safely");
          }
          await dbClient.execute(
            "DELETE FROM page_yjs_updates WHERE page_id = ? AND id < ?",
            [pageId, updateId]
          );
          return {
            history: [{ id: updateId, is_snapshot: 1 as const }],
            historyBytes: stateUpdate.length,
            stateUpdate,
            maxUpdateId: updateId,
            maxUpdateHash: createHash("sha256").update(stateUpdate).digest("hex")
          };
        });

        if (loaded) return loaded;
      }

      throw new ApiError(
        409,
        "COLLABORATION_HISTORY_CHANGED",
        "Collaboration history changed while the room was loading. Reconnect to retry."
      );
    })().then((loaded) => {
      if (room.invalidated || this.rooms.get(pageId) !== room) return;
      room.history = loaded.history;
      room.historyBytes = loaded.historyBytes;
      room.stateUpdate = loaded.stateUpdate;
      room.maxUpdateId = loaded.maxUpdateId;
      room.maxUpdateHash = loaded.maxUpdateHash;
      room.loaded = true;
    }).catch((error) => {
      room.loadFailed = true;
      room.invalidated = true;
      this.clearRoomTimers(room);
      if (this.rooms.get(pageId) === room) this.rooms.delete(pageId);
      for (const client of room.clients.values()) client.socket.close(1011, "Unable to load collaboration history");
      this.releaseRoomMemoryWhenSettled(room);
      console.error("Failed to load collaboration history", { pageId, error });
    }).finally(() => {
      room.memoryReservation.shrinkTo(residentRoomReservationBytes);
      if (room.invalidated) this.releaseRoomMemoryWhenSettled(room);
    });
    this.rooms.set(pageId, room);
    return room;
  }

  private checkRate(client: ClientContext, bytes: number) {
    const now = Date.now();
    if (now - client.rateWindowStartedAt >= 60_000) {
      client.rateWindowStartedAt = now;
      client.frameCount = 0;
      client.byteCount = 0;
    }
    client.frameCount += 1;
    client.byteCount += bytes;
    if (client.frameCount > maxFramesPerMinute || client.byteCount > maxBytesPerMinute) {
      client.socket.close(1008, "Collaboration rate limit exceeded");
      return false;
    }
    return true;
  }

  private async handleMessage(room: Room, client: ClientContext, message: WebSocketMessage) {
    if (this.closed || room.invalidated || this.rooms.get(room.pageId) !== room || !room.clients.has(client.id)) return;
    const bytes = message.type === "binary" ? message.data.length : Buffer.byteLength(message.text, "utf8");
    if (!this.checkRate(client, bytes)) return;

    if (message.type === "text") {
      if (bytes > maxTextMessageBytes) {
        client.socket.close(1009, "Collaboration control message is too large");
        return;
      }
      await this.handleTextMessage(room, client, message.text);
      return;
    }

    if (!client.synced) {
      client.socket.sendJson({ type: "error", code: "COLLABORATION_NOT_SYNCED", message: "Wait for document synchronization" });
      return;
    }
    if (!client.canEdit) {
      client.socket.sendJson({
        type: "error",
        code: "COLLABORATION_READ_ONLY",
        message: "This collection is shared with read-only permission"
      });
      return;
    }
    if (message.data.length < 2) {
      client.socket.close(1003, "Invalid collaboration update");
      return;
    }

    const kind = message.data[0];
    if (kind === 1) {
      const update = message.data.subarray(1);
      if (!update.length || update.length > maxCollaborationUpdateBytes) {
        client.socket.close(1009, "Yjs update is too large");
        return;
      }
      const write = this.enqueueRoomWrite(
        room,
        client,
        update.length,
        async () => this.persistUpdate(room, client, Buffer.from(update), false, null)
      );
      if (!write) return;
      if (room.bootstrapLeaderId === client.id && room.maxUpdateId === 0) {
        room.bootstrapWritePending = true;
      }
      await write;
      return;
    }
    if (kind === 2) {
      if (message.data.length < 10) {
        client.socket.close(1003, "Invalid collaboration snapshot");
        return;
      }
      const rawBaseUpdateId = message.data.readBigUInt64BE(1);
      if (rawBaseUpdateId > BigInt(Number.MAX_SAFE_INTEGER)) {
        client.socket.close(1003, "Invalid collaboration snapshot");
        return;
      }
      const baseUpdateId = Number(rawBaseUpdateId);
      const update = message.data.subarray(9);
      if (!update.length || update.length > maxCollaborationUpdateBytes) {
        client.socket.close(1009, "Yjs snapshot is too large");
        return;
      }
      const write = this.enqueueRoomWrite(
        room,
        client,
        update.length,
        async () => this.persistUpdate(room, client, Buffer.from(update), true, baseUpdateId)
      );
      if (!write) return;
      if (room.bootstrapLeaderId === client.id && room.maxUpdateId === 0) {
        room.bootstrapWritePending = true;
      }
      await write;
      return;
    }
    client.socket.close(1003, "Unknown collaboration update type");
  }

  private async handleTextMessage(room: Room, client: ClientContext, text: string) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      client.socket.close(1007, "Invalid collaboration control message");
      return;
    }
    const result = awarenessMessageSchema.safeParse(value);
    if (!result.success) {
      client.socket.close(1003, "Invalid collaboration control message");
      return;
    }
    if (!client.synced) return;
    const now = performance.now();
    if (now - client.awarenessWindowStartedAt >= 1000) {
      client.awarenessWindowStartedAt = now;
      client.awarenessCount = 0;
    }
    // The editor debounces caret updates for 80 ms. Bound short bursts before
    // authorization and per-recipient fan-out without querying the DB for each caret.
    if (++client.awarenessCount > 20) {
      client.socket.close(1008, "Too many presence updates");
      return;
    }
    if (!await this.revalidateClientPageAccess(room, client)) return;
    if (JSON.stringify(client.awareness) === JSON.stringify(result.data.state)) return;
    client.awareness = result.data.state;
    this.broadcastPresenceUpdate(room, client);
  }

  private async revalidateClientPageAccess(
    room: Room,
    client: ClientContext,
    { force = false }: { force?: boolean } = {}
  ) {
    if (
      this.closed
      || room.invalidated
      || this.rooms.get(room.pageId) !== room
      || !room.clients.has(client.id)
      || !client.socket.isOpen
      || !isAdmittedClient(room, client)
    ) return false;

    const now = Date.now();
    if (!force && now - client.accessValidatedAt < accessRevalidationCacheMs) return true;
    if (client.accessValidationPromise) return client.accessValidationPromise;

    const validation = (async () => {
      try {
        // Successful WebSocket authorization verdicts are deliberately cached for
        // only two seconds and coalesced per connection. Credential/grant/policy
        // mutation routes still disconnect affected sockets immediately, while the
        // transaction write path below independently re-authorizes under locks.
        // This removes per-frame and per-recipient database amplification without
        // turning authorization into a long-lived ticket.
        const currentUser = await db.queryOne<{
          auth_version?: number;
          attachment_generation?: number | bigint | string;
          registration_approved?: number | boolean | string;
          country_login_mode?: UserRow["country_login_mode"];
        }>(
          "SELECT auth_version, attachment_generation, registration_approved, country_login_mode FROM users WHERE id = ?",
          [client.user.id]
        );
        if (!currentUser || Number(currentUser.auth_version ?? 1) !== client.authVersion) {
          throw new ApiError(401, "SESSION_REVOKED", "Authentication session was revoked");
        }
        if (Number(currentUser.registration_approved ?? 1) !== 1) {
          throw new ApiError(403, "ACCOUNT_NOT_APPROVED", "This account is not approved for access");
        }
        const currentWorkspaceGeneration = Number(currentUser.attachment_generation ?? 1);
        if (!Number.isSafeInteger(currentWorkspaceGeneration) || currentWorkspaceGeneration < 1) {
          throw new Error(`Invalid workspace generation for collaboration user: ${client.user.id}`);
        }
        if (currentWorkspaceGeneration !== client.workspaceGeneration) {
          throw new ApiError(
            409,
            "WORKSPACE_RESTORED",
            "The workspace was restored after this collaboration session started. Reconnect before editing again."
          );
        }
        if (!await isAuthSessionActive(client.user.id, client.authSessionId, client.authVersion)) {
          throw new ApiError(401, "SESSION_REVOKED", "Authentication session was revoked");
        }
        await enforceCountryLoginPolicy(client.user.id, currentUser.country_login_mode, client.ipAddress);

        const access = await getPageAccess(room.pageId, client.user.id);
        assertCurrentCollaborationGrant(access, client.shareGeneration);
        if (
          this.closed
          || room.invalidated
          || this.rooms.get(room.pageId) !== room
          || !room.clients.has(client.id)
          || !client.socket.isOpen
        ) return false;
        if (access.page.is_collection || access.page.is_archived || access.shareCount < 1) {
          client.socket.close(4010, "Collaboration is no longer available");
          return false;
        }
        client.canEdit = canEditPageAccess(access);
        client.accessValidatedAt = Date.now();
        return true;
      } catch (error) {
        if (client.socket.isOpen) {
          client.socket.close(
            4003,
            error instanceof ApiError && error.statusCode === 401
              ? "Authentication session was revoked"
              : error instanceof ApiError && error.code === "WORKSPACE_RESTORED"
                ? "Workspace was restored; reconnect before editing again"
                : error instanceof ApiError && error.code === "COUNTRY_LOGIN_BLOCKED"
                  ? "Access from this IP country is blocked"
                  : "Page access was removed"
          );
        }
        return false;
      }
    })();

    client.accessValidationPromise = validation;
    try {
      return await validation;
    } finally {
      if (client.accessValidationPromise === validation) client.accessValidationPromise = null;
    }
  }

  private enqueueRoomWrite(
    room: Room,
    client: ClientContext,
    writeBytes: number,
    action: () => Promise<void>
  ) {
    const userId = client.user.id;
    const pendingUserWriteBytes = this.pendingWriteUserBytes.get(userId) ?? 0;
    const admission = assessCollaborationWriteAdmission({
      pendingWrites: room.pendingWrites,
      pendingWriteBytes: room.pendingWriteBytes,
      pendingUserWriteBytes,
      pendingServerWriteBytes: this.pendingWriteBytes,
      nextWriteBytes: writeBytes
    });
    if (!admission.accepted) {
      client.socket.close(1008, "Collaboration write backlog exceeded");
      return null;
    }

    room.pendingWrites += 1;
    room.pendingWriteBytes += writeBytes;
    this.pendingWriteBytes += writeBytes;
    this.pendingWriteUserBytes.set(userId, pendingUserWriteBytes + writeBytes);
    const queuedWrite = room.writeQueue.then(async () => {
      try {
        await action();
      } catch (error) {
        if (error instanceof CollaborationValidationCapacityError) {
          if (client.socket.isOpen) client.socket.close(1013, "Collaboration validation capacity exceeded");
        } else if (error instanceof CollaborationValidationTimeoutError) {
          if (client.socket.isOpen) client.socket.close(1008, "Collaboration update exceeded the validation budget");
        } else if (error instanceof CollaborationValidationResourceLimitError) {
          if (client.socket.isOpen) client.socket.close(1008, "Collaboration update exceeded the validation memory budget");
        } else if (error instanceof InvalidYjsUpdateError) {
          console.warn("Rejected an invalid Yjs update", { pageId: room.pageId, userId: client.user.id, error });
          if (client.socket.isOpen) client.socket.close(1003, error.message);
        } else if (
          error
          && typeof error === "object"
          && "commitOutcomeUnknown" in error
          && error.commitOutcomeUnknown === true
        ) {
          console.error("Yjs update commit outcome is unknown; reloading the collaboration room", {
            pageId: room.pageId,
            error
          });
          this.invalidateRoomForReload(
            room,
            "Collaboration state is reloading after an uncertain database commit"
          );
        } else {
          console.error("Failed to persist a Yjs update", { pageId: room.pageId, error });
          if (client.socket.isOpen) client.socket.close(1011, "Unable to save collaboration update");
        }
      } finally {
        room.pendingWrites = Math.max(0, room.pendingWrites - 1);
        room.pendingWriteBytes = Math.max(0, room.pendingWriteBytes - writeBytes);
        this.pendingWriteBytes = Math.max(0, this.pendingWriteBytes - writeBytes);
        const nextUserWriteBytes = Math.max(0, (this.pendingWriteUserBytes.get(userId) ?? 0) - writeBytes);
        if (nextUserWriteBytes) this.pendingWriteUserBytes.set(userId, nextUserWriteBytes);
        else this.pendingWriteUserBytes.delete(userId);
        if (
          room.bootstrapWritePending
          && room.bootstrapLeaderId === client.id
          && room.maxUpdateId === 0
          && room.pendingWrites === 0
        ) {
          room.bootstrapWritePending = false;
          this.clearBootstrapLeaderTimer(room);
          room.bootstrapLeaderId = null;
          this.promoteBootstrapLeader(room);
        }
        this.removeRoomWhenIdle(room);
      }
    });
    room.writeQueue = queuedWrite;
    return queuedWrite;
  }

  private async persistUpdate(
    room: Room,
    client: ClientContext,
    update: Buffer,
    snapshot: boolean,
    baseUpdateId: number | null
  ) {
    if (room.invalidated || this.rooms.get(room.pageId) !== room) return;
    // Re-check durable access before admitting expensive worker validation.
    // The transaction below checks again under the page lock, closing the
    // authorization race without allowing a revoked socket to spend the
    // shared validation budget first.
    if (!await this.revalidateClientPageAccess(room, client)) return;

    let validation: CollaborationValidationResult;
    try {
      // Reconstructing, re-encoding, and semantically materializing a large Yjs
      // document is CPU-intensive. Keep that untrusted work off Node's shared
      // event loop and bound the number of validations admitted across rooms.
      validation = await this.validationPool.validate({
        principalKey: client.user.id,
        currentState: room.stateUpdate,
        update,
        maxStateBytes: maxCollaborationDocumentBytes,
        includeMaterialization: room.maxUpdateId === 0
      });
    } catch (error) {
      if (error instanceof CollaborationDocumentError) {
        if (client.socket.isOpen) client.socket.close(1008, "Invalid collaboration update");
        return;
      }
      throw error;
    }

    if (room.invalidated || this.rooms.get(room.pageId) !== room) return;

    const persistenceDecision = assessCollaborationUpdatePersistence({
      snapshot,
      documentChanged: validation.changed,
      historyEntries: room.history.length
    });
    // Never let a client choose the byte representation that is persisted or
    // fanned out. A stale/full-state Yjs update can contain large amounts of
    // information the room already has. Persist only the state missing from
    // the pre-update state vector so database and peer cost tracks the actual
    // document change rather than the untrusted wire payload size.
    const canonicalIncrementalUpdate = Buffer.from(validation.incrementalUpdate);

    // The first durable update must still pass the canonical SQL bootstrap
    // check, even when an empty page happens to encode to the empty Yjs state.
    if (!snapshot && room.maxUpdateId > 0 && persistenceDecision.action === "ignore") {
      if (room.clients.has(client.id) && client.socket.isOpen) {
        client.socket.sendJson({
          type: "update-ack",
          updateId: room.maxUpdateId,
          snapshot: false,
          noChange: true
        });
      }
      return;
    }

    const durableSnapshot = shouldCompactCollaborationHistory({
      clientSnapshot: snapshot,
      historyEntries: room.history.length,
      historyBytes: room.historyBytes,
      nextUpdateBytes: canonicalIncrementalUpdate.length
    });
    const persistedUpdate = durableSnapshot ? Buffer.from(validation.stateUpdate) : canonicalIncrementalUpdate;
    const persistedUpdateHash = createHash("sha256").update(persistedUpdate).digest("hex");

    // Reserve the durable write lease only after bounded worker validation and
    // no-op filtering. Destructive owner operations can therefore win during
    // expensive validation instead of racing near-continuous lease occupancy.
    // Reservation itself re-authorizes under the page lock, so a revocation,
    // archive, delete, or restore that commits first safely rejects this write.
    const writeLeaseId = await reserveCollaborationWriteLease(
      room.pageId,
      client.user.id,
      client.documentEpoch
    );
    let writeLeaseReleased = false;
    const releaseWriteLease = async () => {
      if (writeLeaseReleased) return;
      writeLeaseReleased = true;
      await releaseCollaborationWriteLease(writeLeaseId).catch((error) => {
        // A leaked lease is deliberately safer than treating a committed write
        // as failed or opening a destructive race. It expires automatically.
        console.error("Failed to release collaboration write lease", {
          pageId: room.pageId,
          writeLeaseId,
          error
        });
      });
    };

    let result:
      | { accepted: true; updateId: number; updateHash: string }
      | {
          accepted: false;
          currentUpdateId: number;
          reason: CollaborationWriteRejectionReason;
        }
      | {
          accepted: false;
          currentUpdateId: 0;
          reason: "bootstrap-mismatch";
          summary: CollaborationBootstrapMismatchSummary;
        }
      | null;

    try {
      result = await transaction(async (dbClient) => {
        // Serialize each durable collaboration write with credential rotation,
        // per-device session revocation, and workspace restore generation before
        // taking the page lock. If either boundary wins, this stale socket cannot
        // persist the queued update.
        await assertCurrentCollaborationAuthentication(client, dbClient, { lock: true });
        const access = await getPageAccess(room.pageId, client.user.id, dbClient, { lockPage: true });
        assertCurrentCollaborationGrant(access, client.shareGeneration);
        assertPageCanEdit(access, "This collaboration session is read-only");
        if (room.invalidated || this.rooms.get(room.pageId) !== room) return null;
        if (access.page.is_collection || access.page.is_archived || access.shareCount < 1) {
          throw new ApiError(403, "COLLABORATION_DISABLED", "Collaboration is not enabled for this page");
        }
        const collaborationState = await getCollaborationState(room.pageId, dbClient, { lock: true });
        assertCollaborationDocumentEpoch(collaborationState, client.documentEpoch);

        const currentRow = await dbClient.queryOne<{
          max_update_id: number | null;
          update_hash: string | null;
        }>(
          `SELECT id AS max_update_id, SHA2(update_data, 256) AS update_hash
           FROM page_yjs_updates
           WHERE page_id = ?
           ORDER BY id DESC
           LIMIT 1
           FOR UPDATE`,
          [room.pageId]
        );
        const currentUpdateId = toSafeUpdateId(currentRow?.max_update_id ?? 0);
        const currentUpdateHash = currentRow?.update_hash ?? null;
        const checkpoint = assessCollaborationWriteCheckpoint({
          durableUpdateId: currentUpdateId,
          durableUpdateHash: currentUpdateHash,
          roomUpdateId: room.maxUpdateId,
          roomUpdateHash: room.maxUpdateHash,
          snapshot,
          snapshotBaseUpdateId: baseUpdateId,
          materialization: {
            materializedUpdateId: collaborationState.materialized_update_id,
            materializationVersion: collaborationState.materialization_version
          }
        });
        if (!checkpoint.accepted) return checkpoint;

        if (snapshot && persistenceDecision.action === "reject") {
          return {
            accepted: false as const,
            currentUpdateId,
            reason: persistenceDecision.reason
          };
        }

        if (currentUpdateId === 0) {
          // The first durable Yjs state initializes collaboration from SQL. It
          // must be an exact semantic copy, never a partial client document that
          // later materialization could interpret as intentional block deletion.
          await assertStoredPageResourceBudget(dbClient, room.pageId, true);
          const storedBlocks = await dbClient.query<BlockRow>(
            "SELECT * FROM blocks WHERE page_id = ? ORDER BY id ASC FOR UPDATE",
            [room.pageId]
          );
          const candidateMaterialization = validation.materialization;
          if (!candidateMaterialization) {
            throw new Error("Collaboration bootstrap validation did not return materialized state");
          }
          const bootstrapAssessment = assessInitialCollaborationBootstrap({
            pageTitle: access.page.title,
            storedBlocks,
            candidate: candidateMaterialization
          });
          if (!bootstrapAssessment.accepted) {
            return {
              accepted: false as const,
              currentUpdateId: 0 as const,
              reason: "bootstrap-mismatch" as const,
              summary: bootstrapAssessment.summary
            };
          }
        }

        if (validation.workspaceChange) {
          const { addedBlockIds, addedAttachments = [], contentDelta, nonAttachmentCount } = validation.workspaceChange;
          if (addedBlockIds.length > addedAttachments.length) {
            // SQL retains uploads even when a client has not adopted them yet.
            const uploads = await dbClient.queryOne<{ total: number }>(
              "SELECT COUNT(*) AS total FROM blocks WHERE page_id = ? AND type = 'ATTACHMENT' FOR UPDATE",
              [room.pageId]
            );
            assertSharedBlockCount(nonAttachmentCount + Number(uploads?.total));
          }
          await reserveCollaborationStorage(dbClient, room.pageId, access.page.owner_id, contentDelta);
          await reserveCollaborationBlocks(dbClient, access.page.owner_id, room.pageId, addedBlockIds, addedAttachments,
            client.user.id, validation.workspaceChange.repairIds);
        }
        await assertNewAccordionImages(validation.newAccordionImages ?? [], access.page.owner_id, client.user.id, dbClient);
        // The sender of a byte-only compaction or an exact copy of SQL is
        // not an editor. A server compaction includes the incoming edit.
        let actorIds: string | null = null;
        if (snapshot || currentUpdateId === 0) {
          actorIds = "[]";
        } else if (durableSnapshot) {
          actorIds = JSON.stringify(await loadPendingCollaborationActorIds(
            dbClient, room.pageId, collaborationState.materialized_update_id, client.user.id
          ));
        }
        const insert = await dbClient.execute<{ insertId: number | bigint }>(
          `INSERT INTO page_yjs_updates (page_id, user_id, update_data, is_snapshot, actor_ids)
           VALUES (?, ?, ?, ?, ?)`,
          [room.pageId, client.user.id, persistedUpdate, durableSnapshot ? 1 : 0, actorIds]
        );
        const updateId = toSafeUpdateId(insert.insertId);
        if (durableSnapshot) {
          await dbClient.execute("DELETE FROM page_yjs_updates WHERE page_id = ? AND id < ?", [room.pageId, updateId]);
        }
        return { accepted: true as const, updateId, updateHash: persistedUpdateHash };
      }).catch((error) => {
        if (error instanceof ApiError && error.code === "COLLABORATION_LINEAGE_CHANGED") {
          this.invalidateRoomForLineageChange(room);
          return null;
        }
        if (error instanceof CollaborationDocumentError || (error instanceof ApiError && error.code === "BACKUP_ID_CONFLICT")) {
          if (client.socket.isOpen) client.socket.close(1008, "Invalid collaboration update");
          return null;
        }
        if (error instanceof ApiError && ["WORKSPACE_STORAGE_LIMIT", "SHARED_PAGE_BLOCK_LIMIT_EXCEEDED", "INVALID_CUSTOM_ICON", "INVALID_ICON"].includes(error.code)) {
          if (client.socket.isOpen) client.socket.close(1008, error.message);
          return null;
        }
        if (error instanceof ApiError && [401, 403, 404].includes(error.statusCode)) {
          client.socket.close(error.statusCode === 403 ? 4010 : 4003, error.message);
          return null;
        }
        throw error;
      });
    } finally {
      await releaseWriteLease();
    }

    if (!result || room.invalidated || this.rooms.get(room.pageId) !== room) return;
    if (!result.accepted) {
      if (result.reason === "room-stale") {
        console.warn("Invalidating a stale process-local collaboration room", {
          pageId: room.pageId,
          roomUpdateId: room.maxUpdateId,
          durableUpdateId: result.currentUpdateId
        });
        this.invalidateRoomForReload(
          room,
          "Collaboration state changed on another server; reloading durable history"
        );
      } else if (result.reason === "bootstrap-mismatch") {
        console.warn("Rejected a collaboration bootstrap that did not match canonical SQL state", {
          pageId: room.pageId,
          userId: client.user.id,
          ...result.summary
        });
        room.bootstrapWritePending = false;
        client.synced = false;
        if (room.bootstrapLeaderId === client.id) {
          this.clearBootstrapLeaderTimer(room);
          room.bootstrapLeaderId = null;
          this.promoteBootstrapLeader(room);
        }
        if (room.clients.has(client.id) && client.socket.isOpen) {
          client.socket.close(4012, "Initial collaboration state did not match the saved page");
        }
      } else if (room.clients.has(client.id) && client.socket.isOpen) {
        client.socket.sendJson({
          type: "snapshot-rejected",
          lastUpdateId: result.currentUpdateId,
          reason: result.reason
        });
      }
      return;
    }

    room.stateUpdate = Buffer.from(validation.stateUpdate);

    const row: YjsHistoryEntry = {
      id: result.updateId,
      is_snapshot: durableSnapshot ? 1 : 0
    };
    room.maxUpdateId = result.updateId;
    room.maxUpdateHash = result.updateHash;
    room.history = durableSnapshot ? [row] : [...room.history, row];
    room.historyBytes = durableSnapshot
      ? persistedUpdate.length
      : room.historyBytes + persistedUpdate.length;

    // A share can be revoked on another application process after this socket
    // was admitted. Re-authorize every recipient against durable state before
    // sending any newly committed collaboration data.
    const authorizedTargets = (await Promise.all(
      [...room.clients.values()].map(async (target) =>
        await this.revalidateClientPageAccess(room, target) ? target : null
      )
    )).filter((target): target is ClientContext => target !== null);
    if (room.invalidated || this.rooms.get(room.pageId) !== room) return;
    const authorizedTargetIds = new Set(authorizedTargets.map((target) => target.id));

    if (snapshot) {
      // A compaction snapshot is proven state-equivalent before persistence.
      // Peers need only the new durable cursor, not a second full document.
      for (const target of authorizedTargets) {
        if (target.id !== client.id) {
          target.socket.sendJson({ type: "compaction-complete", updateId: result.updateId });
        }
      }
    } else {
      // Server-enforced compaction changes only the durable representation.
      // Existing peers receive the server-normalized incremental update while a
      // reconnect receives the equivalent full-state snapshot from history.
      const envelope = updateEnvelope(result.updateId, canonicalIncrementalUpdate);
      for (const target of authorizedTargets) target.socket.sendBinary(envelope);
      if (durableSnapshot) {
        // Reset cooperative client counters as well. Otherwise an honest client
        // could immediately submit a redundant snapshot after the server has
        // already compacted the same canonical state.
        for (const target of authorizedTargets) {
          target.socket.sendJson({ type: "compaction-complete", updateId: result.updateId });
        }
      }
    }
    // A merge of concurrent edits went past a limit and the repair moved the
    // text that did not fit into new blocks. Tell everyone on the page, so the
    // person whose text moved knows where it went.
    const relocatedBlocks = Number(validation.relocatedBlocks ?? 0);
    if (relocatedBlocks > 0) {
      for (const target of authorizedTargets) {
        target.socket.sendJson({ type: "repair-notice", updateId: result.updateId, relocatedBlocks });
      }
    }
    if (room.clients.has(client.id) && client.socket.isOpen) {
      client.socket.sendJson({ type: "update-ack", updateId: result.updateId, snapshot });
    }

    if (room.bootstrapLeaderId === client.id) {
      room.bootstrapWritePending = false;
      this.clearBootstrapLeaderTimer(room);
      room.bootstrapLeaderId = null;
      for (const waitingId of room.waitingForBootstrap) {
        if (!authorizedTargetIds.has(waitingId)) continue;
        const waiting = room.clients.get(waitingId);
        if (!waiting?.socket.isOpen) continue;
        waiting.synced = true;
        waiting.socket.sendJson({
          type: "sync-complete",
          connectionId: waiting.id,
          bootstrap: false,
          lastUpdateId: room.maxUpdateId
        });
        this.broadcastPresenceUpdate(room, waiting);
      }
      room.waitingForBootstrap.clear();
    }
  }

  private broadcastPresenceUpdate(
    room: Room,
    client: ClientContext,
    { removed = false, includeIdentity = false }: { removed?: boolean; includeIdentity?: boolean } = {}
  ) {
    const message = removed
      ? { type: "awareness-update", connectionId: client.id, state: null }
      : { type: "awareness-update", ...publicPresence(client, includeIdentity) };
    const targets = [...room.clients.values()].filter((target) => target.id !== client.id);
    // Presence fan-out is intentionally detached from the sender's request path,
    // but every recipient task still needs an observer. allSettled prevents an
    // unexpected target failure from becoming an unhandled rejection.
    void Promise.allSettled(targets.map(async (target) => {
      // Presence is collaboration data too. Filter each recipient through the
      // same short-lived authorization verdict used for committed updates so a
      // stale/revoked collaborator cannot keep receiving cursor/identity state.
      if (!await this.revalidateClientPageAccess(room, target)) return;
      if (
        room.invalidated
        || this.rooms.get(room.pageId) !== room
        || !room.clients.has(target.id)
        || !target.socket.isOpen
      ) return;
      target.socket.sendJson(message);
    }));
  }

  private clearBootstrapLeaderTimer(room: Room) {
    if (!room.bootstrapLeaderTimer) return;
    clearTimeout(room.bootstrapLeaderTimer);
    room.bootstrapLeaderTimer = null;
  }

  private cancelIdleRoomRemoval(room: Room) {
    if (!room.idleRemovalTimer) return;
    clearTimeout(room.idleRemovalTimer);
    room.idleRemovalTimer = null;
  }

  private clearRoomTimers(room: Room) {
    this.clearBootstrapLeaderTimer(room);
    this.cancelIdleRoomRemoval(room);
  }

  private ensureBootstrapLeaderTimeout(room: Room) {
    if (
      room.bootstrapLeaderTimer
      || this.closed
      || room.invalidated
      || this.rooms.get(room.pageId) !== room
      || room.maxUpdateId > 0
      || !room.bootstrapLeaderId
      || room.bootstrapWritePending
    ) return;

    const leaderId = room.bootstrapLeaderId;
    const timer = setTimeout(() => {
      room.bootstrapLeaderTimer = null;
      if (
        this.closed
        || room.invalidated
        || this.rooms.get(room.pageId) !== room
        || room.maxUpdateId > 0
        || room.bootstrapWritePending
        || room.bootstrapLeaderId !== leaderId
        || room.waitingForBootstrap.size === 0
      ) return;

      const leader = room.clients.get(leaderId);
      room.bootstrapLeaderId = null;
      if (leader?.socket.isOpen) {
        leader.synced = false;
        room.waitingForBootstrap.add(leader.id);
        leader.socket.sendJson({ type: "bootstrap-wait", connectionId: leader.id });
        this.broadcastPresenceUpdate(room, leader);
      }
      this.promoteBootstrapLeader(room);
    }, bootstrapLeaderTimeoutMs);
    timer.unref();
    room.bootstrapLeaderTimer = timer;
  }

  private promoteBootstrapLeader(room: Room) {
    if (
      this.closed
      || room.invalidated
      || this.rooms.get(room.pageId) !== room
      || room.maxUpdateId > 0
      || room.bootstrapLeaderId
      || room.bootstrapWritePending
    ) return;

    while (room.waitingForBootstrap.size) {
      const nextId = room.waitingForBootstrap.values().next().value as string | undefined;
      if (!nextId) return;
      room.waitingForBootstrap.delete(nextId);
      const next = room.clients.get(nextId);
      if (!next?.socket.isOpen) continue;
      if (!next.canEdit) {
        next.synced = true;
        next.socket.sendJson({
          type: "sync-complete",
          connectionId: next.id,
          bootstrap: true,
          readOnly: true,
          lastUpdateId: 0
        });
        this.broadcastPresenceUpdate(room, next);
        continue;
      }
      room.bootstrapLeaderId = next.id;
      next.synced = true;
      next.socket.sendJson({
        type: "sync-complete",
        connectionId: next.id,
        bootstrap: true,
        lastUpdateId: 0
      });
      this.ensureBootstrapLeaderTimeout(room);
      this.broadcastPresenceUpdate(room, next);
      return;
    }
  }

  private removeRoomWhenIdle(room: Room) {
    const idle = !room.clients.size && room.pendingWrites === 0 && !room.bootstrapWritePending;
    if (!idle || this.rooms.get(room.pageId) !== room || room.invalidated || this.closed) {
      this.cancelIdleRoomRemoval(room);
      return;
    }
    if (room.idleRemovalTimer) return;

    const timer = setTimeout(() => {
      room.idleRemovalTimer = null;
      if (
        room.clients.size
        || room.pendingWrites !== 0
        || room.bootstrapWritePending
        || room.invalidated
        || this.rooms.get(room.pageId) !== room
      ) return;
      this.clearBootstrapLeaderTimer(room);
      room.invalidated = true;
      this.rooms.delete(room.pageId);
      this.releaseRoomMemoryWhenSettled(room);
    }, idleRoomTtlMs);
    timer.unref();
    room.idleRemovalTimer = timer;
  }

  private handleClientClose(room: Room, client: ClientContext) {
    if (!room.clients.delete(client.id)) return;
    this.untrackClient(room.pageId, client.user.id, client.ipAddress);
    room.waitingForBootstrap.delete(client.id);
    if (client.accessValidatedAt > 0) this.broadcastPresenceUpdate(room, client, { removed: true });

    if (
      room.bootstrapLeaderId === client.id
      && room.maxUpdateId === 0
      && !room.bootstrapWritePending
    ) {
      this.clearBootstrapLeaderTimer(room);
      room.bootstrapLeaderId = null;
      this.promoteBootstrapLeader(room);
    }

    this.removeRoomWhenIdle(room);
  }

  private runHeartbeat() {
    const now = Date.now();
    for (const room of this.rooms.values()) {
      for (const client of room.clients.values()) {
        if (now - client.socket.lastPongAt > heartbeatTimeoutMs) client.socket.terminate();
        else client.socket.ping();
      }
    }
  }

  private async recheckAccess() {
    if (this.closed || this.accessRecheckRunning) return;
    this.accessRecheckRunning = true;
    try {
      const tasks: Array<() => Promise<void>> = [];
      const roomStatePromises = new Map<string, ReturnType<typeof getCollaborationState>>();
      const getSharedRoomCollaborationState = (pageId: string) => {
        let pending = roomStatePromises.get(pageId);
        if (!pending) {
          pending = getCollaborationState(pageId);
          roomStatePromises.set(pageId, pending);
        }
        return pending;
      };
      for (const room of this.rooms.values()) {
        for (const client of room.clients.values()) {
          if (!isAdmittedClient(room, client)) continue;
          tasks.push(async () => {
            try {
              const currentUser = await db.queryOne<{
                auth_version?: number;
                attachment_generation?: number | bigint | string;
                registration_approved?: number | boolean | string;
                country_login_mode?: UserRow["country_login_mode"];
              }>(
                "SELECT auth_version, attachment_generation, registration_approved, country_login_mode FROM users WHERE id = ?",
                [client.user.id]
              );
              if (!currentUser || Number(currentUser.auth_version ?? 1) !== client.authVersion) {
                client.socket.close(4003, "Authentication session was revoked");
                return;
              }
              if (Number(currentUser.registration_approved ?? 1) !== 1) {
                client.socket.close(4003, "Account is not approved for access");
                return;
              }
              if (Number(currentUser.attachment_generation ?? 1) !== client.workspaceGeneration) {
                client.socket.close(4003, "Workspace was restored; reconnect before editing again");
                return;
              }
              if (!await isAuthSessionActive(client.user.id, client.authSessionId, client.authVersion)) {
                client.socket.close(4003, "Authentication session was revoked");
                return;
              }
              await enforceCountryLoginPolicy(client.user.id, currentUser.country_login_mode, client.ipAddress);
              const access = await getPageAccess(room.pageId, client.user.id);
              assertCurrentCollaborationGrant(access, client.shareGeneration);
              if (access.page.is_collection || access.page.is_archived || access.shareCount < 1) {
                client.socket.close(4010, "Collaboration is no longer available");
                return;
              }
              client.canEdit = canEditPageAccess(access);
              client.accessValidatedAt = Date.now();
              const collaborationState = await getSharedRoomCollaborationState(room.pageId);
              if (!collaborationState || collaborationState.document_epoch !== client.documentEpoch) {
                this.invalidateRoomForLineageChange(room);
              }
            } catch (error) {
              if (error instanceof ApiError && error.code === "COUNTRY_LOGIN_BLOCKED") {
                client.socket.close(4003, "Access from this IP country is blocked");
                return;
              }
              if (error instanceof ApiError && (error.statusCode === 403 || error.statusCode === 404)) {
                client.socket.close(4003, "Page access changed; reconnect to continue collaboration");
                return;
              }
              console.error("Failed to recheck collaboration access", { pageId: room.pageId, error });
            }
          });
        }
      }
      const maxConcurrentRechecks = 4;
      let nextTaskIndex = 0;
      const runWorker = async () => {
        while (nextTaskIndex < tasks.length) {
          const index = nextTaskIndex++;
          await tasks[index]?.();
        }
      };
      await Promise.allSettled(
        Array.from({ length: Math.min(maxConcurrentRechecks, tasks.length) }, () => runWorker())
      );
    } finally {
      this.accessRecheckRunning = false;
    }
  }
}

export function attachPageCollaborationServer(server: CollaborationNetworkServer) {
  return new PageCollaborationHub(server);
}

export function disconnectSharedUser(pageId: string, userId: string, reason?: string) {
  for (const hub of activeHubs) hub.disconnectUser(pageId, userId, reason);
}

export function disconnectSharedUserGrant(
  pageId: string,
  userId: string,
  shareGeneration: string,
  reason?: string
) {
  for (const hub of activeHubs) hub.disconnectUserGrant(pageId, userId, shareGeneration, reason);
}

export function disconnectPageCollaborators(pageId: string, reason?: string) {
  for (const hub of activeHubs) hub.disconnectPage(pageId, reason);
}

export function disconnectPageCollaboratorsForDocumentEpoch(
  pageId: string,
  documentEpoch: string,
  reason?: string
) {
  for (const hub of activeHubs) hub.disconnectPageDocumentEpoch(pageId, documentEpoch, reason);
}

export function disconnectUserCollaborators(userId: string, reason?: string) {
  cancelActiveBackupExports(userId);
  for (const hub of activeHubs) hub.disconnectUserEverywhere(userId, reason);
}

export function disconnectAuthSessionCollaborators(userId: string, sessionId: string, reason?: string) {
  cancelActiveBackupExports(userId, sessionId);
  for (const hub of activeHubs) hub.disconnectAuthSessionEverywhere(userId, sessionId, reason);
}

export function disconnectIpCollaborators(ipAddress: string, reason?: string) {
  for (const hub of activeHubs) hub.disconnectIpEverywhere(ipAddress, reason);
}

export async function broadcastCanonicalAttachment(
  pageId: string,
  documentEpoch: string,
  block: unknown
) {
  await Promise.all(
    [...activeHubs].map((hub) => hub.notifyCanonicalAttachment(pageId, documentEpoch, block))
  );
}
