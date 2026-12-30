import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn()
}));

vi.mock("../src/lib/db.js", () => ({
  db: database,
  transaction: async (fn: (client: unknown) => unknown) => fn(database)
}));

import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { signAuthToken } from "../src/lib/auth.js";
import { publishCustomIconForPage } from "../src/lib/custom-icons.js";
import { getPageAccess, toAccessPayload } from "../src/lib/page-access.js";
import { legacyAuthSessionCookieName } from "../src/lib/session-cookie-policy.js";

const owner = {
  id: "usr_share_owner", username: "share-owner", name: "Owner", avatar_data: null,
  preferred_language: "en", default_collection_icon: null, theme: "light" as const,
  password_hash: "unused", auth_version: 1, attachment_generation: 1,
  country_login_mode: "OFF",
  created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-01T00:00:00.000Z"
};
const admin = { ...owner, id: "usr_share_admin", username: "share-admin" };
const writer = { ...owner, id: "usr_share_writer", username: "share-writer" };
const reader = { ...owner, id: "usr_share_reader", username: "share-reader" };
const editor = { ...owner, id: "usr_private_editor", username: "private-editor" };
const outsider = { ...owner, id: "usr_share_outsider", username: "share-outsider" };
const users = [owner, admin, writer, reader, editor, outsider];
const page = {
  id: "pag_private_shares", title: "Shared document", icon: null, cover_url: null,
  cover_position_x: 50, cover_position_y: 50, is_archived: 0, is_collection: 0,
  owner_id: owner.id, parent_page_id: "pag_share_collection", edit_version: 1,
  content_version: 1, last_mutation_id: null, last_mutation_hash: null,
  created_at: owner.created_at, updated_at: owner.updated_at
};
const collection = { ...page, id: "pag_share_collection", is_collection: 1, parent_page_id: null };
const tag = { id: "tag_workspace", name: "project", created_at: "2026-06-01T00:00:00.000Z" };
const privateParent = { ...page, id: "pag_owner_private", parent_page_id: null };
const archivedParent = { ...privateParent, id: "pag_owner_archived", is_archived: 1 };
const inScopeArchivedParent = { ...page, id: "pag_shared_archived", is_archived: 1 };
const privateGeneration = "share_private_editor_generation";
const collectionGeneration = "cshare_admin_generation";
const permissions = new Map([[admin.id, "ADMIN"], [writer.id, "WRITE"], [reader.id, "READ"]]);
let directSharePresent = true;
let collectionShareCount = 3;
const cookieFor = (user: typeof owner) => `${legacyAuthSessionCookieName}=${signAuthToken({
  sub: user.id, username: user.username, authVersion: 1
})}`;
const isDirectShareList = (sql: string) => sql.includes("FROM page_shares ps") && sql.includes("INNER JOIN users u");

beforeEach(() => {
  page.is_archived = 0;
  directSharePresent = true;
  collectionShareCount = 3;
  vi.clearAllMocks();
  database.execute.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes("DELETE FROM page_shares")) directSharePresent = false;
    return { affectedRows: 1 };
  });
  database.query.mockReset().mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("FROM pages") && sql.includes("WHERE owner_id = ?") && sql.includes("FOR UPDATE")) {
      return [page, collection, privateParent, archivedParent, inScopeArchivedParent];
    }
    if (sql.includes("AS cursor_created_at")) {
      return [page, collection].map((target) => ({ ...target, cursor_created_at: target.created_at }));
    }
    if (sql.includes("FROM tags t")) return [tag];
    if (sql.includes("FROM page_tags pt")) return [{ page_id: page.id, ...tag }];
    if (sql.includes("SELECT pcm.page_id, pcm.collection_id")) {
      return [page, collection].map((target) => ({ page_id: target.id,
        collection_id: collection.id, collection_permission: permissions.get(String(params[0])) ?? null }));
    }
    if (sql.includes("FROM users") && sql.includes("WHERE id IN")) return users.filter((user) => params.includes(user.id));
    if (isDirectShareList(sql)) {
      expect(params).toEqual([owner.id, page.id, "", 51]);
      return directSharePresent ? [{ ...editor, permission: "EDIT", shared_at: owner.created_at, share_generation: privateGeneration }] : [];
    }
    if (sql.includes("FROM collection_shares cs") && sql.includes("INNER JOIN users u")) {
      return [{ ...admin, permission: "ADMIN", shared_at: owner.created_at,
        share_updated_at: owner.updated_at, share_generation: collectionGeneration }];
    }
    return [];
  });
  database.queryOne.mockReset().mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("SELECT * FROM tags WHERE owner_id = ? AND name = ?")) return tag;
    if (sql.includes("p.is_collection") && sql.includes("cs.permission AS collection_permission")) {
      const permission = permissions.get(String(params[0]));
      return { id: collection.id, owner_id: owner.id, attachment_generation: 1, is_collection: 1,
        collection_permission: permission ?? null, collection_share_generation: permission ? collectionGeneration : null,
        page_share_user_id: null };
    }
    if (sql.includes("SELECT id FROM users WHERE username")) return users.find((user) => user.username === params[0]);
    if (sql.includes("SELECT u.* FROM users u")) return users.find((user) => user.id === params[0]);
    if (sql.includes("SELECT ps.page_id FROM page_shares ps") && sql.includes("ps.shared_by = ?")) {
      return directSharePresent && params[0] === collection.id && params[1] === editor.id && params[2] === owner.id
        ? { page_id: page.id } : undefined;
    }
    if (sql.includes("SELECT generation, permission, shared_by FROM collection_shares")) {
      return { generation: collectionGeneration, permission: permissions.get(String(params[1])) ?? "WRITE", shared_by: admin.id };
    }
    if (sql.includes("FROM user_auth_sessions")) return { id: String(params[0]) };
    if (sql.includes("FROM users WHERE id = ?")) return users.find((user) => user.id === params[0]);
    if (sql.includes("FROM pages WHERE id = ?")) {
      return [page, collection].find((target) => target.id === params[0]);
    }
    if (sql.includes("SELECT COUNT(*) AS share_count")) return { share_count: collectionShareCount + Number(directSharePresent) };
    if (sql.includes("FROM page_collection_memberships")) {
      return [page, collection, inScopeArchivedParent].some((row) => params[0] === row.id)
        ? { collection_id: collection.id } : undefined;
    }
    if (sql.includes("FROM collection_shares")) {
      const permission = permissions.get(String(params[1]));
      return permission ? { permission, generation: collectionGeneration } : undefined;
    }
    if (sql.includes("FROM page_shares")) {
      return directSharePresent && params[0] === page.id && params[1] === editor.id ? { user_id: editor.id, generation: privateGeneration } : undefined;
    }
    if (sql.includes("cs.permission AS collection_permission")) {
      const actorId = String(params[0]);
      if (String(params[2]).toLowerCase() !== page.id) return undefined;
      return {
        id: page.id, owner_id: owner.id, attachment_generation: 1, collection_id: collection.id,
        collection_permission: permissions.get(actorId) ?? null,
        collection_share_generation: permissions.has(actorId) ? collectionGeneration : null,
        direct_share_user_id: actorId === editor.id ? editor.id : null
      };
    }
    return undefined;
  });
});

describe("Canonical workspace identifiers", () => {
  it("bounds the page owner projection and ignores invalid legacy images", async () => {
    const query = database.queryOne.getMockImplementation()!;
    database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("FROM users WHERE id = ?")) {
        expect(sql).toContain("OCTET_LENGTH(avatar_data)");
        expect(sql).toContain("OCTET_LENGTH(default_collection_icon)");
        return { ...owner, avatar_data: "not-an-image", default_collection_icon: "x".repeat(16385) };
      }
      return query(sql, params);
    });
    const access = await getPageAccess(page.id, owner.id);
    expect(access.owner).toMatchObject({ id: owner.id, avatarData: null, defaultCollectionIcon: null });
  });

  it("checks stored comment spelling under the edit, delete and restore locks", async () => {
    const query = database.queryOne.getMockImplementation()!;
    database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("AS access_share_generation")) return { ...page, attachment_generation: 1, access_share_generation: null };
      if (sql.includes("FROM page_comment")) return { id: "comment_A", user_id: owner.id, edit_version: 1 };
      return query(sql, params);
    });
    const rows = database.query.getMockImplementation()!;
    database.query.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("SELECT id FROM users WHERE id IN")) return [{ id: owner.id }];
      return rows(sql, params);
    });
    const app = request(createApp());
    const path = `/api/pages/${page.id}/comments/comment_a`;
    for (const operation of [
      app.patch(path).send({ body: "edited", expectedVersion: 1 }),
      app.delete(path).send({ expectedVersion: 1 }),
      app.post(`${path}/restore`).send({})
    ]) {
      await operation.set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN).expect(404);
    }
    expect(database.queryOne.mock.calls.filter(([sql]) => sql.includes("FROM page_comment") && sql.includes("FOR UPDATE"))).toHaveLength(3);
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("page_comment"))).toBe(false);
  });

  it("returns 404 before checking roles for case-aliased page and collection IDs", async () => {
    const app = request(createApp());
    const alias = page.id.toUpperCase();
    for (const operation of [
      app.patch(`/api/pages/${alias}`).send({ title: "Changed", expectedVersion: 1 }),
      app.post(`/api/pages/${alias}/shares`).send({ username: outsider.username }),
      app.post(`/api/collections/${collection.id.toUpperCase()}/shares`).send({ username: outsider.username, permission: "READ" })
    ]) {
      await operation.set("Cookie", cookieFor(writer)).set("Origin", env.PUBLIC_ORIGIN).expect(404);
    }
    expect(database.execute.mock.calls.every(([sql]) => sql.includes("user_auth_sessions"))).toBe(true);
  });

  it("rejects case-aliased targets in comment and block admission", async () => {
    const query = database.queryOne.getMockImplementation()!;
    database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("AS access_share_generation")) return { ...page, attachment_generation: 1, access_share_generation: null };
      return query(sql, params);
    });
    const app = request(createApp());
    const alias = page.id.toUpperCase();
    for (const operation of [
      app.post(`/api/pages/${alias}/comments`).send({ body: "comment" }),
      app.post(`/api/pages/${alias}/blocks`).send({ markdown: "text" })
    ]) {
      await operation.set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN).expect(404);
    }
    expect(database.queryOne.mock.calls.filter(([sql]) => sql.includes("AS access_share_generation"))).toHaveLength(2);
    expect(database.query.mock.calls.some(([sql]) => sql.includes("FOR UPDATE"))).toBe(false);
  });

  it("requires the stored parent spelling even when the database returns a match", async () => {
    const query = database.queryOne.getMockImplementation()!;
    database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("AS access_share_generation")) return { ...page, attachment_generation: 1, access_share_generation: null };
      if (sql.includes("SELECT id FROM blocks WHERE id")) return { id: "blk_parent" };
      return query(sql, params);
    });
    const result = await request(createApp()).post(`/api/pages/${page.id}/blocks`)
      .set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ parentBlockId: "BLK_PARENT", markdown: "child" }).expect(400);
    expect(result.body.error.code).toBe("INVALID_PARENT_BLOCK");
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("INSERT INTO blocks"))).toBe(false);
  });

  it("checks exact page IDs before publishing icons or saving collapse state", async () => {
    const query = database.queryOne.getMockImplementation()!;
    database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("FROM pages")) return page;
      return query(sql, params);
    });
    await expect(publishCustomIconForPage(owner.id, page.id.toUpperCase(), `image:/upload/icons/${owner.id}/sample.png`))
      .rejects.toMatchObject({ code: "PAGE_NOT_FOUND" });
    const collapse = (pageId: string) => request(createApp()).patch("/api/auth/navigation-preferences")
      .set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN).send({ pageId, collapsed: true });
    await collapse(page.id.toUpperCase()).expect(404);
    await collapse(page.id + " ").expect(400);
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("user_navigation_collapsed_pages"))).toBe(false);
    await collapse(page.id).expect(200);
  });
});

describe("Page tag visibility", () => {
  it("normalizes NFC and case and refuses to link a differently spelled private tag", async () => {
    const result = await request(createApp()).put(`/api/pages/${page.id}/tags`)
      .set("Cookie", cookieFor(admin)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ tags: ["CAFE\u0301"], expectedVersion: page.edit_version }).expect(409);
    expect(result.body.error.code).toBe("TAG_NAME_CONFLICT");
    expect(result.text).not.toContain(tag.name);
    expect(database.queryOne).toHaveBeenCalledWith(expect.stringContaining("FROM tags WHERE owner_id"), [owner.id, "café"]);
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("INSERT IGNORE INTO page_tags"))).toBe(false);
  });

  it("limits a delegated administrator's tag edits to the shared labels", async () => {
    const app = createApp();
    const body = { tags: [tag.name], expectedVersion: page.edit_version };
    const updated = await request(app).patch(`/api/pages/${page.id}`)
      .set("Cookie", cookieFor(admin)).set("Origin", env.PUBLIC_ORIGIN).send(body).expect(200);
    expect(updated.body.page.tags).toEqual([{ name: tag.name }]);
    expect(database.execute).toHaveBeenCalledWith(expect.stringContaining("INSERT IGNORE INTO page_tags"), [page.id, tag.id]);
    const replaced = await request(app).put(`/api/pages/${page.id}/tags`)
      .set("Cookie", cookieFor(admin)).set("Origin", env.PUBLIC_ORIGIN).send(body).expect(200);
    expect(replaced.body.tags).toEqual([tag.name]);
  });

  it.each([owner, admin, writer, reader, editor])("returns only the permitted fields to $username", async (actor) => {
    const expected = actor === owner
      ? [{ id: tag.id, name: tag.name, createdAt: tag.created_at }]
      : [{ name: tag.name }];
    const app = createApp();
    const detail = await request(app).get(`/api/pages/${page.id}`).set("Cookie", cookieFor(actor)).expect(200);
    expect(detail.body.page.tags).toEqual(expected);
    for (const compact of [true, false]) {
      const list = await request(app).get(`/api/pages?compact=${compact}`).set("Cookie", cookieFor(actor)).expect(200);
      expect(list.body.pages.find((item: { id: string }) => item.id === page.id).tags).toEqual(expected);
    }
  });
});

describe("Collection administrator move destinations", () => {
  function move(actor: typeof owner, parentPageId: string | null) {
    return request(createApp()).patch(`/api/pages/${page.id}`)
      .set("Cookie", cookieFor(actor)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ parentPageId, expectedVersion: 1, expectedContentVersion: 1 });
  }

  it("gives the same scope error for every out-of-scope destination", async () => {
    for (const id of [privateParent.id, archivedParent.id, "pag_missing", null]) {
      const response = await move(admin, id).expect(403);
      expect(response.body.error.code).toBe("COLLECTION_ADMIN_SCOPE_REQUIRED");
    }
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("UPDATE pages"))).toBe(false);
  });

  it("retains parent validation inside the authorized scope", async () => {
    expect((await move(admin, inScopeArchivedParent.id).expect(409)).body.error.code).toBe("PARENT_PAGE_ARCHIVED");
    expect((await move(owner, archivedParent.id).expect(409)).body.error.code).toBe("PARENT_PAGE_ARCHIVED");
    expect((await move(owner, "pag_missing").expect(400)).body.error.code).toBe("INVALID_PARENT_PAGE");
  });
});

describe("IDOR-2026-001 direct page-share authorization", () => {
  it("allows the owner to list and revoke an archived page's grants without restoring it", async () => {
    page.is_archived = 1;
    const app = createApp();
    const list = await request(app).get(`/api/pages/${page.id}/shares`)
      .set("Cookie", cookieFor(owner)).expect(200);
    expect(list.body.shares[0].generation).toBe(privateGeneration);
    await request(app).delete(`/api/pages/${page.id}/shares/${editor.id}`)
      .set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ expectedGeneration: privateGeneration }).expect(200);
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("DELETE FROM page_shares"))).toBe(true);
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("UPDATE pages"))).toBe(false);
    expect(page.is_archived).toBe(1);
    await request(app).get(`/api/pages/${page.id}`).set("Cookie", cookieFor(editor)).expect(404);
  });

  it("lets only the recipient leave the current direct grant, including on an archived page", async () => {
    page.is_archived = 1;
    const app = createApp();
    const read = await request(app).get(`/api/pages/${page.id}`).set("Cookie", cookieFor(editor)).expect(200);
    expect(read.body.page.access.shareGeneration).toBe(privateGeneration);
    const leave = (generation: string) => request(app).delete(`/api/pages/${page.id}/shares/${editor.id}`)
      .set("Cookie", cookieFor(editor)).set("Origin", env.PUBLIC_ORIGIN).send({ expectedGeneration: generation });
    await leave("share_stale_generation").expect(409);
    expect(directSharePresent).toBe(true);
    await leave(privateGeneration).expect(200);
    expect(directSharePresent).toBe(false);
  });

  it("applies public origin and fetch metadata checks to cookie reads", async () => {
    const app = createApp();
    const read = () => request(app).get(`/api/pages/${page.id}`).set("Cookie", cookieFor(owner));
    await read().set("Sec-Fetch-Site", "same-origin").expect(200);
    await read().set("Sec-Fetch-Site", "same-site").expect(403);
    await read().set("Sec-Fetch-Site", "same-origin").set("Origin", "https://other.example").expect(403);
  });

  it("revokes the last direct grant while the page remains archived", async () => {
    page.is_archived = 1;
    collectionShareCount = 0;
    const app = createApp();
    const removal = await request(app).delete(`/api/pages/${page.id}/shares/${editor.id}`)
      .set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ expectedGeneration: privateGeneration }).expect(200);
    expect(removal.body).toMatchObject({ removed: true, count: 0 });
    await request(app).get(`/api/pages/${page.id}`).set("Cookie", cookieFor(editor)).expect(404);
    expect(page.is_archived).toBe(1);
  });

  it("retains generation fences and owner-only revocation on archived pages", async () => {
    page.is_archived = 1;
    const stale = await request(createApp()).delete(`/api/pages/${page.id}/shares/${editor.id}`)
      .set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ expectedGeneration: "share_stale_generation" }).expect(409);
    expect(stale.body.error.code).toBe("PAGE_SHARE_GENERATION_CHANGED");
    await request(createApp()).delete(`/api/pages/${page.id}/shares/${editor.id}`)
      .set("Cookie", cookieFor(admin)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ expectedGeneration: privateGeneration }).expect(403);
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("DELETE FROM page_shares"))).toBe(false);
  });

  it("still blocks new sharing and live sessions while archived, while allowing reads", async () => {
    page.is_archived = 1;
    const app = createApp();
    const response = await request(app).post(`/api/pages/${page.id}/shares`)
      .set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ username: outsider.username }).expect(400);
    expect(response.body.error.code).toBe("ARCHIVED_PAGE_SHARING_UNSUPPORTED");
    await request(app).post(`/api/pages/${page.id}/collaboration/session`)
      .set("Cookie", cookieFor(editor)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ documentEpochProtocol: 2 }).expect(400);
    const read = await request(app).get(`/api/pages/${page.id}`)
      .set("Cookie", cookieFor(editor)).expect(200);
    expect(read.body.page.isArchived).toBe(true);
  });

  it("returns the direct collaborator and generation to the owner", async () => {
    const response = await request(createApp()).get(`/api/pages/${page.id}/shares`)
      .set("Cookie", cookieFor(owner)).expect(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.body.count).toBe(1);
    expect(response.body.shares).toEqual([expect.objectContaining({
      user: expect.objectContaining({ id: editor.id, username: editor.username }),
      permission: "EDIT", generation: privateGeneration
    })]);
    expect(response.body.shares[0].user).not.toHaveProperty("password_hash");
  });

  it.each([
    [admin, "PAGE_OWNER_REQUIRED"],
    [writer, "PAGE_ADMIN_REQUIRED"],
    [reader, "PAGE_ADMIN_REQUIRED"],
    [editor, "PAGE_ADMIN_REQUIRED"]
  ])("denies direct-share listing for $username", async (actor, code) => {
    const response = await request(createApp()).get(`/api/pages/${page.id}/shares`)
      .set("Cookie", cookieFor(actor)).expect(403);
    expect(response.body.error.code).toBe(code);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.body).not.toHaveProperty("shares");
    expect(response.text).not.toContain(privateGeneration);
    expect(response.text).not.toContain(editor.username);
    expect(database.query.mock.calls.some(([sql]) => isDirectShareList(sql))).toBe(false);
  });

  it.each(["GET", "HEAD"])("denies delegated administrators through %s", async (method) => {
    const app = request(createApp());
    const response = await (method === "GET" ? app.get(`/api/pages/${page.id}/shares`) : app.head(`/api/pages/${page.id}/shares`))
      .set("Cookie", cookieFor(admin)).expect(403);
    if (method === "HEAD") expect(response.text ?? "").toBe("");
    expect(database.query.mock.calls.some(([sql]) => isDirectShareList(sql))).toBe(false);
  });

  it("requires authentication and hides inaccessible or missing pages", async () => {
    await request(createApp()).get(`/api/pages/${page.id}/shares`).expect(401);
    for (const pageId of [page.id, "pag_missing"]) {
      const response = await request(createApp()).get(`/api/pages/${pageId}/shares`)
        .set("Cookie", cookieFor(outsider)).expect(404);
      expect(response.body.error.code).toBe("NOT_FOUND");
      expect(response.text).not.toContain(privateGeneration);
    }
    expect(database.query.mock.calls.some(([sql]) => isDirectShareList(sql))).toBe(false);
  });

  it.each(["POST", "DELETE"])("retains owner-only %s admission", async (method) => {
    const app = request(createApp());
    const response = await (method === "POST"
      ? app.post(`/api/pages/${page.id}/shares`).send({ username: outsider.username })
      : app.delete(`/api/pages/${page.id}/shares/${editor.id}`).send({ expectedGeneration: privateGeneration }))
      .set("Cookie", cookieFor(admin)).set("Origin", env.PUBLIC_ORIGIN).expect(403);
    expect(response.body.error.code).toBe("PAGE_OWNER_REQUIRED");
    expect(database.execute.mock.calls.every(([sql]) => sql.includes("user_auth_sessions"))).toBe(true);
  });

  it("rejects a direct grant for a user already in the collection", async () => {
    const query = database.queryOne.getMockImplementation()!;
    database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("SELECT u.id, u.username")) return reader;
      return query(sql, params);
    });
    const result = await request(createApp()).post(`/api/pages/${page.id}/shares`)
      .set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ username: reader.username }).expect(409);
    expect(result.body.error.code).toBe("COLLECTION_ACCESS_EXISTS");
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("INSERT INTO page_shares"))).toBe(false);
  });

  it("revokes a delegated subtree even with a legacy direct EDIT masked by READ", async () => {
    const query = database.query.getMockImplementation()!;
    database.query.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("SELECT user_id, permission, generation, shared_by")) {
        return [{ user_id: editor.id, shared_by: writer.id, generation: "child_gen", permission: "READ" }];
      }
      return query(sql, params);
    });
    await request(createApp()).delete(`/api/collections/${collection.id}/shares/${writer.id}`)
      .set("Cookie", cookieFor(admin)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ expectedGeneration: collectionGeneration }).expect(200);
    expect(database.execute).toHaveBeenCalledWith(expect.stringContaining("DELETE FROM collection_shares"),
      [collection.id, editor.id, "child_gen"]);
    expect(database.execute).toHaveBeenCalledWith(expect.stringContaining("DELETE ps FROM page_shares"),
      [collection.id, editor.id]);
  });

  it("prevents an administrator from masking an owner-issued direct grant on create or downgrade", async () => {
    const app = request(createApp());
    const url = `/api/collections/${collection.id}/shares`;
    for (const operation of [
      app.post(url).send({ username: editor.username, permission: "READ" }),
      app.patch(`${url}/${editor.id}`).send({ expectedGeneration: collectionGeneration, permission: "READ" })
    ]) {
      const response = await operation.set("Cookie", cookieFor(admin)).set("Origin", env.PUBLIC_ORIGIN).expect(403);
      expect(response.body.error.code).toBe("COLLECTION_OWNER_REQUIRED");
    }
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("collection_shares"))).toBe(false);
  });

  it.each(["patch", "delete"] as const)("requires the stored user ID spelling before collection share %s", async (method) => {
    const query = database.query.getMockImplementation()!;
    database.query.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("FROM users WHERE id IN")) return [{ id: owner.id }, { id: editor.id }];
      return query(sql, params);
    });
    const url = `/api/collections/${collection.id}/shares/${editor.id.toUpperCase()}`;
    await request(createApp())[method](url).set("Cookie", cookieFor(owner)).set("Origin", env.PUBLIC_ORIGIN)
      .send({ expectedGeneration: collectionGeneration, ...(method === "patch" && { permission: "WRITE" }) }).expect(404);
    expect(database.query.mock.calls.some(([sql]) => sql.includes("FROM users WHERE id IN"))).toBe(true);
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("collection_shares"))).toBe(false);
  });

  it.each([writer, reader])("allows $username to leave their own collection grant", async (actor) => {
    const app = createApp();
    const leave = (generation: string) => request(app).delete(`/api/collections/${collection.id}/shares/${actor.id}`)
      .set("Cookie", cookieFor(actor)).set("Origin", env.PUBLIC_ORIGIN).send({ expectedGeneration: generation });
    await leave("stale_collection_generation").expect(409);
    await leave(collectionGeneration).expect(200);
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("DELETE FROM collection_shares"))).toBe(true);
  });

  it("keeps collection grants visible to their delegated administrator", async () => {
    const response = await request(createApp()).get(`/api/collections/${collection.id}/shares`)
      .set("Cookie", cookieFor(admin)).expect(200);
    expect(response.body.shares[0].generation).toBe(collectionGeneration);
    expect(response.text).not.toContain(privateGeneration);
    expect(database.query.mock.calls.some(([sql]) => isDirectShareList(sql))).toBe(false);
  });

  it.each([true, false])("advertises scoped sharing controls in page lists (compact=%s)", async (compact) => {
    for (const actor of [owner, admin]) {
      const response = await request(createApp()).get(`/api/pages?compact=${compact}`)
        .set("Cookie", cookieFor(actor)).expect(200);
      const document = response.body.pages.find((item: { id: string }) => item.id === page.id);
      const root = response.body.pages.find((item: { id: string }) => item.id === collection.id);
      expect(document.access).toMatchObject({ canManageSharing: actor.id === owner.id, canManagePage: true });
      expect(root.access).toMatchObject({ canManageSharing: true, canManagePage: true });
    }
  });

  it("advertises scoped sharing controls in page details", async () => {
    for (const actor of [owner, admin]) {
      const response = await request(createApp()).get(`/api/pages/${page.id}`)
        .set("Cookie", cookieFor(actor)).expect(200);
      expect(response.body.page.access).toMatchObject({ canManageSharing: actor.id === owner.id, canManagePage: true });
    }
  });

  it("advertises sharing capability for the authorized object scope", async () => {
    const ownerAccess = await getPageAccess(page.id, owner.id);
    const adminAccess = await getPageAccess(page.id, admin.id);
    const collectionAccess = await getPageAccess(collection.id, admin.id);
    expect(adminAccess).toMatchObject({ role: "ADMIN", scope: "COLLECTION" });
    expect(toAccessPayload(ownerAccess).canManageSharing).toBe(true);
    expect(toAccessPayload(adminAccess)).toMatchObject({ canManageSharing: false, canManagePage: true });
    expect(toAccessPayload(collectionAccess)).toMatchObject({ canManageSharing: true, canManagePage: true });
    for (const actor of [reader, writer, editor]) {
      expect(toAccessPayload(await getPageAccess(page.id, actor.id)).canManageSharing).toBe(false);
    }
  });
});
