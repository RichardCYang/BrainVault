import { isDeepStrictEqual } from "node:util";
import type { BlockType } from "../types/domain.js";
import { getAccordionData } from "./accordion.js";
import { getAiChatData } from "./ai-chat.js";
import { bookmarkLimits, getBookmarkData } from "./bookmark.js";
import { getDatabaseData } from "./database.js";
import { getGanttData } from "./gantt.js";
import { getKanbanData } from "./kanban.js";
import { getTableData } from "./table.js";
import { getTimetableData } from "./timetable.js";
import { getTreeViewData } from "./treeview.js";

type StructuredMetadataPolicy = {
  metadataKey: string;
  normalize: (metadata: unknown) => unknown;
};

const structuredMetadataPolicies = new Map<BlockType, StructuredMetadataPolicy>([
  ["TABLE", { metadataKey: "table", normalize: getTableData }],
  ["KANBAN", { metadataKey: "kanban", normalize: getKanbanData }],
  ["DATABASE", { metadataKey: "database", normalize: getDatabaseData }],
  ["TREEVIEW", { metadataKey: "treeView", normalize: getTreeViewData }],
  ["ACCORDION", { metadataKey: "accordion", normalize: getAccordionData }],
  ["TIMETABLE", { metadataKey: "timetable", normalize: getTimetableData }],
  ["GANTT", { metadataKey: "gantt", normalize: getGanttData }],
  ["BOOKMARK", { metadataKey: "bookmark", normalize: getBookmarkData }],
  ["AI_CHAT", { metadataKey: "aiChat", normalize: getAiChatData }]
]);

export class StructuredMetadataCanonicalityError extends Error {
  readonly blockType: BlockType;
  readonly metadataKey: string;

  constructor(blockType: BlockType, metadataKey: string) {
    super(`${blockType} metadata must contain a complete canonical ${metadataKey} model`);
    this.name = "StructuredMetadataCanonicalityError";
    this.blockType = blockType;
    this.metadataKey = metadataKey;
  }
}

export function hasCanonicalStructuredMetadataPolicy(type: BlockType) {
  return structuredMetadataPolicies.has(type);
}

/**
 * The block metadata with its structured model replaced by the editor's
 * canonical form, other top-level keys kept. Undefined for block types that
 * have no structured model.
 *
 * Used to repair a merge of two valid concurrent edits (for example a row and
 * a column added at once) that is not canonical by itself. The normalizers
 * keep content: duplicate ids are renamed and short rows are padded.
 */
export function normalizeStructuredBlockMetadata(
  type: BlockType,
  metadata: Record<string, unknown> | null
): Record<string, unknown> | undefined {
  const policy = structuredMetadataPolicies.get(type);
  if (!policy) return undefined;
  const base = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
  // Callers decode Yjs metadata with unsafe keys (__proto__ and so on) already
  // rejected, so a plain object is safe here and matches the editor's shape.
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(base)) {
    if (key !== policy.metadataKey) result[key] = base[key];
  }
  result[policy.metadataKey] = policy.normalize(base);
  return result;
}

function normalizeComparableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeComparableJsonValue);
  if (value && typeof value === "object") {
    // Null-prototype records make comparison independent of object provenance
    // without invoking legacy setters for keys such as __proto__.
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value).sort()) {
      result[key] = normalizeComparableJsonValue((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}

const legacyTimetableIntervals = new Set([15, 30, 60]);

function normalizeLegacyStructuredDefaultsForComparison(
  policy: StructuredMetadataPolicy,
  requestedModel: unknown,
  normalizedModel: unknown
) {
  if (
    !requestedModel
    || typeof requestedModel !== "object"
    || Array.isArray(requestedModel)
    || !normalizedModel
    || typeof normalizedModel !== "object"
    || Array.isArray(normalizedModel)
  ) {
    return normalizedModel;
  }

  const requested = requestedModel as Record<string, unknown>;
  const normalized = normalizedModel as Record<string, unknown>;

  if (
    policy.metadataKey === "bookmark"
    && !Object.prototype.hasOwnProperty.call(requested, "maxItems")
    && normalized.maxItems === bookmarkLimits.defaultMaxItems
  ) {
    const legacyCompatibleModel = { ...normalized };
    delete legacyCompatibleModel.maxItems;
    return legacyCompatibleModel;
  }
  if (
    policy.metadataKey === "table"
    && (
      !Object.prototype.hasOwnProperty.call(requested, "rowIds")
      || !Object.prototype.hasOwnProperty.call(requested, "columnIds")
    )
  ) {
    // Tables saved before row or column ids existed (and older browsers)
    // carry none. Their positional ids are derived on read, so they stay
    // valid as saved.
    const legacyCompatibleModel = { ...normalized };
    if (!Object.prototype.hasOwnProperty.call(requested, "rowIds")) delete legacyCompatibleModel.rowIds;
    if (!Object.prototype.hasOwnProperty.call(requested, "columnIds")) delete legacyCompatibleModel.columnIds;
    return legacyCompatibleModel;
  }
  if (policy.metadataKey === "timetable") {
    let legacyCompatibleModel: Record<string, unknown> | null = null;
    if (
      typeof requested.interval === "number"
      && legacyTimetableIntervals.has(requested.interval)
      && normalized.interval === 1
    ) {
      legacyCompatibleModel = { ...normalized, interval: requested.interval };
    }
    // Restored/legacy timetable models can carry valid entries in unsorted order
    // while getTimetableData() sorts them by start/end/id. Compare in requested
    // id order when every entry id matches 1:1 so sharing a restored page does
    // not deadlock between canonicality and exact-SQL bootstrap equality.
    if (
      Array.isArray(requested.entries)
      && Array.isArray(normalized.entries)
      && requested.entries.length === normalized.entries.length
    ) {
      const normalizedById = new Map<string, unknown>();
      for (const entry of normalized.entries) {
        if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).id === "string") {
          normalizedById.set((entry as Record<string, unknown>).id as string, entry);
        }
      }
      const reordered: unknown[] = [];
      let allMatched = normalizedById.size === normalized.entries.length;
      if (allMatched) {
        for (const entry of requested.entries) {
          const id = entry && typeof entry === "object" ? (entry as Record<string, unknown>).id : null;
          const matched = typeof id === "string" ? normalizedById.get(id) : undefined;
          if (!matched) {
            allMatched = false;
            break;
          }
          reordered.push(matched);
        }
      }
      if (allMatched) {
        legacyCompatibleModel = { ...(legacyCompatibleModel ?? normalized), entries: reordered };
      }
    }
    if (legacyCompatibleModel) return legacyCompatibleModel;
  }
  if (
    policy.metadataKey === "aiChat"
    && !Object.prototype.hasOwnProperty.call(requested, "turns")
    && Array.isArray(normalized.turns)
    && normalized.turns.length === 1
    && (
      Object.prototype.hasOwnProperty.call(requested, "answeredAt")
      || Object.prototype.hasOwnProperty.call(requested, "question")
      || Object.prototype.hasOwnProperty.call(requested, "answer")
    )
  ) {
    // Legacy single-turn AI chat models store answeredAt/question/answer at the
    // top level without a turns array and are accepted by integrity validation.
    const [singleTurn] = normalized.turns as Array<Record<string, unknown>>;
    const legacyCompatibleModel: Record<string, unknown> = {
      title: normalized.title,
      provider: normalized.provider,
      model: normalized.model,
      layout: normalized.layout,
      hideAnswerBorder: normalized.hideAnswerBorder,
      answeredAt: singleTurn.answeredAt,
      question: singleTurn.question,
      answer: singleTurn.answer
    };
    if (!Object.prototype.hasOwnProperty.call(requested, "layout") && normalized.layout === "stacked") {
      delete legacyCompatibleModel.layout;
    }
    if (!Object.prototype.hasOwnProperty.call(requested, "hideAnswerBorder") && normalized.hideAnswerBorder === false) {
      delete legacyCompatibleModel.hideAnswerBorder;
    }
    return legacyCompatibleModel;
  }
  if (
    policy.metadataKey === "database"
    && Array.isArray(requested.properties)
    && requested.properties.length > 0
    && !requested.properties.some(
      (property) => property && typeof property === "object" && (property as Record<string, unknown>).type === "title"
    )
    && Array.isArray(normalized.properties)
    && normalized.properties.length === requested.properties.length + 1
    && normalized.properties[0]
    && typeof normalized.properties[0] === "object"
    && (normalized.properties[0] as Record<string, unknown>).type === "title"
    && Array.isArray(normalized.rows)
  ) {
    // Valid titleless database models (fewer than 20 properties) cause
    // getDatabaseData() to prepend a synthetic title property. Strip that
    // synthetic property only when requested rows do not already contain it.
    const syntheticTitleId = (normalized.properties[0] as Record<string, unknown>).id;
    const requestedRows = Array.isArray(requested.rows) ? requested.rows : [];
    const rowsWithoutSyntheticTitle = typeof syntheticTitleId === "string"
      && requestedRows.length === normalized.rows.length
      && requestedRows.every((row) => {
        const values = row && typeof row === "object" ? (row as Record<string, unknown>).values : null;
        return !values || typeof values !== "object" || !Object.prototype.hasOwnProperty.call(values, syntheticTitleId);
      });
    if (rowsWithoutSyntheticTitle) {
      return {
        ...normalized,
        properties: normalized.properties.slice(1),
        rows: normalized.rows.map((row) => {
          if (!row || typeof row !== "object") return row;
          const record = row as Record<string, unknown>;
          const values = record.values && typeof record.values === "object"
            ? { ...(record.values as Record<string, unknown>) }
            : record.values;
          if (values && typeof values === "object") delete (values as Record<string, unknown>)[syntheticTitleId];
          return { ...record, values };
        })
      };
    }
  }
  return normalizedModel;
}

/**
 * Require the complete editor model for metadata-backed block types.
 *
 * Callers must run assertStructuredBlockMetadataIntegrity first. This second
 * boundary rejects partial-but-well-typed models that an editor normalizer
 * would silently fill with defaults before relational materialization.
 */
export function assertCanonicalStructuredMetadataModel(type: BlockType, metadata: unknown) {
  const policy = structuredMetadataPolicies.get(type);
  if (!policy) return;

  if (
    !metadata
    || typeof metadata !== "object"
    || Array.isArray(metadata)
    || !Object.prototype.hasOwnProperty.call(metadata, policy.metadataKey)
  ) {
    throw new StructuredMetadataCanonicalityError(type, policy.metadataKey);
  }

  const requestedModel = (metadata as Record<string, unknown>)[policy.metadataKey];
  const normalizedModel = policy.normalize(metadata);
  const comparableNormalizedModel = normalizeLegacyStructuredDefaultsForComparison(
    policy,
    requestedModel,
    normalizedModel
  );
  if (
    !requestedModel
    || typeof requestedModel !== "object"
    || Array.isArray(requestedModel)
    || !isDeepStrictEqual(
      normalizeComparableJsonValue(requestedModel),
      normalizeComparableJsonValue(comparableNormalizedModel)
    )
  ) {
    throw new StructuredMetadataCanonicalityError(type, policy.metadataKey);
  }
}
