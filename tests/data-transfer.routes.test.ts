import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import request from "supertest";
import type { Response } from "superagent";
import { toBlock } from "../src/lib/mappers.js";
import type { BlockRow } from "../src/types/domain.js";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  users: new Map<string, { id: string; username: string }>(),
  pages: new Map<string, Record<string, unknown>>(),
  blocks: new Map<string, Record<string, unknown>>(),
  tags: new Map<string, Record<string, unknown>>(),
  pageTags: [] as Array<{ page_id: string; tag_id: string }>,
  pageVersions: [] as Array<{
    page_id: string; revision: number; page_edit_version: number; page_content_version: number;
    actors: string; source: string; change_count: number; change_summary: string; changes: string; created_at: string;
  }>,
  navigationCollapsedPageIds: new Set<string>(),
  navigationPageOrder: new Map<string, number>(),
  customIcons: new Map<string, {
    id: string; user_id: string; file_path: string; last_used_at: string; created_at: string;
  }>(),
  customIconRemovals: new Map<string, { user_id: string; value_hash: string; removed_at: string }>(),
  shares: [] as Array<{
    page_id: string;
    user_id: string;
    permission: string;
    shared_by: string;
    shared_at: string;
  }>,
  collectionShares: [] as Array<{
    collection_id: string;
    user_id: string;
    permission: string;
    shared_by: string;
    shared_at: string;
    updated_at: string;
  }>,
  snapshot: null as null | { id: string; archive_size: number; archive_sha256: string },
  collaborationUpdates: new Map<string, number>(),
  collaborationMaterialized: new Map<string, number>(),
  collaborationMaterializationVersion: new Map<string, number>(),
  restoreMarker: null as string | null,
  restoreReceipts: new Map<string, Record<string, unknown>>(),
  transactionHooks: [] as Array<() => void | Promise<void>>,
  failTransactionAfterCallback: false,
  restoreEvents: [] as string[],
  disconnectPageCollaborators: vi.fn(),
  disconnectSharedUser: vi.fn(),
  broadcastCanonicalAttachment: vi.fn(),
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn()
}));

// Restores first save an automatic pre-restore snapshot. That path has its own
// tests; here it would consume the scripted transaction hooks meant for the
// restore itself, so it is reduced to a recorded call.
const safetySnapshot = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: `snapshot_${"0".repeat(32)}` })),
  prune: vi.fn(async () => undefined)
}));
vi.mock("../src/lib/workspace-snapshots.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/workspace-snapshots.js")>()),
  createPreRestoreSafetySnapshot: safetySnapshot.create,
  pruneAutomaticSnapshots: safetySnapshot.prune
}));

vi.mock("../src/lib/db.js", () => ({
  db: { query: store.query, queryOne: store.queryOne, execute: store.execute },
  transaction: async (fn: (client: unknown) => unknown) => {
    await store.transactionHooks.shift()?.();
    const result = await fn({ query: store.query, queryOne: store.queryOne, execute: store.execute });
    if (store.failTransactionAfterCallback) {
      store.failTransactionAfterCallback = false;
      throw new Error("simulated ambiguous transaction response");
    }
    return result;
  }
}));

vi.mock("../src/lib/collaboration-server.js", () => ({
  collaborationTicketProtocolPrefix: "brainvault-ticket.",
  collaborationWebSocketProtocol: "brainvault-yjs-v2",
  disconnectPageCollaborators: (pageId: string, reason?: string) => {
    store.restoreEvents.push(`disconnect:${pageId}`);
    return store.disconnectPageCollaborators(pageId, reason);
  },
  disconnectSharedUser: store.disconnectSharedUser,
  broadcastCanonicalAttachment: store.broadcastCanonicalAttachment
}));

import { createApp } from "../src/app.js";
import { attachmentUploadRoot, getAttachmentFilePath } from "../src/lib/attachments.js";
import { customIconUploadRoot } from "../src/lib/custom-icons.js";
import { signAuthToken } from "../src/lib/auth.js";
import { prepareUserDataBackup, readUserDataBackupManifest, writeUserDataBackup } from "../src/lib/data-transfer.js";
import { readZipDirectory, readZipEntryBuffer } from "../src/lib/zip.js";

// Version 7 keeps blocks, history, comments, tag relations and icon
// publications in shards; put them back so a test sees the whole manifest.
async function readCompleteManifest(zipPath: string, entries: Awaited<ReturnType<typeof readZipDirectory>>) {
  const manifestEntry = entries.find((entry) => entry.name === "brainvault-backup.json");
  expect(manifestEntry).toBeTruthy();
  const manifest = JSON.parse((await readZipEntryBuffer(zipPath, manifestEntry!, 1024 * 1024)).toString("utf8"));
  for (const shard of manifest.shards ?? []) {
    const entry = entries.find((candidate) => candidate.name === shard.path);
    expect(entry).toBeTruthy();
    const rows = JSON.parse((await readZipEntryBuffer(zipPath, entry!, 16 * 1024 * 1024)).toString("utf8"));
    expect(rows).toHaveLength(shard.rows);
    const target = shard.section === "customIconPublications" ? manifest : manifest.data;
    target[shard.section].push(...rows);
  }
  return manifest;
}

const userId = "usr_data_transfer";
const pageId = "pag_data_transfer";
const collectionId = "pag_transfer_collection";
const snapshotId = `snapshot_${"1".repeat(32)}`;
const snapshotDir = path.join(attachmentUploadRoot, ".workspace-snapshots", createHash("sha256").update(userId).digest("hex"));
const blockId = "blk_data_transfer";
const tagId = "tag_data_transfer";
const originalBytes = Buffer.from([0, 255, 1, 2, 3, 10, 13, 200]);
const token = signAuthToken({ sub: userId, username: "backup-user", authVersion: 1 });

function binaryParser(response: Response, callback: (error: Error | null, body?: Buffer) => void) {
  const chunks: Buffer[] = [];
  response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  response.on("end", () => callback(null, Buffer.concat(chunks)));
  response.on("error", (error) => callback(error));
}

beforeEach(async () => {
  store.user = {
    id: userId,
    username: "backup-user",
    name: "Original User",
    avatar_data: null,
    preferred_language: "ko",
    default_collection_icon: "🧠",
    theme: "dark",
    default_page_mode: "read",
    attachment_generation: 1,
    password_hash: "unchanged-password-hash",
    created_at: "2026-07-17 00:00:00.000000",
    updated_at: "2026-07-17 00:00:00.000000"
  };
  store.users = new Map([
    [userId, { id: userId, username: "backup-user" }],
    ["usr_collaborator", { id: "usr_collaborator", username: "collaborator" }]
  ]);
  store.pages = new Map([[pageId, {
    id: pageId,
    title: "Original Page",
    icon: "📄",
    cover_url: null,
    cover_position_x: 50,
    cover_position_y: 50,
    is_archived: 0,
    is_collection: 0,
    owner_id: userId,
    parent_page_id: null,
    edit_version: 7,
    content_version: 11,
    created_at: "2026-07-17 00:00:00.000000",
    updated_at: "2026-07-17 00:01:00.000000"
  }]]);
  store.blocks = new Map([[blockId, {
    id: blockId,
    page_id: pageId,
    parent_block_id: null,
    type: "ATTACHMENT",
    markdown: "original.bin",
    html_cache: "<p>original.bin</p>",
    checked: 0,
    sort_order: 0,
    metadata: JSON.stringify({ attachment: { originalName: "original.bin", mimeType: "application/octet-stream", size: originalBytes.length } }),
    edit_version: 9,
    created_at: "2026-07-17 00:00:10.000000",
    updated_at: "2026-07-17 00:00:10.000000"
  }]]);
  store.tags = new Map([[tagId, { id: tagId, name: "backup", created_at: "2026-07-17 00:00:00.000000" }]]);
  store.pageTags = [{ page_id: pageId, tag_id: tagId }];
  store.pageVersions = [];
  store.navigationCollapsedPageIds = new Set();
  store.navigationPageOrder = new Map();
  store.customIcons = new Map();
  store.customIconRemovals = new Map();
  store.shares = [];
  store.collectionShares = [];
  store.snapshot = null;
  store.collaborationUpdates = new Map();
  store.collaborationMaterialized = new Map();
  store.collaborationMaterializationVersion = new Map();
  store.restoreMarker = null;
  store.restoreReceipts = new Map();
  store.transactionHooks = [];
  store.failTransactionAfterCallback = false;
  store.restoreEvents = [];
  store.disconnectPageCollaborators.mockReset();
  store.disconnectSharedUser.mockReset();
  store.broadcastCanonicalAttachment.mockReset();
  store.query.mockReset();
  store.queryOne.mockReset();
  store.execute.mockReset();

  store.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("FROM workspace_snapshots") && params[0] === snapshotId && params[1] === userId) {
      return store.snapshot;
    }
    if (sql.includes("SELECT id FROM tags WHERE owner_id")) {
      return [...store.tags.values()].find((tag) => tag.owner_id === params[0] && tag.name === params[1]);
    }
    if (sql.includes("FROM user_auth_sessions")) return { id: params[0] };
    if (sql.includes("FROM page_storage_usage LEFT JOIN page_collaboration_state")) {
      return { content: Buffer.byteLength(JSON.stringify([...store.blocks.values()])), history: Buffer.byteLength(JSON.stringify(store.pageVersions)) };
    }
    if (sql.includes("FROM data_restore_receipts")) return store.restoreReceipts.get(String(params[1]));
    if (sql.includes("FROM data_restore_markers")) {
      return store.restoreMarker === params[1] ? { operation_id: store.restoreMarker } : undefined;
    }
    if (sql.includes("SELECT GREATEST(")) {
      const pageVersions = [...store.pages.values()]
        .filter((page) => page.owner_id === params[0])
        .flatMap((page) => [Number(page.edit_version ?? 1), Number(page.content_version ?? 1)]);
      const blockVersions = [...store.blocks.values()]
        .filter((block) => store.pages.get(String(block.page_id))?.owner_id === params[1])
        .map((block) => Number(block.edit_version ?? 1));
      return { max_edit_version: Math.max(0, ...pageVersions, ...blockVersions) };
    }
    if (sql.includes("FROM users WHERE id = ?") || sql.includes("SELECT * FROM users WHERE id = ?")) return { ...store.user };
    return undefined;
  });

  store.query.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("FROM collection_shares cs") && sql.includes("INNER JOIN pages p")) {
      return store.collectionShares.map((share) => sql.includes("AS shared_username") ? {
        collection_id: share.collection_id,
        shared_user_id: share.user_id,
        shared_username: store.users.get(share.user_id)?.username,
        shared_by_user_id: share.shared_by,
        shared_by_username: store.users.get(share.shared_by)?.username,
        permission: share.permission,
        created_at: share.shared_at,
        updated_at: share.updated_at
      } : { ...share });
    }
    if (sql.includes("FROM page_collection_memberships")) {
      return [...store.pages.values()]
        .filter((p) => p.is_collection || p.parent_page_id === collectionId)
        .map((p) => ({ page_id: p.id, collection_id: collectionId }));
    }
    if (sql.includes("LEFT JOIN page_yjs_updates")) {
      return params.map((id) => ({
        page_id: String(id),
        latest_update_id: store.collaborationUpdates.get(String(id)) ?? 0,
        materialized_update_id: store.collaborationMaterialized.get(String(id)) ?? 0,
        materialization_version: store.collaborationMaterializationVersion.get(String(id)) ?? 0
      }));
    }
    if (sql.includes("FROM pages WHERE owner_id = ? ORDER BY")) {
      return [...store.pages.values()].filter((page) => page.owner_id === params.at(-1)).map(({ owner_id: _owner, ...page }) => ({ ...page }));
    }
    if (sql.includes("FROM blocks b INNER JOIN pages p") && sql.includes("WHERE p.owner_id = ? ORDER BY")) {
      return [...store.blocks.values()].filter((block) => store.pages.get(String(block.page_id))?.owner_id === params[0]).map((block) => ({ ...block }));
    }
    if (sql.includes("u.username AS shared_username")) {
      return store.shares
        .filter((share) => store.pages.get(share.page_id)?.owner_id === params[0])
        .map((share) => ({
          page_id: share.page_id,
          shared_user_id: share.user_id,
          shared_username: store.users.get(share.user_id)?.username,
          shared_by_user_id: share.shared_by,
          shared_by_username: store.users.get(share.shared_by)?.username,
          permission: share.permission,
          created_at: share.shared_at
        }));
    }
    if (sql.includes("FROM page_shares ps INNER JOIN pages p")) {
      return store.shares
        .filter((share) => store.pages.get(share.page_id)?.owner_id === params[0])
        .map((share) => ({ ...share }));
    }
    if (sql.startsWith("SELECT id, username FROM users WHERE username IN")) {
      const requested = new Set(params.map((value) => String(value).toLowerCase()));
      return [...store.users.values()].filter((user) => requested.has(user.username.toLowerCase()));
    }
    if (sql.startsWith("SELECT id, username FROM users WHERE id IN")) {
      const requested = new Set(params.map((value) => String(value)));
      return [...store.users.values()].filter((user) => requested.has(user.id));
    }
    if (sql.startsWith("SELECT id FROM users WHERE id IN")) {
      return params.flatMap((id) => store.users.has(String(id)) ? [{ id: String(id) }] : []);
    }
    if (sql.includes("FROM page_versions pv")) {
      return store.pageVersions
        .filter((version) => store.pages.get(version.page_id)?.owner_id === params[0])
        .map((version) => ({ ...version }));
    }
    if (sql.includes("FROM user_navigation_collapsed_pages np")) {
      const ownerId = String(params[1] ?? params[0]);
      return [...store.navigationCollapsedPageIds]
        .filter((collapsedPageId) => store.pages.get(collapsedPageId)?.owner_id === ownerId)
        .map((collapsedPageId) => ({ page_id: collapsedPageId }));
    }
    if (sql.includes("FROM user_navigation_page_order no")) {
      const ownerId = String(params[1] ?? params[0]);
      return [...store.navigationPageOrder.entries()]
        .filter(([orderedPageId]) => store.pages.get(orderedPageId)?.owner_id === ownerId)
        .map(([orderedPageId, sortOrder]) => ({ page_id: orderedPageId, sort_order: sortOrder, updated_at: "2026-07-17 00:00:00.000000" }))
        .sort((left, right) => left.sort_order - right.sort_order || left.page_id.localeCompare(right.page_id));
    }
    if (sql.includes("SELECT DISTINCT t.id")) return [...store.tags.values()].map((tag) => ({ ...tag }));
    if (sql.includes("SELECT pt.page_id, pt.tag_id, t.owner_id, t.name")) {
      return store.pageTags.map((link) => ({ ...link, name: store.tags.get(link.tag_id)?.name, owner_id: userId }));
    }
    if (sql.includes("SELECT pt.page_id")) return store.pageTags.map((relation) => ({ ...relation }));
    if (sql.startsWith("SELECT id, owner_id FROM pages WHERE id IN")) {
      return params.flatMap((id) => {
        const page = store.pages.get(String(id));
        return page ? [{ id: page.id, owner_id: page.owner_id }] : [];
      });
    }
    if (sql.includes("SELECT b.id, p.owner_id") && sql.includes("WHERE b.id IN")) {
      return params.flatMap((id) => {
        const block = store.blocks.get(String(id));
        const page = block ? store.pages.get(String(block.page_id)) : null;
        return block && page ? [{ id: block.id, owner_id: page.owner_id }] : [];
      });
    }
    if (sql.includes("FROM custom_icons") && sql.includes("WHERE user_id = ?") && !sql.includes("id IN")) {
      return [...store.customIcons.values()]
        .filter((icon) => icon.user_id === params[0])
        .map((icon) => ({ ...icon }));
    }
    if (sql.includes("FROM custom_icon_library_removals") && sql.includes("WHERE user_id = ?")) {
      return [...store.customIconRemovals.values()]
        .filter((removal) => removal.user_id === params[0])
        .map((removal) => ({ value_hash: removal.value_hash, removed_at: removal.removed_at }));
    }
    if (sql.startsWith("SELECT id, user_id FROM custom_icons WHERE id IN")) {
      return params.flatMap((id) => {
        const icon = store.customIcons.get(String(id));
        return icon ? [{ id: icon.id, user_id: icon.user_id }] : [];
      });
    }
    if (sql.includes("FROM tags WHERE")) return [...store.tags.values()].map((tag) => ({ ...tag }));
    return [];
  });

  store.execute.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql === "DELETE FROM pages WHERE owner_id = ?") {
      const pageIds = new Set([...store.pages.values()].filter((page) => page.owner_id === params[0]).map((page) => String(page.id)));
      for (const id of pageIds) store.pages.delete(id);
      store.restoreEvents.push("delete-pages");
      for (const [id, block] of store.blocks) if (pageIds.has(String(block.page_id))) store.blocks.delete(id);
      store.pageTags = store.pageTags.filter((relation) => !pageIds.has(relation.page_id));
      store.shares = store.shares.filter((share) => !pageIds.has(share.page_id));
      store.collectionShares = store.collectionShares.filter((share) => !pageIds.has(share.collection_id));
      store.pageVersions = store.pageVersions.filter((version) => !pageIds.has(version.page_id));
      for (const collapsedPageId of store.navigationCollapsedPageIds) {
        if (pageIds.has(collapsedPageId)) store.navigationCollapsedPageIds.delete(collapsedPageId);
      }
      for (const orderedPageId of store.navigationPageOrder.keys()) {
        if (pageIds.has(orderedPageId)) store.navigationPageOrder.delete(orderedPageId);
      }
    } else if (sql.startsWith("DELETE FROM tags WHERE owner_id = ?")) {
      for (const [id, tag] of store.tags) {
        if ((tag.owner_id ?? userId) === params[0] && !store.pageTags.some((link) => link.tag_id === id)) store.tags.delete(id);
      }
    } else if (sql.startsWith("UPDATE users")) {
      [store.user.name, store.user.avatar_data, store.user.preferred_language, store.user.default_collection_icon] = params;
      if (params[4] !== null && params[4] !== undefined) store.user.theme = params[4];
      if (params[5] != null) store.user.default_page_mode = params[5];
    } else if (sql.includes("INSERT INTO pages")) {
      const [id, title, icon, coverUrl, coverPositionX, coverPositionY, archived, collection, ownerId, parentPageId, editVersion, contentVersion, createdAt, updatedAt] = params;
      store.pages.set(String(id), { id, title, icon, cover_url: coverUrl, cover_position_x: coverPositionX, cover_position_y: coverPositionY, is_archived: archived, is_collection: collection, owner_id: ownerId, parent_page_id: parentPageId, edit_version: editVersion, content_version: contentVersion, created_at: createdAt, updated_at: updatedAt });
    } else if (sql.includes("INSERT INTO blocks")) {
      for (let offset = 0; offset < params.length; offset += 12) {
        const [id, importedPageId, parentBlockId, type, markdown, htmlCache, checked, sortOrder, metadata, editVersion, createdAt, updatedAt] = params.slice(offset, offset + 12);
        store.blocks.set(String(id), { id, page_id: importedPageId, parent_block_id: parentBlockId, type, markdown, html_cache: htmlCache, checked, sort_order: sortOrder, metadata, edit_version: editVersion, created_at: createdAt, updated_at: updatedAt });
      }
    } else if (sql.startsWith("INSERT INTO tags")) {
      const [id, owner_id, name, createdAt] = params;
      store.tags.set(String(id), { id, owner_id, name, created_at: createdAt });
    } else if (sql.startsWith("INSERT INTO page_tags")) {
      for (let offset = 0; offset < params.length; offset += 2) {
        store.pageTags.push({ page_id: String(params[offset]), tag_id: String(params[offset + 1]) });
      }
    } else if (sql.includes("INSERT INTO collection_shares")) {
      store.collectionShares.push({
        collection_id: String(params[0]), user_id: String(params[1]), permission: String(params[2]),
        shared_by: String(params[3]), shared_at: String(params[5]), updated_at: String(params[6])
      });
    } else if (sql.includes("INSERT INTO page_shares")) {
      store.shares.push({
        page_id: String(params[0]),
        user_id: String(params[1]),
        permission: String(params[2]),
        shared_by: String(params[3]),
        shared_at: String(params[5])
      });
    } else if (sql.includes("INSERT INTO page_versions")) {
      for (let offset = 0; offset < params.length; offset += 10) {
        const [importedPageId, revision, pageEditVersion, pageContentVersion, actors, source, changeCount, changeSummary, changes, createdAt] = params.slice(offset, offset + 10);
        store.pageVersions.push({
          page_id: String(importedPageId), revision: Number(revision), page_edit_version: Number(pageEditVersion),
          page_content_version: Number(pageContentVersion), actors: String(actors), source: String(source),
          change_count: Number(changeCount), change_summary: String(changeSummary), changes: String(changes),
          created_at: String(createdAt)
        });
      }
    } else if (sql.includes("INSERT INTO user_navigation_collapsed_pages")) {
      store.navigationCollapsedPageIds.add(String(params[1]));
    } else if (sql.includes("INSERT INTO user_navigation_page_order")) {
      store.navigationPageOrder.set(String(params[1]), Number(params[2]));
    } else if (sql === "DELETE FROM custom_icons WHERE user_id = ?") {
      for (const [id, icon] of store.customIcons) if (icon.user_id === params[0]) store.customIcons.delete(id);
    } else if (sql === "DELETE FROM custom_icon_library_removals WHERE user_id = ?") {
      for (const [key, removal] of store.customIconRemovals) if (removal.user_id === params[0]) store.customIconRemovals.delete(key);
    } else if (sql.includes("INSERT INTO custom_icons")) {
      const [id, ownerId, filePath, lastUsedAt, createdAt] = params;
      store.customIcons.set(String(id), {
        id: String(id), user_id: String(ownerId), file_path: String(filePath),
        last_used_at: String(lastUsedAt), created_at: String(createdAt)
      });
    } else if (sql.includes("INSERT INTO custom_icon_library_removals")) {
      const [ownerId, valueHash, removedAt] = params;
      store.customIconRemovals.set(String(valueHash), {
        user_id: String(ownerId), value_hash: String(valueHash), removed_at: String(removedAt)
      });
    } else if (sql.includes("INSERT INTO data_restore_markers")) {
      store.restoreMarker = String(params[1]);
    } else if (sql.includes("INSERT INTO data_restore_receipts")) {
      store.restoreReceipts.set(String(params[1]), { source_key: params[2], archive_sha256: params[3], result_json: params[4] });
    } else if (sql.startsWith("DELETE FROM data_restore_markers")) {
      if (store.restoreMarker === params[1]) store.restoreMarker = null;
    }
    return { affectedRows: 1 };
  });

  await rm(path.join(attachmentUploadRoot, userId), { recursive: true, force: true });
  await rm(path.join(customIconUploadRoot, userId), { recursive: true, force: true });
  await mkdir(path.dirname(getAttachmentFilePath(userId, blockId)), { recursive: true });
  await writeFile(getAttachmentFilePath(userId, blockId), originalBytes);
});

afterAll(async () => {
  await rm(path.join(snapshotDir, `${snapshotId}.zip`), { force: true });
  await rm(path.join(attachmentUploadRoot, userId), { recursive: true, force: true });
  await rm(path.join(customIconUploadRoot, userId), { recursive: true, force: true });
  await rm(path.join(attachmentUploadRoot, ".data-transfer"), { recursive: true, force: true });
});

const adminId = "usr_transfer_admin";
const subAdminId = "usr_transfer_sub_admin";
const editorId = "usr_collaborator";
const grantDate = "2026-07-17 00:00:20.000000";

function shareCollection(recipient: string, issuer: string, permission: string) {
  if (!store.users.has(recipient)) store.users.set(recipient, { id: recipient, username: recipient });
  store.collectionShares.push({
    collection_id: collectionId, user_id: recipient, permission, shared_by: issuer,
    shared_at: grantDate, updated_at: grantDate
  });
}

function setupDelegation() {
  const page = store.pages.get(pageId)!;
  store.pages.set(collectionId, { ...page, id: collectionId, is_collection: 1 });
  page.parent_page_id = collectionId;
  // Child first so grant order cannot determine whether the chain survives.
  shareCollection(subAdminId, adminId, "ADMIN");
  shareCollection(adminId, userId, "ADMIN");
  store.shares.push({
    page_id: pageId, user_id: editorId, permission: "EDIT", shared_by: subAdminId, shared_at: grantDate
  });
}

async function saveSnapshot(version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 9, usernameOnly = false) {
  const plan = await prepareUserDataBackup(userId);
  if (version === 8) {
    const root = JSON.parse(plan.manifestBuffer.toString());
    root.version = version;
    plan.manifestBuffer = Buffer.from(JSON.stringify(root));
    for (const shard of plan.shardFiles) {
      if (!/\/(pageShares|collectionShares)\//.test(shard.name)) continue;
      const rows = JSON.parse(shard.buffer.toString());
      for (const row of rows) {
        delete row.shared_by_user_id;
        delete row.shared_by_username;
      }
      shard.buffer = Buffer.from(JSON.stringify(rows));
    }
  } else if (version < 8) {
    const legacy = plan.manifest;
    legacy.version = version;
    if (version < 6) delete legacy.customIconPublications;
    if (version < 5) delete legacy.data.collectionShares;
    if (version < 4) {
      delete legacy.data.pageShares;
      delete legacy.data.pageComments;
      delete legacy.data.pageVersions;
      delete legacy.data.navigationCollapsedPageIds;
      delete legacy.data.navigationPageOrder;
    }
    if (version < 3) {
      delete legacy.retainedAttachments;
      delete legacy.customIcons;
      delete legacy.customIconLibraryRemovals;
    }
    if (version < 2) delete legacy.pageCovers;
    for (const row of [...(legacy.data.pageShares ?? []), ...(legacy.data.collectionShares ?? [])]) {
      delete row.shared_by_user_id;
      delete row.shared_by_username;
    }
    if (usernameOnly) {
      for (const row of legacy.data.pageShares ?? []) delete row.shared_user_id;
    }
    if (version === 7) {
      const root = JSON.parse(plan.manifestBuffer.toString());
      root.version = version;
      for (const section of ["pageShares", "collectionShares", "tags"] as const) {
        root.data[section] = legacy.data[section];
        root.shards = root.shards.filter((shard: { section: string }) => shard.section !== section);
      }
      plan.shardFiles = plan.shardFiles.filter((shard) => !/\/(pageShares|collectionShares|tags)\//.test(shard.name));
      plan.manifestBuffer = Buffer.from(JSON.stringify(root));
    } else {
      plan.manifestBuffer = Buffer.from(JSON.stringify(legacy));
      plan.shardFiles = [];
    }
  }
  await mkdir(snapshotDir, { recursive: true });
  const zipPath = path.join(snapshotDir, `${snapshotId}.zip`);
  const output = createWriteStream(zipPath);
  await writeUserDataBackup(plan, output);
  output.end();
  await once(output, "close");
  const bytes = await readFile(zipPath);
  store.snapshot = { id: snapshotId, archive_size: bytes.length, archive_sha256: createHash("sha256").update(bytes).digest("hex") };
  return bytes;
}

function restoreSnapshot() {
  return request(createApp()).post(`/api/snapshots/${snapshotId}/restore`)
    .set("Authorization", `Bearer ${token}`)
    .set("X-Restore-Operation-Id", "restore_snapshot")
    .set("X-Restore-Skip-Safety-Snapshot", "1");
}

describe("Workspace restore sharing", () => {
  it("restores unsigned bookmark previews as links and regenerates derived content", async () => {
    const id = "blk_bookmark";
    const item = {
      id: "one", url: "https://example.com/post", title: "Article", description: "Text", siteName: "Example",
      imageUrl: "https://example.com/image.png", faviconUrl: "https://example.com/favicon.ico",
      verified: true, previewToken: "x".repeat(43)
    };
    const block = { ...store.blocks.get(blockId), id, type: "BOOKMARK", markdown: "stale", html_cache: "<p>stale</p>",
      metadata: JSON.stringify({ bookmark: { title: "Reading", items: [item] } }) };
    const safe = { ...item, verified: false, imageUrl: "", faviconUrl: "", previewToken: "" };
    const read = toBlock(block as BlockRow);
    expect(read.metadata).toMatchObject({ bookmark: { items: [safe] } });
    expect(read.htmlCache).not.toContain("stale");
    store.blocks.set(id, block);
    await saveSnapshot();
    await restoreSnapshot().expect(200);
    const restored = store.blocks.get(id)!;
    expect(JSON.parse(String(restored.metadata))).toMatchObject({ bookmark: { items: [safe], maxItems: 50 } });
    expect(restored.markdown).toContain(item.title);
    expect(restored.html_cache).not.toContain("stale");
  });

  it("rejects an incomplete structured model before replacing live content", async () => {
    const id = "blk_incomplete";
    store.blocks.set(id, { ...store.blocks.get(blockId), id, type: "TABLE", metadata: "{}" });
    await saveSnapshot();
    store.blocks.delete(id);
    store.pages.get(pageId)!.title = "Keep this edit";
    const result = await restoreSnapshot().expect(400);
    expect(result.body.error.code).toBe("INVALID_DATA_BACKUP");
    expect(store.pages.get(pageId)!.title).toBe("Keep this edit");
    expect(store.blocks.has(id)).toBe(false);
  });

  it("rejects invalid root and shard rows before a safety backup is available", async () => {
    store.pages.get(pageId)!.title = "a".repeat(161);
    await expect(prepareUserDataBackup(userId)).rejects.toMatchObject({ code: "INVALID_DATA_BACKUP" });
    store.pages.get(pageId)!.title = "Restorable";
    store.blocks.set("CON", { ...store.blocks.get(blockId), id: "CON", type: "MARKDOWN", metadata: null });
    await expect(prepareUserDataBackup(userId)).rejects.toMatchObject({ code: "INVALID_DATA_BACKUP" });
  });

  it.each(["live", "retired"])("rejects %s foreign IDs before creating a safety copy", async (state) => {
    const bytes = await saveSnapshot();
    const query = store.query.getMockImplementation()!;
    store.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.startsWith("SELECT id, owner_id FROM pages WHERE id IN")) {
        if (state === "live" || sql.includes("FROM backup_resource_owners")) {
          return [{ id: pageId, owner_id: "usr_other" }];
        }
        return [];
      }
      return query(sql, params);
    });
    safetySnapshot.create.mockClear();
    const response = await request(createApp()).post("/api/data/import")
      .set("Authorization", `Bearer ${token}`).set("X-Restore-Operation-Id", "foreign_identifier")
      .attach("backup", bytes, "backup.zip").expect(409);
    expect(response.body.error).toEqual({ code: "DATABASE_CONSTRAINT_FAILED", message: "Database constraint failed" });
    expect(safetySnapshot.create).not.toHaveBeenCalled();
    expect(store.restoreEvents).not.toContain("delete-pages");
  });

  it.each(["legacy", "migration", "owned"])("rebinds non-file block IDs consistently during %s recovery", async (mode) => {
    const parent = "blk_original";
    store.blocks.set(parent, { ...store.blocks.get(blockId), id: parent, type: "MARKDOWN", markdown: "CON", metadata: null });
    store.blocks.get(blockId)!.parent_block_id = parent;
    store.pageVersions.push({
      page_id: pageId, revision: 1, page_edit_version: 7, page_content_version: 11,
      actors: "[]", source: "COLLABORATION", change_count: 2,
      change_summary: JSON.stringify({ baseline: 0, pageCreated: 0, pageFields: [], blocksCreated: 1, blocksUpdated: 1, blocksDeleted: 0, blocksMoved: 0 }),
      changes: JSON.stringify([
        { kind: "block-created", block: { id: parent, type: "MARKDOWN", markdown: "CON", checked: false, sortOrder: 0, metadata: null, parentBlockId: null } },
        { kind: "block-updated", blockId, blockType: "ATTACHMENT", fields: [{ field: "parentBlockId", before: null, after: parent }] }
      ]), created_at: grantDate
    });
    const plan = await prepareUserDataBackup(userId);
    if (mode === "legacy") {
      for (const shard of plan.shardFiles) {
        shard.buffer = Buffer.from(shard.buffer.toString().replaceAll(parent, "CON"));
      }
    } else {
      const root = JSON.parse(plan.manifestBuffer.toString());
      root.source.userId = "usr_original";
      plan.manifestBuffer = Buffer.from(JSON.stringify(root));
      const query = store.query.getMockImplementation()!;
      store.query.mockImplementation((sql: string, params: unknown[]) => {
        if (sql.includes("SELECT resource_id FROM backup_resource_owners WHERE kind = 'block' AND owner_id = ?")) {
          expect(params).toEqual([userId, parent]);
          return mode === "owned" ? [{ resource_id: parent }] : [];
        }
        return query(sql, params);
      });
    }
    const zipPath = path.join(attachmentUploadRoot, ".data-transfer", `${mode}-blocks.zip`);
    const output = createWriteStream(zipPath);
    await writeUserDataBackup(plan, output);
    output.end();
    await once(output, "close");
    const preview = await readUserDataBackupManifest(zipPath);
    if (mode === "legacy") expect(preview.data.blocks.find((row) => row.type === "MARKDOWN")!.id).toMatch(/^blk_[a-f0-9]{32}$/);
    await request(createApp()).post("/api/data/import").set("Authorization", `Bearer ${token}`)
      .set("X-Restore-Operation-Id", "repair_identifiers").attach("backup", zipPath).expect(200);
    const id = store.blocks.get(blockId)!.parent_block_id as string;
    if (mode === "owned") expect(id).toBe(parent);
    else expect(id).toMatch(/^blk_[a-f0-9]{32}$/);
    expect(store.blocks.get(id)?.markdown).toBe("CON");
    const changes = JSON.parse(store.pageVersions[0].changes);
    expect(changes[0].block.id).toBe(id);
    expect(changes[1].fields[0].after).toBe(id);
    expect(await readFile(getAttachmentFilePath(userId, blockId))).toEqual(originalBytes);
    if (mode === "migration") {
      await request(createApp()).post("/api/data/import").set("Authorization", `Bearer ${token}`)
        .set("X-Restore-Operation-Id", "repeat_migration").attach("backup", zipPath).expect(200);
      expect(store.blocks.get(blockId)!.parent_block_id).toBe(id);
    }
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9] as const)("keeps the live delegation chain for v%i snapshots", async (version) => {
    setupDelegation();
    await saveSnapshot(version);
    const { body } = await restoreSnapshot().expect(200);
    expect(body.counts).toMatchObject({ shares: 1, collectionShares: 2, skippedShares: 0 });
    expect(store.collectionShares).toContainEqual(expect.objectContaining({ user_id: subAdminId, shared_by: adminId }));
    expect(store.shares[0].shared_by).toBe(subAdminId);
  });

  it("uses current issuers even when an uploaded ZIP records a different issuer", async () => {
    setupDelegation();
    store.collectionShares[0].shared_by = userId;
    store.shares[0].shared_by = userId;
    const bytes = await saveSnapshot();
    store.collectionShares[0].shared_by = adminId;
    store.shares[0].shared_by = subAdminId;
    await request(createApp()).post("/api/data/import").set("Authorization", `Bearer ${token}`)
      .set("X-Restore-Operation-Id", "upload_issuer").attach("backup", bytes, "backup.zip").expect(200);
    expect(store.collectionShares).toContainEqual(expect.objectContaining({ user_id: subAdminId, shared_by: adminId }));
    expect(store.shares[0].shared_by).toBe(subAdminId);
  });

  it("rejects an incomplete v9 grant before replacing the workspace", async () => {
    setupDelegation();
    const plan = await prepareUserDataBackup(userId);
    const shard = plan.shardFiles.find((entry) => entry.name.includes("/collectionShares/"))!;
    const rows = JSON.parse(shard.buffer.toString());
    delete rows[0].shared_by_user_id;
    shard.buffer = Buffer.from(JSON.stringify(rows));
    const zipPath = path.join(attachmentUploadRoot, ".data-transfer", "incomplete-grant.zip");
    const output = createWriteStream(zipPath);
    await writeUserDataBackup(plan, output);
    output.end();
    await once(output, "close");
    const response = await request(createApp()).post("/api/data/import").set("Authorization", `Bearer ${token}`)
      .set("X-Restore-Operation-Id", "incomplete_grant").attach("backup", zipPath).expect(400);
    expect(response.body.error.code).toBe("INVALID_DATA_BACKUP");
    expect(store.restoreEvents).not.toContain("delete-pages");
  });

  it("preserves the current issuer for an exact legacy username match", async () => {
    setupDelegation();
    await saveSnapshot(4, true);
    const { body } = await restoreSnapshot().expect(200);
    expect(body.sharing).toEqual({ mode: "legacy-preserved", count: 1 });
    expect(store.shares[0].shared_by).toBe(subAdminId);
  });

  it("rejects an unverifiable username-only grant before replacing notes", async () => {
    setupDelegation();
    await saveSnapshot(4, true);
    store.shares = [];
    store.pages.get(pageId)!.title = "Kept";
    const { body } = await restoreSnapshot().expect(400);
    expect(body.error.code).toBe("INVALID_DATA_BACKUP");
    expect(store.pages.get(pageId)?.title).toBe("Kept");
  });

  it("excludes a revoked archived page grant even when the recipient still has another grant", async () => {
    setupDelegation();
    store.pages.get(pageId)!.is_archived = 1;
    shareCollection(editorId, userId, "READ");
    await saveSnapshot(4);
    store.shares = [];
    store.collectionShares.pop();
    shareCollection(editorId, userId, "WRITE");
    const { body } = await restoreSnapshot().expect(200);
    expect(body.counts).toMatchObject({ shares: 0, collectionShares: 3, skippedShares: 1 });
    expect(store.shares).toEqual([]);
  });

  it("drops grants whose current issuer is absent from the restored collection", async () => {
    setupDelegation();
    await saveSnapshot();
    shareCollection("usr_new_admin", userId, "ADMIN");
    store.collectionShares[0].shared_by = "usr_new_admin";
    const { body } = await restoreSnapshot().expect(200);
    expect(body.counts).toMatchObject({ shares: 0, collectionShares: 1, skippedShares: 2 });
    expect(store.collectionShares[0].user_id).toBe(adminId);
  });

  it("does not carry delegated direct grants outside their issuing collection", async () => {
    setupDelegation();
    store.pages.get(pageId)!.parent_page_id = null;
    await saveSnapshot();
    store.pages.get(pageId)!.parent_page_id = collectionId;
    const { body } = await restoreSnapshot().expect(200);
    expect(body.counts).toMatchObject({ shares: 0, collectionShares: 2, skippedShares: 1 });
  });

  it("restores notes without revoked, departed, downgraded or unapproved grants and replays the count", async () => {
    setupDelegation();
    shareCollection("usr_former", userId, "WRITE");
    shareCollection("usr_pending", userId, "READ");
    await saveSnapshot();
    store.pages.get(pageId)!.title = "Changed";
    store.shares = [];
    store.collectionShares = store.collectionShares.filter((row) => [adminId, "usr_pending"].includes(row.user_id));
    store.collectionShares[0].permission = "READ";
    store.users.delete("usr_pending");
    const { body } = await restoreSnapshot().expect(200);
    expect(body.counts).toMatchObject({ shares: 0, collectionShares: 0, skippedShares: 5 });
    expect(store.pages.get(pageId)?.title).toBe("Original Page");
    expect(store.collectionShares).toEqual([]);
    expect(store.shares).toEqual([]);
    expect((await restoreSnapshot().expect(200)).body.counts).toEqual(body.counts);
  });

  it.each(["cycle", "missing", "non-admin"] as const)("drops branches with a %s issuer", async (reason) => {
    setupDelegation();
    if (reason === "cycle") store.collectionShares[1].shared_by = subAdminId;
    if (reason === "missing") store.collectionShares.pop();
    if (reason === "non-admin") store.collectionShares[1].permission = "WRITE";
    await saveSnapshot();
    const { body } = await restoreSnapshot().expect(200);
    expect(body.counts).toMatchObject({
      shares: 0, collectionShares: reason === "non-admin" ? 1 : 0, skippedShares: reason === "cycle" ? 3 : 2
    });
    expect(store.shares).toEqual([]);
  });

  it.each([1, 2, 3, 4, 9] as const)("excludes direct EDIT masked before a v%i snapshot restore", async (version) => {
    setupDelegation();
    store.shares[0].shared_by = userId;
    shareCollection(editorId, userId, "READ");
    store.pages.get(pageId)!.parent_page_id = null;
    await saveSnapshot(version);
    store.pages.get(pageId)!.parent_page_id = collectionId;
    const { body } = await restoreSnapshot().expect(200);
    expect(body.counts).toMatchObject({ shares: 0, collectionShares: 3, skippedShares: 1 });
    expect(store.shares).toEqual([]);
  });

  it("excludes direct EDIT masked only in the restored tree", async () => {
    setupDelegation();
    store.shares[0].shared_by = userId;
    shareCollection(editorId, userId, "READ");
    await saveSnapshot();
    store.pages.get(pageId)!.parent_page_id = null;
    const { body } = await restoreSnapshot().expect(200);
    expect(body.counts).toMatchObject({ shares: 0, collectionShares: 3, skippedShares: 1 });
  });
});

describe("Complete data transfer routes", () => {
  it("requires an operation id before accepting a backup upload", async () => {
    const response = await request(createApp()).post("/api/data/import")
      .set("Authorization", `Bearer ${token}`).expect(400);
    expect(response.body.error.code).toBe("RESTORE_OPERATION_ID_REQUIRED");
  });
  it("locks workspace pages before establishing the export snapshot", async () => {
    const plan = await prepareUserDataBackup(userId);
    try {
      const pageLockCall = store.query.mock.calls.findIndex(([sql]) =>
        typeof sql === "string" && sql.includes("FROM pages WHERE owner_id = ? ORDER BY") && sql.includes("FOR UPDATE")
      );
      const accountSnapshotCall = store.queryOne.mock.calls.findIndex(([sql]) =>
        typeof sql === "string" && sql.includes("SELECT id, username, name") && sql.includes("FROM users WHERE id = ?")
      );

      expect(pageLockCall).toBeGreaterThanOrEqual(0);
      expect(accountSnapshotCall).toBeGreaterThanOrEqual(0);
      expect(store.query.mock.invocationCallOrder[pageLockCall]).toBeLessThan(
        store.queryOne.mock.invocationCallOrder[accountSnapshotCall]
      );
    } finally {
      await rm(plan.operationRoot, { recursive: true, force: true });
    }
  });

  it("refuses to export a workspace with persisted collaboration updates that are not materialized", async () => {
    store.collaborationUpdates.set(pageId, 12);
    store.collaborationMaterialized.set(pageId, 11);
    store.collaborationMaterializationVersion.set(pageId, 1);

    const response = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .expect(409);

    expect(response.body.error.code).toBe("COLLABORATION_CHANGES_PENDING");
    expect(response.body.error.details).toMatchObject({
      pendingPageCount: 1,
      pages: [{ pageId, latestUpdateId: 12, materializedUpdateId: 11 }]
    });
  });

  it("refuses an equal-ID legacy checkpoint that was not derived by the current server", async () => {
    store.collaborationUpdates.set(pageId, 12);
    store.collaborationMaterialized.set(pageId, 12);
    store.collaborationMaterializationVersion.set(pageId, 0);

    const response = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .expect(409);

    expect(response.body.error.code).toBe("COLLABORATION_CHANGES_PENDING");
    expect(response.body.error.details).toMatchObject({
      pendingPageCount: 1,
      pages: [{
        pageId,
        latestUpdateId: 12,
        materializedUpdateId: 12,
        materializationVersion: 0
      }]
    });
  });

  it("refuses to restore over collaboration updates that become pending before the final lock", async () => {
    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    store.pages.get(pageId)!.title = "Must survive";
    store.transactionHooks = [
      () => undefined,
      () => {
        store.collaborationUpdates.set(pageId, 13);
        store.collaborationMaterialized.set(pageId, 12);
        store.collaborationMaterializationVersion.set(pageId, 1);
      }
    ];

    const response = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, { filename: "BrainVault-backup.zip", contentType: "application/zip" })
      .expect(409);

    expect(response.body.error.code).toBe("COLLABORATION_CHANGES_PENDING");
    expect(store.pages.get(pageId)?.title).toBe("Must survive");
    await expect(readFile(getAttachmentFilePath(userId, blockId))).resolves.toEqual(originalBytes);
  });

  it("exports the staged attachment snapshot even if the live file changes", async () => {
    const plan = await prepareUserDataBackup(userId);
    await writeFile(getAttachmentFilePath(userId, blockId), Buffer.from("same-session mutation"));

    const zipPath = path.join(attachmentUploadRoot, ".data-transfer", "snapshot-test.zip");
    const output = createWriteStream(zipPath);
    await writeUserDataBackup(plan, output);
    output.end();
    await once(output, "close");

    const entries = await readZipDirectory(zipPath);
    const attachmentEntry = entries.find((entry) => entry.name === `attachments/${blockId}`);
    expect(attachmentEntry).toBeTruthy();
    await expect(readZipEntryBuffer(zipPath, attachmentEntry!, 1024)).resolves.toEqual(originalBytes);
    await rm(zipPath, { force: true });
  });

  it("exports and restores every uploaded custom icon file plus library state", async () => {
    const activeIconId = "cicon_backup_active";
    const removedIconId = "cicon_backup_removed";
    const activeFileName = `${activeIconId}.png`;
    const removedFileName = `${removedIconId}.png`;
    const activePublicPath = `/upload/icons/${userId}/${activeFileName}`;
    const removedPublicPath = `/upload/icons/${userId}/${removedFileName}`;
    const activeValue = `image:${activePublicPath}`;
    const removedValue = `image:${removedPublicPath}`;
    const activeBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlR0y8AAAAASUVORK5CYII=", "base64");
    const removedBytes = Buffer.from(activeBytes);
    const removedHash = createHash("sha256").update(removedValue, "utf8").digest("hex");
    const retainedAttachmentId = "blk_retained_ambiguous";
    const retainedAttachmentBytes = Buffer.from("preserved after ambiguous attachment commit");
    const retainedAttachmentPath = getAttachmentFilePath(userId, retainedAttachmentId);
    const iconDirectory = path.join(customIconUploadRoot, userId);
    await mkdir(iconDirectory, { recursive: true });
    await mkdir(path.dirname(retainedAttachmentPath), { recursive: true });
    await writeFile(retainedAttachmentPath, retainedAttachmentBytes);
    await writeFile(path.join(iconDirectory, activeFileName), activeBytes);
    await writeFile(path.join(iconDirectory, removedFileName), removedBytes);
    store.customIcons.set(activeIconId, {
      id: activeIconId,
      user_id: userId,
      file_path: activePublicPath,
      last_used_at: "2026-07-17 00:03:00.000000",
      created_at: "2026-07-17 00:02:00.000000"
    });
    store.customIconRemovals.set(removedHash, {
      user_id: userId,
      value_hash: removedHash,
      removed_at: "2026-07-17 00:04:00.000000"
    });
    store.user.default_collection_icon = activeValue;
    store.pages.get(pageId)!.icon = removedValue;

    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    const zipPath = path.join(attachmentUploadRoot, ".data-transfer", "custom-icon-roundtrip.zip");
    await mkdir(path.dirname(zipPath), { recursive: true });
    await writeFile(zipPath, exported.body as Buffer);
    const entries = await readZipDirectory(zipPath);
    const manifest = await readCompleteManifest(zipPath, entries);
    expect(manifest.version).toBe(7);
    expect(manifest.retainedAttachments).toEqual([expect.objectContaining({
      fileName: retainedAttachmentId,
      path: `attachments/${retainedAttachmentId}`
    })]);
    const retainedEntry = entries.find((candidate) => candidate.name === `attachments/${retainedAttachmentId}`);
    expect(retainedEntry).toBeTruthy();
    await expect(readZipEntryBuffer(zipPath, retainedEntry!, 1024 * 1024)).resolves.toEqual(retainedAttachmentBytes);
    expect(manifest.customIcons).toHaveLength(2);
    expect(manifest.customIconLibraryRemovals).toEqual([{
      value_hash: removedHash,
      removed_at: "2026-07-17 00:04:00.000000"
    }]);
    for (const [fileName, bytes] of [[activeFileName, activeBytes], [removedFileName, removedBytes]] as const) {
      const entry = entries.find((candidate) => candidate.name === `custom-icons/${fileName}`);
      expect(entry).toBeTruthy();
      await expect(readZipEntryBuffer(zipPath, entry!, 1024 * 1024)).resolves.toEqual(bytes);
    }

    await rm(iconDirectory, { recursive: true, force: true });
    await rm(retainedAttachmentPath, { force: true });
    store.customIcons.clear();
    store.customIconRemovals.clear();
    store.user.default_collection_icon = "🧠";
    store.pages.get(pageId)!.icon = "📄";

    const restored = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, {
        filename: "BrainVault-backup.zip",
        contentType: "application/zip"
      })
      .expect(200);

    expect(restored.body.counts.retainedAttachments).toBe(1);
    expect(restored.body.counts.customIcons).toBe(2);
    await expect(readFile(retainedAttachmentPath)).resolves.toEqual(retainedAttachmentBytes);
    await expect(readFile(path.join(iconDirectory, activeFileName))).resolves.toEqual(activeBytes);
    await expect(readFile(path.join(iconDirectory, removedFileName))).resolves.toEqual(removedBytes);
    expect(store.user.default_collection_icon).toBe(activeValue);
    expect(store.pages.get(pageId)?.icon).toBe(removedValue);
    expect(store.customIcons.get(activeIconId)).toMatchObject({
      user_id: userId,
      file_path: activePublicPath
    });
    expect(store.customIcons.has(removedIconId)).toBe(false);
    expect(store.customIconRemovals.get(removedHash)?.removed_at).toBe("2026-07-17 00:04:00.000000");
    await rm(zipPath, { force: true });
  });

  it("allows the separate retained deletion history but bounds ordinary history", async () => {
    for (let revision = 1; revision <= 1200; revision++) {
      store.pageVersions.push({
        page_id: pageId, revision, page_edit_version: 7, page_content_version: 11,
        actors: "[]", source: "PAGE_UPDATE", change_count: 0, changes: "[]", created_at: grantDate,
        change_summary: JSON.stringify({
          baseline: 0, pageCreated: 0, pageFields: [], blocksCreated: 0, blocksUpdated: 0,
          blocksDeleted: revision <= 200 ? 1 : 0, blocksMoved: 0
        })
      });
    }
    await saveSnapshot();
    const zipPath = path.join(snapshotDir, `${snapshotId}.zip`);
    expect((await readUserDataBackupManifest(zipPath)).data.pageVersions).toHaveLength(1200);
    store.pageVersions[0].change_summary = store.pageVersions[1199].change_summary;
    await expect(prepareUserDataBackup(userId)).rejects.toMatchObject({ code: "INVALID_DATA_BACKUP" });
  });

  it("exports and restores database rows, page shares, page history, navigation state, and exact attachment bytes", async () => {
    store.pageVersions.push({
      page_id: pageId,
      revision: 3,
      page_edit_version: 7,
      page_content_version: 11,
      actors: JSON.stringify([{ id: userId, username: "backup-user", name: "Original User" }]),
      source: "PAGE_UPDATE",
      change_count: 1,
      change_summary: JSON.stringify({ baseline: 0, pageCreated: 0, pageFields: ["title"], blocksCreated: 0, blocksUpdated: 0, blocksDeleted: 0, blocksMoved: 0 }),
      changes: JSON.stringify([{ kind: "page-updated", fields: [{ field: "title", before: "Before", after: "Original Page" }] }]),
      created_at: "2026-07-17 00:00:15.000000"
    });
    store.navigationCollapsedPageIds.add(pageId);
    store.navigationPageOrder.set(pageId, 0);
    store.shares.push({
      page_id: pageId,
      user_id: "usr_collaborator",
      permission: "EDIT",
      shared_by: userId,
      shared_at: "2026-07-17 00:00:20.000000"
    });
    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    expect(exported.headers["content-type"]).toContain("application/zip");
    const zipPath = path.join(attachmentUploadRoot, ".data-transfer", "roundtrip-test.zip");
    await mkdir(path.dirname(zipPath), { recursive: true });
    await writeFile(zipPath, exported.body as Buffer);
    const entries = await readZipDirectory(zipPath);
    const manifest = await readCompleteManifest(zipPath, entries);
    expect(manifest.data.pages[0].title).toBe("Original Page");
    expect(manifest.data.pages[0].edit_version).toBe(7);
    expect(manifest.data.pages[0].content_version).toBe(11);
    expect(manifest.data.blocks[0].edit_version).toBe(9);
    expect(manifest.version).toBe(9);
    expect(manifest.data.pageShares).toEqual([{
      page_id: pageId,
      shared_user_id: "usr_collaborator",
      shared_username: "collaborator",
      shared_by_user_id: userId,
      shared_by_username: "backup-user",
      permission: "EDIT",
      created_at: "2026-07-17 00:00:20.000000"
    }]);
    expect(manifest.data.pageVersions).toHaveLength(1);
    expect(manifest.data.pageVersions[0]).toMatchObject({ page_id: pageId, revision: 3, source: "PAGE_UPDATE" });
    expect(manifest.data.navigationCollapsedPageIds).toEqual([pageId]);
    expect(manifest.data.navigationPageOrder).toEqual([{ page_id: pageId, sort_order: 0, updated_at: "2026-07-17 00:00:00.000000" }]);
    expect(manifest.attachments[0].sha256).toMatch(/^[a-f0-9]{64}$/);

    const stalePageVersion = Number(store.pages.get(pageId)!.edit_version);
    const staleBlockVersion = Number(store.blocks.get(blockId)!.edit_version);
    const staleContentVersion = Number(store.pages.get(pageId)!.content_version);
    store.pages.get(pageId)!.title = "Changed Page";
    store.user.name = "Changed User";
    store.pageVersions = [];
    store.navigationCollapsedPageIds.clear();
    store.navigationPageOrder.clear();
    await writeFile(getAttachmentFilePath(userId, blockId), Buffer.from("changed bytes"));

    const restored = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, { filename: "BrainVault-backup.zip", contentType: "application/zip" })
      .expect(200);

    expect(restored.body.counts).toEqual({
      pages: 1, blocks: 1, attachments: 1, retainedAttachments: 0, pageCovers: 0, customIcons: 0, tags: 1, shares: 1, skippedShares: 0,
      pageVersions: 1, navigationCollapsedPages: 1, navigationOrderedPages: 1, collectionShares: 0, pageComments: 0
    });
    expect(restored.body.sharing).toEqual({ mode: "backup", count: 1 });
    expect(restored.body.collectionSharing).toEqual({ mode: "backup", count: 0 });
    expect(store.pages.get(pageId)?.title).toBe("Original Page");
    expect(Number(store.pages.get(pageId)?.edit_version)).toBeGreaterThan(stalePageVersion);
    expect(Number(store.blocks.get(blockId)?.edit_version)).toBeGreaterThan(staleBlockVersion);
    expect(Number(store.pages.get(pageId)?.content_version)).toBeGreaterThan(staleContentVersion);
    expect(store.pages.get(pageId)?.edit_version).toBe(store.blocks.get(blockId)?.edit_version);
    expect(store.pages.get(pageId)?.content_version).toBe(store.blocks.get(blockId)?.edit_version);
    expect(store.user.name).toBe("Original User");
    expect(store.shares).toEqual([{
      page_id: pageId,
      user_id: "usr_collaborator",
      permission: "EDIT",
      shared_by: userId,
      shared_at: "2026-07-17 00:00:20.000000"
    }]);
    expect(store.pageVersions).toHaveLength(1);
    expect(store.pageVersions[0]).toMatchObject({ page_id: pageId, revision: 3, source: "PAGE_UPDATE" });
    expect(store.navigationCollapsedPageIds.has(pageId)).toBe(true);
    expect(store.navigationPageOrder.get(pageId)).toBe(0);
    expect(store.disconnectPageCollaborators).toHaveBeenCalledWith(pageId, "Workspace data is being restored");
    expect(store.restoreEvents.indexOf(`disconnect:${pageId}`)).toBeLessThan(store.restoreEvents.indexOf("delete-pages"));
    await expect(readFile(getAttachmentFilePath(userId, blockId))).resolves.toEqual(originalBytes);
  });

  it("restores notes without regranting access to a same-named unrelated collaborator", async () => {
    store.shares.push({
      page_id: pageId,
      user_id: "usr_collaborator",
      permission: "EDIT",
      shared_by: userId,
      shared_at: "2026-07-17 00:00:20.000000"
    });
    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    store.users.delete("usr_collaborator");
    store.users.set("usr_unrelated_collaborator", {
      id: "usr_unrelated_collaborator",
      username: "collaborator"
    });
    store.shares = [];
    store.pages.get(pageId)!.title = "New title";

    const response = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, {
        filename: "BrainVault-backup.zip",
        contentType: "application/zip"
      })
      .expect(200);

    expect(response.body.counts.skippedShares).toBe(1);
    expect(response.body.sharing.count).toBe(0);
    expect(store.pages.get(pageId)?.title).toBe("Original Page");
    expect(store.shares).toEqual([]);
    await expect(readFile(getAttachmentFilePath(userId, blockId))).resolves.toEqual(originalBytes);
  });

  it("round-trips retained sharing grants on archived ordinary pages", async () => {
    store.pages.get(pageId)!.is_archived = 1;
    store.shares.push({
      page_id: pageId,
      user_id: "usr_collaborator",
      permission: "EDIT",
      shared_by: userId,
      shared_at: "2026-07-17 00:00:20.000000"
    });

    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    const restored = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, {
        filename: "BrainVault-backup.zip",
        contentType: "application/zip"
      })
      .expect(200);

    expect(restored.body.sharing).toEqual({ mode: "backup", count: 1 });
    expect(store.pages.get(pageId)?.is_archived).toBe(1);
    expect(store.shares).toEqual([{
      page_id: pageId,
      user_id: "usr_collaborator",
      permission: "EDIT",
      shared_by: userId,
      shared_at: "2026-07-17 00:00:20.000000"
    }]);
  });

  it("aborts when sharing access changes while a restore is being staged", async () => {
    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    store.transactionHooks = [
      () => undefined,
      () => {
        store.shares.push({
          page_id: pageId,
          user_id: "usr_new_collaborator",
          permission: "EDIT",
          shared_by: userId,
          shared_at: "2026-07-27 12:34:56.123000"
        });
      }
    ];

    const response = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, { filename: "BrainVault-backup.zip", contentType: "application/zip" })
      .expect(409);

    expect(response.body.error.code).toBe("DATA_RESTORE_CONFLICT");
    expect(store.shares).toHaveLength(1);
    expect(store.disconnectPageCollaborators).not.toHaveBeenCalled();
    expect(store.restoreEvents).not.toContain("delete-pages");
    await expect(readFile(getAttachmentFilePath(userId, blockId))).resolves.toEqual(originalBytes);
  });

  it.each(["default mode", "tag name", "page link"])("detects a concurrent %s change without a page version bump", async (field) => {
    const backup = await request(createApp()).get("/api/data/export")
      .set("Authorization", `Bearer ${token}`).buffer(true).parse(binaryParser).expect(200);
    store.transactionHooks = [() => undefined, () => {
      if (field === "default mode") store.user.default_page_mode = "write";
      if (field === "tag name") store.tags.get(tagId)!.name = "edited";
      if (field === "page link") store.pageTags = [];
    }];
    const response = await request(createApp()).post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test").set("Authorization", `Bearer ${token}`)
      .attach("backup", backup.body as Buffer, "backup.zip").expect(409);
    expect(response.body.error.code).toBe("DATA_RESTORE_CONFLICT");
    expect(store.restoreEvents).not.toContain("delete-pages");
  });

  it("round-trips distinct tag names and their page links under the binary collation", async () => {
    store.tags.get(tagId)!.name = "cafe";
    store.tags.set("tag_accent", { ...store.tags.get(tagId), id: "tag_accent", name: "café" });
    store.pageTags.push({ page_id: pageId, tag_id: "tag_accent" });
    await saveSnapshot();
    store.tags.clear();
    store.pageTags = [];
    await restoreSnapshot().expect(200);
    const names = store.pageTags.filter(link => link.page_id === pageId).map(link => store.tags.get(link.tag_id)?.name);
    expect(names.sort()).toEqual(["cafe", "café"]);
  });

  it("replaces the owner's unlinked tags without deleting another workspace's rows", async () => {
    const backup = await request(createApp()).get("/api/data/export")
      .set("Authorization", `Bearer ${token}`).buffer(true).parse(binaryParser).expect(200);
    store.tags.set("tag_unused", { owner_id: userId, name: "unused" });
    store.tags.set("tag_others", { owner_id: "usr_other", name: "another workspace" });
    await request(createApp()).post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test").set("Authorization", `Bearer ${token}`)
      .attach("backup", backup.body as Buffer, "backup.zip").expect(200);
    expect([...store.tags.values()].map((tag) => tag.name).sort()).toEqual(["another workspace", "backup"]);
    expect(store.tags.get(store.pageTags[0].tag_id)?.name).toBe("backup");
  });

  it("aborts without replacing data when the workspace changes during restore validation", async () => {
    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    store.transactionHooks = [
      () => undefined,
      () => {
        const page = store.pages.get(pageId)!;
        page.title = "Concurrent Page";
        page.edit_version = Number(page.edit_version) + 1;
      }
    ];

    const response = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, { filename: "BrainVault-backup.zip", contentType: "application/zip" })
      .expect(409);

    expect(response.body.error.code).toBe("DATA_RESTORE_CONFLICT");
    expect(store.pages.get(pageId)?.title).toBe("Concurrent Page");
    await expect(readFile(getAttachmentFilePath(userId, blockId))).resolves.toEqual(originalBytes);
  });

  it("does not overwrite an unlinked attachment file created while restore is waiting for its lock", async () => {
    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    const concurrentFileId = "blk_retained_concurrent";
    const concurrentFilePath = getAttachmentFilePath(userId, concurrentFileId);
    const concurrentBytes = Buffer.from("unlinked upload created while restore waits");
    store.transactionHooks = [
      () => undefined,
      async () => {
        await mkdir(path.dirname(concurrentFilePath), { recursive: true });
        await writeFile(concurrentFilePath, concurrentBytes);
      }
    ];

    const response = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, { filename: "BrainVault-backup.zip", contentType: "application/zip" })
      .expect(409);

    expect(response.body.error.code).toBe("DATA_RESTORE_CONFLICT");
    await expect(readFile(concurrentFilePath)).resolves.toEqual(concurrentBytes);
    expect(store.restoreEvents).not.toContain("delete-pages");
  });

  it("does not overwrite a custom icon uploaded while restore is waiting for its lock", async () => {
    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    const concurrentIconId = "cicon_concurrent_restore";
    const concurrentFileName = `${concurrentIconId}.png`;
    const concurrentPublicPath = `/upload/icons/${userId}/${concurrentFileName}`;
    const concurrentBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("created while restore waits")
    ]);
    const concurrentFilePath = path.join(customIconUploadRoot, userId, concurrentFileName);
    store.transactionHooks = [
      () => undefined,
      async () => {
        store.customIcons.set(concurrentIconId, {
          id: concurrentIconId,
          user_id: userId,
          file_path: concurrentPublicPath,
          last_used_at: "2026-07-17 00:05:00.000000",
          created_at: "2026-07-17 00:05:00.000000"
        });
        await mkdir(path.dirname(concurrentFilePath), { recursive: true });
        await writeFile(concurrentFilePath, concurrentBytes);
      }
    ];

    const response = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, { filename: "BrainVault-backup.zip", contentType: "application/zip" })
      .expect(409);

    expect(response.body.error.code).toBe("DATA_RESTORE_CONFLICT");
    expect(store.customIcons.get(concurrentIconId)?.file_path).toBe(concurrentPublicPath);
    await expect(readFile(concurrentFilePath)).resolves.toEqual(concurrentBytes);
    expect(store.restoreEvents).not.toContain("delete-pages");
  });

  it("does not delete an attachment created while restore is waiting for its lock", async () => {
    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    const concurrentBlockId = "blk_concurrent_upload";
    const concurrentBytes = Buffer.from("created while restore waits");
    store.blocks.clear();
    store.pages.get(pageId)!.content_version = 12;
    await rm(path.join(attachmentUploadRoot, userId), { recursive: true, force: true });
    store.transactionHooks = [
      () => undefined,
      async () => {
        store.blocks.set(concurrentBlockId, {
          id: concurrentBlockId,
          page_id: pageId,
          parent_block_id: null,
          type: "ATTACHMENT",
          markdown: "concurrent.txt",
          html_cache: "<p>concurrent.txt</p>",
          checked: 0,
          sort_order: 0,
          metadata: JSON.stringify({
            attachment: {
              originalName: "concurrent.txt",
              mimeType: "text/plain",
              size: concurrentBytes.length
            }
          }),
          edit_version: 1,
          created_at: "2026-07-17 00:02:00.000000",
          updated_at: "2026-07-17 00:02:00.000000"
        });
        store.pages.get(pageId)!.content_version = 13;
        await mkdir(path.dirname(getAttachmentFilePath(userId, concurrentBlockId)), { recursive: true });
        await writeFile(getAttachmentFilePath(userId, concurrentBlockId), concurrentBytes);
      }
    ];

    const response = await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, { filename: "BrainVault-backup.zip", contentType: "application/zip" })
      .expect(409);

    expect(response.body.error.code).toBe("DATA_RESTORE_CONFLICT");
    expect(store.blocks.has(concurrentBlockId)).toBe(true);
    await expect(readFile(getAttachmentFilePath(userId, concurrentBlockId))).resolves.toEqual(concurrentBytes);
  });

  it("keeps the committed restore when only the transaction response is lost", async () => {
    const exported = await request(createApp())
      .get("/api/data/export")
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);

    store.pages.get(pageId)!.title = "Changed Page";
    await writeFile(getAttachmentFilePath(userId, blockId), Buffer.from("changed bytes"));
    store.transactionHooks = [
      () => undefined,
      () => undefined,
      () => {
        store.failTransactionAfterCallback = true;
      }
    ];

    await request(createApp())
      .post("/api/data/import")
      .set("X-Restore-Operation-Id", "restore_test")
      .set("Authorization", `Bearer ${token}`)
      .attach("backup", exported.body as Buffer, { filename: "BrainVault-backup.zip", contentType: "application/zip" })
      .expect(200);

    expect(store.pages.get(pageId)?.title).toBe("Original Page");
    await expect(readFile(getAttachmentFilePath(userId, blockId))).resolves.toEqual(originalBytes);
    expect(store.restoreMarker).toBeNull();
  });
});
