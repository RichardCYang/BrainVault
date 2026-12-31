import { createHmac, timingSafeEqual, webcrypto } from "node:crypto";
import { json, Router, type Request, type Response } from "express";
import { z } from "zod";
import { hmacKeys } from "../lib/hmac-keys.js";
import { assertCurrentAuthSessionBoundary, type AuthSessionBoundaryScope } from "../lib/auth-sessions.js";
import { db, transaction, type DbClient } from "../lib/db.js";
import { ApiError } from "../lib/http.js";
import { deletedCollectionRetentionDays } from "../lib/retention.js";
import { requireAuth, requireJsonRequestBody, requireRequestAuthScope } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { workspaceQueryRateLimit } from "../middleware/workspace-read-limits.js";
import { requireUser } from "../utils/schemas.js";
import { consumeMfaStepUpIfRequired, hasExistingMfaFactor } from "./mfa.routes.js";

const maxCollections = 32;
const maxRevision = 0xffffffff;
const maxDocumentBytes = 512 * 1024 + 16; // Includes the AES-GCM tag.
const writeGrantTtlMs = 30 * 60_000;
const writeGrantMaxLifetimeMs = 2 * 60 * 60_000;
const idSchema = z.uuidv4().refine((value) => value === value.toLowerCase());
const paramsSchema = z.object({ id: idSchema }).strict();
const revisionSchema = z.number().int().min(1).max(maxRevision);

function base64url(minBytes: number, maxBytes = minBytes) {
  return z.string().min(Math.ceil(minBytes * 4 / 3)).max(Math.ceil(maxBytes * 4 / 3))
    .regex(/^[A-Za-z0-9_-]+$/).refine((value) => {
      const bytes = Buffer.from(value, "base64url");
      return bytes.length >= minBytes && bytes.length <= maxBytes && bytes.toString("base64url") === value;
    });
}

function envelope(minBytes: number, maxBytes = minBytes) {
  return z.object({ iv: base64url(12), ciphertext: base64url(minBytes, maxBytes) }).strict();
}

const legacySlotsSchema = z.object({
  version: z.literal(1),
  password: z.object({ salt: base64url(32), wrapped: envelope(48) }).strict(),
  passkey: z.object({ credentialId: base64url(1, 1023), salt: base64url(32), wrapped: envelope(48) }).strict().nullable()
}).strict();
const signedSlotsSchema = legacySlotsSchema.extend({
  version: z.literal([2, 3]),
  signing: z.object({ publicKey: base64url(65), wrapped: envelope(48, 272) }).strict()
}).strict();
const keySlotsSchema = z.discriminatedUnion("version", [legacySlotsSchema, signedSlotsSchema]);
const documentSchema = envelope(17, maxDocumentBytes);
const stepUpSchema = z.object({ stepUpToken: base64url(32).optional() }).strict();
const openSchema = stepUpSchema.extend({ previous: z.boolean().optional() }).strict();
const createSchema = stepUpSchema.extend({
  id: idSchema, keySlots: signedSlotsSchema.extend({ version: z.literal(3) }), document: documentSchema, signature: base64url(64)
}).strict();
const unlockSchema = z.object({ challenge: base64url(40), revision: revisionSchema, signature: base64url(64) }).strict();
const mutationSchema = z.object({ grant: base64url(40), revision: revisionSchema, signature: base64url(64) }).strict();
const deleteSchema = mutationSchema.extend({ stepUpToken: base64url(32).optional() }).strict();
const updateSchema = mutationSchema.extend({ document: documentSchema, restore: z.boolean().optional() }).strict();

type KeySlots = z.infer<typeof keySlotsSchema>;
type CollectionSummary = {
  id: string; key_slots: string; created_at: Date; updated_at: Date; deleted_at: Date | null; has_previous: number;
};
type CollectionRow = CollectionSummary & {
  revision: number; document_iv: Buffer; document_ciphertext: Buffer; unlock_generation: number;
};
type GrantScope = AuthSessionBoundaryScope & { generation: number; purpose: "unlock" | "write" };

function grantScope(scope: AuthSessionBoundaryScope, row: CollectionRow, purpose: GrantScope["purpose"]): GrantScope {
  return { ...scope, generation: row.unlock_generation, purpose };
}

async function verifyProof(
  slots: KeySlots, id: string, action: "create" | "unlock" | "update" | "restore" | "delete" | "lock",
  revision: number, token: string | null, signature: string, document?: z.infer<typeof documentSchema>
) {
  if (slots.version === 1) {
    throw new ApiError(409, "ENCRYPTED_COLLECTION_LEGACY", "Create a signed copy before editing this collection");
  }
  const payload = Buffer.from(JSON.stringify([
    "brainvault:encrypted-collection:proof:v1", id, action, revision, token,
    document?.iv ?? null, document?.ciphertext ?? null
  ]));
  const valid = await webcrypto.subtle.importKey(
    "raw", Buffer.from(slots.signing.publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]
  ).then((key) => webcrypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(signature, "base64url"), payload
  )).catch(() => false);
  if (!valid) throw new ApiError(403, "ENCRYPTED_COLLECTION_PROOF_REQUIRED", "Invalid collection signature");
}

function parseStoredKeySlots(raw: string): KeySlots {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new ApiError(409, "ENCRYPTED_COLLECTION_CORRUPTED", "Stored encrypted collection key metadata is invalid");
  }
  const parsed = keySlotsSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new ApiError(409, "ENCRYPTED_COLLECTION_CORRUPTED", "Stored encrypted collection key metadata is invalid");
  }
  return parsed.data;
}

function toSummary(row: CollectionSummary, keySlots: KeySlots = parseStoredKeySlots(row.key_slots)) {
  const passkey = keySlots.passkey;
  return {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deleted: Boolean(row.deleted_at),
    hasPrevious: Boolean(row.has_previous),
    legacy: keySlots.version === 1,
    passkey: passkey && { credentialId: passkey.credentialId, salt: passkey.salt }
  };
}

function readCollection(client: DbClient, ownerId: string, id: string, previous = false) {
  return client.queryOne<CollectionRow>(
    `SELECT id, key_slots, revision, created_at, updated_at, deleted_at, unlock_generation,
            previous_iv IS NOT NULL AS has_previous,
            ${previous ? "previous_iv AS document_iv, previous_ciphertext AS document_ciphertext" : "document_iv, document_ciphertext"}
     FROM encrypted_collections WHERE owner_id = ? AND id = ?
       AND (deleted_at IS NULL OR deleted_at > CURRENT_TIMESTAMP(3) - INTERVAL ? DAY) FOR UPDATE`,
    [ownerId, id, deletedCollectionRetentionDays]
  );
}

function notFound() {
  return new ApiError(404, "ENCRYPTED_COLLECTION_NOT_FOUND", "Encrypted collection not found");
}

function conflict() {
  return new ApiError(409, "ENCRYPTED_COLLECTION_CONFLICT", "The encrypted collection changed in another session");
}

// An open challenge and a post-proof grant have separate MAC domains.
// Neither can authorize a mutation without its action-specific signature.
function writeGrantMac(
  ownerId: string,
  id: string,
  scope: GrantScope,
  unlockedAtMs: bigint,
  issuedAtMs: bigint
) {
  return createHmac("sha256", hmacKeys.collectionGrant)
    .update(JSON.stringify([
      "brainvault:encrypted-collection:write:v4",
      scope.purpose,
      scope.generation,
      ownerId,
      id,
      scope.sessionId,
      scope.authVersion,
      scope.workspaceGeneration,
      unlockedAtMs.toString(),
      issuedAtMs.toString()
    ]))
    .digest()
    .subarray(0, 24);
}

function writeGrant(
  ownerId: string,
  id: string,
  scope: GrantScope,
  unlockedAtMs = Date.now(),
  issuedAtMs = Date.now()
) {
  const timestamps = Buffer.alloc(16);
  const unlockedBigInt = BigInt(Math.max(0, Math.trunc(unlockedAtMs)));
  const issuedBigInt = BigInt(Math.max(0, Math.trunc(issuedAtMs)));
  timestamps.writeBigUInt64BE(unlockedBigInt, 0);
  timestamps.writeBigUInt64BE(issuedBigInt, 8);
  return Buffer.concat([timestamps, writeGrantMac(ownerId, id, scope, unlockedBigInt, issuedBigInt)]);
}

function assertWriteGrant(grant: string, ownerId: string, id: string, scope: GrantScope) {
  const decoded = Buffer.from(grant, "base64url");
  if (decoded.length !== 40) {
    throw new ApiError(403, "ENCRYPTED_COLLECTION_GRANT_REQUIRED", "Unlock this encrypted collection before editing it");
  }
  const unlockedAtBigInt = decoded.readBigUInt64BE(0);
  const issuedAtBigInt = decoded.readBigUInt64BE(8);
  const expectedMac = writeGrantMac(ownerId, id, scope, unlockedAtBigInt, issuedAtBigInt);
  if (!timingSafeEqual(decoded.subarray(16), expectedMac)) {
    throw new ApiError(403, "ENCRYPTED_COLLECTION_GRANT_REQUIRED", "Unlock this encrypted collection before editing it");
  }
  const unlockedAtMs = Number(unlockedAtBigInt);
  const issuedAtMs = Number(issuedAtBigInt);
  const now = Date.now();
  const idleAgeMs = now - issuedAtMs;
  const totalAgeMs = now - unlockedAtMs;
  if (
    !Number.isSafeInteger(unlockedAtMs)
    || !Number.isSafeInteger(issuedAtMs)
    || issuedAtMs < unlockedAtMs
    || idleAgeMs < -5_000
    || idleAgeMs > writeGrantTtlMs
    || totalAgeMs < -5_000
    || totalAgeMs > writeGrantMaxLifetimeMs
  ) {
    throw new ApiError(403, "ENCRYPTED_COLLECTION_GRANT_REQUIRED", "Unlock this encrypted collection before editing it");
  }
  return { unlockedAtMs };
}

async function assertRecentAuthenticationIfNoMfa(req: Request, client: DbClient, ownerId: string) {
  if (await hasExistingMfaFactor(client, ownerId)) return;
  const age = Date.now() / 1000 - (req.auth?.authenticatedAt ?? 0);
  if (age < 0 || age > 15 * 60 || !Number.isFinite(age)) {
    throw new ApiError(
      403,
      "RECENT_LOGIN_REQUIRED",
      "Sign in again to perform this action. Your current session is still active."
    );
  }
}

function toOpened(row: CollectionRow, ownerId: string, scope: AuthSessionBoundaryScope, previous = false) {
  const keySlots = parseStoredKeySlots(row.key_slots);
  if (previous && (!row.has_previous || row.revision < 2)) throw conflict();
  return {
    ...toSummary(row, keySlots),
    keySlots,
    revision: previous ? row.revision - 1 : row.revision,
    headRevision: row.revision,
    document: {
      iv: row.document_iv.toString("base64url"),
      ciphertext: row.document_ciphertext.toString("base64url")
    },
    ...(keySlots.version !== 1 && {
      challenge: writeGrant(ownerId, row.id, grantScope(scope, row, "unlock")).toString("base64url")
    })
  };
}

export const encryptedCollectionRouter = Router();
encryptedCollectionRouter.use(requireAuth, workspaceQueryRateLimit);

const parseEncryptedJson = [requireJsonRequestBody, json({ limit: "720kb", inflate: false })];

encryptedCollectionRouter.get("/", async (req: Request, res: Response) => {
  const { id: ownerId } = requireUser(req.user);
  const rows = await db.query<CollectionSummary>(
    `SELECT id, key_slots, created_at, updated_at, deleted_at, previous_iv IS NOT NULL AS has_previous
     FROM encrypted_collections WHERE owner_id = ?
       AND (deleted_at IS NULL OR deleted_at > CURRENT_TIMESTAMP(3) - INTERVAL ? DAY)
     ORDER BY created_at, id LIMIT ?`,
    [ownerId, deletedCollectionRetentionDays, maxCollections * 2]
  );
  res.json({ collections: rows.map((row) => toSummary(row)) });
});

encryptedCollectionRouter.post("/", parseEncryptedJson, validate({ body: createSchema }), async (req: Request, res: Response) => {
  const { id: ownerId } = requireUser(req.user);
  const scope = requireRequestAuthScope(req);
  const { id, keySlots, document, stepUpToken, signature } = req.body as z.infer<typeof createSchema>;
  await verifyProof(keySlots, id, "create", 1, null, signature, document);
  const row = await transaction(async (client) => {
    await assertCurrentAuthSessionBoundary(ownerId, scope, client);
    const existing = await readCollection(client, ownerId, id);
    const keySlotsJson = JSON.stringify(keySlots);
    if (existing && (existing.deleted_at || existing.revision !== 1 || existing.key_slots !== keySlotsJson
      || existing.document_iv.toString("base64url") !== document.iv
      || existing.document_ciphertext.toString("base64url") !== document.ciphertext)) {
      throw conflict();
    }
    // Matching sealed bytes establishes idempotency only. A retry still
    // requires fresh step-up and returns only an unlock challenge.
    await assertRecentAuthenticationIfNoMfa(req, client, ownerId);
    await consumeMfaStepUpIfRequired(client, ownerId, scope, stepUpToken, "encrypted-collection-create", id);
    if (existing) return existing;
    const usage = await client.queryOne<{ total: number }>(
      `SELECT COUNT(*) AS total FROM encrypted_collections
       WHERE owner_id = ? AND JSON_VALUE(key_slots, '$.version') IN (2, 3)
         AND (deleted_at IS NULL OR deleted_at > CURRENT_TIMESTAMP(3) - INTERVAL ? DAY)`,
      [ownerId, deletedCollectionRetentionDays]
    );
    if (Number(usage?.total) >= maxCollections) {
      throw new ApiError(409, "ENCRYPTED_COLLECTION_LIMIT", "An account can hold up to 32 encrypted collections including recoverable deletions");
    }
    await client.execute(
      `INSERT INTO encrypted_collections (owner_id, id, key_slots, document_iv, document_ciphertext)
       VALUES (?, ?, ?, ?, ?)`,
      [ownerId, id, keySlotsJson, Buffer.from(document.iv, "base64url"), Buffer.from(document.ciphertext, "base64url")]
    );
    const created = await readCollection(client, ownerId, id);
    if (!created) throw new Error("Encrypted collection insert did not return a row");
    return created;
  });
  res.status(201).json(toOpened(row, ownerId, scope));
});

encryptedCollectionRouter.post("/:id/open", parseEncryptedJson, validate({ params: paramsSchema, body: openSchema }), async (req: Request, res: Response) => {
  const { id: ownerId } = requireUser(req.user);
  const { id } = req.params as z.infer<typeof paramsSchema>;
  const scope = requireRequestAuthScope(req);
  const { stepUpToken, previous } = req.body as z.infer<typeof openSchema>;
  const row = await transaction(async (client) => {
    await assertCurrentAuthSessionBoundary(ownerId, scope, client);
    const current = await readCollection(client, ownerId, id, previous);
    if (!current) throw notFound();
    await assertRecentAuthenticationIfNoMfa(req, client, ownerId);
    await consumeMfaStepUpIfRequired(client, ownerId, scope, stepUpToken, "encrypted-collection-open", id);
    return current;
  });
  res.json(toOpened(row, ownerId, scope, previous));
});

encryptedCollectionRouter.post("/:id/unlock", parseEncryptedJson, validate({ params: paramsSchema, body: unlockSchema }), async (req: Request, res: Response) => {
  const { id: ownerId } = requireUser(req.user);
  const { id } = req.params as z.infer<typeof paramsSchema>;
  const scope = requireRequestAuthScope(req);
  const { challenge, revision, signature } = req.body as z.infer<typeof unlockSchema>;
  const grant = await transaction(async (client) => {
    await assertCurrentAuthSessionBoundary(ownerId, scope, client);
    const row = await readCollection(client, ownerId, id);
    if (!row) throw notFound();
    const { unlockedAtMs } = assertWriteGrant(challenge, ownerId, id, grantScope(scope, row, "unlock"));
    if (row.revision !== revision) throw conflict();
    await verifyProof(parseStoredKeySlots(row.key_slots), id, "unlock", revision, challenge, signature);
    return writeGrant(ownerId, id, grantScope(scope, row, "write"), unlockedAtMs);
  });
  res.json({ grant: grant.toString("base64url") });
});

encryptedCollectionRouter.post("/:id/lock", parseEncryptedJson, validate({ params: paramsSchema, body: mutationSchema }), async (req: Request, res: Response) => {
  const { id: ownerId } = requireUser(req.user);
  const { id } = req.params as z.infer<typeof paramsSchema>;
  const scope = requireRequestAuthScope(req);
  const { grant, revision, signature } = req.body as z.infer<typeof mutationSchema>;
  await transaction(async (client) => {
    await assertCurrentAuthSessionBoundary(ownerId, scope, client);
    const row = await readCollection(client, ownerId, id);
    if (!row) throw notFound();
    assertWriteGrant(grant, ownerId, id, grantScope(scope, row, "write"));
    await verifyProof(parseStoredKeySlots(row.key_slots), id, "lock", revision, grant, signature);
    // Also invalidate stale grants if another editor saved before this lock.
    await client.execute(
      "UPDATE encrypted_collections SET unlock_generation = unlock_generation + 1, updated_at = updated_at WHERE owner_id = ? AND id = ?",
      [ownerId, id]
    );
  });
  res.sendStatus(204);
});

encryptedCollectionRouter.patch("/:id", parseEncryptedJson, validate({ params: paramsSchema, body: updateSchema }), async (req: Request, res: Response) => {
  const { id: ownerId } = requireUser(req.user);
  const { id } = req.params as z.infer<typeof paramsSchema>;
  const scope = requireRequestAuthScope(req);
  const { document, grant, revision, signature, restore = false } = req.body as z.infer<typeof updateSchema>;
  const result = await transaction(async (client) => {
    await assertCurrentAuthSessionBoundary(ownerId, scope, client);
    const row = await readCollection(client, ownerId, id);
    if (!row) throw notFound();
    const writeScope = grantScope(scope, row, "write");
    const { unlockedAtMs } = assertWriteGrant(grant, ownerId, id, writeScope);
    await verifyProof(parseStoredKeySlots(row.key_slots), id, restore ? "restore" : "update", revision, grant, signature, document);
    const iv = Buffer.from(document.iv, "base64url");
    const ciphertext = Buffer.from(document.ciphertext, "base64url");
    const next = revision + 1;
    // The browser retries the original sealed bytes after a lost response.
    if (!(row.revision === next && !row.deleted_at && row.document_iv.equals(iv) && row.document_ciphertext.equals(ciphertext))) {
      if (row.revision !== revision || next > maxRevision || Boolean(row.deleted_at) !== restore) throw conflict();
      await client.execute(
        `UPDATE encrypted_collections SET previous_iv = document_iv, previous_ciphertext = document_ciphertext,
           revision = ?, document_iv = ?, document_ciphertext = ?, deleted_at = NULL
         WHERE owner_id = ? AND id = ?`,
        [next, iv, ciphertext, ownerId, id]
      );
    }
    return { revision: next, grant: writeGrant(ownerId, id, writeScope, unlockedAtMs).toString("base64url") };
  });
  res.json(result);
});

encryptedCollectionRouter.delete("/:id", parseEncryptedJson, validate({ params: paramsSchema, body: deleteSchema }), async (req: Request, res: Response) => {
  const { id: ownerId } = requireUser(req.user);
  const { id } = req.params as z.infer<typeof paramsSchema>;
  const scope = requireRequestAuthScope(req);
  const { grant, revision, stepUpToken, signature } = req.body as z.infer<typeof deleteSchema>;
  await transaction(async (client) => {
    await assertCurrentAuthSessionBoundary(ownerId, scope, client);
    const row = await readCollection(client, ownerId, id);
    if (!row) throw notFound();
    assertWriteGrant(grant, ownerId, id, grantScope(scope, row, "write"));
    await verifyProof(parseStoredKeySlots(row.key_slots), id, "delete", revision, grant, signature);
    if (row.deleted_at) return;
    if (row.revision !== revision) throw conflict();
    await assertRecentAuthenticationIfNoMfa(req, client, ownerId);
    await consumeMfaStepUpIfRequired(client, ownerId, scope, stepUpToken, "encrypted-collection-delete", id);
    await client.execute(
      `UPDATE encrypted_collections SET deleted_at = CURRENT_TIMESTAMP(3), unlock_generation = unlock_generation + 1
       WHERE owner_id = ? AND id = ?`, [ownerId, id]
    );
  });
  res.sendStatus(204);
});
