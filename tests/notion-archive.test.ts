import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertLosslessAttachmentMetadata } from "../src/lib/attachment-metadata-integrity.js";
import * as attachments from "../src/lib/attachments.js";
import * as database from "../src/lib/db.js";
import { renderBlockHtml } from "../src/lib/markdown.js";
import { extractNotionAsset, planNotionImport } from "../src/lib/notion-archive.js";
import { importNotionZip } from "../src/lib/notion-import.js";
import { crc32, readZipDirectory } from "../src/lib/zip.js";

const temporaryDirectories: string[] = [];
const parentName = "프로젝트 1234567890abcdef1234567890abcdef";
const childName = "회의 9876543210fedcba9876543210fedcba";
const databaseName = "Tasks 11111111111111111111111111111111";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZN0AAAAASUVORK5CYII=", "base64");

function deflatedZip(entries: [string, string | Buffer][], descriptor = false) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [entryName, source] of entries) {
    const name = Buffer.from(entryName);
    const data = Buffer.from(source);
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const flags = descriptor ? 0x0808 : 0x0800;
    const header = Buffer.alloc(30);
    const entry = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(name.length, 26);
    const dataDescriptor = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) {
      dataDescriptor.writeUInt32LE(0x08074b50);
      dataDescriptor.writeUInt32LE(checksum, 4);
      dataDescriptor.writeUInt32LE(compressed.length, 8);
      dataDescriptor.writeUInt32LE(data.length, 12);
    } else {
      header.writeUInt32LE(checksum, 14);
      header.writeUInt32LE(compressed.length, 18);
      header.writeUInt32LE(data.length, 22);
    }
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(header, name, compressed, dataDescriptor);
    central.push(entry, name);
    offset += header.length + name.length + compressed.length + dataDescriptor.length;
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

async function writeArchive(entries: [string, string | Buffer][], descriptor?: boolean) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "brainvault-notion-test-"));
  temporaryDirectories.push(directory);
  const archive = path.join(directory, "export.zip");
  await writeFile(archive, deflatedZip(entries, descriptor));
  let nextPart = 0;
  return { archive, directory, nextFile: () => path.join(directory, `part-${++nextPart}`) };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("Notion archive import", () => {
  it("stops building a document once the HTML depth limit is reached", async () => {
    const { archive, nextFile } = await writeArchive([["Note.html", "<div>".repeat(129) + "note" + "</div>".repeat(129)]]);
    await expect(planNotionImport(archive, nextFile)).rejects.toMatchObject({ code: "NOTION_ZIP_TOO_LARGE" });
  });

  it("stores the same complete Unicode filename in the block and attachment metadata", async () => {
    const base = "x".repeat(254);
    const file = base + "📎.png";
    const { archive, directory } = await writeArchive([
      [`${parentName}.md`, `# Notes\n\n![image](${encodeURI(file)})`], [file, png]
    ]);
    const client = {
      query: vi.fn().mockResolvedValue([]),
      queryOne: vi.fn().mockImplementation(async (sql: string) => {
        if (sql.includes("FROM users WHERE id")) return { auth_version: 1, attachment_generation: 1 };
        if (sql.includes("FROM user_auth_sessions")) return { id: "session" };
        if (sql.includes("SELECT * FROM pages WHERE id")) return { id: "page", title: "Notes" };
      }),
      execute: vi.fn(),
      executeText: vi.fn()
    };
    vi.spyOn(database, "transaction").mockImplementation(async (fn) => fn(client));
    const move = vi.spyOn(attachments, "moveAttachmentFile").mockImplementation(async (source) => source);
    await importNotionZip(
      { id: "usr_notion", username: "notion", name: "Notion" },
      { sessionId: "session", authVersion: 1, workspaceGeneration: 1 }, "operation", archive, directory
    );
    expect(move).toHaveBeenCalledTimes(1);
    expect(await readFile(move.mock.calls[0][0])).toEqual(png);
    const [, values] = client.execute.mock.calls.find(([sql]) => sql.includes("INSERT INTO blocks"))!;
    const index = values.indexOf("ATTACHMENT");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(values[index + 1]).toBe(base);
    expect(assertLosslessAttachmentMetadata(values[index + 4], png.length)).toEqual({
      originalName: base, mimeType: "image/png", size: png.length
    });
  });

  it("imports a multipart Markdown export with subpages, a database, checklists, and linked images", async () => {
    const payload = deflatedZip([
      [`${parentName}.md`, [
        "# 프로젝트: 기록", "",
        "## 개요", "", "**업무** 담당", "", "- [x] 완료", "- [ ] 다음", "",
        `[회의](${encodeURI(`${parentName}/${childName}.md`)})`, "",
        `![사진](${encodeURI(`${parentName}/사진.png`)})`
      ].join("\n")],
      [`${parentName}/${childName}.md`, "# 회의\n\n회의록"],
      [`${parentName}/${databaseName}.csv`, "Task,Owner\nOld view,A"],
      [`${parentName}/${databaseName}_all.csv`, 'Task,Owner\n"Code, test","A\nB"'],
      [`${parentName}/사진.png`, png]
    ], true);
    const { archive, directory, nextFile } = await writeArchive([
      ["ExportBlock-54d2e14a-1dcb-438b-983f-8bd8ba678613-Part-1.zip", payload]
    ]);
    const result = await planNotionImport(archive, nextFile);
    const [parent, child, database] = result.pages;
    expect(result.attachmentCount).toBe(1);
    expect(parent.title).toBe("프로젝트: 기록");
    expect(child).toMatchObject({ title: "회의", parentId: parent.id, blocks: ["회의록"] });
    expect(database).toMatchObject({ title: "Tasks", parentId: parent.id });
    expect(database.blocks.join("")).toContain("<td>Code, test</td><td>A<br>B</td>");
    const html = parent.blocks.map((block) => renderBlockHtml("MARKDOWN", block)).join("");
    expect(html).toContain("<h2>개요</h2>");
    expect(html).toContain("<strong>업무</strong>");
    expect(html).toContain('type="checkbox" disabled checked');
    expect(html).toContain(`href="/#page=${child.id}"`);
    expect(html).toContain(`src="/api/blocks/${parent.assets[0].id}/attachment?preview=image"`);
    const imagePath = path.join(directory, "image.png");
    await extractNotionAsset(parent.assets[0], imagePath);
    expect(await readFile(imagePath)).toEqual(png);
  });

  it("uses a sitemap to restore flat HTML page nesting and strips active content", async () => {
    const { archive, nextFile } = await writeArchive([
      [`${childName}.html`, '<article><header><h1 class="page-title">회의 자료</h1></header><div class="page-body"><details><summary>요약</summary><p>읽기</p></details></div></article>'],
      [`${parentName}.html`, `<html><body><article><header><h1 class="page-title">프로젝트</h1><table><tr><td>상태</td><td>진행</td></tr></table></header>
        <div class="page-body"><p><a href="${encodeURI(childName)}.html">회의 자료</a></p><script>alert(1)</script></div></article></body></html>`],
      ["index.html", `<ul><li><a href="${encodeURI(parentName)}.html">프로젝트</a><ul><li><a href="${encodeURI(childName)}.html">회의 자료</a></li></ul></li></ul>`]
    ]);
    const { pages } = await planNotionImport(archive, nextFile);
    expect(pages.map(({ title }) => title)).toEqual(["프로젝트", "회의 자료"]);
    expect(pages[1].parentId).toBe(pages[0].id);
    expect(pages[0].blocks.join("")).toContain("진행");
    expect(pages[0].blocks.join("")).toContain(`href="/#page=${pages[1].id}"`);
    expect(pages[0].blocks.join("")).not.toContain("alert(1)");
    expect(pages[1].blocks.join("")).toContain("<details><summary>요약</summary>");
  });

  it("rejects escaping paths and keeps standard deflate opt-in for backup readers", async () => {
    const { archive, nextFile } = await writeArchive([["../Outside.md", "Escaping entry"]]);
    await expect(planNotionImport(archive, nextFile)).rejects.toMatchObject({ code: "INVALID_NOTION_ZIP" });
    await expect(readZipDirectory(archive)).rejects.toThrow("store-mode");
  });
});
