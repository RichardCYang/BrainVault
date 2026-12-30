import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  page: {} as Record<string, unknown>,
  block: {} as Record<string, unknown>,
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
  afterTransaction: null as null | (() => void | Promise<void>)
}));

vi.mock("../src/lib/db.js", () => ({
  db: {
    query: database.query,
    queryOne: database.queryOne,
    execute: database.execute
  },
  transaction: async (fn: (client: unknown) => unknown) => {
    const result = await fn({ query: database.query, queryOne: database.queryOne, execute: database.execute });
    await database.afterTransaction?.();
    return result;
  }
}));

import { createApp } from "../src/app.js";
import { signAuthToken } from "../src/lib/auth.js";

const user = {
  id: "usr_edit_conflict",
  attachment_generation: 1,
  username: "edit-conflict",
  name: "Edit Conflict",
  password_hash: "unused",
  created_at: "2026-07-17T00:00:00.000Z",
  updated_at: "2026-07-17T00:00:00.000Z"
};
const token = signAuthToken({ sub: user.id, username: user.username, authVersion: 1 });

beforeEach(() => {
  database.page = {
    id: "pag_conflict",
    title: "Original title",
    icon: null,
    cover_url: null,
    is_archived: 0,
    is_collection: 0,
    owner_id: user.id,
    parent_page_id: null,
    edit_version: 1,
    content_version: 1,
    last_mutation_id: null,
    last_mutation_hash: null,
    created_at: "2026-07-17T00:00:00.000Z",
    updated_at: "2026-07-17T00:00:00.000Z"
  };
  database.block = {
    id: "blk_conflict",
    page_id: database.page.id,
    parent_block_id: null,
    type: "MARKDOWN",
    markdown: "Original block",
    html_cache: "<p>Original block</p>",
    checked: 0,
    sort_order: 0,
    metadata: null,
    edit_version: 1,
    last_mutation_id: null,
    last_mutation_hash: null,
    created_at: "2026-07-17T00:00:00.000Z",
    updated_at: "2026-07-17T00:00:00.000Z"
  };
  database.query.mockReset();
  database.queryOne.mockReset();
  database.execute.mockReset();
  database.afterTransaction = null;

  database.query.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("SELECT * FROM blocks WHERE page_id = ?") && sql.includes("FOR UPDATE")) {
      return params[0] === database.page.id ? [database.block] : [];
    }
    return [];
  });
  database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("FROM user_auth_sessions")) return { id: params[0], needs_touch: 0 };
    if (sql.includes("FROM users WHERE id = ?")) return user;
    if (sql.includes("AS direct_share_user_id") && params[2] === database.page.id) {
      return { id: database.page.id, owner_id: user.id, attachment_generation: user.attachment_generation, collection_id: null };
    }
    if (sql.includes("SELECT u.id FROM users u JOIN pages p")) return user;
    if (sql.includes("AS page_content")) return { content: 1024, history: 256, page_content: 1024, page_history: 256 };
    if (sql.includes("FROM pages WHERE id = ?")) {
      return params[0] === database.page.id ? database.page : undefined;
    }
    if (sql.includes("INNER JOIN pages p") && sql.includes("WHERE b.id = ?")) {
      return params[0] === database.block.id ? database.block : undefined;
    }
    if (sql.includes("SELECT * FROM blocks WHERE id = ?")) {
      return params[0] === database.block.id ? database.block : undefined;
    }
    if (sql.includes("SELECT parent_block_id FROM blocks")) return undefined;
    return undefined;
  });

  database.execute.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("SET content_version = content_version + 1")) {
      database.page.content_version = Number(database.page.content_version) + 1;
      return { affectedRows: 1 };
    }
    if (sql.startsWith("UPDATE blocks SET")) {
      const expectedVersion = Number(params.at(-2));
      if (expectedVersion !== Number(database.block.edit_version)) return { affectedRows: 0 };
      database.block.markdown = params[0];
      database.block.html_cache = params[1];
      if (sql.includes("last_mutation_id = ?")) {
        database.block.last_mutation_id = params.at(-6);
        database.block.last_mutation_hash = params.at(-5);
      }
      database.block.edit_version = Number(database.block.edit_version) + 1;
      return { affectedRows: 1 };
    }
    if (sql.startsWith("UPDATE pages SET")) {
      const expectedVersion = Number(params.at(-2));
      if (expectedVersion !== Number(database.page.edit_version)) return { affectedRows: 0 };
      database.page.title = params[0];
      if (sql.includes("last_mutation_id = ?")) {
        database.page.last_mutation_id = params.at(-6);
        database.page.last_mutation_hash = params.at(-5);
      }
      database.page.edit_version = Number(database.page.edit_version) + 1;
      return { affectedRows: 1 };
    }
    return { affectedRows: 1 };
  });
});

describe("Optimistic edit conflict protection", () => {
  it("rejects a stale block write instead of overwriting the newer block", async () => {
    const first = await request(createApp())
      .patch(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ markdown: "Newer block", expectedVersion: 1, basePageContentVersion: 1 })
      .expect(200);

    expect(first.body.block.version).toBe(2);
    expect(first.body.pageContentVersion).toBe(2);
    expect(first.body.pageContentVersionAuthoritative).toBe(true);
    expect(database.page.content_version).toBe(2);

    const stale = await request(createApp())
      .patch(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ markdown: "Stale block", expectedVersion: 1 })
      .expect(409);

    expect(stale.body.error.code).toBe("BLOCK_EDIT_CONFLICT");
    expect(database.block.markdown).toBe("Newer block");
  });

  it("returns the committed block update when the same mutation is retried", async () => {
    const mutationId = "mut_block_response_lost";
    const first = await request(createApp())
      .patch(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ markdown: "Committed block", expectedVersion: 1, basePageContentVersion: 1, mutationId })
      .expect(200);

    const replay = await request(createApp())
      .patch(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ markdown: "Committed block", expectedVersion: 1, basePageContentVersion: 1, mutationId })
      .expect(200);

    expect(first.body.block.version).toBe(2);
    expect(replay.body.block.version).toBe(2);
    expect(replay.body.pageContentVersion).toBe(2);
    expect(replay.body.pageContentVersionAuthoritative).toBe(true);
    expect(database.block.markdown).toBe("Committed block");
  });

  it("rejects a reused block mutation id when the request body differs", async () => {
    const mutationId = "mut_block_collision";
    await request(createApp())
      .patch(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ markdown: "Committed block", expectedVersion: 1, basePageContentVersion: 1, mutationId })
      .expect(200);

    const collision = await request(createApp())
      .patch(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ markdown: "Silently lost block", expectedVersion: 1, basePageContentVersion: 1, mutationId })
      .expect(409);

    expect(collision.body.error.code).toBe("MUTATION_ID_REUSED");
    expect(database.block.markdown).toBe("Committed block");
  });

  it("does not certify a stale full-page snapshot after updating one still-current block", async () => {
    database.page.content_version = 2;

    const response = await request(createApp())
      .patch(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ markdown: "Local block", expectedVersion: 1, basePageContentVersion: 1 })
      .expect(200);

    expect(database.page.content_version).toBe(3);
    expect(response.body.pageContentVersionAuthoritative).toBe(false);
    expect(response.body).not.toHaveProperty("pageContentVersion");
    expect(response.body.block.markdown).toBe("Local block");
  });

  it("keeps legacy partial-mutation responses conservative when no page snapshot base is supplied", async () => {
    const response = await request(createApp())
      .patch(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ markdown: "Legacy client block", expectedVersion: 1 })
      .expect(200);

    expect(database.page.content_version).toBe(2);
    expect(response.body.pageContentVersionAuthoritative).toBe(false);
    expect(response.body).not.toHaveProperty("pageContentVersion");
  });

  it("rejects a stale page-title write instead of overwriting the newer title", async () => {
    const first = await request(createApp())
      .patch(`/api/pages/${database.page.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "Newer title", expectedVersion: 1 })
      .expect(200);

    expect(first.body.page.version).toBe(2);

    const stale = await request(createApp())
      .patch(`/api/pages/${database.page.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "Stale title", expectedVersion: 1 })
      .expect(409);

    expect(stale.body.error.code).toBe("PAGE_EDIT_CONFLICT");
    expect(database.page.title).toBe("Newer title");
  });

  it("returns the page version produced by its own transaction, not a later writer", async () => {
    database.afterTransaction = () => {
      database.page.title = "Intervening title";
      database.page.edit_version = 3;
      database.page.last_mutation_id = "mut_intervening";
      database.page.last_mutation_hash = "f".repeat(64);
    };

    const response = await request(createApp())
      .patch(`/api/pages/${database.page.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "Committed title", expectedVersion: 1 })
      .expect(200);

    expect(response.body.page.title).toBe("Committed title");
    expect(response.body.page.version).toBe(2);
    expect(database.page.title).toBe("Intervening title");
    expect(database.page.edit_version).toBe(3);
  });

  it("returns the committed page update when the same mutation is retried", async () => {
    const mutationId = "mut_page_response_lost";
    const first = await request(createApp())
      .patch(`/api/pages/${database.page.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "Committed title", expectedVersion: 1, mutationId })
      .expect(200);

    const replay = await request(createApp())
      .patch(`/api/pages/${database.page.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "Committed title", expectedVersion: 1, mutationId })
      .expect(200);

    expect(first.body.page.version).toBe(2);
    expect(replay.body.page.version).toBe(2);
    expect(database.page.title).toBe("Committed title");
  });

  it("rejects a reused page mutation id when the request body differs", async () => {
    const mutationId = "mut_page_collision";
    await request(createApp())
      .patch(`/api/pages/${database.page.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "Committed title", expectedVersion: 1, mutationId })
      .expect(200);

    const collision = await request(createApp())
      .patch(`/api/pages/${database.page.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "Silently lost title", expectedVersion: 1, mutationId })
      .expect(409);

    expect(collision.body.error.code).toBe("MUTATION_ID_REUSED");
    expect(database.page.title).toBe("Committed title");
  });

  it("rejects a stale block deletion instead of deleting newer content", async () => {
    database.block.edit_version = 2;

    const response = await request(createApp())
      .delete(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ mutationId: "mut_stale_block_delete", expectedVersions: [{ id: database.block.id, version: 1 }] })
      .expect(409);

    expect(response.body.error.code).toBe("BLOCK_EDIT_CONFLICT");
    expect(database.execute).not.toHaveBeenCalledWith("DELETE FROM blocks WHERE id = ?", [database.block.id]);
  });
  it("requires version preconditions for destructive and overwriting requests", async () => {
    await request(createApp())
      .patch(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ markdown: "Unconditional overwrite" })
      .expect(400);

    await request(createApp())
      .patch(`/api/pages/${database.page.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "Unconditional overwrite" })
      .expect(400);

    const deletion = await request(createApp())
      .delete(`/api/blocks/${database.block.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ mutationId: "mut_missing_delete_snapshot" })
      .expect(400);

    expect(deletion.body.error.code).toBe("BLOCK_DELETE_SNAPSHOT_REQUIRED");
    expect(database.block.markdown).toBe("Original block");
    expect(database.page.title).toBe("Original title");
  });

});
