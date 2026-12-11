import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as Y from "yjs";
import {
  mergeConcurrentValue,
  reconcileYMap
} from "../public/collaboration.js";
import { planDatabasePropertyTypeChange } from "../public/database-block.js";
import { assertMariaDbCrashDurabilityVariables } from "../src/lib/database-durability.ts";

process.env.NODE_ENV ??= "test";
process.env.DATABASE_URL ??= "mariadb://report:unused@127.0.0.1:1/report";
process.env.JWT_SECRET ??= "0123456789abcdef0123456789abcdef";

const {
  lostRepairText,
  readCollaborationMaterialization,
  repairCollaborationDocument
} = await import("../src/lib/collaboration-materialization.ts");
const { sharedPageResourceLimits } = await import("../src/lib/page-resource-limits.ts");

const collaborationJs = readFileSync(new URL("../public/collaboration.js", import.meta.url), "utf8");
const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const databaseBlockJs = readFileSync(new URL("../public/database-block.js", import.meta.url), "utf8");
const timetableBlockJs = readFileSync(new URL("../public/timetable-block.js", import.meta.url), "utf8");
const ganttBlockJs = readFileSync(new URL("../public/gantt-block.js", import.meta.url), "utf8");
const encryptedCollectionsJs = readFileSync(new URL("../public/encrypted-collections.js", import.meta.url), "utf8");
const dataTransferTs = readFileSync(new URL("../src/lib/data-transfer.ts", import.meta.url), "utf8");
const blockRoutesTs = readFileSync(new URL("../src/routes/block.routes.ts", import.meta.url), "utf8");
const pageRoutesTs = readFileSync(new URL("../src/routes/page.routes.ts", import.meta.url), "utf8");
const customIconsTs = readFileSync(new URL("../src/lib/custom-icons.ts", import.meta.url), "utf8");
const serverTs = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
const dataRoutesTs = readFileSync(new URL("../src/routes/data.routes.ts", import.meta.url), "utf8");
const collaborationServerTs = readFileSync(new URL("../src/lib/collaboration-server.ts", import.meta.url), "utf8");
const collaborationWorkerTs = readFileSync(new URL("../src/lib/collaboration-update-worker.ts", import.meta.url), "utf8");

test("collaborative block Y.Map mutations never spread disallowed id key into reconcileYMap", () => {
  // Regression for Bug #1: deleteBlock(promoteChildren), replaceBlockWithAttachmentPreservingChildren,
  // and placeAttachmentAfterSourceIfUnchanged previously spread `{ ...current, ... }` (which contains `id`),
  // triggering permanent 1008 rejection in readCollaborationMaterialization.
  assert.doesNotMatch(
    collaborationJs,
    /reconcileYMap\([^)]*\{\s*\.\.\.current\b/,
    "reconcileYMap must never spread a normalized block carrying id"
  );

  const doc = new Y.Doc();
  doc.getText("title").insert(0, "Shared Page");
  const blocks = doc.getMap("blocks");
  const map = new Y.Map();
  reconcileYMap(Y, map, {
    type: "MARKDOWN",
    markdown: "hello",
    checked: false,
    parentBlockId: null,
    sortOrder: 0,
    metadata: null
  });
  blocks.set("blk_valid", map);
  const materialized = readCollaborationMaterialization(doc);
  assert.equal(materialized.blocks.length, 1);
  assert.equal(materialized.blocks[0].id, "blk_valid");
  doc.destroy();
});

test("concurrent edits to structured enum, date, and database select cells resolve atomically instead of corrupting", () => {
  const baseDb = {
    database: {
      title: "Tasks",
      properties: [
        { id: "title", name: "Title", type: "title", options: [] },
        {
          id: "prop_status",
          name: "Status",
          type: "select",
          options: [
            { id: "opt-todo", name: "Todo", color: "gray" },
            { id: "opt-doing", name: "Doing", color: "blue" },
            { id: "opt-done", name: "Done", color: "green" }
          ]
        },
        { id: "prop_due", name: "Due", type: "date", options: [] }
      ],
      rows: [
        { id: "row-1", values: { title: "Task", prop_status: "opt-todo", prop_due: "2026-05-01" } }
      ],
      views: [{ id: "view-1", name: "Table", type: "table", filters: [], sorts: [], groupPropertyId: null, hiddenPropertyIds: [] }],
      activeViewId: "view-1"
    }
  };
  const liveDb = structuredClone(baseDb);
  liveDb.database.rows[0].values.prop_status = "opt-doing";
  liveDb.database.rows[0].values.prop_due = "2026-05-10";

  const localDb = structuredClone(baseDb);
  localDb.database.rows[0].values.prop_status = "opt-done";
  localDb.database.rows[0].values.prop_due = "2026-05-20";

  const mergedDb = mergeConcurrentValue(baseDb, liveDb, localDb);
  assert.equal(mergedDb.database.rows[0].values.prop_status, "opt-done");
  assert.equal(mergedDb.database.rows[0].values.prop_due, "2026-05-20");

  // Also verify Y.Map storage stores select/date values and gantt dates as atomic strings, not Y.Text
  const doc = new Y.Doc();
  const root = doc.getMap("test");
  const dbMap = new Y.Map();
  root.set("db", dbMap);
  reconcileYMap(Y, dbMap, localDb);
  const storedRowValues = dbMap.get("database").get("rows").get(0).get("values");
  assert.equal(typeof storedRowValues.get("prop_status"), "string");
  assert.equal(typeof storedRowValues.get("prop_due"), "string");
  assert.ok(storedRowValues.get("title") instanceof Y.Text, "free-text title cell remains Y.Text");

  const ganttMap = new Y.Map();
  root.set("gantt", ganttMap);
  reconcileYMap(Y, ganttMap, {
    gantt: {
      title: "Roadmap",
      scale: "week",
      viewStart: "2026-05-01",
      tasks: [{ id: "t1", title: "Spec", status: "in_progress", start: "2026-05-01", end: "2026-05-10" }]
    }
  });
  const storedTask = ganttMap.get("gantt").get("tasks").get(0);
  assert.equal(typeof storedTask.get("status"), "string");
  assert.equal(typeof storedTask.get("start"), "string");
  assert.equal(typeof storedTask.get("end"), "string");
  assert.ok(storedTask.get("title") instanceof Y.Text);
  doc.destroy();
});

test("collaboration repair preserves justify textAlign and rescues numeric timetable schedule fields", () => {
  const doc = new Y.Doc();
  doc.getText("title").insert(0, "Justify Test");
  const blocks = doc.getMap("blocks");
  const blockMap = new Y.Map();
  blockMap.set("type", "MARKDOWN");
  const markdownText = new Y.Text();
  markdownText.insert(0, "A".repeat(20_050)); // Trigger repair overflow
  blockMap.set("markdown", markdownText);
  blockMap.set("checked", false);
  blockMap.set("parentBlockId", null);
  blockMap.set("sortOrder", 0);
  const metaMap = new Y.Map();
  metaMap.set("textAlign", "justify");
  blockMap.set("metadata", metaMap);
  blocks.set("blk_justify", blockMap);

  repairCollaborationDocument(doc);
  const materialized = readCollaborationMaterialization(doc);
  const primary = materialized.blocks.find((b) => b.id === "blk_justify");
  assert.equal(primary?.metadata?.textAlign, "justify");
  doc.destroy();

  const lost = lostRepairText(
    { timetable: { entries: [{ id: "e1", title: "Math", day: 2, startMinutes: 540, endMinutes: 600 }] } },
    { timetable: { entries: [] } }
  );
  assert.match(lost, /\b540\b/);
  assert.match(lost, /\b600\b/);
  assert.match(lost, /\b2\b/);
});

test("readCollaborationMaterialization enforces sharedPageResourceLimits.maxBlocks and markdown byte limit", () => {
  const doc = new Y.Doc();
  doc.getText("title").insert(0, "Too Many Blocks");
  const blocks = doc.getMap("blocks");
  for (let i = 0; i <= sharedPageResourceLimits.maxBlocks; i += 1) {
    const m = new Y.Map();
    m.set("type", "MARKDOWN");
    m.set("markdown", "");
    m.set("checked", false);
    m.set("parentBlockId", null);
    m.set("sortOrder", i);
    m.set("metadata", null);
    blocks.set(`blk_${i}`, m);
  }
  assert.throws(
    () => readCollaborationMaterialization(doc),
    /too many blocks/i
  );
  doc.destroy();
  assert.match(collaborationWorkerTs, /assertCollaborationRenderedPageResourceBudget/);
});

test("collaboration client guards bootstrap reset, materialization tracking, tombstone preservation, and pre-sync attachments", () => {
  assert.match(collaborationJs, /canResetUnacknowledgedInitialBootstrap\(\)/);
  assert.match(collaborationJs, /this\.materializationInFlight\s*\|\|\s*this\.materializationPending/);
  assert.match(collaborationJs, /while \(this\.pendingPreparedLocalMutations > 0 \|\| this\.pendingLocalUpdates > 0\)/);
  assert.match(collaborationJs, /if \(deletedAttachments\.has\(replacement\.id\) \|\| this\.knownDeletedAttachmentIds\.has\(replacement\.id\)\)/);
  assert.match(collaborationJs, /if \(deletedAttachments\.has\(attachment\.id\) \|\| this\.knownDeletedAttachmentIds\.has\(attachment\.id\)\)/);
  assert.match(collaborationJs, /this\.pendingCanonicalAttachments\.push\(message\.block\)/);
  assert.match(collaborationServerTs, /\|\|\s*!client\.synced/);
});

test("database multi_select to select conversion reports lostCount for rows with 2+ tags", () => {
  const property = {
    id: "tags",
    name: "Tags",
    type: "multi_select",
    options: [
      { id: "a", name: "A", color: "blue" },
      { id: "b", name: "B", color: "green" }
    ]
  };
  const database = {
    properties: [property],
    rows: [
      { id: "r1", values: { tags: ["a", "b"] } },
      { id: "r2", values: { tags: ["a"] } }
    ]
  };
  const plan = planDatabasePropertyTypeChange(database, property, "select");
  assert.equal(plan.lostCount, 1, "row with 2 selected tags must count as losing data");
});

test("frontend save, undo, toggle attachment, rate-limit, read-mode todo, read-only confirm, and E2EE guards are wired", () => {
  // TOGGLE title check before replacing block on attachment upload
  assert.match(appJs, /const hasToggleTitle = sourceType === "TOGGLE"/);
  // Collaboration rebase WeakMaps carried across Undo/Redo DOM replacement
  assert.match(appJs, /collaborationTextBases\.set\(target, collaborationTextBases\.get\(source\)\)/);
  assert.match(appJs, /collaborationMetadataBases\.set\(target, collaborationMetadataBases\.get\(source\)\)/);
  // Transient 408 and 429 excluded from isDefinitiveApiError
  assert.match(appJs, /status !== 408 && status !== 429/);
  // Read-mode TODO retries wired into retryFailedPageSaves and flushPendingPageEdits
  assert.match(appJs, /hasPendingReadModeTodoSaves\(\) && canToggleTodoInReadMode\(\)/);
  // Title save errors enter save-error and indicator reflects pageTitle.save-error
  assert.match(appJs, /elements\.pageTitle\.classList\.contains\("save-error"\)/);
  // captureBlockDeletionUndo inspects live DOM checked/metadata
  assert.match(appJs, /const liveChecked = getBlockChecked\(row\)\?\.checked \?\? Boolean\(block\?\.checked\)/);
  // Uncommitted database property options protected by beforeunload and committed on flush
  assert.match(databaseBlockJs, /options\.dataset\.uncommitted = "true"/);
  assert.match(appJs, /hasUncommittedDatabaseOptionsInputs\(\)/);
  // Async delete confirmation callbacks re-check isReadOnly()
  assert.match(databaseBlockJs, /!confirmed \|\| !editor\.isConnected \|\| isReadOnly\(\)/);
  assert.match(timetableBlockJs, /!confirmed \|\| !editor\.isConnected \|\| isReadOnly\(\)/);
  assert.match(ganttBlockJs, /!confirmed \|\| !editor\.isConnected \|\| isReadOnly\(\)/);
  // E2EE ambiguous create verifies credentials before reporting saved
  assert.match(encryptedCollectionsJs, /createOutcomeMismatch/);
  assert.match(encryptedCollectionsJs, /fingerprintCreateAttempt/);
});

test("backend restore limits, custom icon publications/fsync, deep cascade deletion, durability, and Windows lease shutdown", () => {
  // Quota lowering does not block trusted snapshot restore (enforceConfiguredSizeLimits: false)
  assert.match(dataTransferTs, /if \(enforceConfiguredSizeLimits\) \{\s*assertAttachmentStorageLimit\(/);
  assert.match(dataTransferTs, /const attachmentEntryLimit = enforceConfiguredSizeLimits/);
  // Missing custom icon files filtered from customIconPublications
  assert.match(dataTransferTs, /availableIconFileNames\.has\(item\.fileName\)/);
  // Deep hierarchy deletion detaches parent links before DELETE
  assert.match(dataTransferTs, /SET b\.parent_block_id = NULL/);
  assert.match(dataTransferTs, /UPDATE pages SET parent_page_id = NULL WHERE owner_id = \?/);
  assert.match(blockRoutesTs, /UPDATE blocks SET parent_block_id = NULL WHERE page_id = \? AND id IN/);
  assert.match(pageRoutesTs, /UPDATE blocks SET parent_block_id = NULL WHERE page_id IN/);
  // Custom icons fsynced before DB commit
  assert.match(customIconsTs, /await syncPath\(filePath\);\s*await syncPath\(ownerDirectory\);/);
  // Windows-safe graceful lease-loss shutdown & awaits dataTransferCleanupInFlight
  assert.doesNotMatch(serverTs, /process\.kill\(process\.pid,\s*"SIGTERM"\)/);
  assert.match(serverTs, /requestGracefulShutdown\("LEASE_LOST"\)/);
  assert.match(serverTs, /dataTransferCleanupInFlight/);
  // Data upload temp protection uses req.res?.once("close")
  assert.doesNotMatch(dataRoutesTs, /req\.once\("close"/);
  // MariaDB durability rejects innodb_doublewrite=OFF
  assert.throws(
    () => assertMariaDbCrashDurabilityVariables([
      { Variable_name: "innodb_flush_log_at_trx_commit", Value: "1" },
      { Variable_name: "innodb_doublewrite", Value: "OFF" },
      { Variable_name: "log_bin", Value: "OFF" }
    ]),
    /innodb_doublewrite=OFF/
  );
  assert.doesNotThrow(() => assertMariaDbCrashDurabilityVariables([
    { Variable_name: "innodb_flush_log_at_trx_commit", Value: "1" },
    { Variable_name: "innodb_doublewrite", Value: "ON" },
    { Variable_name: "log_bin", Value: "OFF" }
  ]));
});
