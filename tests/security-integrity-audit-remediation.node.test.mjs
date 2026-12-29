import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { deflateRawSync } from "node:zlib";

process.env.NODE_ENV ??= "test";

const { pool } = await import("../src/lib/db.js");
after(async () => {
  await pool.end().catch(() => undefined);
});

const { createCollectionKeys, sealCollectionDocument } = await import("../public/encrypted-collection-crypto.js");
const { deviceCollectionKeys } = await import("../public/encrypted-collection-device.js");
const { fetchDatabaseUrlPreviewWithFallback } = await import("../src/lib/bookmark.js");
const { ApiError } = await import("../src/lib/http.js");
const { admitPageProjection } = await import("../src/lib/page-resource-limits.js");
const { normalizeTotpBlockIpAddress } = await import("../src/lib/totp-ip-block.js");
const { crc32, readZipDirectory } = await import("../src/lib/zip.js");
const {
  attachmentUploadConcurrencyLimit,
  beginAttachmentUploadProcessing
} = await import("../src/middleware/attachment-rate-limit.js");
const {
  beginDataImportProcessing,
  dataExportConcurrencyLimit,
  dataImportConcurrencyLimit
} = await import("../src/middleware/data-rate-limit.js");
const { errorHandler } = await import("../src/middleware/error.js");
const { buildHttpsRedirectUrl } = await import("../src/middleware/https.js");

const readProjectFile = (relativePath) =>
  readFile(new URL(`../${relativePath}`, import.meta.url), "utf8").then((text) => text.replace(/\r\n/g, "\n"));

test("concurrency admission gates do not leak slots when client disconnects early", () => {
  const abortedReq = Object.assign(new EventEmitter(), {
    aborted: true,
    destroyed: false,
    ip: "203.0.113.44",
    user: { id: "usr_early_abort" }
  });
  const closedRes = Object.assign(new EventEmitter(), {
    closed: true,
    destroyed: true,
    writableEnded: false,
    setHeader() {},
    status() { return this; },
    json() { return this; },
    end() { return this; }
  });

  let nextCalled = false;
  admitPageProjection(abortedReq, closedRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);

  dataExportConcurrencyLimit(abortedReq, closedRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);

  dataImportConcurrencyLimit(abortedReq, closedRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);

  attachmentUploadConcurrencyLimit(abortedReq, closedRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);

  // Subsequent healthy requests for the exact same user must be admitted cleanly,
  // even when Node's IncomingMessage autoDestroy marked req.destroyed=true after a 0-byte GET stream.
  const liveReq = Object.assign(new EventEmitter(), {
    aborted: false,
    destroyed: true,
    socket: { destroyed: false },
    ip: "203.0.113.44",
    user: { id: "usr_early_abort" }
  });
  const makeLiveRes = () =>
    Object.assign(new EventEmitter(), {
      closed: false,
      destroyed: false,
      writableEnded: false,
      setHeader() {},
      status() { return this; },
      json() { return this; },
      end() { return this; }
    });

  const projRes = makeLiveRes();
  let projError = null;
  admitPageProjection(liveReq, projRes, (err) => { projError = err ?? null; });
  assert.equal(projError, null);
  projRes.end();
  projRes.emit("finish");

  assert.throws(
    () => beginDataImportProcessing(closedRes),
    (err) => err instanceof ApiError && err.statusCode === 400 && err.code === "REQUEST_ABORTED"
  );
  assert.throws(
    () => beginAttachmentUploadProcessing(closedRes),
    (err) => err instanceof ApiError && err.statusCode === 400 && err.code === "REQUEST_ABORTED"
  );
});

test("errorHandler delegates when headersSent and maps malformed URI/stream/body errors to 4xx", () => {
  const makeRes = (overrides = {}) => {
    const state = { statusCode: 200, payload: null };
    return Object.assign(new EventEmitter(), {
      headersSent: false,
      closed: false,
      destroyed: false,
      status(code) { state.statusCode = code; return this; },
      json(body) { state.payload = body; return this; },
      state,
      ...overrides
    });
  };

  let delegated = null;
  const sentRes = makeRes({ headersSent: true });
  const boom = new Error("late stream failure");
  errorHandler(boom, {}, sentRes, (err) => { delegated = err; });
  assert.equal(delegated, boom);
  assert.equal(sentRes.state.payload, null);

  const closedRes = makeRes({ closed: true });
  errorHandler(new Error("after close"), {}, closedRes, () => { throw new Error("should not delegate"); });
  assert.equal(closedRes.state.payload, null);

  const cases = [
    [new URIError("URI malformed"), 400, "INVALID_REQUEST_URI"],
    [{ type: "encoding.unsupported" }, 415, "UNSUPPORTED_MEDIA_ENCODING"],
    [{ type: "parameters.too.many" }, 413, "REQUEST_BODY_TOO_LARGE"],
    [{ code: "Z_DATA_ERROR" }, 400, "BAD_REQUEST_BODY"],
    [{ status: 416 }, 416, "RANGE_NOT_SATISFIABLE"]
  ];
  for (const [err, expectedStatus, expectedCode] of cases) {
    const res = makeRes();
    errorHandler(err, {}, res, () => {});
    assert.equal(res.state.statusCode, expectedStatus);
    assert.equal(res.state.payload?.error?.code, expectedCode);
  }
});

test("buildHttpsRedirectUrl safely handles malformed protocol-relative URLs without throwing", () => {
  assert.equal(buildHttpsRedirectUrl("https://notes.example.com", "//%"), "https://notes.example.com/");
  assert.equal(buildHttpsRedirectUrl("https://notes.example.com", "//[::1"), "https://notes.example.com/");
  assert.equal(
    buildHttpsRedirectUrl("https://notes.example.com", "//attacker.example/escape?x=1"),
    "https://notes.example.com/escape?x=1"
  );
});

test("normalizeTotpBlockIpAddress canonicalizes mapped IPv4, preserves ::1, and buckets public and local IPv6 by /64", () => {
  assert.equal(normalizeTotpBlockIpAddress("::FFFF:203.0.113.9"), "203.0.113.9");
  assert.equal(normalizeTotpBlockIpAddress("::ffff:cb00:7109"), "203.0.113.9");
  assert.equal(normalizeTotpBlockIpAddress("::1"), "::1");
  for (const prefix of ["fc00", "fdff", "fe80", "febf"]) {
    assert.equal(normalizeTotpBlockIpAddress(prefix + ":a::1"), prefix + ":000a:0000:0000::");
    assert.equal(normalizeTotpBlockIpAddress(prefix + ":a::2"), prefix + ":000a:0000:0000::");
    assert.notEqual(normalizeTotpBlockIpAddress(prefix + ":b::1"), prefix + ":000a:0000:0000::");
  }
  assert.equal(normalizeTotpBlockIpAddress("2001:db8:abcd:1234::1"), "2001:0db8:abcd:1234::");
  assert.equal(
    normalizeTotpBlockIpAddress("2001:db8:abcd:1234:ffff:eeee:dddd:cccc"),
    "2001:0db8:abcd:1234::"
  );
});

test("sealCollectionDocument enforces structural schema validation symmetrically with openCollectionDocument", async () => {
  const id = crypto.randomUUID();
  const { key, keySlots } = await createCollectionKeys(id, "correct-horse-battery-staple");
  await assert.rejects(
    () => sealCollectionDocument(key, id, 1, { title: "Vault", notes: "corrupted-non-array" }, keySlots),
    /Invalid encrypted collection content/
  );
  await assert.rejects(
    () => sealCollectionDocument(key, id, 1, { title: "Vault", notes: [{ id: "not-a-uuid", title: "T", body: "B" }] }, keySlots),
    /Invalid encrypted note/
  );
});

test("collection revisions only advance and stay scoped to the account and collection", async () => {
  const stored = new Map();
  const previous = globalThis.indexedDB;
  globalThis.indexedDB = {
    open() {
      const open = { result: { close() {}, transaction(name, mode) {
        assert.equal(mode, "readwrite");
        const transaction = { objectStore: () => ({
          get(key) {
            const request = { result: stored.get(key) };
            queueMicrotask(() => {
              request.onsuccess();
              transaction.oncomplete();
            });
            return request;
          },
          put(value, key) { stored.set(key, value); }
        }) };
        return transaction;
      } } };
      queueMicrotask(() => open.onsuccess());
      return open;
    }
  };
  try {
    const observe = deviceCollectionKeys.observeRevision;
    const target = ["usr_a", "enc_1"];
    stored.set(JSON.stringify(target), "device-key");
    assert.equal(await observe(target, 5), true);
    assert.equal(await observe(target, 5), true);
    assert.equal(await observe(target, 2), false);
    assert.equal(await observe(target, 3), false);
    assert.equal(await observe(["usr_b", "enc_1"], 1), true);
    assert.equal(await observe(["usr_a", "enc_2"], 1), true);
    const signed = { version: 2, signing: { publicKey: "public" } };
    assert.equal(await deviceCollectionKeys.observeFormat(target, signed), true);
    assert.equal(await deviceCollectionKeys.observeFormat(target, { version: 1 }), false);
    assert.equal(await deviceCollectionKeys.observeFormat(target, signed), true);
    assert.equal(stored.get(JSON.stringify(target)), "device-key");
  } finally {
    if (previous === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previous;
  }
});

test("device collection key store forgetAccount removes only the targeted account's wrapped keys", async () => {
  const keys = [
    JSON.stringify(["usr_a", "enc_1"]),
    JSON.stringify(["usr_a", "enc_2"]),
    JSON.stringify(["usr_a", "enc_1", "revision"]),
    JSON.stringify(["usr_a", "enc_1", "format"]),
    JSON.stringify(["usr_b", "enc_3"])
  ];
  const remaining = new Set(keys);
  const previousIndexedDb = globalThis.indexedDB;
  globalThis.indexedDB = {
    open() {
      const openReq = {};
      queueMicrotask(() => {
        openReq.result = {
          transaction() {
            const tx = {
              objectStore() {
                return {
                  delete(key) {
                    remaining.delete(key);
                  },
                  openKeyCursor() {
                    const req = {};
                    const snapshot = [...remaining];
                    let index = 0;
                    const step = () => {
                      queueMicrotask(() => {
                        if (index >= snapshot.length) {
                          req.result = null;
                          req.onsuccess?.();
                          tx.oncomplete?.();
                          return;
                        }
                        req.result = {
                          key: snapshot[index++],
                          continue: step
                        };
                        req.onsuccess?.();
                      });
                    };
                    step();
                    return req;
                  }
                };
              }
            };
            return tx;
          },
          close() {}
        };
        openReq.onsuccess?.();
      });
      return openReq;
    }
  };
  try {
    await deviceCollectionKeys.forgetAccount("usr_a");
    assert.deepEqual([...remaining], keys.slice(2));
  } finally {
    if (previousIndexedDb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previousIndexedDb;
  }
});

test("readZipDirectory rejects crafted archives with overlapping local headers", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "brainvault-zip-overlap-"));
  try {
    const name = Buffer.from("note.md");
    const data = Buffer.from("# Title\n\nBody");
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(name.length, 26);

    const makeCentralEntry = (entryName) => {
      const nameBuf = Buffer.from(entryName);
      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50, 0);
      entry.writeUInt16LE(20, 6);
      entry.writeUInt16LE(0x0800, 8);
      entry.writeUInt16LE(8, 10);
      entry.writeUInt32LE(checksum, 16);
      entry.writeUInt32LE(compressed.length, 20);
      entry.writeUInt32LE(data.length, 24);
      entry.writeUInt16LE(nameBuf.length, 28);
      entry.writeUInt32LE(0, 42); // Both central entries alias offset 0!
      return Buffer.concat([entry, nameBuf]);
    };

    const localChunk = Buffer.concat([localHeader, name, compressed]);
    const centralDir = Buffer.concat([makeCentralEntry("note.md"), makeCentralEntry("note.md")]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(2, 8);
    eocd.writeUInt16LE(2, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(localChunk.length, 16);

    const zipPath = path.join(dir, "aliased.zip");
    await writeFile(zipPath, Buffer.concat([localChunk, centralDir, eocd]));

    await assert.rejects(
      () => readZipDirectory(zipPath, { maxEntries: 10, maxCentralDirectoryBytes: 65536, allowStandardZip: true }),
      /ZIP entries overlap/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fetchDatabaseUrlPreviewWithFallback masks private IP literals identically to DNS-blocked private hosts", async () => {
  const result = await fetchDatabaseUrlPreviewWithFallback("http://127.0.0.1:8080/internal");
  assert.deepEqual(result, { title: "127.0.0.1", faviconUrl: "" });
});

test("defense-in-depth invariants remain wired across auth, E2EE, DB, search, collaboration, and sharing", async () => {
  const [
    appSource,
    dbSource,
    dbBootstrapSource,
    encryptedRoutes,
    searchRoutes,
    pageRoutes,
    blockRoutes,
    sharingRoutes,
    collabRoutes,
    materializationSource,
    workerSource,
    bookmarkSource
  ] = await Promise.all([
    readProjectFile("src/app.ts"),
    readProjectFile("src/lib/db.ts"),
    readProjectFile("src/lib/db-bootstrap.ts"),
    readProjectFile("src/routes/encrypted-collection.routes.ts"),
    readProjectFile("src/routes/search.routes.ts"),
    readProjectFile("src/routes/page.routes.ts"),
    readProjectFile("src/routes/block.routes.ts"),
    readProjectFile("src/routes/collection-sharing.routes.ts"),
    readProjectFile("src/routes/collaboration.routes.ts"),
    readProjectFile("src/lib/collaboration-materialization.ts"),
    readProjectFile("src/lib/collaboration-update-worker.ts"),
    readProjectFile("src/lib/bookmark.ts")
  ]);

  assert.match(appSource, /if \(!hasPlausibleAuthenticationCredential\(req\)\) return next\(\);/);
  assert.match(dbSource, /rollbackFailed = true/);
  assert.match(dbBootstrapSource, /redactBootstrapSqlError/);
  assert.ok(
    encryptedRoutes.indexOf("const existing = await readCollection(client, ownerId, id);") <
      encryptedRoutes.indexOf('consumeMfaStepUpIfRequired(client, ownerId, scope, stepUpToken, "encrypted-collection-create", id)'),
    "Idempotent replay lookup must precede one-time MFA step-up token consumption"
  );
  assert.match(encryptedRoutes, /writeGrantTtlMs = 30 \* 60_000/);
  assert.match(searchRoutes, /col_arch\.is_archived = 1/);
  assert.match(pageRoutes, /col_arch\.is_archived = 1/);
  assert.match(blockRoutes, /COLLECTION_BLOCKS_UNSUPPORTED/);
  assert.match(sharingRoutes, /COALESCE\(registration_approved, 1\) = 1/);
  assert.match(collabRoutes, /reserveMediaDownload/);
  assert.match(materializationSource, /createRepairValue\(parentBlockId, "parentBlockId"\)/);
  assert.match(workerSource, /ATTACHMENT_TYPE_IMMUTABLE/);
  assert.match(bookmarkSource, /new URL\(candidatePageUrl\)\.origin === response\.url\.origin/);
});
