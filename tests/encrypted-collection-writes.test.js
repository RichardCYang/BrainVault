import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCollectionKeys, exportCollectionBackup, openCollectionDocument, parseCollectionBackup,
  sealCollectionDocument, signCollectionAction, unlockCollectionKey
} from "../public/encrypted-collection-crypto.js";
import { encryptedCollectionRouter } from "../src/routes/encrypted-collection.routes.js";

const fixture = vi.hoisted(() => ({
  row: null, execute: vi.fn(), queryOne: vi.fn(), stepUp: vi.fn(), sessionId: "ses_one"
}));
vi.mock("../src/lib/db.js", () => ({ db: fixture, transaction: (callback) => callback(fixture) }));
vi.mock("../src/lib/auth-sessions.js", () => ({ assertCurrentAuthSessionBoundary: vi.fn() }));
vi.mock("../src/middleware/workspace-read-limits.js", () => ({ workspaceQueryRateLimit: (_, __, next) => next() }));
vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: (req, _, next) => { req.user = { id: "owner" }; next(); },
  requireRequestAuthScope: () => ({ sessionId: fixture.sessionId, authVersion: 1, workspaceGeneration: 1 }),
  requireJsonRequestBody: (_, __, next) => next()
}));
vi.mock("../src/routes/mfa.routes.js", () => ({
  consumeMfaStepUpIfRequired: fixture.stepUp, hasExistingMfaFactor: async () => true
}));

const app = express().use(encryptedCollectionRouter);
app.use((error, _req, res, _next) => {
  res.status(error.name === "ZodError" ? 400 : error.statusCode ?? 500).json({ code: error.code });
});
const passphrase = "test-collection-passphrase";
const model = { title: "Original", notes: [] };
let id, path, key, record;
const proof = (action, token, document) => signCollectionAction(key, record, action, token, document);
const open = async (previous = false) => (await request(app).post(path + "/open").send({ previous }).expect(200)).body;
async function authorize() {
  const { challenge, revision } = record;
  const data = { revision, challenge, signature: await proof("unlock", challenge) };
  return (await request(app).post(path + "/unlock").send(data).expect(200)).body.grant;
}

beforeEach(async () => {
  fixture.row = null;
  fixture.sessionId = "ses_one";
  fixture.stepUp.mockClear();
  fixture.queryOne.mockImplementation(async (sql) => {
    if (sql.includes("COUNT(*)")) return { total: 0 };
    const row = fixture.row;
    if (!row) return undefined;
    return { ...row, has_previous: Boolean(row.previous_iv),
      ...(sql.includes("previous_iv AS document_iv") && {
        document_iv: row.previous_iv, document_ciphertext: row.previous_ciphertext
      }) };
  });
  fixture.execute.mockImplementation(async (sql, args) => {
    if (sql.includes("INSERT INTO encrypted_collections")) {
      const [, id, key_slots, document_iv, document_ciphertext] = args;
      fixture.row = { id, key_slots, revision: 1, document_iv, document_ciphertext, unlock_generation: 0 };
    } else if (sql.includes("previous_iv = document_iv")) {
      const row = fixture.row;
      row.previous_iv = row.document_iv;
      row.previous_ciphertext = row.document_ciphertext;
      [row.revision, row.document_iv, row.document_ciphertext] = args;
      row.deleted_at = null;
    } else if (sql.includes("unlock_generation = unlock_generation + 1")) {
      fixture.row.unlock_generation++;
      if (sql.includes("deleted_at = CURRENT_TIMESTAMP")) fixture.row.deleted_at = new Date();
    } else throw new Error("Unexpected query");
  });
  id = crypto.randomUUID();
  path = "/" + id;
  const keys = await createCollectionKeys(id, passphrase);
  key = keys.key;
  const document = await sealCollectionDocument(key, id, 1, model, keys.keySlots);
  const signature = await signCollectionAction(key, { id, keySlots: keys.keySlots, revision: 1 }, "create", null, document);
  record = (await request(app).post("/").send({ id, keySlots: keys.keySlots, document, signature }).expect(201)).body;
  expect(JSON.stringify(record.keySlots)).toBe(JSON.stringify(keys.keySlots));
  expect(record.keySlots.version).toBe(3);
});

describe("encrypted collection authorization", () => {
  it("requires a session-bound collection signature and revokes grants and challenges on lock", async () => {
    expect(record.grant).toBeUndefined();
    record = await open();
    expect(record.grant).toBeUndefined();
    key = await unlockCollectionKey(record, passphrase);
    const { challenge, revision } = record;
    const signature = await proof("unlock", challenge);
    const unlock = (signature) => request(app).post(path + "/unlock").send({ challenge, revision, signature });
    await unlock(await proof("delete", challenge)).expect(403);
    fixture.sessionId = "ses_two";
    await unlock(signature).expect(403);
    fixture.sessionId = "ses_one";
    const grant = await authorize();
    const lock = { revision, grant, signature: await proof("lock", grant) };
    await request(app).delete(path).send(lock).expect(403);
    await request(app).post(path + "/lock").send(lock).expect(204);
    await unlock(signature).expect(403);
    await request(app).delete(path).send({ revision, grant, signature: await proof("delete", grant) }).expect(403);
    expect(fixture.row.deleted_at).toBeUndefined();
  });

  it("binds writes to the exact document and keeps one previous revision across retries", async () => {
    const grant = await authorize();
    const document = await sealCollectionDocument(key, id, 2, { ...model, title: "New" }, record.keySlots);
    const data = { grant, revision: 1, document, signature: await proof("update", grant, document) };
    await request(app).patch(path).send({ ...data, signature: undefined }).expect(400);
    await request(app).patch(path).send({ ...data, document: record.document }).expect(403);
    await request(app).patch(path).send(data).expect(200);
    await request(app).patch(path).send(data).expect(200);
    const previous = await open(true);
    expect(previous).toMatchObject({ revision: 1, headRevision: 2 });
    expect(await openCollectionDocument(key, previous)).toEqual(model);
    expect((await openCollectionDocument(key, await open())).title).toBe("New");
  });

  it("preserves a signed deletion until explicit recovery using a fresh grant", async () => {
    let grant = await authorize();
    await request(app).delete(path).send({ grant, revision: 1, signature: await proof("delete", grant) }).expect(204);
    expect(fixture.stepUp.mock.calls.at(-1).slice(-2)).toEqual(["encrypted-collection-delete", id]);
    record = await open();
    expect(record.deleted).toBe(true);
    grant = await authorize();
    const document = await sealCollectionDocument(key, id, 2, await openCollectionDocument(key, record), record.keySlots);
    await request(app).patch(path).send({
      grant, revision: 1, restore: true, document, signature: await proof("restore", grant, document)
    }).expect(200);
    expect((await open()).deleted).toBe(false);
  });

  it("exports only the public point and rejects a v3 document presented as a legacy record", async () => {
    const backup = parseCollectionBackup(await exportCollectionBackup(key, record, model));
    expect(backup.keySlots.signing).toEqual({ publicKey: record.keySlots.signing.publicKey });
    fixture.row.key_slots = JSON.stringify({ version: 1, password: backup.keySlots.password, passkey: null });
    const legacy = await open();
    expect(legacy.legacy).toBe(true);
    expect(legacy.challenge).toBeUndefined();
    await expect(unlockCollectionKey(legacy, passphrase)).rejects.toThrow();
    await expect(openCollectionDocument(key, legacy)).rejects.toThrow();
    const signature = await proof("create", null, record.document);
    await request(app).post("/").send({ id, keySlots: record.keySlots, document: record.document, signature }).expect(409);
  });
});
