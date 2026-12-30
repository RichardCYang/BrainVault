import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { parseHTML } from "linkedom";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { checkPageStorageGrowth } from "../src/lib/workspace-storage.js";
import { getBlockAccess, getPageAccess, toAccessPayload } from "../src/lib/page-access.js";
import { createValidatedYjsDocument, InvalidYjsUpdateError } from "../src/lib/yjs-validation.js";
import { canPreviewAttachment, inspectAttachmentUpload, inspectAttachmentImage, inspectStoredAttachmentContent } from "../src/lib/attachments.js";
import { assertSharedUploadCapacity } from "../src/lib/page-resource-limits.js";
import { reserveBackupResourceIds } from "../src/lib/backup-resource-owners.js";
import { dataExportConcurrencyLimit, finishDataExportProcessing } from "../src/middleware/data-rate-limit.js";
import { abortOnIdleStream } from "../src/lib/stream-idle-timeout.js";
import { assertBackupShardCounts, importUserDataBackup } from "../src/lib/data-transfer.js";
import { backupShardRowLimits } from "../src/lib/data-transfer-limits.js";
import { pageCoverUrlSchema, backupPageCoverUrlSchema, toPublicPageCoverUrl } from "../src/lib/page-cover.js";
import { iconMutationValueSchema } from "../src/lib/icon-value.js";
import { collaborationRouter } from "../src/routes/collaboration.routes.js";
import { sanitizeRenderedHtml } from "../src/lib/markdown.js";
import { renderServerBlockHtml } from "../public/rendered-html-sanitizer.js";
import { createCollaborationBlockId } from "../public/collaboration.js";
import { collaborationBlockPrefix } from "../src/lib/collaboration-block-reservations.js";
import { revokeAuthSession } from "../src/lib/auth-sessions.js";
import { expandIpv6, isPrivateAddress } from "../src/lib/network-address.js";

const state = vi.hoisted(() => ({ queryOne: vi.fn(), charge: vi.fn() }));
vi.mock("../src/lib/db.js", () => ({ db: { queryOne: state.queryOne }, transaction: vi.fn() }));
vi.mock("../src/middleware/auth.js", async (original) => ({
  ...await original(),
  requireAuth(req, _res, next) {
    req.user = { id: "usr_editor", username: "editor" };
    next();
  }
}));
vi.mock("../src/middleware/workspace-read-limits.js", async (original) => ({
  ...await original(), reserveMediaDownload: state.charge
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("collaboration and display boundaries", () => {
  it("generates fresh IDs in the server-assigned namespace", () => {
    const prefix = collaborationBlockPrefix("owner", "page");
    const id = createCollaborationBlockId(prefix);
    expect(id).toMatch(/^blk_[a-f0-9]{24}_[a-f0-9]{32}$/);
    expect(id.startsWith(prefix)).toBe(true);
    expect(createCollaborationBlockId(prefix)).not.toEqual(id);
    expect(() => createCollaborationBlockId("")).toThrow();
  });

  it("accepts local page covers and preserves old remote URLs only in backups", () => {
    const local = "/img/default_cover/coverimg1.png";
    const old = "https://example.org/cover.png";
    expect(pageCoverUrlSchema.parse(local)).toBe(local);
    expect(toPublicPageCoverUrl("pag_a", local, 1)).toBe(local);
    expect(pageCoverUrlSchema.safeParse(old).success).toBe(false);
    expect(backupPageCoverUrlSchema.parse(old)).toBe(old);
    expect(toPublicPageCoverUrl("pag_a", old, 1)).toBeNull();
  });

  it("limits server and client span styles to hex colors, grid columns and percentage widths", () => {
    const { document, Element, Node } = parseHTML("<html><body><div></div></body></html>");
    vi.stubGlobal("document", document);
    vi.stubGlobal("Element", Element);
    vi.stubGlobal("Node", Node);
    const target = document.querySelector("div");
    const html = '<span style="color:#abcdef;grid-column:2 / span 3;width:35%;height:20px;position:fixed">note</span>'
      + '<span style="color:red;width:101%;grid-column:auto">other</span><p style="width:20%">p</p>';
    for (const input of [html, sanitizeRenderedHtml(html)]) {
      if (input !== html) expect(input).not.toMatch(/position|height|101%|auto|red/);
      renderServerBlockHtml(target, input);
      const [first, second, third] = target.children;
      expect(first.getAttribute("style")).toBe("color: #abcdef; grid-column: 2 / span 3; width: 35%");
      expect(second.hasAttribute("style")).toBe(false);
      expect(third.hasAttribute("style")).toBe(false);
    }
  });

  it("filters page icon URLs on both sides and keeps supported accordion icons", () => {
    const { document, Element, Node } = parseHTML("<html><body><div></div></body></html>");
    vi.stubGlobal("document", document);
    vi.stubGlobal("Element", Element);
    vi.stubGlobal("Node", Node);
    const target = document.querySelector("div");
    for (const value of ["image:/api/pages/p/icon", "image: /api/pages/p/icon", "image:/upload/icons/u/i.png", "icon:star", "✅"]) {
      const html = `<span class="rendered-accordion-item-icon" data-icon-value="${value}"></span>`;
      const allowed = !value.includes("/api/");
      expect(sanitizeRenderedHtml(html).includes("data-icon-value")).toBe(allowed);
      renderServerBlockHtml(target, html);
      expect(target.firstElementChild.hasAttribute("data-icon-value")).toBe(allowed);
    }
  });

  it("revokes and disconnects the same canonical device session", async () => {
    const execute = vi.fn().mockResolvedValue({ affectedRows: 1 });
    const id = await revokeAuthSession("owner", "SES_AaBb", 1, { execute });
    expect(id).toBe("ses_aabb");
    expect(execute.mock.calls[0][1][0]).toBe(id);
  });

  it("removes zone IDs consistently from both IPv6 address forms", () => {
    for (const address of ["fe80::1", "::ffff:192.168.1.1"]) {
      expect(expandIpv6(address + "%eth0")).toEqual(expandIpv6(address));
      expect(isPrivateAddress(address + "%eth0")).toBe(true);
    }
  });
});

it("requires the stored ID spelling before returning access or using a filesystem key", async () => {
  const client = { queryOne: vi.fn().mockResolvedValue({ id: "pag_Ab" }) };
  await expect(getPageAccess("pag_ab", "usr_owner", client)).rejects.toMatchObject({ statusCode: 404 });
  client.queryOne.mockResolvedValue({ id: "blk_Ab" });
  await expect(getBlockAccess("blk_ab", "usr_owner", client)).rejects.toMatchObject({ statusCode: 404 });
  expect(client.queryOne).toHaveBeenCalledTimes(2);
  const access = { role: "EDITOR", scope: "PAGE", collectionId: "pag_private", page: { is_collection: 0 } };
  expect(toAccessPayload(access).collectionId).toBeNull();
  expect(toAccessPayload({ ...access, scope: "COLLECTION" }).collectionId).toBe("pag_private");
});

describe("Yjs value budgets", () => {
  const validate = (values) => {
    const doc = new Y.Doc();
    try {
      doc.getArray("values").insert(0, values);
      return createValidatedYjsDocument([Y.encodeStateAsUpdate(doc)], 6 * 1024 * 1024);
    } finally {
      doc.destroy();
    }
  };
  it("round trips the supported scalar and container tags", () => {
    const values = [{ label: "메모", cells: [true, false, null, -3, 1.25, Math.PI, 2n] }, new Uint8Array([1, 2])];
    const result = validate(values);
    expect(result.getArray("values").toJSON()).toEqual(values);
    result.destroy();
  });
  it("bounds depth, width and total values across one update", () => {
    const nested = Array.from({ length: 33 }).reduce((v) => [v], true);
    expect(() => validate([nested])).toThrow(InvalidYjsUpdateError);
    expect(() => validate([Array(10_001).fill(1)])).toThrow(InvalidYjsUpdateError);
    expect(() => validate(Array(10).fill(Array(10_000).fill(null)))).toThrow(InvalidYjsUpdateError);
  });
});

it("inspects image uploads, inferred types, restored files and legacy previews", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bv-images-"));
  const path = join(dir, "note.png");
  try {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlR0y8AAAAASUVORK5CYII=", "base64");
    await writeFile(path, png);
    await expect(inspectAttachmentUpload(path, "note.png", "application/octet-stream"))
      .resolves.toMatchObject({ mimeType: "image/png" });
    png.writeUInt32BE(8193, 16);
    await writeFile(path, png);
    for (const type of ["image/png", "application/octet-stream"]) {
      await expect(inspectStoredAttachmentContent(path, type)).rejects.toMatchObject({ code: "IMAGE_DIMENSIONS_NOT_ALLOWED" });
    }
    const handle = await open(path, "r");
    try {
      await expect(inspectAttachmentImage(handle, "image/png", png.length)).rejects.toMatchObject({ code: "IMAGE_DIMENSIONS_NOT_ALLOWED" });
    } finally {
      await handle.close();
    }
    expect(canPreviewAttachment("image/bmp")).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([[4999, 0, true], [4998, 1, true], [5000, 0, false], [4999, 1, false]])(
  "includes %i SQL and %i pending blocks before accepting an upload", async (stored, pending, allowed) => {
    const client = { queryOne: vi.fn().mockResolvedValueOnce({ total: stored }).mockResolvedValueOnce({ total: pending }) };
    const result = assertSharedUploadCapacity(client, "pag_note");
    if (allowed) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toMatchObject({ code: "SHARED_PAGE_BLOCK_LIMIT_EXCEEDED" });
    for (const [sql] of client.queryOne.mock.calls) expect(sql).toContain("FOR UPDATE");
  }
);

it("keeps a slot for a different account during slow delivery and releases both on completion", () => {
  const admit = (id) => {
    const res = Object.assign(new EventEmitter(), { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() });
    const next = vi.fn();
    dataExportConcurrencyLimit({ user: { id } }, res, next);
    return { res, next };
  };
  const first = admit("one");
  finishDataExportProcessing(first.res);
  expect(admit("one").res.status).toHaveBeenCalledWith(429);
  const second = admit("two");
  expect(second.next).toHaveBeenCalledOnce();
  expect(admit("three").res.status).toHaveBeenCalledWith(503);
  first.res.emit("close");
  second.res.emit("finish");
  finishDataExportProcessing(second.res);
});

it("checks sustained transfer progress over a full window", () => {
  vi.useFakeTimers();
  const abort = vi.fn();
  const stop = abortOnIdleStream(() => performance.now(), abort, 8192);
  vi.advanceTimersByTime(25_000);
  expect(abort).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10_000);
  expect(abort).toHaveBeenCalledOnce();
  stop();
});

it("bounds every sharded section cumulatively and preserves larger v7 workspaces", () => {
  const budget = 16 * 1024 * 1024;
  for (const [section, limit] of Object.entries(backupShardRowLimits(budget))) {
    const shards = [{ section, rows: limit - 1 }, { section, rows: 1 }];
    expect(() => assertBackupShardCounts(shards, budget)).not.toThrow();
    expect(() => assertBackupShardCounts([...shards, { section, rows: 1 }], budget)).toThrow();
  }
  expect(() => assertBackupShardCounts([{ section: "blocks", rows: 50_001 }], 64 * 1024 * 1024)).not.toThrow();
});

it("stops a cancelled restore before reading files or opening a transaction", async () => {
  await expect(importUserDataBackup("owner", "unused.zip", {}, undefined, { cancelled: () => true }))
    .rejects.toMatchObject({ code: "REQUEST_ABORTED" });
});

it("keeps recovery HEAD metadata-only and charges before fetching a GET body", async () => {
  const app = express().use(collaborationRouter);
  const payload = Buffer.from("note");
  const id = "rec_note";
  const info = { id, kind: "DIRECT_DRAFT", payload_sha256: createHash("sha256").update(payload).digest("hex"), payload_bytes: 4 };
  const path = "/recovery/candidates/" + id;
  state.queryOne.mockResolvedValue(info);
  await request(app).head(path).expect(200).expect("Content-Length", "4");
  expect(state.queryOne).toHaveBeenCalledOnce();
  expect(state.queryOne.mock.calls[0][0]).toContain("OCTET_LENGTH(payload)");
  expect(state.charge).not.toHaveBeenCalled();
  state.queryOne.mockResolvedValueOnce(info).mockResolvedValueOnce({ ...info, payload });
  await request(app).get(path).expect(200).expect(payload);
  expect(state.charge).toHaveBeenCalledWith("usr_editor", 4, expect.anything());
  expect(state.charge.mock.invocationCallOrder[0]).toBeLessThan(state.queryOne.mock.invocationCallOrder[2]);
  expect(state.queryOne.mock.calls[2][1]).toEqual([id, "usr_editor", info.payload_sha256, 4]);
  state.charge.mockRejectedValueOnce(Object.assign(new Error("Budget exhausted"), { status: 429 }));
  app.use((error, _req, res, _next) => res.sendStatus(error.status));
  await request(app).get(path).expect(429);
  expect(state.queryOne).toHaveBeenCalledTimes(4);
});

it("counts new block reservations once and rejects excess growth inside the writing transaction", async () => {
  const client = { query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() };
  client.query.mockResolvedValue([{ resource_id: "old" }]);
  await reserveBackupResourceIds(client, "owner", "block", ["old", "old"], "editor");
  expect(client.execute).toHaveBeenCalledOnce();
  client.queryOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ owner_id: "owner" });
  await expect(reserveBackupResourceIds(client, "owner", "block", ["new", "old"], "owner"))
    .rejects.toMatchObject({ code: "WORKSPACE_STORAGE_LIMIT" });
  expect(client.execute.mock.calls.at(-1)[1]).toEqual(["owner", 1]);
});

it("rejects control characters and accepts local icons", () => {
  for (const character of ["\r", "\n", "\t"]) {
    expect(iconMutationValueSchema.safeParse(`image:htt${character}ps://example.com/a.png`).success).toBe(false);
  }
  expect(iconMutationValueSchema.safeParse("icon:book").success).toBe(true);
});

it("charges a newly allocated tag even when the page link count stays the same", async () => {
  function check(delta) {
    const client = {
      queryOne: vi.fn()
        .mockResolvedValueOnce({ id: "owner" })
        .mockResolvedValueOnce({ content_bytes: 1200, history_bytes: 500 })
        .mockResolvedValueOnce({ content: Number.MAX_SAFE_INTEGER, history: 500, page_content: 1200, page_history: 500 }),
      execute: vi.fn()
    };
    return checkPageStorageGrowth(client, "page", false, delta);
  }
  await expect(check(1)).rejects.toMatchObject({ code: "WORKSPACE_STORAGE_LIMIT" });
  await expect(check(0)).resolves.toBeUndefined();
  await expect(check(-1)).resolves.toBeUndefined();
});

it("honors the internal documentation opt-in only outside production", async () => {
  try {
    for (const [name, value] of Object.entries({
      SERVE_INTERNAL_DOCS: "true", HTTPS_MODE: "proxy", TRUST_PROXY_ADDRESSES: "loopback",
      PUBLIC_ORIGIN: "https://notes.example", WEBAUTHN_ORIGIN: "https://notes.example",
      CORS_ORIGIN: "https://notes.example", WEBAUTHN_RP_ID: "notes.example",
      JWT_SECRET: "example-jwt".repeat(4), MFA_ENCRYPTION_KEY: "example-mfa".repeat(4),
      DATABASE_URL: "mariadb://app:fixture-only@127.0.0.1/test"
    })) vi.stubEnv(name, value);
    for (const mode of ["production", "development"]) {
      vi.stubEnv("NODE_ENV", mode);
      vi.resetModules();
      const { env } = await import("../src/config/env.js");
      expect(env.SERVE_INTERNAL_DOCS).toBe(mode === "development");
    }
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});
