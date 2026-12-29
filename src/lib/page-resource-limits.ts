import type { RequestHandler } from "express";
import type { DbClient } from "./db.js";
import { ApiError } from "./http.js";
import { measureJsonUtf8BytesWithinLimit } from "./data-transfer-limits.js";
import { abortOnIdleStream } from "./stream-idle-timeout.js";

const MiB = 1024 * 1024;

// One page is still returned atomically to preserve editor and collaboration
// snapshot semantics. Bound its source before fetching bodies, and its output
// before serialization. These are server boundaries, independent of the client.
export const pageResourceLimits = Object.freeze({
  // Measured against a real database and headless Edge (2026-11-14): a 20,000
  // block page loads and renders in 2.5 s, and an Enter split mid-page takes
  // about 4.7 s end to end (server reorder 2.1 s). Every step grows linearly.
  // Reorders use the compact form (block-order-request.ts), so this is not
  // bounded by the request validation budget (tests/page-block-limit.node.test.mjs).
  maxBlocks: 20_000,
  maxMetadataBytes: 8 * MiB,
  maxMarkdownBytes: 4 * MiB,
  maxHtmlCacheBytes: 8 * MiB,
  maxSourceBytes: 16 * MiB,
  maxResponseBytes: 32 * MiB,
  maxRenderBytes: 16 * MiB,
  concurrentProjections: 2
});

// A shared page lives in one real-time (Yjs) document, and the server refuses
// any document update with more than 100,000 structs (yjs-validation.ts), a
// security bound that stays. A plain block takes 10 structs and editing adds
// more, so 5,000 blocks keeps half the budget free (measured 2026-11-14; at
// 20,000 blocks a shared page could not open at all).
export const sharedPageResourceLimits = Object.freeze({
  maxBlocks: 5_000
});

export function assertSharedBlockCount(count: number) {
  if (!Number.isSafeInteger(count) || count < 0 || count > sharedPageResourceLimits.maxBlocks) {
    throw new ApiError(409, "SHARED_PAGE_BLOCK_LIMIT_EXCEEDED", "The shared page has reached its block limit");
  }
}

// The page lock serializes uploads with Yjs commits. Until the next checkpoint,
// reserve space for accepted IDs that have not yet appeared in SQL.
export async function assertSharedUploadCapacity(client: DbClient, pageId: string) {
  const stored = await client.queryOne<{ total: number }>(
    "SELECT COUNT(*) AS total FROM blocks WHERE page_id = ? FOR UPDATE", [pageId]
  );
  const pending = await client.queryOne<{ total: number }>(
    `SELECT COUNT(*) AS total FROM pending_collaboration_blocks pending
     LEFT JOIN blocks b ON b.id = pending.block_id
     WHERE pending.page_id = ? AND b.id IS NULL FOR UPDATE`, [pageId]
  );
  assertSharedBlockCount(Number(stored?.total) + Number(pending?.total) + 1);
}

/**
 * Refuses to make pages shared, or to open them for live editing, when they
 * hold more blocks than a shared document can. Counts only; no bodies are read.
 */
export async function assertPagesFitSharedDocument(client: DbClient, pageIds: readonly string[]) {
  const unique = [...new Set(pageIds)];
  for (let start = 0; start < unique.length; start += 500) {
    const batch = unique.slice(start, start + 500);
    const over = await client.queryOne<{ page_id: string }>(
      `SELECT page_id FROM blocks WHERE page_id IN (${batch.map(() => "?").join(", ")})
       GROUP BY page_id HAVING COUNT(*) > ? LIMIT 1`,
      [...batch, sharedPageResourceLimits.maxBlocks]
    );
    if (over) {
      throw new ApiError(
        413,
        "SHARED_PAGE_BLOCK_LIMIT_EXCEEDED",
        `A shared page can hold up to ${sharedPageResourceLimits.maxBlocks} blocks. Move part of this page into a subpage before sharing it.`,
        { pageId: over.page_id, maximum: sharedPageResourceLimits.maxBlocks }
      );
    }
  }
}

export type PageResourceUsage = {
  blocks: number;
  metadataBytes: number;
  markdownBytes: number;
  htmlCacheBytes: number;
};

export function emptyPageResourceUsage(): PageResourceUsage {
  return { blocks: 0, metadataBytes: 0, markdownBytes: 0, htmlCacheBytes: 0 };
}

export function assertPageResourceUsage(usage: PageResourceUsage) {
  const checks = [
    [usage.blocks, pageResourceLimits.maxBlocks, "PAGE_BLOCK_LIMIT_EXCEEDED", "block count"],
    [usage.metadataBytes, pageResourceLimits.maxMetadataBytes, "PAGE_METADATA_LIMIT_EXCEEDED", "metadata"],
    [usage.markdownBytes, pageResourceLimits.maxMarkdownBytes, "PAGE_MARKDOWN_LIMIT_EXCEEDED", "Markdown"],
    [usage.htmlCacheBytes, pageResourceLimits.maxHtmlCacheBytes, "PAGE_HTML_CACHE_LIMIT_EXCEEDED", "rendered content"],
    [usage.metadataBytes + usage.markdownBytes + usage.htmlCacheBytes,
      pageResourceLimits.maxSourceBytes, "PAGE_SOURCE_LIMIT_EXCEEDED", "total content"]
  ] as const;
  for (const [value, limit, code, label] of checks) {
    if (!Number.isSafeInteger(value) || value < 0 || value > limit) {
      throw new ApiError(413, code, `This page exceeds the ${label} limit (${limit}). Split its content across pages.`);
    }
  }
}

export function addPageBlockUsage(
  usage: PageResourceUsage,
  block: { markdown: string; metadata: unknown; htmlCache?: string | null }
) {
  usage.blocks++;
  usage.markdownBytes += Buffer.byteLength(block.markdown, "utf8");
  usage.metadataBytes += block.metadata == null ? 0 : Buffer.byteLength(
    typeof block.metadata === "string" ? block.metadata : JSON.stringify(block.metadata), "utf8"
  );
  usage.htmlCacheBytes += Buffer.byteLength(block.htmlCache ?? "", "utf8");
  assertPageResourceUsage(usage);
}

/**
 * Never fetch TEXT/JSON bodies to decide whether they are safe to fetch.
 * The bounded length-only projection also detects pre-existing oversized pages.
 * Writers MUST hold the page row lock and use current reads: a plain aggregate
 * can see a stale REPEATABLE READ snapshot established before that lock.
 * Readers use the same snapshot as authorization and the subsequent body read.
 */
export async function assertStoredPageResourceBudget(client: DbClient, pageId: string, lock = false) {
  const rows = await client.query<{
    metadata_bytes: number; markdown_bytes: number; html_cache_bytes: number;
  }>(
    `SELECT COALESCE(OCTET_LENGTH(metadata), 0) AS metadata_bytes,
            COALESCE(OCTET_LENGTH(markdown), 0) AS markdown_bytes,
            COALESCE(OCTET_LENGTH(html_cache), 0) AS html_cache_bytes
     FROM blocks WHERE page_id = ? ORDER BY id ASC LIMIT ?${lock ? " FOR UPDATE" : ""}`,
    [pageId, pageResourceLimits.maxBlocks + 1]
  );
  const usage = emptyPageResourceUsage();
  usage.blocks = rows.length;
  for (const row of rows) {
    usage.metadataBytes += Number(row.metadata_bytes ?? 0);
    usage.markdownBytes += Number(row.markdown_bytes ?? 0);
    usage.htmlCacheBytes += Number(row.html_cache_bytes ?? 0);
  }
  assertPageResourceUsage(usage);
  return usage;
}

export function assertPageResponseBudget(value: unknown) {
  if (measureJsonUtf8BytesWithinLimit(value, pageResourceLimits.maxResponseBytes) === null) {
    throw new ApiError(413, "PAGE_RESPONSE_TOO_LARGE", "This page is too large to return in one response. Split its content across pages.");
  }
}

export function assertPageRenderBudget(bytes: number) {
  if (bytes > pageResourceLimits.maxRenderBytes) {
    throw new ApiError(413, "PAGE_RENDER_LIMIT_EXCEEDED", "This page exceeds the rendered output limit. Split its content across pages.");
  }
}

// Share the event loop between block projections, including pages restored without HTML caches.
export async function mapPageBlocks<T, R>(rows: readonly T[], project: (row: T) => R): Promise<R[]> {
  const result: R[] = [];
  let sliceStart = performance.now();
  let cpuMs = 0;
  for (const row of rows) {
    result.push(project(row));
    const elapsed = performance.now() - sliceStart;
    if (elapsed >= 12) {
      cpuMs += elapsed;
      if (cpuMs > 15_000) throw new ApiError(413, "PAGE_RENDER_LIMIT_EXCEEDED", "Page rendering exceeded its processing budget.");
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = performance.now();
    }
  }
  return result;
}

// Retain admission through processing AND response delivery. An early socket
// close must not admit more work while the abandoned request is still fetching
// or rendering its page. All admitted routes finish with a JSON/error response.
function createPageProjectionAdmission(maxConcurrent: number): RequestHandler {
  let activeProjections = 0;
  const projectingUsers = new Set<string>();
  return (req, res, next) => {
    if (req.aborted || req.socket?.destroyed === true || res.closed || res.destroyed || res.writableEnded) {
      return;
    }
    const principal = req.user?.id;
    if (principal && projectingUsers.has(principal)) {
      res.setHeader("Retry-After", "1");
      next(new ApiError(429, "PAGE_PROJECTION_BUSY", "Another page request is active for this account. Retry shortly."));
      return;
    }
    if (activeProjections >= maxConcurrent) {
      res.setHeader("Retry-After", "1");
      next(new ApiError(503, "PAGE_PROJECTION_BUSY", "Page processing is busy. Retry shortly."));
      return;
    }
    activeProjections++;
    if (principal) projectingUsers.add(principal);
    let released = false;
    let processingComplete = false;
    let responseComplete: boolean = Boolean(res.closed || res.destroyed);
    let stopIdleTimeout: (() => void) | undefined;
    const release = () => {
      if (res.closed || res.destroyed) responseComplete = true;
      if (released || !processingComplete || !responseComplete) return;
      released = true;
      clearTimeout(deadline);
      activeProjections--;
      if (principal) projectingUsers.delete(principal);
      res.off("finish", finish);
      res.off("close", close);
    };
    const deadline = setTimeout(() => {
      processingComplete = true;
      responseComplete = true;
      res.destroy();
      release();
    }, 120_000);
    deadline.unref();
    const finish = () => {
      stopIdleTimeout?.();
      processingComplete = responseComplete = true;
      release();
    };
    const close = () => {
      stopIdleTimeout?.();
      responseComplete = true;
      release();
    };
    const originalEnd = res.end;
    res.end = function (this: typeof res, ...args: unknown[]) {
      processingComplete = true;
      const socket = this.socket;
      if (socket && !responseComplete && !stopIdleTimeout) {
        stopIdleTimeout = abortOnIdleStream(() => socket.bytesWritten, () => this.destroy());
      }
      try { return Reflect.apply(originalEnd, this, args); }
      finally { release(); }
    } as typeof res.end;
    res.once("finish", finish);
    res.once("close", close);
    next();
  };
}

export const admitPageProjection = createPageProjectionAdmission(pageResourceLimits.concurrentProjections);
export const admitPageDeletionSnapshot = createPageProjectionAdmission(1);
