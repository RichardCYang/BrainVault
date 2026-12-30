import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { reserveBackupResourceIds } from "../src/lib/backup-resource-owners.js";
import { loadPendingCollaborationActorIds, pendingCollaborationActorIds } from "../src/lib/collaboration-actors.js";
import { collaborationBlockPrefix, reserveCollaborationBlocks } from "../src/lib/collaboration-block-reservations.js";
import {
  assertMaterializedAccordionImages, assertNewAccordionImages, assertWorkspaceIconReference,
  customIconUploadRoot, publishCustomIconForPage, restoreCustomIconToLibrary
} from "../src/lib/custom-icons.js";
import type { DbClient } from "../src/lib/db.js";

const client = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), executeText: vi.fn() }));
vi.mock("../src/lib/db.js", () => ({ db: client, transaction: (fn: (db: DbClient) => unknown) => fn(client) }));

describe("workspace ID reservations", () => {
  it("protects the owner's last quarter on collaboration writes and accepts previously reserved IDs", async () => {
    const limit = env.WORKSPACE_MAX_RESERVED_BLOCK_IDS;
    const threshold = Math.floor(limit * 0.75);
    let used = threshold - 1;
    const prefix = collaborationBlockPrefix("owner", "page");
    client.query.mockResolvedValue([]);
    client.execute.mockImplementation(async (sql, params) => {
      if (sql.includes("INSERT INTO workspace_block_reservation_usage")) used += params[1];
    });
    client.queryOne.mockImplementation(async (sql, params) =>
      sql.includes("reserved_count >") && used > params[1] ? { owner_id: "owner" } : undefined);
    const add = (suffix: string) => reserveCollaborationBlocks(client, "owner", "page", [prefix + suffix.repeat(32)], [], "editor");
    await add("a");
    expect(used).toBe(threshold);
    await expect(add("b")).rejects.toMatchObject({ code: "WORKSPACE_STORAGE_LIMIT", statusCode: 413 });
    used = threshold; // Roll back the failed transaction in the fixture.
    await reserveBackupResourceIds(client, "owner", "block", ["owner-only"], "owner");
    client.query.mockResolvedValueOnce([{ resource_id: "owner-only" }]);
    await reserveBackupResourceIds(client, "owner", "block", ["owner-only"], "editor");
    expect(used).toBe(threshold + 1);
    used = limit;
    await expect(reserveBackupResourceIds(client, "owner", "block", ["extra"], "owner"))
      .rejects.toMatchObject({ code: "WORKSPACE_STORAGE_LIMIT" });
  });
});

describe("compacted collaboration authors", () => {
  it("preserves a set across repeated compactions, then consumes it at the SQL checkpoint", async () => {
    const earlier = [
      { id: 3, user_id: "bootstrap", actor_ids: "[]" },
      { id: 4, user_id: "first", actor_ids: null },
      { id: 5, user_id: "second", actor_ids: null }
    ];
    client.query.mockResolvedValueOnce(earlier);
    const first = await loadPendingCollaborationActorIds(client, "page", 2, "first");
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("id > ? ORDER BY id ASC FOR UPDATE"), ["page", 2]);
    expect(first).toEqual(["first", "second"]);
    const later = [
      { id: 6, user_id: "first", actor_ids: JSON.stringify(first) },
      { id: 7, user_id: "third", actor_ids: null }
    ];
    expect(pendingCollaborationActorIds(later, 2, "fourth")).toEqual(["first", "second", "third", "fourth"]);
    expect(pendingCollaborationActorIds(later, 6)).toEqual(["third"]);
    expect(pendingCollaborationActorIds(later, 7)).toEqual([]);
    expect(() => pendingCollaborationActorIds([{ id: 8, user_id: "sender", actor_ids: '["first",42]' }], 7))
      .toThrow("Invalid collaboration editor history");
  });
});

describe("custom icon ownership and disk spelling", () => {
  it("separates publication from accepted replay and rejects aliases even on case-insensitive storage", async () => {
    await mkdir(customIconUploadRoot, { recursive: true });
    const directory = await mkdtemp(path.join(customIconUploadRoot, "usr_icons_"));
    const owner = path.basename(directory);
    const value = `image:/upload/icons/${owner}/cicon_Mixed.png`;
    const alias = value.replace("Mixed", "mixed");
    client.execute.mockReset();
    client.queryOne.mockImplementation(async (sql) => {
      if (sql.includes("FROM users")) return { id: owner, attachment_generation: 1 };
      if (sql.includes("FROM pages")) return { id: "page", owner_id: owner };
      return undefined;
    });
    try {
      await writeFile(path.join(directory, "cicon_Mixed.png"), "existing");
      await expect(assertNewAccordionImages([value], owner, "editor", client))
        .rejects.toMatchObject({ code: "INVALID_CUSTOM_ICON" });
      await assertNewAccordionImages([value], owner, owner, client);
      await assertMaterializedAccordionImages([value, value], owner);
      for (const unavailable of [alias, value.replace(owner, "another"), value.replace("Mixed", "missing")]) {
        await expect(assertMaterializedAccordionImages([unavailable], owner))
          .rejects.toMatchObject({ code: "INVALID_CUSTOM_ICON" });
      }
      await expect(assertWorkspaceIconReference(alias, owner, owner, client)).rejects.toMatchObject({ code: "INVALID_CUSTOM_ICON" });
      await expect(restoreCustomIconToLibrary(owner, alias)).rejects.toMatchObject({ code: "CUSTOM_ICON_NOT_FOUND" });
      await expect(publishCustomIconForPage(owner, "page", alias)).rejects.toMatchObject({ code: "CUSTOM_ICON_NOT_FOUND" });
      expect(client.execute.mock.calls.some(([sql]) => sql.includes("INSERT INTO"))).toBe(false);
      await restoreCustomIconToLibrary(owner, value);
      await publishCustomIconForPage(owner, "page", value);
      expect(client.execute.mock.calls.filter(([sql]) => sql.includes("INSERT INTO"))).toHaveLength(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
