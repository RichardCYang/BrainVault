import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DbClient } from "../src/lib/db.js";
import { collaborationBlockPrefix, reserveCollaborationBlocks } from "../src/lib/collaboration-block-reservations.js";
import { reserveCollaborationStorage } from "../src/lib/workspace-storage.js";
import { createDefaultAccordionData, summarizeAccordionData } from "../src/lib/accordion.js";

const port = vi.hoisted(() => ({ on: vi.fn(), postMessage: vi.fn() }));
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:worker_threads")>(),
  parentPort: port
}));
import "../src/lib/collaboration-update-worker.js";

const metadata = { attachment: { originalName: "note.txt", mimeType: "text/plain", size: 42 } };
const file = {
  id: "blk_file", type: "ATTACHMENT" as const, markdown: "note.txt", metadata,
  checked: false, parentBlockId: null, sortOrder: 10
};
const handle = port.on.mock.calls.find(([event]) => event === "message")![1];

function validate(edit: (block: Y.Map<unknown>, doc: Y.Doc) => void) {
  const doc = new Y.Doc();
  doc.getText("title").insert(0, "Test");
  const block = new Y.Map<unknown>();
  const { id, metadata, ...fields } = file;
  for (const [name, value] of Object.entries(fields)) block.set(name, value);
  const attachment = new Y.Map<unknown>(Object.entries(metadata.attachment));
  block.set("metadata", new Y.Map([["attachment", attachment]]));
  doc.getMap("blocks").set(id, block);
  const currentState = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  edit(block, doc);
  const update = Y.encodeStateAsUpdate(doc, vector);
  doc.destroy();
  port.postMessage.mockClear();
  handle({ kind: "validation", id: 1, currentState, update, maxStateBytes: 1024 * 1024 });
  expect(port.postMessage).toHaveBeenCalledTimes(1);
  return port.postMessage.mock.calls[0][0];
}

describe("collaboration update admission", () => {
  it("leaves SQL attachment usage charged when the map omits an upload", () => {
    const result = validate((_, doc) => doc.getMap("blocks").delete(file.id));
    expect(result.workspaceChange.contentDelta).toBe(0);
  });

  it("accounts for the stored summary, metadata and escaping", () => {
    const accordion = createDefaultAccordionData();
    accordion.items[0].content = '서울 "봄"\n'.repeat(50);
    const result = validate((_, doc) => {
      const items = new Y.Array();
      items.insert(0, accordion.items.map((item) => new Y.Map<unknown>(Object.entries(item))));
      const data = new Y.Map<unknown>(Object.entries({ ...accordion, items }));
      doc.getMap("blocks").set("blk_test", new Y.Map<unknown>(Object.entries({
        type: "ACCORDION", markdown: "", sortOrder: 20, checked: false,
        metadata: new Y.Map([["accordion", data]]), parentBlockId: null
      })));
    });
    expect(result.ok).toBe(true);
    expect(result.workspaceChange.contentDelta).toBe(384 + Buffer.byteLength(JSON.stringify(summarizeAccordionData(accordion)))
      + Buffer.byteLength(JSON.stringify(JSON.stringify({ accordion }))));
  });

  it.each([-500, 0, 500])("enforces the history budget for a content change of %i bytes", async (delta) => {
    const client = {
      queryOne: vi.fn().mockResolvedValueOnce({ id: "owner" }).mockResolvedValueOnce({ content: 0, history: Number.MAX_SAFE_INTEGER }),
      execute: vi.fn()
    } as unknown as DbClient;
    await expect(reserveCollaborationStorage(client, "page", "owner", delta))
      .rejects.toMatchObject({ code: "WORKSPACE_STORAGE_LIMIT" });
  });

  it("limits new client IDs to the assigned page and workspace before global reservations", async () => {
    const client = { execute: vi.fn(), queryOne: vi.fn(), query: vi.fn(async () => []) } as unknown as DbClient;
    const id = collaborationBlockPrefix("owner", "page") + "a".repeat(32);
    for (const [owner, page, candidate] of [["different", "page", id], ["owner", "other", id], ["owner", "page", "short"]]) {
      await expect(reserveCollaborationBlocks(client, owner, page, [candidate], [], "editor"))
        .rejects.toMatchObject({ code: "BLOCK_ID_CONFLICT" });
    }
    expect(client.execute).not.toHaveBeenCalled();
    await expect(reserveCollaborationBlocks(client, "owner", "page", [id], [], "editor")).resolves.toBeUndefined();
    const repaired = "blk_" + "b".repeat(32);
    await expect(reserveCollaborationBlocks(client, "owner", "page", [repaired], [], "editor", [repaired])).resolves.toBeUndefined();
  });

  it("allows moving an attachment and disallows changing its contents", () => {
    expect(validate((block) => block.set("sortOrder", 20))).toMatchObject({ ok: true, changed: true });
    for (const [key, value] of Object.entries({ markdown: "new.txt", checked: true, metadata: null })) {
      expect(validate((block) => block.set(key, value))).toMatchObject({ ok: false, code: "ATTACHMENT_READ_ONLY" });
    }
  });

  it("charges for retained deletion markers", () => {
    const result = validate((_, doc) => doc.getMap("deletedAttachments").set("blk_old", true));
    expect(result.ok).toBe(true);
    expect(result.workspaceChange.contentDelta).toBeGreaterThanOrEqual("blk_old".length);
  });

  it("rejects other pages' reserved and materialized block IDs", async () => {
    const other = { page_id: "other", id: collaborationBlockPrefix("owner", "page") + "d".repeat(32), type: "TEXT" };
    for (const pending of [true, false]) {
      const client = {
        execute: vi.fn(),
        queryOne: vi.fn(async (sql: string) => pending && sql.includes("pending_collaboration_blocks") ? other : null),
        query: vi.fn(async () => pending ? [] : [other])
      } as unknown as DbClient;
      await expect(reserveCollaborationBlocks(client, "owner", "page", [other.id], [], "editor"))
        .rejects.toMatchObject({ code: "BLOCK_ID_CONFLICT" });
    }
  });

  it("checks an attachment reintroduced from a canonical SQL upload", async () => {
    const client = {
      execute: vi.fn(), queryOne: vi.fn(),
      query: vi.fn(async () => [{ ...file, page_id: "page", checked: 0, metadata: JSON.stringify(metadata) }])
    } as unknown as DbClient;
    const add = (block: typeof file) => reserveCollaborationBlocks(client, "owner", "page", [file.id], [block], "editor");
    await expect(add(file)).resolves.toBeUndefined();
    await expect(add({ ...file, markdown: "new.txt" })).rejects.toMatchObject({ code: "ATTACHMENT_READ_ONLY" });
  });
});
