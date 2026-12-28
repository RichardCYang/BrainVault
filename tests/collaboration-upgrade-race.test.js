import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { corsOrigins } from "../src/config/env.js";
import { signAuthToken } from "../src/lib/auth.js";
import { isAuthSessionActive } from "../src/lib/auth-sessions.js";
import { getPageAccess } from "../src/lib/page-access.js";
import { authSessionCookieName } from "../src/lib/session-cookie.js";
import { createCollaborationSessionBinding, signCollaborationToken } from "../src/lib/collaboration-token.js";
import { PageCollaborationHub, collaborationTicketProtocolPrefix, collaborationWebSocketProtocol } from "../src/lib/collaboration-server.js";
import { acceptWebSocketUpgrade } from "../src/lib/websocket.js";

vi.mock("../src/lib/db.js", () => ({
  db: { queryOne: async (_sql, [id]) => ({ id, document_epoch: "epoch" }) },
  transaction: async () => ({ accepted: true, updateId: 1, updateHash: "hash" })
}));
vi.mock("../src/lib/collaboration-write-lease.js", () => ({
  reserveCollaborationWriteLease: async () => "lease",
  releaseCollaborationWriteLease: async () => {}
}));
vi.mock("../src/lib/page-access.js", () => ({
  getPageAccess: vi.fn(async () => ({ page: {}, role: "EDITOR", shareCount: 3, shareGeneration: "grant" })),
  canEditPageAccess: () => true
}));
vi.mock("../src/lib/country-login-policy.js", () => ({ enforceCountryLoginPolicy: async () => {} }));
vi.mock("../src/lib/auth-sessions.js", async (original) => ({
  ...await original(), isAuthSessionActive: vi.fn(async () => true)
}));
vi.mock("../src/lib/websocket.js", async (original) => ({
  ...await original(), acceptWebSocketUpgrade: vi.fn()
}));

function join(hub, userId) {
  const user = { sub: userId, username: userId, authVersion: 1, sessionId: "ses_" + userId };
  const token = signAuthToken(user);
  const ticket = signCollaborationToken({
    ...user, pageId: "page", documentEpoch: "epoch", shareGeneration: "grant",
    workspaceGeneration: 1, scope: "page:collaborate", sessionBinding: createCollaborationSessionBinding(token)
  });
  const socket = {
    isOpen: true, start() {}, onMessage() {}, onClose() {},
    sendBinary: vi.fn(), sendJson: vi.fn(), close: vi.fn()
  };
  acceptWebSocketUpgrade.mockReturnValueOnce(socket);
  const request = {
    url: "/api/collaboration/page",
    socket: { remoteAddress: "127.0.0.1" },
    headers: {
      origin: corsOrigins[0],
      cookie: `${authSessionCookieName}=${token}`,
      "sec-websocket-protocol": `${collaborationWebSocketProtocol}, ${collaborationTicketProtocolPrefix}${ticket}`
    }
  };
  return { socket, done: hub.handleUpgrade(request, request.socket, Buffer.alloc(0)) };
}

it.each(["revoked session", "replaced grant", "valid access"])("withholds broadcasts during upgrade with %s", async (outcome) => {
  const hub = new PageCollaborationHub(createServer());
  const room = {
    pageId: "page", documentEpoch: "epoch", clients: new Map(), waitingForBootstrap: new Set(),
    history: [], historyBytes: 0, maxUpdateId: 0, stateUpdate: Buffer.alloc(0),
    loadPromise: Promise.resolve(), writeQueue: Promise.resolve()
  };
  hub.rooms.set(room.pageId, room);
  const checking = Promise.withResolvers();
  const verdict = Promise.withResolvers();
  try {
    await join(hub, "leader").done;
    const waiting = join(hub, "waiting");
    await waiting.done;
    const leader = room.clients.get(room.bootstrapLeaderId);
    expect(room.waitingForBootstrap.size).toBe(1);

    // A disconnect between the initial session lookup and client registration
    // cannot see the new socket. Hold the post-registration lookup open.
    isAuthSessionActive.mockImplementationOnce(async (id, sessionId) => {
      if (outcome === "revoked session") hub.disconnectAuthSessionEverywhere(id, sessionId);
      if (outcome === "replaced grant") {
        hub.disconnectUserGrant(room.pageId, id, "grant");
        getPageAccess.mockResolvedValueOnce({ page: {}, role: "EDITOR", shareCount: 3, shareGeneration: "new" });
      }
      return true;
    }).mockImplementationOnce(() => {
      checking.resolve();
      return verdict.promise;
    });
    const joining = join(hub, "joining");
    await checking.promise;
    const update = Buffer.from([0, 0]);
    vi.spyOn(hub.validationPool, "validate").mockResolvedValue({
      changed: true, incrementalUpdate: update, stateUpdate: update
    });
    hub.broadcastPresenceUpdate(room, leader);
    await hub.persistUpdate(room, leader, update, false, null);
    expect(waiting.socket.sendBinary).toHaveBeenCalledTimes(1);
    expect(waiting.socket.sendJson).toHaveBeenCalledWith(expect.objectContaining({ type: "awareness-update" }));
    expect(waiting.socket.sendJson).toHaveBeenCalledWith(expect.objectContaining({ type: "sync-complete", lastUpdateId: 1 }));
    expect(joining.socket.sendBinary).not.toHaveBeenCalled();
    expect(joining.socket.sendJson).not.toHaveBeenCalled();

    verdict.resolve(outcome !== "revoked session");
    await joining.done;
    if (outcome === "valid access") {
      expect(joining.socket.sendBinary).toHaveBeenCalledTimes(1);
      expect(joining.socket.sendJson).toHaveBeenCalledWith(expect.objectContaining({ type: "sync-complete", lastUpdateId: 1 }));
    } else {
      expect(joining.socket.close).toHaveBeenCalledWith(4003, expect.any(String));
      expect(joining.socket.sendBinary).not.toHaveBeenCalled();
      expect(joining.socket.sendJson).not.toHaveBeenCalled();
    }
  } finally {
    verdict.resolve(false);
    await hub.close();
  }
});
