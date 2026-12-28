import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DbClient } from "../src/lib/db.js";
import { reserveCollaborationBlocks } from "../src/lib/collaboration-block-reservations.js";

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
    const other = { page_id: "other", id: "blk_text", type: "TEXT" };
    for (const pending of [true, false]) {
      const client = {
        execute: vi.fn(),
        queryOne: vi.fn(async (sql: string) => pending && sql.includes("pending_collaboration_blocks") ? other : null),
        query: vi.fn(async () => pending ? [] : [other])
      } as unknown as DbClient;
      await expect(reserveCollaborationBlocks(client, "owner", "page", [other.id], []))
        .rejects.toMatchObject({ code: "BLOCK_ID_CONFLICT" });
    }
  });

  it("checks an attachment reintroduced from a canonical SQL upload", async () => {
    const client = {
      execute: vi.fn(), queryOne: vi.fn(),
      query: vi.fn(async () => [{ ...file, page_id: "page", checked: 0, metadata: JSON.stringify(metadata) }])
    } as unknown as DbClient;
    const add = (block: typeof file) => reserveCollaborationBlocks(client, "owner", "page", [file.id], [block]);
    await expect(add(file)).resolves.toBeUndefined();
    await expect(add({ ...file, markdown: "new.txt" })).rejects.toMatchObject({ code: "ATTACHMENT_READ_ONLY" });
  });
});
