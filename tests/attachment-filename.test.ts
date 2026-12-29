import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  assertLosslessAttachmentMetadata,
  AttachmentMetadataIntegrityError,
  createAttachmentMetadata,
  isBlockedAttachmentFilename,
  sanitizeAttachmentDownloadFilename,
  sanitizeAttachmentFilename
} from "../src/lib/attachment-metadata-integrity.js";
import { assessInitialCollaborationBootstrap } from "../src/lib/collaboration-bootstrap.js";
import { materializeCollaborationUpdates } from "../src/lib/collaboration-materialization.js";
import { toBlock } from "../src/lib/mappers.js";
import { assertLosslessBackupBlockMetadata } from "../src/lib/structured-metadata-integrity.js";
import type { BlockRow } from "../src/types/domain.js";

describe("Attachment filename round trips", () => {
  const prefix = "가".repeat(254);
  it.each([
    ["dot", prefix + ".txt", prefix],
    ["space", prefix + " 2.txt", prefix],
    ["split pair", prefix + "📎.txt", prefix],
    ["complete pair", "x".repeat(253) + "📎.txt", "x".repeat(253) + "📎"],
    ["mixed whitespace", "notes.\u00a0.\u3000. :stream", "notes"],
    ["empty prefix", ".".repeat(255) + "txt", "attachment"],
    ["NFC before truncation", "e\u0301".repeat(254) + ".txt", "é".repeat(254)]
  ])("keeps %s canonical for reads, backups and collaboration", (_label, input, expected) => {
    const originalName = sanitizeAttachmentFilename(input);
    expect(originalName).toBe(expected);
    expect(sanitizeAttachmentFilename(originalName)).toBe(originalName);
    const metadata = createAttachmentMetadata({ originalName, mimeType: "text/plain" }, 5);
    const row = {
      id: "blk_file", page_id: "pag_doc", type: "ATTACHMENT", parent_block_id: null,
      markdown: originalName, metadata: JSON.stringify(metadata), html_cache: null,
      checked: 0, sort_order: 0, created_at: "2026-12-29", updated_at: "2026-12-29"
    } satisfies BlockRow;
    expect(assertLosslessAttachmentMetadata(row.metadata, 5n)).toEqual(metadata.attachment);
    assertLosslessBackupBlockMetadata(row);
    const { id, type, markdown, checked, parentBlockId, sortOrder, metadata: visible } = toBlock(row);
    expect(visible).toEqual(metadata);
    const document = new Y.Doc();
    document.getText("title").insert(0, "Notes");
    const attachment = new Y.Map<unknown>(Object.entries(assertLosslessAttachmentMetadata(visible, 5)));
    document.getMap("blocks").set(id, new Y.Map<unknown>(Object.entries({
      type, markdown, checked, parentBlockId, sortOrder, metadata: new Y.Map([["attachment", attachment]])
    })));
    const candidate = materializeCollaborationUpdates([Y.encodeStateAsUpdate(document)]);
    document.destroy();
    expect(assessInitialCollaborationBootstrap({
      pageTitle: "Notes", storedBlocks: [row], candidate
    })).toEqual({ accepted: true });
  });

  it("keeps stored and download names encodable when trimming or adding a prefix or suffix", () => {
    for (const input of [
      "a\ud800b\udc00.txt",
      "CON." + "n".repeat(239) + "📎.txt",
      "n".repeat(245) + "📎.html"
    ]) {
      const name = sanitizeAttachmentDownloadFilename(input);
      expect(name.length).toBeLessThanOrEqual(255);
      expect(Buffer.from(name).toString()).toBe(name);
      expect(isBlockedAttachmentFilename(name)).toBe(false);
    }
  });

  it("still checks the extension of the final stored name", () => {
    expect(isBlockedAttachmentFilename("x".repeat(249) + ".html.txt")).toBe(true);
  });

  it("refuses a noncanonical inspection result before creating a stored block", () => {
    expect(() => createAttachmentMetadata({ originalName: prefix + ".", mimeType: "text/plain" }, 5))
      .toThrow(AttachmentMetadataIntegrityError);
  });
});
