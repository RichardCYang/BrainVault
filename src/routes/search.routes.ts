import { Router } from "express";
import { z } from "zod";
import { workspaceQueryRateLimit } from "../middleware/workspace-read-limits.js";
import { pageSummaryIconSql } from "../lib/icon-value.js";
import { transaction } from "../lib/db.js";
import { toSqlLikeContainsPattern } from "../lib/sql-like.js";
import { requireAuth } from "../middleware/auth.js";
import { getValidatedQuery, validate } from "../middleware/validate.js";
import { requireUser } from "../utils/schemas.js";
import { sanitizeDisplayLabel } from "../utils/display-label.js";
import type { BlockRow, PageRow } from "../types/domain.js";

export const searchRouter = Router();

searchRouter.use(requireAuth);
searchRouter.use(workspaceQueryRateLimit);

const searchQuerySchema = z.object({
  q: z.string().trim().min(1).max(120),
  limit: z.coerce.number().int().min(1).max(50).default(20)
});

function snippet(markdown: string, term: string) {
  const normalized = markdown.replace(/\s+/g, " ").trim();
  const idx = normalized.toLowerCase().indexOf(term.toLowerCase());
  if (idx === -1) return normalized.slice(0, 180);
  const start = Math.max(0, idx - 60);
  const end = Math.min(normalized.length, idx + term.length + 120);
  return `${start > 0 ? "…" : ""}${normalized.slice(start, end)}${end < normalized.length ? "…" : ""}`;
}

searchRouter.get("/", validate({ query: searchQuerySchema }), async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const query = getValidatedQuery<z.infer<typeof searchQuerySchema>>(req);
    const search = toSqlLikeContainsPattern(query.q);

    // Keep page and block hits in one database generation. Workspace restore can
    // delete/recreate stable page IDs; separate autocommit reads could otherwise
    // assemble one search response from different workspace generations.
    const { pages, blocks } = await transaction(async (client) => {
      const pages = await client.query<Pick<PageRow, "id" | "title" | "icon" | "updated_at">>(
        `SET STATEMENT max_statement_time=5 FOR SELECT p.id, p.title, ${pageSummaryIconSql("p")} AS icon, p.updated_at FROM pages p
         WHERE (p.owner_id = ? OR EXISTS (
           SELECT 1 FROM collection_shares cs
           INNER JOIN page_collection_memberships pcm ON pcm.collection_id = cs.collection_id
           WHERE pcm.page_id = p.id AND cs.user_id = ?
         ) OR EXISTS (
           SELECT 1 FROM page_shares ps
           WHERE ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
             AND NOT EXISTS (
               SELECT 1 FROM page_collection_memberships pcm2
               INNER JOIN collection_shares cs2 ON cs2.collection_id = pcm2.collection_id
               WHERE pcm2.page_id = p.id AND cs2.user_id = ?
             )
         )) AND p.is_archived = 0
           AND NOT EXISTS (
             SELECT 1 FROM page_collection_memberships pcm_arch
             INNER JOIN pages col_arch ON col_arch.id = pcm_arch.collection_id
             WHERE pcm_arch.page_id = p.id AND col_arch.is_archived = 1
           )
           AND p.title LIKE ? ESCAPE '!'
         ORDER BY p.updated_at DESC
         LIMIT ?`,
        [user.id, user.id, user.id, user.id, search, query.limit]
      );

      // Search only returns a markdown snippet, never full metadata/HTML caches.
      const blocks = await client.query<Pick<BlockRow, "id" | "page_id" | "type" | "markdown" | "updated_at"> & { page_title: string; page_icon: string | null }>(
        `SET STATEMENT max_statement_time=5 FOR SELECT b.id, b.page_id, b.type, b.markdown, b.updated_at, p.title AS page_title, ${pageSummaryIconSql("p")} AS page_icon
         FROM blocks b
         INNER JOIN pages p ON p.id = b.page_id
         WHERE (p.owner_id = ? OR EXISTS (
           SELECT 1 FROM collection_shares cs
           INNER JOIN page_collection_memberships pcm ON pcm.collection_id = cs.collection_id
           WHERE pcm.page_id = p.id AND cs.user_id = ?
         ) OR EXISTS (
           SELECT 1 FROM page_shares ps
           WHERE ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
             AND NOT EXISTS (
               SELECT 1 FROM page_collection_memberships pcm2
               INNER JOIN collection_shares cs2 ON cs2.collection_id = pcm2.collection_id
               WHERE pcm2.page_id = p.id AND cs2.user_id = ?
             )
         )) AND p.is_archived = 0
           AND NOT EXISTS (
             SELECT 1 FROM page_collection_memberships pcm_arch
             INNER JOIN pages col_arch ON col_arch.id = pcm_arch.collection_id
             WHERE pcm_arch.page_id = p.id AND col_arch.is_archived = 1
           )
           AND b.markdown LIKE ? ESCAPE '!'
         ORDER BY b.updated_at DESC
         LIMIT ?`,
        [user.id, user.id, user.id, user.id, search, query.limit]
      );

      return { pages, blocks };
    });

    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      results: [
        ...pages.map((page) => ({
          kind: "page" as const,
          pageId: page.id,
          title: sanitizeDisplayLabel(page.title),
          icon: page.icon,
          updatedAt: page.updated_at
        })),
        ...blocks.map((block) => ({
          kind: "block" as const,
          blockId: block.id,
          pageId: block.page_id,
          pageTitle: sanitizeDisplayLabel(block.page_title),
          pageIcon: block.page_icon,
          type: block.type,
          snippet: snippet(block.markdown, query.q),
          updatedAt: block.updated_at
        }))
      ]
        .sort((a, b) => {
          const toMs = (value: string | Date) => (value instanceof Date ? value.getTime() : Date.parse(value));
          return toMs(b.updatedAt) - toMs(a.updatedAt);
        })
        .slice(0, query.limit)
    });
  } catch (error) {
    next(error);
  }
});
