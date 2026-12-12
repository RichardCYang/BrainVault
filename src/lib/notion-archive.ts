import { posix as path } from "node:path";
import MarkdownIt from "markdown-it";
import { DomUtils, parseDocument } from "htmlparser2";
import { env } from "../config/env.js";
import { sanitizeDisplayLabel } from "../utils/display-label.js";
import { maxPageHierarchyDepth } from "../utils/hierarchy.js";
import { ApiError } from "./http.js";
import { createId } from "./id.js";
import { sanitizeRenderedHtml } from "./markdown.js";
import { dataTransferResourceLimits } from "./data-transfer-limits.js";
import { pageResourceLimits } from "./page-resource-limits.js";
import { copyZipEntryToFile, readZipDirectory, readZipEntryBuffer, type ZipReadEntry } from "./zip.js";

const MiB = 1024 * 1024;
export const notionZipMaxBytes = Math.min(env.DATA_TRANSFER_MAX_SIZE_MB, 512) * MiB;
const maxDocuments = 2_000;
const maxDocumentBytes = pageResourceLimits.maxMarkdownBytes;
const maxTotalDocumentBytes = 32 * MiB;
const maxAttachmentBytes = env.MAX_ATTACHMENT_SIZE_MB * MiB;
const maxBlockLength = 20_000;
const maxBlockBytes = 60_000;
const maxEntries = 20_000;
const notionIdPattern = /(?:^|[ -])([a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const partPattern = /^export(?:block)?-[a-f0-9-]+(?:-part-\d+)?\.zip$/i;
const imageTypes = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"], [".bmp", "image/bmp"]
]);
const markdown = new MarkdownIt({ html: true, linkify: true, breaks: true });

markdown.core.ruler.after("inline", "notion_task_lists", (state) => {
  state.tokens.forEach((token, index) => {
    const first = token.children?.[0];
    if (state.tokens[index - 2]?.type !== "list_item_open" || first?.type !== "text") return;
    const task = /^\[([ xX])\](?:\s|$)/.exec(first.content);
    if (!task) return;
    first.content = first.content.slice(task[0].length);
    const checkbox = new state.Token("html_inline", "", 0);
    checkbox.content = `<input type="checkbox" disabled${task[1] !== " " ? " checked" : ""}> `;
    token.children!.unshift(checkbox);
  });
});

type ArchiveFile = { name: string; zipPath: string; entry: ZipReadEntry };
export type NotionAsset = {
  id: string;
  file: ArchiveFile;
  name: string;
  mimeType: string;
  size: number;
};
export type NotionPage = {
  id: string;
  parentId: string | null;
  title: string;
  blocks: string[];
  assets: NotionAsset[];
};
type Document = { file: ArchiveFile; stem: string; aliases: string[]; page: NotionPage };

function invalid(message: string): never {
  throw new ApiError(400, "INVALID_NOTION_ZIP", message);
}

function tooLarge(message: string): never {
  throw new ApiError(413, "NOTION_ZIP_TOO_LARGE", message);
}

function findNotionId(stem: string) {
  return notionIdPattern.exec(stem)?.[1].replaceAll("-", "").toLowerCase();
}

function safeEntryName(name: string) {
  const normalized = name.normalize("NFC");
  if (normalized.length > 8_192 || /^[a-z]:\//i.test(normalized) || /[\u0000-\u001f\u007f\\]/.test(normalized)
    || normalized.split("/").some((part, index, parts) =>
      part === "." || part === ".." || (!part && index !== parts.length - 1))) {
    invalid("The Notion ZIP contains an invalid file path.");
  }
  return normalized;
}

async function readDirectory(zipPath: string) {
  try {
    return await readZipDirectory(zipPath, { maxEntries, maxCentralDirectoryBytes: 8 * MiB, allowStandardZip: true });
  } catch (error) {
    if (error instanceof Error && /too (?:large|many)/.test(error.message)) tooLarge(error.message);
    return invalid("The file is not a supported Notion ZIP archive.");
  }
}

async function readArchive(zipPath: string, temporaryFile: () => string) {
  const files = new Map<string, ArchiveFile>();
  let entries = 0;
  let totalBytes = 0n;
  const visit = async (filePath: string, prefix: string, outer: boolean) => {
    for (const entry of await readDirectory(filePath)) {
      if (++entries > maxEntries) tooLarge("The Notion ZIP contains too many files.");
      const name = prefix + safeEntryName(entry.name);
      if (!name || name.endsWith("/") || /(?:^|\/)(?:__MACOSX|\.DS_Store)(?:\/|$)/.test(name)) continue;
      totalBytes += entry.uncompressedSize;
      if (totalBytes > BigInt(notionZipMaxBytes) * 2n) tooLarge("The expanded Notion ZIP is too large.");
      if (outer && partPattern.test(path.basename(name))) {
        const partPath = temporaryFile();
        await extractFile({ name, zipPath: filePath, entry }, partPath, notionZipMaxBytes);
        await visit(partPath, name.slice(0, name.lastIndexOf("/") + 1), false);
        continue;
      }
      if (files.has(name)) invalid("The Notion ZIP contains duplicate file paths.");
      files.set(name, { name, zipPath: filePath, entry });
    }
  };
  await visit(zipPath, "", true);
  return files;
}

async function extractFile(file: ArchiveFile, destination: string, max: number) {
  if (file.entry.uncompressedSize > BigInt(max)) tooLarge(`File exceeds the import limit: ${path.basename(file.name)}`);
  try {
    await copyZipEntryToFile(file.zipPath, file.entry, destination, max);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && ["ENOSPC", "EACCES", "EPERM", "EIO"].includes(String(error.code))) throw error;
    invalid(`Could not extract ${path.basename(file.name)} from the Notion ZIP.`);
  }
}

export async function extractNotionAsset(asset: NotionAsset, destination: string) {
  await extractFile(asset.file, destination, maxAttachmentBytes);
}

async function readDocument(file: ArchiveFile) {
  try {
    const bytes = await readZipEntryBuffer(file.zipPath, file.entry, maxDocumentBytes);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n");
  } catch {
    return invalid(`Could not read ${path.basename(file.name)} as UTF-8.`);
  }
}

function documentTitle(value: string) {
  const title = sanitizeDisplayLabel(value).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  // Keep UTF-16 length within the same limit as the page API without splitting a surrogate pair.
  return title.slice(0, 160).replace(/[\ud800-\udbff]$/, "") || "Untitled";
}

function findDocuments(files: Map<string, ArchiveFile>) {
  const documents = new Map<string, Document>();
  const candidates = [...files.values()].filter(({ name }) =>
    /\.(?:md|html?|csv)$/i.test(name) && !isSitemap(name));
  const tagged = candidates.filter(({ name }) => notionDocumentId(name));
  const pageFiles = tagged.length ? tagged : candidates;
  const markdownExport = pageFiles.some(({ name }) => /\.md$/i.test(name));
  for (const file of pageFiles) {
    const extension = path.extname(file.name).toLowerCase();
    if (markdownExport && /^\.html?$/.test(extension)) continue;
    const base = file.name.slice(0, -extension.length);
    const csvStem = base.replace(/_all$/i, "");
    const stem = extension === ".csv" && (findNotionId(path.basename(csvStem)) || files.has(`${csvStem}.csv`)) ? csvStem : base;
    const key = extension === ".csv" ? `${stem}.csv` : file.name;
    const current = documents.get(key);
    if (current) {
      current.aliases.push(file.name);
      if (stem !== base) current.file = file;
      continue;
    }
    const title = documentTitle(path.basename(stem).replace(notionIdPattern, ""));
    documents.set(key, {
      file, stem, aliases: [file.name],
      page: { id: createId("pag"), parentId: null, title, blocks: [], assets: [] }
    });
  }
  if (!documents.size) invalid("Choose a Notion export in Markdown & CSV or HTML format.");
  if (documents.size > maxDocuments) tooLarge("The Notion ZIP contains too many documents.");
  return [...documents.values()];
}

function isSitemap(name: string) {
  return /^index\.html?$/i.test(path.basename(name));
}

function notionDocumentId(name: string) {
  return findNotionId(path.basename(name, path.extname(name)).replace(/_all$/i, ""));
}

function decodeArchivePathSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function resolveRelativeArchivePath(source: string, rawRelative: string) {
  const relative = decodeArchivePathSegment(rawRelative).normalize("NFC");
  if (!relative || relative.startsWith("/") || /[\\\u0000-\u001f\u007f]/.test(relative)) return undefined;
  const target = path.normalize(path.join(path.dirname(source), relative));
  return target.startsWith("../") ? undefined : target;
}

function resolveArchivePath(source: string, reference: string, knownPaths?: ReadonlySet<string>) {
  // Notion export filenames can contain literal '#', '?', or unencoded '%'
  // characters (e.g. "Report #2.pdf", "100% chart.png"). Prefer an exact
  // archive match before stripping URL query/fragment suffixes.
  const exact = resolveRelativeArchivePath(source, reference);
  if (exact && (!knownPaths || knownPaths.has(exact))) return exact;
  const stripped = reference.split(/[?#]/, 1)[0];
  if (stripped !== reference) {
    const fallback = resolveRelativeArchivePath(source, stripped);
    if (fallback) return fallback;
  }
  return exact;
}

function nearestPage(directory: string, byStem: Map<string, Document>) {
  let depth = 0;
  while (directory !== ".") {
    if (++depth > maxPageHierarchyDepth) tooLarge("The Notion ZIP contains too many nested folders.");
    const parent = byStem.get(directory);
    if (parent) return parent;
    directory = path.dirname(directory);
  }
  return undefined;
}

function parseHtml(source: string) {
  const document = parseDocument(source);
  const pending = [{ node: document as ReturnType<typeof parseDocument> | (typeof document.children)[number], depth: 0 }];
  while (pending.length) {
    const { node, depth } = pending.pop()!;
    if (depth > 128) tooLarge("The Notion document contains excessively nested HTML.");
    if ("children" in node) {
      for (const child of node.children) pending.push({ node: child, depth: depth + 1 });
    }
  }
  return document;
}

type HtmlNode = ReturnType<typeof parseDocument>["children"][number];
type ResolveReference = (value: string, image: boolean) => string | undefined;

function rewriteHtml(nodes: HtmlNode[], resolve: ResolveReference) {
  let changed = false;
  for (const node of nodes) {
    if (node.type !== "tag") continue;
    if (node.name === "video" || node.name === "audio") {
      const sourceChild = node.children.find(
        (child) => child.type === "tag" && child.name === "source" && Boolean(child.attribs.src)
      );
      const rawSource = node.attribs.src || (sourceChild?.type === "tag" ? sourceChild.attribs.src : "");
      const next = rawSource ? resolve(rawSource, false) : undefined;
      if (next) {
        const label = DomUtils.textContent(node).trim()
          || path.basename(decodeArchivePathSegment(rawSource.split(/[?#]/, 1)[0]))
          || (node.name === "video" ? "Video" : "Audio");
        node.name = "a";
        node.attribs = { href: next };
        node.children = parseDocument(markdown.utils.escapeHtml(label)).children;
        changed = true;
        continue;
      }
    }
    const key = node.name === "a" ? "href" : node.name === "img" ? "src" : null;
    if (key && node.attribs[key]) {
      const original = node.attribs[key];
      const next = resolve(original, key === "src");
      if (key === "src" && next && (/^https?:\/\//i.test(next) || next.endsWith("/attachment"))) {
        const label = node.attribs.alt || "Image";
        node.name = "a";
        node.attribs = { href: next };
        node.children = parseDocument(markdown.utils.escapeHtml(label)).children;
        changed = true;
      } else if (next !== original) {
        if (next) node.attribs[key] = next;
        else delete node.attribs[key];
        changed = true;
      }
    }
    if (node.name === "input" && node.attribs.type === "checkbox") node.attribs.disabled = "";
    if (/\bcallout\b/.test(node.attribs.class ?? "")) node.attribs.class = "rendered-callout";
    if (rewriteHtml(node.children, resolve)) changed = true;
  }
  return changed;
}

type BlockBudget = { totalBlocks: number };

function fitsBlock(value: string) {
  return value.length <= maxBlockLength && Buffer.byteLength(value) <= maxBlockBytes;
}

function reserveArchiveBlockSlot(page: NotionPage, budget: BlockBudget) {
  if (page.blocks.length + page.assets.length >= pageResourceLimits.maxBlocks) {
    tooLarge(`Page ${page.title} exceeds BrainVault's per-page block limit.`);
  }
  if (++budget.totalBlocks > dataTransferResourceLimits.maxBlocks) {
    tooLarge("The Notion ZIP contains too many blocks.");
  }
}

function addBlock(page: NotionPage, value: string, budget: BlockBudget) {
  if (!value.trim()) return;
  if (!fitsBlock(value)) tooLarge(`A block in ${page.title} exceeds BrainVault's block size limit.`);
  reserveArchiveBlockSlot(page, budget);
  page.blocks.push(value);
}

function addHtmlBlock(page: NotionPage, html: string, budget: BlockBudget) {
  const safe = sanitizeRenderedHtml(html).trim();
  if (safe) addBlock(page, `<div>${safe.replaceAll("\n", "&#10;")}</div>`, budget);
}

const notionSafeInlineHtmlTags = new Set([
  "a", "abbr", "aside", "audio", "b", "br", "code", "del", "details", "em",
  "i", "img", "input", "ins", "kbd", "mark", "s", "small", "source", "span",
  "strong", "sub", "summary", "sup", "u", "video"
]);

function isSafeNotionInlineHtmlToken(content: string) {
  const match = /^<\/?\s*([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>]|$)/.exec(content.trim());
  if (!match) return false;
  return notionSafeInlineHtmlTags.has(match[1].toLowerCase());
}

function escapeNonHtmlInlineTokens(group: ReturnType<typeof markdown.parse>) {
  // Markdown prose often contains angle brackets such as Array<string>,
  // <your-api-key>, or mentions of <textarea>. Escaping unrecognized or
  // non-inline HTML tokens before rendering prevents sanitize-html from
  // discarding those tokens or swallowing trailing text after <textarea>.
  for (const item of group) {
    if (!item.children?.length) continue;
    for (const child of item.children) {
      if (child.type === "html_inline" && !isSafeNotionInlineHtmlToken(child.content)) {
        child.type = "text";
      }
    }
  }
}

function hasActiveRawHtml(content: string) {
  return /<\s*(?:script|style|iframe|object|embed|form|meta|link|base)\b|on[a-z]+\s*=|javascript:/i.test(content);
}

function importMarkdown(
  page: NotionPage, source: string, resolve: ResolveReference, hasNotionId: boolean, budget: BlockBudget
) {
  const environment: { references?: object } = {};
  const tokens = markdown.parse(source, environment);
  const lines = source.split("\n");
  for (let start = 0; start < tokens.length;) {
    const token = tokens[start];
    let end = start + 1;
    if (token.nesting === 1) {
      while (end < tokens.length && !(tokens[end].level === 0 && tokens[end].nesting === -1)) end++;
      end++;
    }
    const group = tokens.slice(start, end);
    if (start === 0 && token.tag === "h1") {
      const heading = parseHtml(markdown.renderer.render(group, markdown.options, environment));
      const title = DomUtils.textContent(heading).trim();
      if (title && (hasNotionId || documentTitle(title) === page.title)) {
        page.title = documentTitle(title);
        start = end;
        continue;
      }
    }
    start = end;
    const raw = token.map ? lines.slice(token.map[0], token.map[1]).join("\n") : "";
    const containsActiveHtml = group.some((item) =>
      (item.type === "html_block" && hasActiveRawHtml(item.content))
      || item.children?.some((child) => child.type === "html_inline" && hasActiveRawHtml(child.content))
    );
    if (!containsActiveHtml) escapeNonHtmlInlineTokens(group);
    const html = markdown.renderer.render(group, markdown.options, environment);
    const nodes = parseHtml(html).children;
    const rewritten = rewriteHtml(nodes, resolve);
    const rendered = rewritten || !raw || /<input type="checkbox"/.test(html)
      || (environment.references && /<(?:a|img)\b/.test(html))
      || containsActiveHtml;
    if (rendered) addHtmlBlock(page, DomUtils.getOuterHTML(nodes), budget);
    else addBlock(page, raw, budget);
  }
}

function importHtml(page: NotionPage, source: string, resolve: ResolveReference, budget: BlockBudget) {
  const html = parseHtml(source);
  const body = DomUtils.findOne((node) => node.name === "body", html.children);
  const content = DomUtils.findOne((node) => /(?:^|\s)page-body(?:\s|$)/.test(node.attribs.class ?? ""), body?.children ?? html.children);
  const heading = DomUtils.findOne((node) => /(?:^|\s)page-title(?:\s|$)/.test(node.attribs.class ?? ""), body?.children ?? html.children);
  const title = heading && DomUtils.textContent(heading).trim();
  if (title) page.title = documentTitle(title);
  const header = heading?.parent;
  const headerContents = header?.type === "tag" && header.name === "header"
    ? header.children.filter((node) => node !== heading) : [];
  const nodes = content ? [...headerContents, ...content.children] : (body?.children ?? html.children);
  rewriteHtml(nodes, resolve);
  for (const node of nodes) addHtmlBlock(page, DomUtils.getOuterHTML(node), budget);
}

function readCsvRows(source: string, onRow: (cells: string[]) => void) {
  let cells: string[] = [];
  let value = "";
  let quoted = false;
  let closed = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char !== '"') value += char;
      else if (source[index + 1] === '"') { value += '"'; index++; }
      else { quoted = false; closed = true; }
    } else if (char === "," || char === "\n") {
      cells.push(value);
      value = "";
      closed = false;
      if (char === "\n") { onRow(cells); cells = []; }
    } else if (char === '"' && !value && !closed) quoted = true;
    else if (closed || char === '"') invalid("The Notion export contains malformed CSV.");
    else value += char;
  }
  if (quoted) invalid("The Notion export contains an unterminated CSV cell.");
  if (value || closed || cells.length) onRow([...cells, value]);
}

function importCsv(page: NotionPage, source: string, budget: BlockBudget) {
  let header = "";
  let rows = "";
  const table = (body: string) =>
    `<div class="rendered-table-wrap"><table class="rendered-table"><thead>${header}</thead><tbody>${body}</tbody></table></div>`;
  const row = (cells: string[], tag: string) => `<tr>${cells.map((value) =>
    `<${tag}>${markdown.utils.escapeHtml(value).replaceAll("\n", "<br>")}</${tag}>`).join("")}</tr>`;
  readCsvRows(source, (cells) => {
    if (!header) { header = row(cells, "th"); return; }
    const next = row(cells, "td");
    if (rows && !fitsBlock(table(rows + next))) { addBlock(page, table(rows), budget); rows = ""; }
    if (!fitsBlock(table(next))) tooLarge(`A CSV row in ${page.title} exceeds BrainVault's block size limit.`);
    rows += next;
  });
  if (header) addBlock(page, table(rows), budget);
}

async function applySitemap(
  files: Map<string, ArchiveFile>,
  knownPaths: ReadonlySet<string>,
  byName: Map<string, Document>,
  byPageId: Map<string, NotionPage>,
  chargeSourceBytes: (file: ArchiveFile) => void
) {
  for (const file of files.values()) {
    if (!isSitemap(file.name)) continue;
    chargeSourceBytes(file);
    const document = parseHtml(await readDocument(file));
    const visit = (nodes: HtmlNode[], parent: NotionPage | null) => {
      for (const node of nodes) {
        if (node.type !== "tag") continue;
        let subpageParent = parent;
        if (node.name === "li") {
          const link = node.children.find((child) => child.type === "tag" && child.name === "a");
          const target = link?.type === "tag" && resolveArchivePath(file.name, link.attribs.href ?? "", knownPaths);
          const page = target ? byName.get(target)?.page : undefined;
          if (page && parent && !page.parentId) {
            let ancestor: NotionPage | undefined = parent;
            while (ancestor && ancestor !== page) ancestor = byPageId.get(ancestor.parentId ?? "");
            if (!ancestor) page.parentId = parent.id;
          }
          subpageParent = page ?? parent;
        }
        visit(node.children, subpageParent);
      }
    };
    visit(document.children, null);
  }
}

export async function planNotionImport(zipPath: string, temporaryFile: () => string) {
  const files = await readArchive(zipPath, temporaryFile);
  const documents = findDocuments(files);
  const knownPaths = new Set(files.keys());
  const byStem = new Map(documents.map((doc) => [doc.stem, doc]));
  const byStemWithoutId = new Map<string, Document | null>();
  for (const doc of documents) {
    const base = path.basename(doc.stem).replace(notionIdPattern, "").trim();
    if (!base) continue;
    const dir = path.dirname(doc.stem);
    const strippedStem = dir === "." ? base : `${dir}/${base}`;
    if (!byStem.has(strippedStem)) {
      byStemWithoutId.set(strippedStem, byStemWithoutId.has(strippedStem) ? null : doc);
    }
  }
  const byName = new Map(documents.flatMap((doc) => doc.aliases.map((name) => [name, doc] as const)));
  const byId = new Map<string, Document | null>();
  for (const doc of documents) {
    const id = findNotionId(path.basename(doc.stem));
    if (id) byId.set(id, byId.has(id) ? null : doc);
    doc.page.parentId = nearestPage(path.dirname(doc.stem), byStem)?.page.id ?? null;
  }
  const byPageId = new Map(documents.map(({ page }) => [page.id, page]));
  let totalSourceBytes = 0n;
  const chargeSourceBytes = (file: ArchiveFile) => {
    totalSourceBytes += file.entry.uncompressedSize;
    if (file.entry.uncompressedSize > BigInt(maxDocumentBytes) || totalSourceBytes > BigInt(maxTotalDocumentBytes)) {
      tooLarge(`The document content exceeds the import limit: ${path.basename(file.name)}.`);
    }
  };
  await applySitemap(files, knownPaths, byName, byPageId, chargeSourceBytes);
  const depthByPage = new Map<string, number>();
  const depthOf = (page: NotionPage) => {
    let depth = 0;
    let parentId = page.parentId;
    while (parentId) {
      if (++depth >= maxPageHierarchyDepth) tooLarge("The Notion ZIP contains too many nested pages.");
      parentId = byPageId.get(parentId)?.parentId ?? null;
    }
    depthByPage.set(page.id, depth);
  };
  for (const { page } of documents) depthOf(page);
  documents.sort((left, right) => depthByPage.get(left.page.id)! - depthByPage.get(right.page.id)!);
  const budget: BlockBudget = { totalBlocks: 0 };
  let totalAssetBytes = 0;
  let attachmentCount = 0;
  const claimedFiles = new Set<string>();
  const assetsByPage = new Map<NotionPage, Map<string, NotionAsset>>();
  const addAsset = (page: NotionPage, file: ArchiveFile) => {
    let assets = assetsByPage.get(page);
    if (!assets) { assets = new Map(); assetsByPage.set(page, assets); }
    const existing = assets.get(file.name);
    if (existing) return existing;
    const size = Number(file.entry.uncompressedSize);
    totalAssetBytes += size;
    if (
      size > maxAttachmentBytes ||
      totalAssetBytes > notionZipMaxBytes ||
      ++attachmentCount > dataTransferResourceLimits.maxAttachments
    ) {
      tooLarge(`Attachment limit exceeded while importing ${path.basename(file.name)}.`);
    }
    reserveArchiveBlockSlot(page, budget);
    const asset = {
      id: createId("blk"), file, name: path.basename(file.name), size,
      mimeType: imageTypes.get(path.extname(file.name).toLowerCase()) ?? "application/octet-stream"
    };
    assets.set(file.name, asset);
    claimedFiles.add(file.name);
    page.assets.push(asset);
    return asset;
  };
  for (const { page, file } of documents) {
    chargeSourceBytes(file);
    const resolve: ResolveReference = (value, image) => {
      const trimmed = value.trim();
      if (!trimmed || trimmed.startsWith("#")) return trimmed || undefined;
      if (/^[a-z][a-z\d+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
        try {
          const url = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
          if (url.protocol === "mailto:" && !image) return trimmed;
          if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
          const id = /^(?:www\.)?notion\.(?:so|site)$|\.notion\.site$/i.test(url.hostname)
            ? findNotionId(decodeURIComponent(path.basename(url.pathname))) : undefined;
          const doc = id && !image ? byId.get(id) : null;
          return doc ? `/#page=${doc.page.id}` : url.href;
        } catch {
          return undefined;
        }
      }
      const target = resolveArchivePath(file.name, trimmed, knownPaths);
      if (!target) return undefined;
      const direct = byName.get(target);
      const id = notionDocumentId(target);
      const doc = direct ?? (id ? byId.get(id) : undefined);
      if (doc && !image) return `/#page=${doc.page.id}`;
      const assetFile = files.get(target);
      if (!assetFile || doc || isSitemap(target)) return undefined;
      const asset = addAsset(page, assetFile);
      const url = `/api/blocks/${asset.id}/attachment`;
      if (!image) return url;
      return imageTypes.has(path.extname(target).toLowerCase()) ? `${url}?preview=image` : url;
    };
    const source = await readDocument(file);
    const extension = path.extname(file.name).toLowerCase();
    if (extension === ".csv") importCsv(page, source, budget);
    else if (extension === ".md") importMarkdown(page, source, resolve, Boolean(notionDocumentId(file.name)), budget);
    else importHtml(page, source, resolve, budget);
  }
  const uniqueStrippedStems = new Map<string, Document>();
  for (const [stem, doc] of byStemWithoutId) {
    if (doc) uniqueStrippedStems.set(stem, doc);
  }
  for (const file of files.values()) {
    if (byName.has(file.name) || claimedFiles.has(file.name) || isSitemap(file.name)) continue;
    const directory = path.dirname(file.name);
    const owner = nearestPage(directory, byStem)
      ?? nearestPage(directory, uniqueStrippedStems)
      ?? documents[0];
    if (owner) addAsset(owner.page, file);
  }
  return { pages: documents.map((doc) => doc.page), attachmentCount, totalAssetBytes };
}
