import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  activeDataTransferTempNames,
  cleanupStaleDataTransferTempFiles,
  dataTransferTempDir,
  releaseDataTransferTempName
} from "../src/lib/data-transfer.js";
import {
  lostRepairText,
  readCollaborationMaterialization,
  repairCollaborationDocument
} from "../src/lib/collaboration-materialization.js";
import { assertCanonicalStructuredMetadataModel } from "../src/lib/structured-metadata-canonical.js";
import { assertStructuredBlockMetadataIntegrity } from "../src/lib/structured-metadata-integrity.js";
import { planNotionImport } from "../src/lib/notion-archive.js";
import { crc32 } from "../src/lib/zip.js";
// @ts-expect-error Browser JS module without .d.ts declarations
import { PageCollaborationSession, mergeConcurrentValue, reconcileYMap } from "../public/collaboration.js";
// @ts-expect-error Browser JS module without .d.ts declarations
import { createCollaborationRecoveryStore } from "../public/collaboration-recovery-store.js";

const temporaryPaths: string[] = [];
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZN0AAAAASUVORK5CYII=",
  "base64"
);

function deflatedZip(entries: [string, string | Buffer][]) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [entryName, source] of entries) {
    const name = Buffer.from(entryName);
    const data = Buffer.from(source);
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const flags = 0x0800;
    const header = Buffer.alloc(30);
    const entry = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(header, name, compressed);
    central.push(entry, name);
    offset += header.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

async function writeNotionArchive(entries: [string, string | Buffer][]) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "brainvault-audit-notion-"));
  temporaryPaths.push(dir);
  const archive = path.join(dir, "export.zip");
  await writeFile(archive, deflatedZip(entries));
  let part = 0;
  return { archive, nextFile: () => path.join(dir, `part-${++part}`) };
}

afterEach(async () => {
  await Promise.all(
    temporaryPaths.splice(0).map((target) => {
      releaseDataTransferTempName(target);
      return rm(target, { recursive: true, force: true }).catch(() => undefined);
    })
  );
});

describe("Data-loss audit remediation", () => {
  it("protects active data-transfer temp directories from stale cleanup", async () => {
    const activeName = `restore_active_guard_${Date.now()}`;
    const activeDir = path.join(dataTransferTempDir, activeName);
    const activeFile = path.join(activeDir, "attachments", "blk_1");
    temporaryPaths.push(activeDir);
    await mkdir(path.dirname(activeFile), { recursive: true });
    await writeFile(activeFile, "important-attachment-bytes");

    activeDataTransferTempNames.add(activeName);
    const farFuture = Date.now() + 7 * 24 * 60 * 60 * 1000;
    await cleanupStaleDataTransferTempFiles(farFuture);
    await expect(access(activeFile)).resolves.toBeUndefined();

    releaseDataTransferTempName(activeDir);
    await cleanupStaleDataTransferTempFiles(farFuture);
    await expect(access(activeDir)).rejects.toThrow();
  });

  it("preserves Markdown angle-bracket prose and non-trivial media/asset paths during Notion import", async () => {
    const pageStem = "Notes 1234567890abcdef1234567890abcdef";
    const { archive, nextFile } = await writeNotionArchive([
      [
        `${pageStem}.md`,
        [
          "# Engineering Notes",
          "",
          "Use Array<string> with TOKEN=<your-api-key>.",
          "",
          "Avoid <textarea> here; keep the rest of these important notes.",
          "",
          "[Report](Report #2.pdf)",
          "",
          "![Chart](100% chart.png)"
        ].join("\n")
      ],
      ["Report #2.pdf", Buffer.from("%PDF-1.4\nbody")],
      ["100% chart.png", png],
      ["Notes/demo.mp4", Buffer.from("00000018ftypmp42")],
      ["root-orphan.txt", Buffer.from("unreferenced root file")]
    ]);

    const result = await planNotionImport(archive, nextFile);
    expect(result.pages).toHaveLength(1);
    const [page] = result.pages;
    const joinedBlocks = page.blocks.join("\n");
    expect(joinedBlocks).toContain("Array<string>");
    expect(joinedBlocks).toContain("TOKEN=<your-api-key>");
    expect(joinedBlocks).toContain("Avoid <textarea> here; keep the rest of these important notes.");
    const assetNames = page.assets.map((asset) => asset.name).sort();
    expect(assetNames).toEqual(["100% chart.png", "Report #2.pdf", "demo.mp4", "root-orphan.txt"]);
  });

  it("rewrites HTML <video> and <audio> tags into attachment links during Notion HTML import", async () => {
    const pageStem = "Media 1234567890abcdef1234567890abcdef";
    const { archive, nextFile } = await writeNotionArchive([
      [
        `${pageStem}.html`,
        '<html><body><article><header><h1 class="page-title">Media</h1></header><div class="page-body">'
          + '<video src="Media/clip.mp4"></video>'
          + '<audio><source src="Media/voice.ogg"></audio>'
          + "</div></article></body></html>"
      ],
      ["Media/clip.mp4", Buffer.from("00000018ftypmp42")],
      ["Media/voice.ogg", Buffer.from("OggSvoice")]
    ]);

    const result = await planNotionImport(archive, nextFile);
    const [page] = result.pages;
    expect(page.assets.map((asset) => asset.name).sort()).toEqual(["clip.mp4", "voice.ogg"]);
    const html = page.blocks.join("\n");
    for (const asset of page.assets) {
      expect(html).toContain(`/api/blocks/${asset.id}/attachment`);
    }
  });

  it("treats enum fields atomically on client merge and repairs legacy merged enum corruption on server", () => {
    expect(mergeConcurrentValue({ textAlign: "left" }, { textAlign: "center" }, { textAlign: "right" }))
      .toEqual({ textAlign: "right" });
    expect(mergeConcurrentValue({ codeLanguage: "javascript" }, { codeLanguage: "python" }, { codeLanguage: "rust" }))
      .toEqual({ codeLanguage: "rust" });

    const clientDoc = new Y.Doc();
    const blockMap = clientDoc.getMap("block");
    reconcileYMap(Y, blockMap, {
      type: "CODE",
      markdown: "const x = 1;",
      checked: false,
      parentBlockId: null,
      sortOrder: 0,
      metadata: { codeLanguage: "typescript", textAlign: "center" }
    });
    expect(blockMap.get("type")).toBe("CODE");
    expect((blockMap.get("metadata") as Y.Map<unknown>).get("codeLanguage")).toBe("typescript");
    expect((blockMap.get("metadata") as Y.Map<unknown>).get("textAlign")).toBe("center");
    clientDoc.destroy();

    const corruptedDoc = new Y.Doc();
    corruptedDoc.transact(() => {
      corruptedDoc.getText("title").insert(0, "Shared Page");
      const blocks = corruptedDoc.getMap("blocks");
      const corrupted = new Y.Map<unknown>();
      const corruptedType = new Y.Text();
      corruptedType.insert(0, "HEADING_1TODO");
      const markdown = new Y.Text();
      markdown.insert(0, "Important note");
      const meta = new Y.Map<unknown>();
      const badAlign = new Y.Text();
      badAlign.insert(0, "crightnter");
      const badLang = new Y.Text();
      badLang.insert(0, "pythonrust");
      meta.set("textAlign", badAlign);
      meta.set("codeLanguage", badLang);
      corrupted.set("type", corruptedType);
      corrupted.set("markdown", markdown);
      corrupted.set("checked", false);
      corrupted.set("parentBlockId", null);
      corrupted.set("sortOrder", 0);
      corrupted.set("metadata", meta);
      blocks.set("blk_1", corrupted);
    });

    const report = { relocatedBlocks: 0 };
    expect(repairCollaborationDocument(corruptedDoc, report)).toBe(true);
    const materialized = readCollaborationMaterialization(corruptedDoc);
    expect(materialized.blocks).toHaveLength(1);
    expect(materialized.blocks[0].type).toBe("HEADING_1");
    expect(materialized.blocks[0].markdown).toBe("Important note");
    corruptedDoc.destroy();
  });

  it("preserves numeric and boolean values in lostRepairText when structured rows overflow", () => {
    const before = {
      database: {
        rows: [
          { id: "r1", values: { p_title: "Kept", p_num: 10, p_bool: false } },
          { id: "r2", values: { p_title: "", p_num: 4250, p_bool: true } }
        ]
      }
    };
    const after = {
      database: {
        rows: [
          { id: "r1", values: { p_title: "Kept", p_num: 10, p_bool: false } }
        ]
      }
    };
    const lost = lostRepairText(before, after);
    expect(lost).toContain("4250");
    expect(lost).toContain("true");
  });

  it("accepts valid legacy TIMETABLE, AI_CHAT, and titleless DATABASE models as canonical for bootstrap", () => {
    const legacyTimetable = {
      timetable: {
        title: "Daily Plan",
        date: "2026-12-11",
        interval: 15,
        entries: [
          { id: "e2", start: "11:00", end: "12:00", title: "Second", note: "", completed: false },
          { id: "e1", start: "09:00", end: "10:00", title: "First", note: "", completed: true }
        ]
      }
    };
    assertStructuredBlockMetadataIntegrity("TIMETABLE", legacyTimetable);
    expect(() => assertCanonicalStructuredMetadataModel("TIMETABLE", legacyTimetable)).not.toThrow();

    const legacyAiChat = {
      aiChat: {
        title: "Q&A",
        provider: "chatgpt",
        model: "gpt-4o",
        answeredAt: "2026-12-11T12:00",
        question: "Hi",
        answer: "Hello"
      }
    };
    assertStructuredBlockMetadataIntegrity("AI_CHAT", legacyAiChat);
    expect(() => assertCanonicalStructuredMetadataModel("AI_CHAT", legacyAiChat)).not.toThrow();

    const titlelessDatabase = {
      database: {
        title: "Metrics",
        activeViewId: "view_1",
        properties: [
          { id: "p_num", name: "Count", type: "number", options: [] }
        ],
        rows: [
          { id: "r1", values: { p_num: 42 } }
        ],
        views: [
          {
            id: "view_1",
            name: "Table",
            type: "table",
            filters: [],
            sorts: [],
            groupPropertyId: null,
            hiddenPropertyIds: []
          }
        ]
      }
    };
    assertStructuredBlockMetadataIntegrity("DATABASE", titlelessDatabase);
    expect(() => assertCanonicalStructuredMetadataModel("DATABASE", titlelessDatabase)).not.toThrow();
  });

  it("prevents stale attachment resurrection, sibling overwrite on reorder, title clobbering, and demoted-leader wedging in PageCollaborationSession", async () => {
    const storeMap = new Map<string, string>();
    const memoryStorage = {
      get length() { return storeMap.size; },
      key(index: number) { return [...storeMap.keys()][index] ?? null; },
      getItem(key: string) { return storeMap.get(key) ?? null; },
      setItem(key: string, value: string) { storeMap.set(key, value); },
      removeItem(key: string) { storeMap.delete(key); },
      async flush() {}
    };
    const recoveryStore = createCollaborationRecoveryStore(memoryStorage, { sourceId: "tab_test" });
    const session = new PageCollaborationSession(Y, {
      accountId: "usr_test",
      recoverySourceId: "tab_test",
      recoveryStore,
      page: {
        id: "pag_test",
        title: "Project Plan",
        access: { canEdit: true },
        blocks: [
          {
            id: "blk_1",
            type: "MARKDOWN",
            markdown: "Original 1",
            checked: false,
            parentBlockId: null,
            sortOrder: 0,
            metadata: null
          },
          {
            id: "blk_2",
            type: "MARKDOWN",
            markdown: "Original 2",
            checked: false,
            parentBlockId: null,
            sortOrder: 1,
            metadata: null
          },
          {
            id: "blk_att",
            type: "ATTACHMENT",
            markdown: "spec.pdf",
            checked: false,
            parentBlockId: null,
            sortOrder: 2,
            metadata: {
              attachment: {
                originalName: "spec.pdf",
                mimeType: "application/pdf",
                size: 123
              }
            }
          }
        ]
      },
      api: async () => ({})
    });

    session.documentEpoch = "epoch_test";
    session.initializeFromPage();
    const sentFrames: Uint8Array[] = [];
    session.socket = {
      readyState: 1,
      send(frame: Uint8Array) { sentFrames.push(frame); },
      close() {}
    };
    session.synced = true;
    session.ready = true;
    session.lastUpdateId = 5;

    // 1. Delete attachment and clear tombstone; stale reconcile must not resurrect it.
    await session.deleteBlock("blk_att", { allowDisconnected: true });
    session.clearMaterializedAttachmentTombstones(["blk_att"]);
    expect(session.blocks.has("blk_att")).toBe(false);
    session.reconcileServerAttachments([
      {
        id: "blk_att",
        type: "ATTACHMENT",
        markdown: "spec.pdf",
        checked: false,
        parentBlockId: null,
        sortOrder: 2,
        metadata: {
          attachment: { originalName: "spec.pdf", mimeType: "application/pdf", size: 123 }
        }
      }
    ]);
    expect(session.blocks.has("blk_att")).toBe(false);

    // 2. Peer updates blk_2; orderOnly upsertBlocks with stale blk_2 markdown must keep peer's text.
    await session.upsertBlock(
      {
        id: "blk_2",
        type: "MARKDOWN",
        markdown: "Peer edited 2",
        checked: false,
        parentBlockId: null,
        sortOrder: 1,
        metadata: null
      },
      { allowDisconnected: true }
    );
    await session.upsertBlocks(
      [
        {
          id: "blk_2",
          type: "MARKDOWN",
          markdown: "Original 2",
          checked: false,
          parentBlockId: null,
          sortOrder: 0,
          metadata: null
        },
        {
          id: "blk_1",
          type: "MARKDOWN",
          markdown: "Original 1",
          checked: false,
          parentBlockId: null,
          sortOrder: 1,
          metadata: null
        },
        {
          id: "blk_deleted_peer",
          type: "MARKDOWN",
          markdown: "Should not resurrect",
          checked: false,
          parentBlockId: null,
          sortOrder: 2,
          metadata: null
        }
      ],
      { allowDisconnected: true, orderOnly: true }
    );
    const snapshotAfterOrder = session.getSnapshot();
    const blk2 = snapshotAfterOrder.blocks.find((block: { id: string }) => block.id === "blk_2");
    expect(blk2.markdown).toBe("Peer edited 2");
    expect(blk2.sortOrder).toBe(0);
    expect(snapshotAfterOrder.blocks.some((block: { id: string }) => block.id === "blk_deleted_peer")).toBe(false);

    // 3. Concurrent title edit rebase via baseTitle preserves peer prefix and local suffix.
    session.doc.transact(() => {
      const titleText = session.doc.getText("title");
      titleText.insert(0, "Q4 ");
    });
    const rebasedTitle = await session.setTitle("Project Plan v2", { baseTitle: "Project Plan" });
    expect(rebasedTitle).toBe("Q4 Project Plan v2");
    expect(session.getSnapshot().title).toBe("Q4 Project Plan v2");

    // 4. Demoted bootstrap leader handles bootstrap-wait + COLLABORATION_NOT_SYNCED without wedging.
    sentFrames.length = 0;
    session.pendingLocalUpdates = 1;
    session.startupUpdatePending = true;
    session.needsRecovery = false;
    session.ready = false;
    session.handleControlMessage(JSON.stringify({ type: "bootstrap-wait", connectionId: "con_1" }));
    expect(session.synced).toBe(false);
    session.handleControlMessage(JSON.stringify({
      type: "error",
      code: "COLLABORATION_NOT_SYNCED",
      message: "Wait for document synchronization"
    }));
    expect(session.pendingLocalUpdates).toBe(0);
    expect(session.needsRecovery).toBe(true);
    expect(session.startupUpdatePending).toBe(false);
    // Subsequent sync-complete resends the full state (incrementing pendingLocalUpdates to 1),
    // and update-ack then marks the session ready.
    session.handleControlMessage(JSON.stringify({
      type: "sync-complete",
      connectionId: "con_1",
      bootstrap: false,
      lastUpdateId: 6
    }));
    expect(sentFrames.length).toBe(1);
    expect(session.pendingLocalUpdates).toBe(1);
    session.handleControlMessage(JSON.stringify({
      type: "update-ack",
      updateId: 7,
      snapshot: false
    }));
    expect(session.pendingLocalUpdates).toBe(0);
    expect(session.ready).toBe(true);

    await session.destroy({ flush: false });
  });

  it("enforces source guards for quarantine FOR UPDATE, page-move quarantine, coalesced storage exemption, cover history, and frontend merge/delete recovery", async () => {
    const [quarantineSrc, pageRoutesSrc, historySrc, appSrc] = await Promise.all([
      readFile(new URL("../src/lib/collaboration-quarantine.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/routes/page.routes.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/lib/page-version-history.ts", import.meta.url), "utf8"),
      readFile(new URL("../public/app.js", import.meta.url), "utf8")
    ]);

    expect(quarantineSrc).toMatch(/SELECT COUNT\(\*\) AS history_entries[\s\S]*?FROM page_yjs_updates[\s\S]*?FOR UPDATE/);
    expect(pageRoutesSrc).toContain("quarantineCollaborationHistoryForOwner(client,");
    expect(pageRoutesSrc).toContain("withRawCoverUrlForHistory(client,");
    expect(historySrc).toContain("await checkPageStorageGrowth(client, input.pageId, input.source === \"COLLABORATION\", input.tagCountDelta)");
    expect(appSrc).toContain("if (!deletionSucceeded) row.dataset.deleting = \"false\";");
    expect(appSrc).toContain("setMergeBlockLocked(row, textarea, true);");
    expect(appSrc).toContain("focus.isToggleBody ? getToggleMarkdownFromRow(row, merged) : merged");
    expect(appSrc).toContain("if (collaborationTitleMutationPromise) pending.push(collaborationTitleMutationPromise);");
  });
});
