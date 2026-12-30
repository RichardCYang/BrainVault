import { rm, stat } from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  blocks: new Map<string, Record<string, unknown>>(),
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn()
}));

vi.mock("../src/lib/db.js", () => ({
  db: {
    query: database.query,
    queryOne: database.queryOne,
    execute: database.execute
  },
  transaction: async (fn: (client: unknown) => unknown) =>
    fn({ query: database.query, queryOne: database.queryOne, execute: database.execute })
}));

import { createApp } from "../src/app.js";
import { signAuthToken } from "../src/lib/auth.js";
import { attachmentUploadRoot, getAttachmentFilePath } from "../src/lib/attachments.js";
import { assertLosslessAttachmentMetadata } from "../src/lib/attachment-metadata-integrity.js";

const user = {
  id: "usr_attachment_test",
  username: "attachment-test",
  name: "Attachment Test",
  password_hash: "unused",
  attachment_generation: 1,
  auth_version: 1,
  created_at: "2026-07-14T00:00:00.000Z",
  updated_at: "2026-07-14T00:00:00.000Z"
};
const page = {
  id: "pag_attachment_test",
  title: "Attachments",
  icon: null,
  cover_url: null,
  is_archived: 0,
  owner_id: user.id,
  parent_page_id: null,
  edit_version: 1,
  content_version: 1,
  created_at: "2026-07-14T00:00:00.000Z",
  updated_at: "2026-07-14T00:00:00.000Z"
};
const token = signAuthToken({ sub: user.id, username: user.username, authVersion: 1 });
const collaborationState = {
  page_id: page.id,
  document_epoch: "epoch_attachment_test",
  materialized_update_id: 0,
  materialization_version: 0
};
let shareCount = 0;

beforeEach(async () => {
  shareCount = 0;
  page.content_version = 1;
  database.blocks.clear();
  database.query.mockReset();
  database.queryOne.mockReset();
  database.execute.mockReset();
  await rm(path.join(attachmentUploadRoot, user.id), { recursive: true, force: true });

  database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("FROM user_auth_sessions")) return { id: params[0], needs_touch: 0 };
    if (sql.includes("AS access_share_generation")) {
      return { ...page, attachment_generation: user.attachment_generation, access_share_generation: null };
    }
    if (sql.includes("SELECT u.id FROM users u JOIN pages p")) return user;
    if (sql.includes("AS page_content")) return { content: 1024, history: 256, page_content: 1024, page_history: 256 };
    if (sql.includes("COUNT(*) AS share_count FROM page_shares")) return { share_count: shareCount };
    if (sql.includes("FROM page_collaboration_state")) return collaborationState;
    if (sql.includes("COUNT(*) AS total FROM blocks WHERE page_id = ?")) return { total: database.blocks.size };
    if (sql.includes("COUNT(*) AS total FROM pending_collaboration_blocks")) return { total: 0 };
    if (sql.includes("FROM users WHERE id = ?")) return user;
    if (sql.includes("FROM pages WHERE id = ?")) return page;
    if (sql.includes("SELECT sort_order FROM blocks")) return undefined;
    if (sql.includes("INNER JOIN pages p") || sql.includes("SELECT * FROM blocks WHERE id = ?")) {
      return database.blocks.get(String(params[0]));
    }
    if (sql.includes("SELECT id FROM blocks WHERE id = ? AND page_id = ?")) {
      return database.blocks.has(String(params[0])) ? { id: params[0] } : undefined;
    }
    return undefined;
  });

  database.query.mockImplementation(async (sql: string) => {
    if (sql.includes("SELECT id FROM users WHERE id IN")) return [user];
    if (sql.includes("SELECT user_id FROM page_shares")) return shareCount ? [{ user_id: "usr_editor" }] : [];
    if (sql.includes("SELECT * FROM blocks WHERE page_id = ?")) return [...database.blocks.values()];
    return [];
  });

  database.execute.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("SET content_version = content_version + 1")) {
      page.content_version = Number(page.content_version) + 1;
    } else if (sql.includes("INSERT INTO blocks")) {
      const [id, pageId, parentBlockId, markdown, htmlCache, sortOrder, metadata] = params;
      database.blocks.set(String(id), {
        id,
        page_id: pageId,
        parent_block_id: parentBlockId,
        type: "ATTACHMENT",
        markdown,
        html_cache: htmlCache,
        checked: 0,
        sort_order: sortOrder,
        metadata,
        edit_version: 1,
        created_at: "2026-07-14T00:00:00.000Z",
        updated_at: "2026-07-14T00:00:00.000Z"
      });
    } else if (sql.includes("DELETE FROM blocks WHERE id = ?")) {
      database.blocks.delete(String(params[0]));
    }
    return { affectedRows: 1 };
  });
});

afterAll(async () => {
  await rm(path.join(attachmentUploadRoot, user.id), { recursive: true, force: true });
});

describe("Attachment routes", () => {
  it("uploads, downloads, and deletes a privately stored attachment", async () => {
    const upload = await request(createApp())
      .post(`/api/pages/${page.id}/attachments`)
      .set("Authorization", `Bearer ${token}`)
      .field("sortOrder", "0")
      .field("basePageContentVersion", "1")
      .attach("file", Buffer.from("private attachment contents"), {
        filename: "report.txt",
        contentType: "text/plain"
      })
      .expect(201);

    expect(upload.body.block.type).toBe("ATTACHMENT");
    expect(upload.body.block.markdown).toBe("report.txt");
    expect(upload.body.pageContentVersion).toBe(2);
    expect(upload.body.pageContentVersionAuthoritative).toBe(true);
    expect(page.content_version).toBe(2);
    expect(upload.body.block.metadata.attachment).toMatchObject({
      originalName: "report.txt",
      mimeType: "text/plain",
      size: 27
    });

    const blockId = upload.body.block.id as string;
    await expect(stat(getAttachmentFilePath(user.id, blockId))).resolves.toMatchObject({});

    const download = await request(createApp())
      .get(`/api/blocks/${blockId}/attachment`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);

    expect(download.headers["content-disposition"]).toContain("attachment");
    expect(download.headers["content-disposition"]).toContain("report.txt");
    expect(download.headers["x-content-type-options"]).toBe("nosniff");
    expect(download.headers["content-security-policy"]).toContain("sandbox");
    expect(download.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(download.text).toBe("private attachment contents");

    await request(createApp())
      .delete(`/api/blocks/${blockId}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ mutationId: "delete_attachment", expectedVersions: [{ id: blockId, version: upload.body.block.version }] })
      .expect(204);

    await expect(stat(getAttachmentFilePath(user.id, blockId))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("allows the canonical attachment upload path while a page participates in collaboration", async () => {
    shareCount = 1;
    const base = "a".repeat(254);
    const contents = Buffer.from("collaborative attachment");

    const response = await request(createApp())
      .post(`/api/pages/${page.id}/attachments`)
      .set("Authorization", `Bearer ${token}`)
      .field("basePageContentVersion", "1")
      .attach("file", contents, {
        filename: base + ".txt",
        contentType: "text/plain"
      })
      .expect(201);

    expect(response.body.block).toMatchObject({
      type: "ATTACHMENT",
      markdown: base,
      metadata: { attachment: { originalName: base, mimeType: "text/plain", size: contents.length } }
    });
    const stored = database.blocks.get(response.body.block.id);
    expect(assertLosslessAttachmentMetadata(stored?.metadata, contents.length)).toEqual(response.body.block.metadata.attachment);
    const download = await request(createApp()).get(`/api/blocks/${response.body.block.id}/attachment`)
      .set("Authorization", `Bearer ${token}`).expect(200);
    expect(download.text).toBe(contents.toString());
    expect(response.body.pageContentVersion).toBe(2);
    expect(response.body.pageContentVersionAuthoritative).toBe(true);
    expect(database.blocks.size).toBe(1);
  });

  it("rejects active web attachment names and media types", async () => {
    const response = await request(createApp())
      .post(`/api/pages/${page.id}/attachments`)
      .set("Authorization", `Bearer ${token}`)
      .attach("file", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), {
        filename: "payload.svg",
        contentType: "image/svg+xml"
      })
      .expect(415);

    expect(response.body.error.code).toBe("ATTACHMENT_FILENAME_NOT_ALLOWED");
    expect(database.blocks.size).toBe(0);
  });

  it("rejects a declared safe media type when the file signature does not match", async () => {
    const response = await request(createApp())
      .post(`/api/pages/${page.id}/attachments`)
      .set("Authorization", `Bearer ${token}`)
      .attach("file", Buffer.from("not actually a png"), {
        filename: "fake.png",
        contentType: "image/png"
      })
      .expect(415);

    expect(response.body.error.code).toBe("ATTACHMENT_CONTENT_TYPE_MISMATCH");
    expect(database.blocks.size).toBe(0);
  });
});
