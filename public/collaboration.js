// @ts-check
import {
  CollaborationRecoveryWriteError,
  commitPreparedCollaborationMutation
} from "./collaboration-durability.js";
import { reconcileCanonicalAttachment } from "./collaboration-attachment-reconcile.js";
import {
  requireBlockMarkdownWithinLimit,
  requirePageTitleWithinLimit
} from "./editor-content-limits.js";
import { isValidTableRowId, normalizeTableColumnIds, normalizeTableRowIds } from "./table-rows.js";

const YJS_MODULE_URL = "/vendor/yjs/yjs.mjs";
const REMOTE_ORIGIN = Object.freeze({ kind: "remote" });
const BOOTSTRAP_ORIGIN = Object.freeze({ kind: "bootstrap" });
const LOCAL_ORIGIN = Object.freeze({ kind: "local" });
const PREPARED_LOCAL_ORIGIN = Object.freeze({ kind: "prepared-local" });
const RECOVERY_ORIGIN = Object.freeze({ kind: "recovery" });
const COMPACTION_UPDATE_THRESHOLD = 200;
const MATERIALIZE_DELAY_MS = 900;
const MAX_CONSECUTIVE_UPDATE_REJECTIONS = 3;
const AWARENESS_DELAY_MS = 80;
const COLLABORATIVE_BLOCK_TYPES = new Set([
  "MARKDOWN",
  "HEADING_1",
  "HEADING_2",
  "HEADING_3",
  "HEADING_4",
  "HEADING_5",
  "TODO",
  "UNORDERED_LIST",
  "ORDERED_LIST",
  "QUOTE",
  "CALLOUT",
  "TOGGLE",
  "ACCORDION",
  "TABLE",
  "KANBAN",
  "DATABASE",
  "TREEVIEW",
  "TIMETABLE",
  "GANTT",
  "BOOKMARK",
  "AI_CHAT",
  "MATH",
  "MERMAID",
  "CODE",
  "DIVIDER",
  "IMAGE",
  "VIDEO",
  "ATTACHMENT"
]);

let yjsPromise = null;

async function loadYjs() {
  if (!yjsPromise) {
    yjsPromise = import(YJS_MODULE_URL).catch((error) => {
      yjsPromise = null;
      throw new Error(`Yjs could not be loaded: ${error?.message || error}`);
    });
  }
  return yjsPromise;
}

export function createCollaborationBlockId(prefix) {
  if (!/^blk_[a-f0-9]{24}_$/.test(prefix)) throw new Error("Refresh the collaboration session before adding a block");
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return prefix + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function replaceYText(text, value) {
  const next = String(value ?? "");
  const current = text.toString();
  if (current === next) return;
  let prefix = 0;
  while (prefix < current.length && prefix < next.length && current[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < current.length - prefix &&
    suffix < next.length - prefix &&
    current[current.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) suffix += 1;
  const deleteLength = current.length - prefix - suffix;
  const insertValue = next.slice(prefix, next.length - suffix);
  if (deleteLength) text.delete(prefix, deleteLength);
  if (insertValue) text.insert(prefix, insertValue);
}

// The single changed range between two strings: `base.slice(start, end)`
// became `insert`. Typing, deleting, and pasting are each one such range.
export function diffTextRange(base, next) {
  const before = String(base ?? "");
  const after = String(next ?? "");
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let suffix = 0;
  while (
    suffix < before.length - start
    && suffix < after.length - start
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) suffix += 1;
  return { start, end: before.length - suffix, insert: after.slice(start, after.length - suffix) };
}

/**
 * Re-applies a local text edit made against `base` onto `current`, the shared
 * text after peers changed it. A plain diff of `next` against `current` would
 * read every character a peer added since `base` as deleted by this edit.
 * Only base characters the peer left alone can be deleted; the local insert
 * lands at the same spot relative to the peer's change.
 */
export function rebaseTextEdit(base, current, next) {
  const original = String(base ?? "");
  const live = String(current ?? "");
  const edited = String(next ?? "");
  if (edited === original) return live;
  if (live === original) return edited;
  const local = diffTextRange(original, edited);
  const remote = diffTextRange(original, live);
  const shift = remote.insert.length - (remote.end - remote.start);
  // [from, to) ranges in live coordinates, applied from the end backwards.
  const deletions = [];
  if (local.start < remote.start) deletions.push([local.start, Math.min(local.end, remote.start)]);
  if (local.end > remote.end) deletions.push([Math.max(local.start, remote.end) + shift, local.end + shift]);
  const insertAt = local.start <= remote.start
    ? local.start
    : local.start >= remote.end
      ? local.start + shift
      : remote.start + remote.insert.length;
  let result = live;
  for (const [from, to] of deletions.filter(([from, to]) => to > from).sort((left, right) => right[0] - left[0])) {
    result = result.slice(0, from) + result.slice(to);
  }
  const removedBeforeInsert = deletions
    .filter(([from, to]) => to > from && to <= insertAt)
    .reduce((total, [from, to]) => total + (to - from), 0);
  const at = Math.max(0, Math.min(result.length, insertAt - removedBeforeInsert));
  return result.slice(0, at) + local.insert + result.slice(at);
}

function hasIdentifiedItems(values) {
  const ids = new Set();
  for (const item of values) {
    if (!isPlainObject(item) || typeof item.id !== "string" || !item.id || ids.has(item.id)) return false;
    ids.add(item.id);
  }
  return true;
}

// Adds the items of `other` that `order` lacks and that `other` added or
// changed (a changed item the order side removed is kept, not lost). Each is
// placed after the item preceding it in `other`, so it keeps its position.
function insertMissingItems(order, other, baseById, isUnchanged) {
  const result = [...order];
  let previousId = null;
  for (const item of other) {
    const before = baseById.get(item.id);
    if (!result.includes(item.id) && (before === undefined || !isUnchanged(before, item))) {
      const at = previousId === null ? 0 : result.indexOf(previousId) + 1;
      result.splice(at, 0, item.id);
    }
    if (result.includes(item.id)) previousId = item.id;
  }
  return result;
}

// `isUnchanged(before, after)` decides whether a side changed an item (a
// changed item survives the other side's removal); `mergeItem` merges an item
// both sides kept. Tables pass their own, since a row is a map of cells there.
function mergeIdentifiedArrays(
  base,
  live,
  local,
  {
    isUnchanged = (before, after) => plainValuesEqual(after, before),
    mergeItem = (before, inLive, inLocal) => mergeConcurrentValue(before, inLive, inLocal)
  } = {}
) {
  const baseById = new Map(base.map((item) => [item.id, item]));
  const liveById = new Map(live.map((item) => [item.id, item]));
  const localById = new Map(local.map((item) => [item.id, item]));
  const localIds = local.map((item) => item.id);
  const shared = (ids) => ids.filter((id) => baseById.has(id) && liveById.has(id) && localById.has(id));
  const localReordered = !plainValuesEqual(shared(localIds), shared(base.map((item) => item.id)));
  // Keep this editor's order when it reordered, otherwise the shared order.
  let order = localReordered ? localIds : live.map((item) => item.id);
  order = insertMissingItems(order, localReordered ? live : local, baseById, isUnchanged);

  const result = [];
  for (const id of order) {
    const before = baseById.get(id);
    const inLive = liveById.get(id);
    const inLocal = localById.get(id);
    if (before === undefined) {
      result.push(inLocal ?? inLive);
      continue;
    }
    if (inLive === undefined || inLocal === undefined) {
      // One side removed the item. If the other side changed it meanwhile,
      // keep that change rather than lose it; otherwise the removal stands.
      const survivor = inLive ?? inLocal;
      if (survivor !== undefined && !isUnchanged(before, survivor)) result.push(survivor);
      continue;
    }
    result.push(mergeItem(before, inLive, inLocal));
  }
  return result;
}

// Bounds the quadratic alignment below; past it the editor's own value wins.
const maxSequenceAlignmentCells = 250_000;

// Pairs [baseIndex, sideIndex] of a longest common subsequence of equal items.
function alignSequences(base, side) {
  const rows = base.length;
  const columns = side.length;
  if (rows * columns > maxSequenceAlignmentCells) return null;
  const baseKeys = base.map((item) => JSON.stringify(item ?? null));
  const sideKeys = side.map((item) => JSON.stringify(item ?? null));
  const width = columns + 1;
  const lengths = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      lengths[i * width + j] = baseKeys[i] === sideKeys[j]
        ? lengths[(i + 1) * width + j + 1] + 1
        : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (baseKeys[i] === sideKeys[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

// What one side kept of `base`, and what it inserted before each base item
// (gap i holds the items placed before base[i]; the last gap, after all).
function sequenceEdits(base, side, pairs) {
  const kept = new Set();
  const gaps = Array.from({ length: base.length + 1 }, () => []);
  let next = 0;
  for (let index = 0; index < side.length; index += 1) {
    while (next < pairs.length && pairs[next][1] < index) next += 1;
    if (next < pairs.length && pairs[next][1] === index) {
      kept.add(pairs[next][0]);
      continue;
    }
    gaps[next < pairs.length ? pairs[next][0] : base.length].push(side[index]);
  }
  return { kept, gaps };
}

/**
 * Three-way merge of a list without ids (an AI chat's turns, a card's tags):
 * each side's insertions are kept where they were made, an item either side
 * removed is removed, and an item changed in place counts as removed and
 * re-added, so the changed copy survives. Used when the lists changed length
 * in ways position alone cannot line up; it used to keep only this editor's
 * list, so a turn or tag a peer added at the same moment was lost.
 */
function mergeSequences(base, live, local) {
  const livePairs = alignSequences(base, live);
  const localPairs = alignSequences(base, local);
  if (!livePairs || !localPairs) return local;
  const fromLive = sequenceEdits(base, live, livePairs);
  const fromLocal = sequenceEdits(base, local, localPairs);
  const result = [];
  for (let index = 0; index <= base.length; index += 1) {
    const localInserts = fromLocal.gaps[index];
    result.push(...localInserts);
    for (const item of fromLive.gaps[index]) {
      // The same item added on both sides (one tag, say) is kept once.
      if (!localInserts.some((other) => plainValuesEqual(other, item))) result.push(item);
    }
    if (index < base.length && fromLive.kept.has(index) && fromLocal.kept.has(index)) result.push(base[index]);
  }
  return result;
}

// Arrays without ids line up by position while their lengths allow it: then
// every shared position still holds the same item on both sides. Otherwise
// they are merged as sequences (see mergeSequences).
function mergePositionalArrays(base, live, local) {
  if (live.length === base.length && local.length === base.length) {
    return local.map((item, index) => mergeConcurrentValue(base[index], live[index], item));
  }
  const appendedSide = live.length > base.length && local.length === base.length
    ? "live"
    : local.length > base.length && live.length === base.length
      ? "local"
      : null;
  if (!appendedSide) return mergeSequences(base, live, local);
  const grown = appendedSide === "live" ? live : local;
  const aligned = base.every((item, index) =>
    plainValuesEqual(grown[index], item)
    || plainValuesEqual((appendedSide === "live" ? local : live)[index], item)
  );
  if (!aligned) return mergeSequences(base, live, local);
  return grown.map((item, index) => (
    index < base.length ? mergeConcurrentValue(base[index], live[index], local[index]) : item
  ));
}

function isTableModel(value) {
  return isPlainObject(value)
    && Array.isArray(value.rows)
    && value.rows.every(Array.isArray)
    && (value.rowIds === undefined || Array.isArray(value.rowIds))
    && (value.columnIds === undefined || Array.isArray(value.columnIds));
}

function tableColumnCount(rows) {
  return rows.reduce((max, cells) => Math.max(max, cells.length), 0);
}

// A table as rows and columns keyed by id: each row's cells become a map from
// column id to text, and each column a map from row id to text.
function tableGrid(table) {
  const rowIds = normalizeTableRowIds(table.rows.length, table.rowIds);
  const columnIds = normalizeTableColumnIds(tableColumnCount(table.rows), table.columnIds);
  const rows = table.rows.map((cells, rowIndex) => ({
    id: rowIds[rowIndex],
    cells: new Map(columnIds.map((columnId, columnIndex) => [columnId, String(cells[columnIndex] ?? "")]))
  }));
  const columns = columnIds.map((columnId, columnIndex) => ({
    id: columnId,
    cells: new Map(rowIds.map((rowId, rowIndex) => [rowId, String(table.rows[rowIndex][columnIndex] ?? "")]))
  }));
  return { rows, columns };
}

// A side changed a row (or column) when one of its cells now holds other text
// than before. A cell it no longer has is a removal, not a change, and a new
// empty cell (a column or row the other side added) is no change either.
function cellsUnchanged(before, after) {
  for (const [key, text] of after.cells) {
    if (text !== (before.cells.get(key) ?? "")) return false;
  }
  return true;
}

// `surviving` names the columns the merged table keeps. A side that deleted
// one of them (the other side wrote into it) lacks its cells; for that side
// the cell counts as unchanged, so the cells of other rows are not emptied.
function mergeCellMaps(before, inLive, inLocal, surviving) {
  const merged = new Map();
  const sideValue = (side, key) => (side.has(key) || !surviving?.has(key) ? side.get(key) : before.get(key));
  for (const key of new Set([...inLive.keys(), ...inLocal.keys(), ...before.keys()])) {
    const value = mergeConcurrentValue(before.get(key), sideValue(inLive, key), sideValue(inLocal, key));
    if (value !== undefined) merged.set(key, String(value));
  }
  return merged;
}

/**
 * Merges two concurrent edits of a table by row and column ids (tables saved
 * before ids get positional ones, the same in every browser). A row or column
 * a peer added stays, one this editor added stays, one either side deleted is
 * deleted unless the other side changed a cell of it meanwhile, and edits of
 * the same cell merge like typing. Positional merging used to drop a peer's
 * rows when both sides changed the row count, and to shift a row by one cell
 * when a peer deleted a column while this editor edited that row.
 */
export function mergeTableModel(base, live, local) {
  if (plainValuesEqual(local, base)) return live;
  if (plainValuesEqual(live, base) || plainValuesEqual(live, local)) return local;
  const baseGrid = tableGrid(base);
  const liveGrid = tableGrid(live);
  const localGrid = tableGrid(local);
  const columnIds = mergeIdentifiedArrays(baseGrid.columns, liveGrid.columns, localGrid.columns, {
    isUnchanged: cellsUnchanged,
    mergeItem: (_before, _inLive, inLocal) => inLocal
  }).map(({ id }) => id);
  const surviving = new Set(columnIds);
  const rows = mergeIdentifiedArrays(baseGrid.rows, liveGrid.rows, localGrid.rows, {
    isUnchanged: cellsUnchanged,
    mergeItem: (before, inLive, inLocal) => ({
      id: inLocal.id,
      cells: mergeCellMaps(before.cells, inLive.cells, inLocal.cells, surviving)
    })
  });
  // A cell written in a column both sides no longer list is still kept.
  const listed = new Set(columnIds);
  for (const { cells } of rows) {
    for (const [columnId, text] of cells) {
      if (!listed.has(columnId) && text.trim()) {
        listed.add(columnId);
        columnIds.push(columnId);
      }
    }
  }
  if (!columnIds.length) columnIds.push(normalizeTableColumnIds(1, null)[0]);

  const result = {};
  const keys = new Set([...Object.keys(local), ...Object.keys(live), ...Object.keys(base)]);
  for (const key of keys) {
    if (key === "rows" || key === "rowIds" || key === "columnIds") continue;
    const merged = mergeConcurrentValue(base[key], live[key], local[key], 2);
    if (merged !== undefined) result[key] = merged;
  }
  // A row kept from one side lacks the cells of a column that side deleted;
  // where the column survived, its text before the edits is still the cell's.
  const baseRowsById = new Map(baseGrid.rows.map((row) => [row.id, row.cells]));
  result.rows = rows.map(({ id, cells }) => columnIds.map((columnId) =>
    cells.has(columnId) ? cells.get(columnId) : baseRowsById.get(id)?.get(columnId) ?? ""));
  // A table nobody has saved with ids yet keeps its old shape; the positional
  // ids above are the same ones every reader derives for it anyway.
  if ([base, live, local].some((side) => Array.isArray(side.rowIds))) result.rowIds = rows.map(({ id }) => id);
  if ([base, live, local].some((side) => Array.isArray(side.columnIds))) result.columnIds = columnIds;
  return result;
}

/**
 * Three-way merge of a structured block value (table, board, database, ...).
 * `base` is what this editor last sent, `live` is the shared document now
 * (peers' changes included) and `local` is the editor's new value. Only what
 * this editor changed since `base` is applied on top of `live`; a peer's edit
 * to another cell or card is kept instead of being overwritten by the
 * editor's older copy. Concurrent edits of the same text merge like typing.
 */
// Enum/identifier/date/time fields must resolve atomically (last-writer-wins)
// rather than merging character-by-character via Y.Text/rebaseTextEdit, which
// turns concurrent edits into invalid values like "HEADING_1TODO", "pythonrust",
// or "2026-05-1200" that normalizers then discard.
const atomicCollaborationStringKeys = new Set([
  "type",
  "textAlign",
  "calloutType",
  "codeLanguage",
  "parentBlockId",
  "id",
  "activeViewId",
  "groupPropertyId",
  "propertyId",
  "operator",
  "direction",
  "scale",
  "status",
  "start",
  "end",
  "viewStart",
  "date",
  "provider",
  "layout",
  "answeredAt",
  "view",
  "color",
  "icon",
  "kind",
  "mode",
  "align",
  "format"
]);

function collectDatabaseAtomicValueKeys(...databases) {
  const keys = new Set();
  for (const database of databases) {
    if (!Array.isArray(database?.properties)) continue;
    for (const property of database.properties) {
      if (
        typeof property?.id === "string"
        && property.id
        && (property.type === "select" || property.type === "date")
      ) {
        keys.add(property.id);
      }
    }
  }
  return keys.size > 0 ? keys : null;
}

function isAtomicCollaborationKey(key, atomicKeys = null) {
  return Boolean(key && (atomicCollaborationStringKeys.has(key) || atomicKeys?.has(key)));
}

export function mergeConcurrentValue(base, live, local, depth = 0, key = null, atomicKeys = null, inValues = false) {
  if (plainValuesEqual(local, base)) return live;
  if (plainValuesEqual(live, base) || plainValuesEqual(live, local)) return local;
  if (live === undefined) return local;
  if (local === undefined) {
    // This editor removed a value a peer changed: keep the peer's change.
    return live;
  }
  if (typeof base === "string" && typeof live === "string" && typeof local === "string") {
    if (isAtomicCollaborationKey(key, inValues ? atomicKeys : null)) return local;
    return rebaseTextEdit(base, live, local);
  }
  if (isPlainObject(base) && isPlainObject(live) && isPlainObject(local)) {
    const result = {};
    const keys = new Set([...Object.keys(local), ...Object.keys(live), ...Object.keys(base)]);
    for (const childKey of keys) {
      const childAtomicKeys = depth === 0 && childKey === "database"
        ? collectDatabaseAtomicValueKeys(local.database, live.database, base.database)
        : atomicKeys;
      const childInValues = inValues || (childKey === "values" && Boolean(childAtomicKeys));
      // metadata.table: rows merge by their ids, not by position.
      const merged = depth === 0 && childKey === "table" && [base, live, local].every((side) => isTableModel(side[childKey]))
        ? mergeTableModel(base[childKey], live[childKey], local[childKey])
        : mergeConcurrentValue(base[childKey], live[childKey], local[childKey], depth + 1, childKey, childAtomicKeys, childInValues);
      if (merged !== undefined) result[childKey] = merged;
    }
    return result;
  }
  if (Array.isArray(base) && Array.isArray(live) && Array.isArray(local)) {
    if (hasIdentifiedItems(base) && hasIdentifiedItems(live) && hasIdentifiedItems(local)) {
      return mergeIdentifiedArrays(base, live, local, {
        mergeItem: (before, inLive, inLocal) =>
          mergeConcurrentValue(before, inLive, inLocal, depth + 1, null, atomicKeys, false)
      });
    }
    return mergePositionalArrays(base, live, local);
  }
  return local;
}

/** Moves a caret index across a change from `before` to `after`. */
export function transformTextCaret(before, after, caret) {
  if (!Number.isInteger(caret)) return caret;
  const change = diffTextRange(before, after);
  if (caret <= change.start) return caret;
  if (caret >= change.end) return caret + change.insert.length - (change.end - change.start);
  return change.start + change.insert.length;
}

function isYType(Y, value) {
  return value instanceof Y.Text || value instanceof Y.Array || value instanceof Y.Map;
}

function isCompatibleYValue(Y, current, value, key = null, atomicKeys = null) {
  if (typeof value === "string") {
    if (isAtomicCollaborationKey(key, atomicKeys)) return typeof current === "string";
    return current instanceof Y.Text;
  }
  if (Array.isArray(value)) return current instanceof Y.Array;
  if (isPlainObject(value)) return current instanceof Y.Map;
  return !isYType(Y, current);
}

function createYValue(Y, value, key = null, atomicKeys = null, inValues = false) {
  if (typeof value === "string") {
    if (isAtomicCollaborationKey(key, inValues ? atomicKeys : null)) return value;
    const text = new Y.Text();
    if (value) text.insert(0, value);
    return text;
  }
  if (Array.isArray(value)) {
    const array = new Y.Array();
    if (value.length) array.insert(0, value.map((item) => createYValue(Y, item, null, atomicKeys, false)));
    return array;
  }
  if (isPlainObject(value)) {
    const map = new Y.Map();
    const nestedAtomicKeys = key === "database"
      ? collectDatabaseAtomicValueKeys(value)
      : atomicKeys;
    const childInValues = key === "values" && Boolean(nestedAtomicKeys);
    for (const [childKey, item] of Object.entries(value)) {
      map.set(childKey, createYValue(Y, item, childKey, nestedAtomicKeys, childInValues));
    }
    return map;
  }
  return value === undefined ? null : value;
}

function reconcileYArray(Y, array, values, atomicKeys = null) {
  const next = Array.isArray(values) ? values : [];
  while (array.length > next.length) array.delete(next.length, array.length - next.length);
  for (let index = 0; index < next.length; index += 1) {
    const current = array.get(index);
    if (index >= array.length) {
      array.insert(index, [createYValue(Y, next[index], null, atomicKeys, false)]);
      continue;
    }
    if (!isCompatibleYValue(Y, current, next[index], null, null)) {
      array.delete(index, 1);
      array.insert(index, [createYValue(Y, next[index], null, atomicKeys, false)]);
      continue;
    }
    reconcileYValue(Y, current, next[index], (replacement) => {
      array.delete(index, 1);
      array.insert(index, [replacement]);
    }, null, atomicKeys, false);
  }
}

function hasTableRowIds(value) {
  if (!Array.isArray(value.rows) || !Array.isArray(value.rowIds) || value.rows.length !== value.rowIds.length) {
    return false;
  }
  const ids = new Set(value.rowIds);
  return ids.size === value.rowIds.length && value.rowIds.every(isValidTableRowId) && value.rows.every(Array.isArray);
}

/**
 * Writes a table's rows by id: a removed row is deleted, a new or moved row
 * is inserted where it belongs, and a kept row is updated in place. Rewriting
 * by position turned deleting row 1 into rewriting every later row's text,
 * which a peer typing in one of those rows at the same moment would lose.
 * Returns false when the shared rows have no usable ids yet (an old table);
 * the caller then writes them by position once, and by id from then on.
 */
function hasUniqueTableIds(ids) {
  return Array.isArray(ids) && new Set(ids).size === ids.length && ids.every(isValidTableRowId);
}

function readYTableIds(Y, yIds) {
  if (!(yIds instanceof Y.Array)) return null;
  const ids = yIds.toArray().map((item) => readYValue(Y, item));
  return hasUniqueTableIds(ids) ? ids : null;
}

/**
 * Rewrites `yArray`, whose items line up with the ids in `current`, so that it
 * holds `values` lined up with `nextIds`: an item whose id is gone is deleted,
 * a new or moved one is inserted where it belongs, and a kept one is updated
 * in place by `updateKept(index)`. `yIds`, when given, gets the same deletes
 * and inserts so it stays parallel.
 */
function reconcileYSequenceById(Y, yArray, current, nextIds, values, yIds, updateKept) {
  const wanted = new Set(nextIds);
  for (let index = current.length - 1; index >= 0; index -= 1) {
    if (wanted.has(current[index])) continue;
    yArray.delete(index, 1);
    yIds?.delete(index, 1);
    current.splice(index, 1);
  }
  for (let index = 0; index < nextIds.length; index += 1) {
    const id = nextIds[index];
    if (current[index] === id) {
      updateKept(index);
      continue;
    }
    const moved = current.indexOf(id, index + 1);
    if (moved > index) {
      yArray.delete(moved, 1);
      yIds?.delete(moved, 1);
      current.splice(moved, 1);
    }
    yArray.insert(index, [createYValue(Y, values[index])]);
    yIds?.insert(index, [createYValue(Y, id)]);
    current.splice(index, 0, id);
  }
  if (yArray.length > nextIds.length) {
    yArray.delete(nextIds.length, yArray.length - nextIds.length);
    if (yIds && yIds.length > nextIds.length) yIds.delete(nextIds.length, yIds.length - nextIds.length);
  }
}

/**
 * Writes a table's rows by id: a removed row is deleted, a new or moved row
 * is inserted where it belongs, and a kept row is updated in place. Rewriting
 * by position turned deleting row 1 into rewriting every later row's text,
 * which a peer typing in one of those rows at the same moment would lose.
 * The cells of a kept row are written by column id the same way, so deleting
 * a column does not rewrite the cells to its right either.
 * Returns which of rows and columns were written by id; ids the shared table
 * does not have yet (an old table) are written by position once, and by id
 * from then on.
 */
function reconcileYTableRows(Y, map, rows, rowIds, columnIds) {
  const written = { rows: false, columns: false };
  const yRows = map.get("rows");
  const yIds = map.get("rowIds");
  if (!(yRows instanceof Y.Array) || !(yIds instanceof Y.Array) || yRows.length !== yIds.length) return written;
  const current = readYTableIds(Y, yIds);
  if (!current) return written;

  const yColumnIds = map.get("columnIds");
  const previousColumns = readYTableIds(Y, yColumnIds);
  const columnsById = Boolean(previousColumns)
    && hasUniqueTableIds(columnIds)
    && rows.every((cells) => cells.length === columnIds.length);
  const updateCells = (yCells, cells) => {
    if (!columnsById || yCells.length !== previousColumns.length) {
      reconcileYArray(Y, yCells, cells);
      return;
    }
    reconcileYSequenceById(Y, yCells, [...previousColumns], columnIds, cells, null, (index) => {
      const cell = yCells.get(index);
      if (cell instanceof Y.Text) {
        replaceYText(cell, cells[index]);
      } else {
        yCells.delete(index, 1);
        yCells.insert(index, [createYValue(Y, cells[index])]);
      }
    });
  };

  reconcileYSequenceById(Y, yRows, current, rowIds, rows, yIds, (index) => {
    const existing = yRows.get(index);
    if (existing instanceof Y.Array) {
      updateCells(existing, rows[index]);
    } else {
      yRows.delete(index, 1);
      yRows.insert(index, [createYValue(Y, rows[index])]);
    }
  });
  written.rows = true;
  if (columnsById) {
    reconcileYSequenceById(Y, yColumnIds, [...previousColumns], columnIds, columnIds, null, () => undefined);
    written.columns = true;
  }
  return written;
}

export function reconcileYMap(Y, map, value, atomicKeys = null, parentKey = null) {
  const source = isPlainObject(value) ? value : {};
  const effectiveAtomicKeys = parentKey === "database"
    ? collectDatabaseAtomicValueKeys(source)
    : atomicKeys;
  const inValues = parentKey === "values" && Boolean(effectiveAtomicKeys);
  for (const key of [...map.keys()]) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) map.delete(key);
  }
  const written = hasTableRowIds(source)
    ? reconcileYTableRows(Y, map, source.rows, source.rowIds, source.columnIds)
    : { rows: false, columns: false };
  for (const [key, item] of Object.entries(source)) {
    if (written.rows && (key === "rows" || key === "rowIds")) continue;
    if (written.columns && key === "columnIds") continue;
    const keyAtomicKeys = inValues ? effectiveAtomicKeys : null;
    const current = map.get(key);
    if (current === undefined || !isCompatibleYValue(Y, current, item, key, keyAtomicKeys)) {
      map.set(key, createYValue(Y, item, key, effectiveAtomicKeys, inValues));
      continue;
    }
    reconcileYValue(
      Y,
      current,
      item,
      (replacement) => map.set(key, replacement),
      key,
      effectiveAtomicKeys,
      inValues
    );
  }
}

function reconcileYValue(Y, current, value, replace, key = null, atomicKeys = null, inValues = false) {
  if (current instanceof Y.Text) {
    replaceYText(current, value);
  } else if (current instanceof Y.Array) {
    reconcileYArray(Y, current, value, atomicKeys);
  } else if (current instanceof Y.Map) {
    reconcileYMap(Y, current, value, atomicKeys, key);
  } else if (!Object.is(current, value)) {
    replace(createYValue(Y, value, key, atomicKeys, inValues));
  }
}

const unsafeCollaborationObjectKeys = new Set(["__proto__", "prototype", "constructor"]);

function readYValue(Y, value) {
  if (value instanceof Y.Text) return value.toString();
  if (value instanceof Y.Array) return value.toArray().map((item) => readYValue(Y, item));
  if (value instanceof Y.Map) {
    const result = Object.create(null);
    for (const [key, item] of value.entries()) {
      // Match server materialization: reject, rather than silently omit, a
      // malformed field. This also protects locally restored recovery state.
      if (unsafeCollaborationObjectKeys.has(key)) {
        throw new Error("The collaboration document contains an unsafe object key");
      }
      Object.defineProperty(result, key, {
        value: readYValue(Y, item), enumerable: true, configurable: true, writable: true
      });
    }
    return result;
  }
  return value ?? null;
}

function flattenBlocks(blocks) {
  const result = [];
  const stack = [...(blocks ?? [])].reverse();
  while (stack.length) {
    const block = stack.pop();
    if (!block?.id) continue;
    const { children, ...flat } = block;
    result.push(flat);
    if (Array.isArray(children)) {
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
    }
  }
  return result;
}

function normalizeBlock(block) {
  const type = String(block?.type || "MARKDOWN");
  const numericSortOrder = Number(block?.sortOrder);
  return {
    id: String(block?.id ?? "").slice(0, 64),
    type: COLLABORATIVE_BLOCK_TYPES.has(type) ? type : "MARKDOWN",
    markdown: requireBlockMarkdownWithinLimit(block?.markdown),
    checked: Boolean(block?.checked),
    parentBlockId: block?.parentBlockId ? String(block.parentBlockId).slice(0, 64) : null,
    sortOrder: Number.isFinite(numericSortOrder)
      ? Math.min(2_147_483_647, Math.max(0, Math.trunc(numericSortOrder)))
      : 0,
    metadata: isPlainObject(block?.metadata) ? block.metadata : null
  };
}

// Block Y.Maps only allow these six protocol keys (see collaboration-materialization.ts).
// Never spread a normalized block (which carries `id`) directly into reconcileYMap.
function toCollaborativeBlockMapValue(block, overrides = null) {
  return {
    type: overrides && Object.prototype.hasOwnProperty.call(overrides, "type") ? overrides.type : block.type,
    markdown: overrides && Object.prototype.hasOwnProperty.call(overrides, "markdown") ? overrides.markdown : block.markdown,
    checked: overrides && Object.prototype.hasOwnProperty.call(overrides, "checked") ? overrides.checked : block.checked,
    parentBlockId: overrides && Object.prototype.hasOwnProperty.call(overrides, "parentBlockId")
      ? overrides.parentBlockId
      : block.parentBlockId,
    sortOrder: overrides && Object.prototype.hasOwnProperty.call(overrides, "sortOrder")
      ? overrides.sortOrder
      : block.sortOrder,
    metadata: overrides && Object.prototype.hasOwnProperty.call(overrides, "metadata") ? overrides.metadata : block.metadata
  };
}

function plainValuesEqual(left, right) {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left)
      && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => plainValuesEqual(item, right[index]));
  }
  if (isPlainObject(left) || isPlainObject(right)) {
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) =>
        key === rightKeys[index] && plainValuesEqual(left[key], right[key])
      );
  }
  return false;
}

export function matchesCollaborativeBlockSnapshot(currentBlock, expectedBlock) {
  if (!currentBlock?.id || !expectedBlock?.id) return false;
  const current = normalizeBlock(currentBlock);
  const expected = normalizeBlock(expectedBlock);
  return (
    current.id === expected.id
    && current.type === expected.type
    && current.markdown === expected.markdown
    && current.checked === expected.checked
    && current.parentBlockId === expected.parentBlockId
    && current.sortOrder === expected.sortOrder
    && plainValuesEqual(current.metadata, expected.metadata)
  );
}

export function getCollaborativeDeleteSubtreeSnapshot(snapshot, blockId) {
  if (!Array.isArray(snapshot)) return null;
  const normalizedBlockId = String(blockId ?? "");
  if (!normalizedBlockId) return null;

  const normalized = [];
  const seenIds = new Set();
  for (const item of snapshot) {
    if (!item?.id) return null;
    const block = normalizeBlock(item);
    if (seenIds.has(block.id)) return null;
    seenIds.add(block.id);
    normalized.push(block);
  }
  if (!seenIds.has(normalizedBlockId)) return null;

  const subtreeIds = new Set([normalizedBlockId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const block of normalized) {
      if (subtreeIds.has(block.id)) continue;
      if (block.parentBlockId && subtreeIds.has(block.parentBlockId)) {
        subtreeIds.add(block.id);
        changed = true;
      }
    }
  }
  return normalized.filter((block) => subtreeIds.has(block.id));
}

export function matchesCollaborativeDeleteSubtreeSnapshot(snapshot, blockId, expectedSubtree) {
  if (!Array.isArray(expectedSubtree)) return true;
  const currentSubtree = getCollaborativeDeleteSubtreeSnapshot(snapshot, blockId);
  const normalizedExpected = getCollaborativeDeleteSubtreeSnapshot(expectedSubtree, blockId);
  if (
    !currentSubtree
    || !normalizedExpected
    || normalizedExpected.length !== expectedSubtree.length
    || currentSubtree.length !== normalizedExpected.length
  ) {
    return false;
  }

  const currentById = new Map(currentSubtree.map((block) => [block.id, block]));
  return normalizedExpected.every((expectedBlock) => {
    const currentBlock = currentById.get(expectedBlock.id);
    return Boolean(currentBlock && matchesCollaborativeBlockSnapshot(currentBlock, expectedBlock));
  });
}

export function matchesCollaborativeReplacementSource(currentBlock, expectedBlock) {
  return matchesCollaborativeBlockSnapshot(currentBlock, expectedBlock);
}

export function matchesCollaborativePromoteStructure(snapshot, blockId, expectedStructure) {
  if (!Array.isArray(expectedStructure)) return true;
  const normalizedBlockId = String(blockId ?? "");
  const target = (snapshot ?? []).map(normalizeBlock).find((block) => block.id === normalizedBlockId);
  if (!target) return false;

  const structuralScope = (snapshot ?? [])
    .map(normalizeBlock)
    .filter((block) => (
      block.parentBlockId === target.parentBlockId
      || block.parentBlockId === normalizedBlockId
    ))
    .map((block) => ({
      id: block.id,
      parentBlockId: block.parentBlockId,
      sortOrder: block.sortOrder
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  const expected = expectedStructure
    .map((block) => normalizeBlock(block))
    .map((block) => ({
      id: block.id,
      parentBlockId: block.parentBlockId,
      sortOrder: block.sortOrder
    }))
    .sort((left, right) => left.id.localeCompare(right.id));

  return plainValuesEqual(structuralScope, expected);
}

export function planCollaborativeBlockReplacement(
  snapshot,
  targetId,
  replacementBlock,
  {
    expectedSourceBlock = null,
    expectedReplacementBlock = null,
    expectedPromoteStructure = null
  } = {}
) {
  const replacement = normalizeBlock(replacementBlock);
  const normalizedTargetId = String(targetId ?? "");
  if (!normalizedTargetId || replacement.id === normalizedTargetId) {
    throw new Error("A collaborative replacement must use a distinct block id");
  }

  // The upload endpoint broadcasts the canonical attachment before returning its
  // HTTP response, so the replacement may already exist in the Yjs document.
  // If a collaborator has moved or otherwise changed that attachment since the
  // broadcast, a delayed upload completion must not overwrite the newer Yjs state.
  const normalizedSnapshot = (snapshot ?? []).map(normalizeBlock);
  const currentReplacement = normalizedSnapshot.find((block) => block.id === replacement.id);
  if (
    expectedReplacementBlock
    && currentReplacement
    && !matchesCollaborativeBlockSnapshot(currentReplacement, expectedReplacementBlock)
  ) {
    return null;
  }

  // Exclude the unchanged canonical copy while locating the source block's actual slot.
  const preparedSnapshot = normalizedSnapshot.filter((block) => block.id !== replacement.id);
  const target = preparedSnapshot.find((block) => block.id === normalizedTargetId);
  if (!target) return null;
  if (expectedSourceBlock) {
    if (String(expectedSourceBlock?.id ?? "") !== normalizedTargetId) {
      throw new Error("The collaborative replacement source snapshot does not match the target block");
    }
    if (!matchesCollaborativeReplacementSource(target, expectedSourceBlock)) return null;
  }
  if (
    expectedPromoteStructure
    && !matchesCollaborativePromoteStructure(
      preparedSnapshot,
      normalizedTargetId,
      expectedPromoteStructure
    )
  ) {
    return null;
  }

  const children = preparedSnapshot
    .filter((block) => block.parentBlockId === normalizedTargetId)
    .sort((left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id));
  const siblings = preparedSnapshot
    .filter((block) => block.parentBlockId === target.parentBlockId)
    .sort((left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id));
  const targetIndex = siblings.findIndex((block) => block.id === normalizedTargetId);
  if (targetIndex < 0) throw new Error("The collaborative block hierarchy is inconsistent");

  const resultingSiblings = siblings.filter((block) => block.id !== normalizedTargetId);
  resultingSiblings.splice(
    targetIndex,
    0,
    { ...replacement, parentBlockId: target.parentBlockId },
    ...children
  );

  return {
    target,
    children,
    updates: resultingSiblings.map((block, sortOrder) => ({
      ...block,
      parentBlockId: target.parentBlockId,
      sortOrder
    }))
  };
}

function readDocumentSnapshot(Y, title, blocks, deletedAttachments, updateId = 0) {
  const normalizedBlocks = [];
  const blockIds = new Set();
  const deletedAttachmentIds = new Set(deletedAttachments.keys());
  for (const [id, value] of blocks.entries()) {
    // A tombstone wins over a concurrently retained/re-created block. This
    // keeps the SQL materialization payload internally consistent and avoids
    // resurrecting an attachment after its file has been removed.
    if (deletedAttachmentIds.has(id) || !(value instanceof Y.Map)) continue;
    const plain = readYValue(Y, value);
    const normalized = normalizeBlock({ id, ...plain });
    if (!normalized.id || blockIds.has(normalized.id)) continue;
    blockIds.add(normalized.id);
    normalizedBlocks.push(normalized);
  }
  normalizedBlocks.sort((left, right) => {
    const leftParent = left.parentBlockId ?? "";
    const rightParent = right.parentBlockId ?? "";
    return leftParent.localeCompare(rightParent)
      || left.sortOrder - right.sortOrder
      || left.id.localeCompare(right.id);
  });
  return {
    title: requirePageTitleWithinLimit(title.toString()),
    blocks: normalizedBlocks,
    deletedAttachmentIds: [...deletedAttachmentIds].sort(),
    updateId
  };
}

function createBinaryMessage(kind, update, baseUpdateId = 0) {
  const bytes = update instanceof Uint8Array ? update : new Uint8Array(update);
  if (kind === 1) {
    const message = new Uint8Array(1 + bytes.byteLength);
    message[0] = 1;
    message.set(bytes, 1);
    return message;
  }
  const message = new Uint8Array(9 + bytes.byteLength);
  message[0] = 2;
  new DataView(message.buffer).setBigUint64(1, BigInt(baseUpdateId), false);
  message.set(bytes, 9);
  return message;
}

function websocketUrl(path) {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${path}`;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class PageCollaborationSession {
  constructor(Y, options) {
    this.Y = Y;
    this.page = options.page;
    this.bootstrapPage = options.page;
    this.bootstrapMaterializedUpdateId = 0;
    this.knownDeletedAttachmentIds = new Set();
    this.pendingTitleBase = null;
    this.accountId = typeof options.accountId === "string" ? options.accountId : "";
    this.canEdit = options.canEdit !== false && options.page?.access?.canEdit !== false;
    this.recoverySourceId = typeof options.recoverySourceId === "string" ? options.recoverySourceId : "";
    this.recoveryStore = options.recoveryStore ?? null;
    this.recoveredLocalRecords = [];
    this.currentRecoveryGeneration = null;
    this.recoveryCleanupQueue = Promise.resolve();
    this.recoveryStorageWarningShown = false;
    this.recoveryLineageWarningShown = false;
    this.documentEpoch = null;
    this.recoveryLoadedEpoch = null;
    this.api = options.api;
    this.onSnapshot = options.onSnapshot ?? (() => undefined);
    this.onPresence = options.onPresence ?? (() => undefined);
    // The server moved text a merge could not fit into new blocks.
    this.onRepairNotice = options.onRepairNotice ?? (() => undefined);
    this.onStatus = options.onStatus ?? (() => undefined);
    this.onError = options.onError ?? (() => undefined);
    this.onAccessChanged = options.onAccessChanged ?? (() => undefined);
    this.onMaterialized = options.onMaterialized ?? (() => undefined);
    this.onBeforeLocalRecoveryApply = options.onBeforeLocalRecoveryApply ?? (() => true);
    this.doc = new Y.Doc();
    this.localMutationDoc = null;
    this.title = this.doc.getText("title");
    this.blocks = this.doc.getMap("blocks");
    this.deletedAttachments = this.doc.getMap("deletedAttachments");
    this.socket = null;
    this.destroyed = false;
    this.synced = false;
    this.ready = false;
    this.connecting = false;
    this.connectionId = null;
    this.reconnectAttempt = 0;
    // Closes for a rejected update (1008) since the last acknowledged one. The
    // same local changes are resent on every reconnect, so past a few the
    // session stops retrying instead of looping forever (see handleSocketClose).
    this.consecutiveUpdateRejections = 0;
    this.reconnectTimer = null;
    this.materializeTimer = null;
    this.awarenessTimer = null;
    this.lastAwareness = { blockId: null, field: null, control: null, selection: null };
    this.presence = new Map();
    this.lastUpdateId = 0;
    this.pendingLocalUpdates = 0;
    this.pendingWaiters = [];
    this.needsRecovery = false;
    this.startupUpdatePending = false;
    this.initialBootstrapPending = false;
    this.hadLocalUserMutation = false;
    this.pendingCanonicalAttachments = [];
    this.updatesSinceCompaction = 0;
    this.compactionPending = false;
    this.materializeQueue = Promise.resolve(null);
    this.materializationInFlight = false;
    this.materializationPending = false;
    this.materializationRetryAttempt = 0;
    this.localMutationQueue = Promise.resolve();
    this.pendingPreparedLocalMutations = 0;
    this.snapshotScheduledByUpdate = false;

    this.handleDocumentUpdate = (update, origin) => {
      for (const id of this.deletedAttachments.keys()) this.knownDeletedAttachmentIds.add(id);
      const source = origin === REMOTE_ORIGIN ? "remote" : origin === BOOTSTRAP_ORIGIN ? "bootstrap" : "local";
      this.emitSnapshot(source);
      if (origin !== REMOTE_ORIGIN && origin !== BOOTSTRAP_ORIGIN && origin !== RECOVERY_ORIGIN) {
        // PREPARED_LOCAL_ORIGIN was persisted from an isolated staging document
        // before this live update became visible. Every other local-origin update
        // keeps the older best-effort persistence path because it is derived from
        // already durable server state (for example canonical attachments).
        if (this.canEdit) {
          if (origin !== PREPARED_LOCAL_ORIGIN) this.persistLocalRecovery();
          if (this.synced) this.sendDocumentUpdate(update);
          else this.needsRecovery = true;
        }
      }
      if (origin !== REMOTE_ORIGIN && this.canEdit) this.scheduleMaterialization();
    };
    this.doc.on("update", this.handleDocumentUpdate);
  }

  async start() {
    await this.connect();
    return this;
  }

  restoreLocalRecovery(documentEpoch) {
    const inspection = this.recoveryStore?.inspectAll?.(this.accountId, this.page.id) ?? {
      records: [],
      reliable: false,
      unreadableKeys: []
    };
    if (!inspection.reliable || inspection.unreadableKeys.length > 0) {
      const error = new Error("Local collaboration recovery could not be inspected safely");
      error.code = "COLLABORATION_RECOVERY_INSPECTION_FAILED";
      throw error;
    }

    const records = inspection.records;
    if (!records.length) return false;
    const matchingRecords = records.filter((record) => record.documentEpoch === documentEpoch);
    const preservedRecords = records.filter((record) => record.documentEpoch !== documentEpoch);
    // Old-lineage bytes are intentionally never merged into the current Yjs
    // document, but they must still be surfaced even when there is no current-
    // lineage record. Returning before this warning silently stranded recovery.
    if (preservedRecords.length && !this.recoveryLineageWarningShown) {
      this.recoveryLineageWarningShown = true;
      this.onError(new Error(
        `Preserved ${preservedRecords.length} local collaboration recovery record(s) from an earlier document version without merging them`
      ));
    }
    if (!matchingRecords.length) return false;
    // The host must be able to change its visible editability state before any
    // recovered Yjs transaction is applied. Returning false preserves the local
    // recovery bytes without mutating the live document.
    if (this.onBeforeLocalRecoveryApply({
      documentEpoch,
      recordCount: matchingRecords.length
    }) === false) return false;
    const recovered = [];
    let decodeFailure = null;
    for (const record of matchingRecords) {
      try {
        this.Y.applyUpdate(this.doc, record.update, RECOVERY_ORIGIN);
        recovered.push({
          sourceId: record.sourceId,
          documentEpoch: record.documentEpoch,
          generation: record.generation
        });
      } catch (error) {
        // Preserve undecodable bytes for manual recovery. A newer application
        // or a forensic export may still be able to recover part of the state.
        decodeFailure ??= error;
        this.onError(new Error(
          `A local collaboration recovery record could not be decoded and was preserved: ${error?.message || error}`
        ));
      }
    }
    if (decodeFailure) {
      const error = new Error("A local collaboration recovery record cannot be decoded safely");
      error.code = "COLLABORATION_RECOVERY_DECODE_FAILED";
      error.cause = decodeFailure;
      throw error;
    }
    if (!recovered.length) return false;
    this.recoveredLocalRecords = recovered;
    this.needsRecovery = true;
    return true;
  }

  persistRecoveryState(stateUpdate) {
    if (!this.recoveryStore || !this.accountId || !this.recoverySourceId || !this.documentEpoch) return null;
    const recoverySourceId = this.recoverySourceId;
    const documentEpoch = this.documentEpoch;
    const result = this.recoveryStore.save(
      this.accountId,
      this.page.id,
      recoverySourceId,
      documentEpoch,
      stateUpdate
    );
    const rememberGeneration = (generation) => {
      if (
        typeof generation === "string"
        && generation.length > 0
        && this.recoverySourceId === recoverySourceId
        && this.documentEpoch === documentEpoch
      ) {
        this.currentRecoveryGeneration = generation;
        // A best-effort recovery write can finish after its WebSocket update was
        // already acknowledged. Re-check cleanup once the exact durable
        // generation is known, but never while a prepared mutation is pending.
        queueMicrotask(() => this.maybeClearLocalRecoveryAfterAck());
      }
      return generation;
    };
    return result && typeof result.then === "function"
      ? result.then(rememberGeneration)
      : rememberGeneration(result);
  }

  reportRecoveryStorageFailure(error = null) {
    if (this.recoveryStorageWarningShown) return;
    this.recoveryStorageWarningShown = true;
    this.onError(
      error instanceof Error
        ? error
        : new CollaborationRecoveryWriteError()
    );
  }

  persistLocalRecovery() {
    let stateUpdate;
    try {
      stateUpdate = this.Y.encodeStateAsUpdate(this.doc);
    } catch (error) {
      this.onError(new Error(`The collaboration recovery state could not be encoded: ${error?.message || error}`));
      return false;
    }
    try {
      const generation = this.persistRecoveryState(stateUpdate);
      if (generation && typeof generation.then === "function") {
        void generation.then(
          (value) => { if (!value) this.reportRecoveryStorageFailure(); },
          (error) => this.reportRecoveryStorageFailure(
            new CollaborationRecoveryWriteError(undefined, { cause: error })
          )
        );
        return true;
      }
      if (!generation) this.reportRecoveryStorageFailure();
      return Boolean(generation);
    } catch (error) {
      this.reportRecoveryStorageFailure(new CollaborationRecoveryWriteError(undefined, { cause: error }));
      return false;
    }
  }

  resetLocalMutationDoc() {
    this.localMutationDoc?.destroy();
    this.localMutationDoc = null;
  }

  replaceLiveDocument(document) {
    const previous = this.doc;
    previous.off("update", this.handleDocumentUpdate);
    this.resetLocalMutationDoc();
    this.doc = document;
    this.title = document.getText("title");
    this.blocks = document.getMap("blocks");
    this.deletedAttachments = document.getMap("deletedAttachments");
    document.on("update", this.handleDocumentUpdate);
    previous.destroy();
  }

  resetForCanonicalBootstrapRetry() {
    clearTimeout(this.materializeTimer);
    this.materializeTimer = null;
    this.materializationPending = false;
    this.materializationRetryAttempt = 0;
    this.initialBootstrapPending = false;
    this.pendingCanonicalAttachments = [];
    this.replaceLiveDocument(new this.Y.Doc());
    this.lastUpdateId = 0;
    this.updatesSinceCompaction = 0;
    this.compactionPending = false;
    this.snapshotScheduledByUpdate = false;
  }

  canResetUnacknowledgedInitialBootstrap() {
    return Boolean(
      this.initialBootstrapPending
      && !this.needsRecovery
      && this.recoveredLocalRecords.length === 0
      && !this.hadLocalUserMutation
    );
  }

  prepareLocalMutationDoc() {
    try {
      if (!this.localMutationDoc) this.localMutationDoc = new this.Y.Doc();
      const stateVector = this.Y.encodeStateVector(this.localMutationDoc);
      const missingLiveState = this.Y.encodeStateAsUpdate(this.doc, stateVector);
      this.Y.applyUpdate(this.localMutationDoc, missingLiveState, BOOTSTRAP_ORIGIN);
      return {
        doc: this.localMutationDoc,
        title: this.localMutationDoc.getText("title"),
        blocks: this.localMutationDoc.getMap("blocks"),
        deletedAttachments: this.localMutationDoc.getMap("deletedAttachments")
      };
    } catch (error) {
      this.resetLocalMutationDoc();
      throw new Error(`The collaboration draft could not be prepared safely: ${error?.message || error}`);
    }
  }

  commitLocalMutation(mutator, { allowDisconnected = false, beforeCommit = null } = {}) {
    this.pendingPreparedLocalMutations += 1;
    const operation = this.localMutationQueue.then(async () => {
      this.assertWritable({ allowDisconnected });
      // A queued destructive intent may have been superseded while waiting for
      // earlier local mutations. Evaluate its caller-provided fence immediately
      // before touching the prepared Yjs document.
      if (beforeCommit?.() === false) return false;
      const prepared = this.prepareLocalMutationDoc();
      const updates = [];
      const captureUpdate = (update, origin) => {
        if (origin === PREPARED_LOCAL_ORIGIN) updates.push(update);
      };
      prepared.doc.on("update", captureUpdate);
      try {
        prepared.doc.transact(() => mutator(prepared), PREPARED_LOCAL_ORIGIN);
      } catch (error) {
        this.resetLocalMutationDoc();
        throw error;
      } finally {
        prepared.doc.off("update", captureUpdate);
      }
      if (!updates.length) return false;

      let recoveryUpdate;
      let liveUpdate;
      try {
        recoveryUpdate = this.Y.encodeStateAsUpdate(prepared.doc);
        liveUpdate = updates.length === 1 ? updates[0] : this.Y.mergeUpdates(updates);
      } catch (error) {
        this.resetLocalMutationDoc();
        throw new Error(`The collaboration draft could not be encoded safely: ${error?.message || error}`);
      }

      try {
        await commitPreparedCollaborationMutation({
          recoveryUpdate,
          liveUpdate,
          persistRecovery: (update) => this.persistRecoveryState(update),
          applyLiveUpdate: (update) => this.Y.applyUpdate(this.doc, update, PREPARED_LOCAL_ORIGIN)
        });
        this.hadLocalUserMutation = true;
        return true;
      } catch (error) {
        if (error instanceof CollaborationRecoveryWriteError) {
          this.resetLocalMutationDoc();
          this.reportRecoveryStorageFailure(error);
          throw error;
        }

        this.resetLocalMutationDoc();
        this.needsRecovery = true;
        this.ready = false;
        this.synced = false;
        this.recoveryLoadedEpoch = null;
        const failure = new Error(
          `A durable collaboration draft could not be applied to the live document: ${error?.message || error}`
        );
        failure.code = "COLLABORATION_LOCAL_APPLY_FAILED";
        failure.cause = error;
        this.onError(failure);
        try {
          this.socket?.close(1011, "Unable to apply durable collaboration draft");
        } catch {
          this.scheduleReconnect();
        }
        throw failure;
      }
    });

    const trackedOperation = operation.finally(() => {
      this.pendingPreparedLocalMutations = Math.max(0, this.pendingPreparedLocalMutations - 1);
      this.maybeClearLocalRecoveryAfterAck();
    });
    this.localMutationQueue = trackedOperation.catch(() => undefined);
    return trackedOperation;
  }

  clearLocalRecovery() {
    if (!this.recoveryStore || !this.accountId || typeof this.recoveryStore.removeDurably !== "function") {
      return Promise.resolve(false);
    }

    const currentRecord = (
      this.recoverySourceId
      && this.documentEpoch
      && typeof this.currentRecoveryGeneration === "string"
      && this.currentRecoveryGeneration.length > 0
    ) ? {
      sourceId: this.recoverySourceId,
      documentEpoch: this.documentEpoch,
      generation: this.currentRecoveryGeneration
    } : null;
    const recoveredRecords = this.recoveredLocalRecords.map((record) => ({ ...record }));

    const operation = this.recoveryCleanupQueue.then(async () => {
      if (currentRecord) {
        const removed = await this.recoveryStore.removeDurably(
          this.accountId,
          this.page.id,
          currentRecord.sourceId,
          currentRecord.documentEpoch,
          currentRecord.generation
        );
        if (removed && this.currentRecoveryGeneration === currentRecord.generation) {
          this.currentRecoveryGeneration = null;
        }
      }

      for (const record of recoveredRecords) {
        await this.recoveryStore.removeDurably(
          this.accountId,
          this.page.id,
          record.sourceId,
          record.documentEpoch,
          record.generation
        );
      }

      if (recoveredRecords.length) {
        const cleared = new Set(
          recoveredRecords.map((record) => [record.sourceId, record.documentEpoch, record.generation].join("\u0000"))
        );
        this.recoveredLocalRecords = this.recoveredLocalRecords.filter((record) => !cleared.has(
          [record.sourceId, record.documentEpoch, record.generation].join("\u0000")
        ));
      }
      return true;
    });
    this.recoveryCleanupQueue = operation.catch(() => undefined);
    return operation;
  }

  maybeClearLocalRecoveryAfterAck() {
    if (!shouldClearLocalRecoveryAfterAck(
      this.pendingLocalUpdates,
      this.pendingPreparedLocalMutations,
      this.needsRecovery
    )) return false;
    void this.clearLocalRecovery().catch((error) => {
      this.onError(new Error(
        `Acknowledged collaboration recovery could not be cleaned up safely and was preserved: ${error?.message || error}`
      ));
    });
    return true;
  }

  get isReady() {
    return this.ready && this.synced && this.socket?.readyState === WebSocket.OPEN;
  }

  get isDestroyed() {
    return this.destroyed;
  }

  get hasUnconfirmedLocalChanges() {
    return Boolean(
      this.pendingPreparedLocalMutations
      || this.pendingLocalUpdates
      || this.needsRecovery
      || this.startupUpdatePending
    );
  }

  get hasPendingChanges() {
    return Boolean(
      this.hasUnconfirmedLocalChanges
      || this.materializeTimer
      || this.materializationInFlight
      || this.materializationPending
    );
  }

  getSnapshot() {
    return {
      ...readDocumentSnapshot(
        this.Y,
        this.title,
        this.blocks,
        this.deletedAttachments,
        this.lastUpdateId
      ),
      documentEpoch: this.documentEpoch
    };
  }

  setPendingTitleBase(baseTitle) {
    this.pendingTitleBase = typeof baseTitle === "string" ? baseTitle : null;
  }

  setTitle(value) {
    const normalized = requirePageTitleWithinLimit(value);
    const options = arguments.length > 1 ? arguments[1] : null;
    const baseTitle = typeof options?.baseTitle === "string"
      ? options.baseTitle
      : this.pendingTitleBase;
    this.pendingTitleBase = null;
    let committed = normalized;
    return this.commitLocalMutation(({ title }) => {
      const next = baseTitle !== null
        ? requirePageTitleWithinLimit(rebaseTextEdit(baseTitle, title.toString(), normalized))
        : normalized;
      committed = next;
      replaceYText(title, next);
    }).then(() => committed);
  }

  // `baseMarkdown` is the text the editor showed when this edit was made. The
  // mutation runs later (after durable recovery storage), and a peer's change
  // may land in between; the edit is then re-applied on top of it instead of
  // overwriting it.
  // `baseMetadata` works the same way for structured blocks (tables, boards,
  // databases): pass what this editor last sent (null when the block had no
  // metadata), and only this editor's changes since then are merged in.
  upsertBlock(block, {
    allowDisconnected = false,
    beforeCommit = null,
    baseMarkdown = null,
    baseMetadata = undefined
  } = {}) {
    const normalized = normalizeBlock(block);
    if (!normalized.id) normalized.id = createCollaborationBlockId(this.blockIdPrefix);
    let committed = normalized;
    return this.commitLocalMutation(({ blocks, deletedAttachments }) => {
      if (
        normalized.type === "ATTACHMENT"
        && (deletedAttachments.has(normalized.id) || this.knownDeletedAttachmentIds.has(normalized.id))
      ) {
        return;
      }
      let map = blocks.get(normalized.id);
      if (!(map instanceof this.Y.Map)) {
        map = new this.Y.Map();
        blocks.set(normalized.id, map);
      }
      const liveText = map.get("markdown");
      let markdown = normalized.markdown;
      if (typeof baseMarkdown === "string" && liveText instanceof this.Y.Text) {
        markdown = requireBlockMarkdownWithinLimit(rebaseTextEdit(baseMarkdown, liveText.toString(), normalized.markdown));
      }
      let metadata = normalized.metadata;
      if (baseMetadata !== undefined && map.has("metadata")) {
        const liveMetadata = readYValue(this.Y, map.get("metadata"));
        const merged = mergeConcurrentValue(baseMetadata, liveMetadata, normalized.metadata);
        metadata = isPlainObject(merged) ? merged : null;
      }
      committed = markdown === normalized.markdown && metadata === normalized.metadata
        ? normalized
        : { ...normalized, markdown, metadata };
      reconcileYMap(this.Y, map, toCollaborativeBlockMapValue(normalized, { markdown, metadata }));
      if (normalized.type === "ATTACHMENT") deletedAttachments.delete(normalized.id);
    }, { allowDisconnected, beforeCommit }).then(() => committed);
  }

  upsertBlocks(blocks, { allowDisconnected = false, beforeCommit = null } = {}) {
    const orderOnly = Boolean(arguments.length > 1 && arguments[1]?.orderOnly);
    const normalized = blocks.map(normalizeBlock);
    return this.commitLocalMutation(({ blocks: stagedBlocks, deletedAttachments }) => {
      for (const block of normalized) {
        if (orderOnly) {
          // Order-only updates must never recreate concurrently deleted blocks
          // or overwrite concurrent content/metadata edits on sibling blocks.
          if (deletedAttachments.has(block.id) || this.knownDeletedAttachmentIds.has(block.id)) continue;
          const map = stagedBlocks.get(block.id);
          if (!(map instanceof this.Y.Map)) continue;
          const currentParent = map.get("parentBlockId");
          const nextParent = block.parentBlockId;
          if (nextParent === null) {
            if (currentParent !== null) map.set("parentBlockId", null);
          } else if (currentParent !== nextParent) {
            map.set("parentBlockId", createYValue(this.Y, nextParent, "parentBlockId"));
          }
          if (!Object.is(map.get("sortOrder"), block.sortOrder)) {
            map.set("sortOrder", block.sortOrder);
          }
          continue;
        }
        if (
          block.type === "ATTACHMENT"
          && (deletedAttachments.has(block.id) || this.knownDeletedAttachmentIds.has(block.id))
        ) {
          continue;
        }
        let map = stagedBlocks.get(block.id);
        if (!(map instanceof this.Y.Map)) {
          map = new this.Y.Map();
          stagedBlocks.set(block.id, map);
        }
        reconcileYMap(this.Y, map, toCollaborativeBlockMapValue(block));
        if (block.type === "ATTACHMENT") deletedAttachments.delete(block.id);
      }
    }, { allowDisconnected, beforeCommit }).then(() => normalized);
  }

  async deleteBlock(blockId, {
    cascade = true,
    promoteChildren = false,
    expectedSourceBlock = null,
    expectedDeleteSubtree = null,
    expectedPromoteStructure = null,
    allowDisconnected = false,
    beforeCommit = null
  } = {}) {
    if (cascade && promoteChildren) {
      throw new Error("A collaborative block deletion cannot cascade and promote children together");
    }
    if (expectedSourceBlock && String(expectedSourceBlock?.id ?? "") !== String(blockId ?? "")) {
      throw new Error("The collaborative delete source snapshot does not match the target block");
    }
    if (expectedDeleteSubtree !== null && !Array.isArray(expectedDeleteSubtree)) {
      throw new Error("The collaborative delete subtree snapshot must be an array");
    }
    if (
      Array.isArray(expectedDeleteSubtree)
      && !expectedDeleteSubtree.some((block) => String(block?.id ?? "") === String(blockId ?? ""))
    ) {
      throw new Error("The collaborative delete subtree snapshot does not contain the target block");
    }

    let deletedIds = [];
    await this.commitLocalMutation(({ blocks, deletedAttachments }) => {
      // Build the hierarchy from the prepared mutation document, not from the live
      // document before the queued mutation starts. This keeps the delete plan aligned
      // with any collaboration updates incorporated while waiting for prior local work.
      const snapshot = [];
      for (const [id, value] of blocks.entries()) {
        if (!(value instanceof this.Y.Map)) continue;
        snapshot.push(normalizeBlock({ id, ...readYValue(this.Y, value) }));
      }
      const target = snapshot.find((block) => block.id === blockId);
      if (!target) return;
      if (expectedSourceBlock && !matchesCollaborativeBlockSnapshot(target, expectedSourceBlock)) {
        return;
      }
      if (
        expectedDeleteSubtree !== null
        && !matchesCollaborativeDeleteSubtreeSnapshot(snapshot, blockId, expectedDeleteSubtree)
      ) {
        return;
      }
      if (
        promoteChildren
        && expectedPromoteStructure
        && !matchesCollaborativePromoteStructure(snapshot, blockId, expectedPromoteStructure)
      ) {
        return;
      }

      const children = snapshot
        .filter((block) => block.parentBlockId === blockId)
        .sort((left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id));
      if (!cascade && !promoteChildren && children.length) {
        throw new Error("A collaborative block with children cannot be deleted without cascading or promoting its children");
      }

      const ids = new Set([blockId]);
      let changed = cascade;
      while (changed) {
        changed = false;
        for (const block of snapshot) {
          if (ids.has(block.id)) continue;
          if (block.parentBlockId && ids.has(block.parentBlockId)) {
            ids.add(block.id);
            changed = true;
          }
        }
      }

      let promotedOrder = [];
      if (promoteChildren) {
        const siblings = snapshot
          .filter((block) => block.parentBlockId === target.parentBlockId)
          .sort((left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id));
        const targetIndex = siblings.findIndex((block) => block.id === blockId);
        if (targetIndex < 0) throw new Error("The collaborative block hierarchy is inconsistent");
        promotedOrder = siblings.filter((block) => block.id !== blockId);
        promotedOrder.splice(targetIndex, 0, ...children);
      }

      const snapshotById = new Map(snapshot.map((block) => [block.id, block]));
      for (const [sortOrder, block] of promotedOrder.entries()) {
        const value = blocks.get(block.id);
        const current = snapshotById.get(block.id);
        if (!(value instanceof this.Y.Map) || !current) continue;
        reconcileYMap(this.Y, value, toCollaborativeBlockMapValue(current, {
          parentBlockId: target.parentBlockId,
          sortOrder
        }));
      }
      for (const id of ids) {
        const value = blocks.get(id);
        if (value instanceof this.Y.Map && readYValue(this.Y, value.get("type")) === "ATTACHMENT") {
          deletedAttachments.set(id, true);
        }
        blocks.delete(id);
      }
      deletedIds = [...ids];
    }, { allowDisconnected, beforeCommit });
    return deletedIds;
  }

  async replaceBlockWithAttachmentPreservingChildren(blockId, replacementBlock, {
    expectedSourceBlock = null,
    expectedPromoteStructure = null,
    allowDisconnected = false,
    beforeCommit = null
  } = {}) {
    const replacement = normalizeBlock(replacementBlock);
    if (replacement.type !== "ATTACHMENT") {
      throw new Error("Collaborative attachment replacement requires a canonical attachment block");
    }
    if (!expectedSourceBlock || String(expectedSourceBlock?.id ?? "") !== String(blockId ?? "")) {
      throw new Error("Collaborative attachment replacement requires the source block snapshot captured before upload");
    }

    let deletedIds = [];
    let replaced = false;
    await this.commitLocalMutation(({ blocks, deletedAttachments }) => {
      // Never resurrect an attachment that a collaborator already deleted; doing
      // so would remove the source block and permanently block SQL materialization.
      if (deletedAttachments.has(replacement.id) || this.knownDeletedAttachmentIds.has(replacement.id)) {
        return;
      }
      // Plan the entire replacement against the prepared mutation document. The
      // source delete, child promotion, attachment placement, and dense sibling
      // ordering therefore become one recoverable Yjs mutation instead of three
      // independently acknowledged operations.
      const snapshot = [];
      for (const [id, value] of blocks.entries()) {
        if (!(value instanceof this.Y.Map)) continue;
        snapshot.push(normalizeBlock({ id, ...readYValue(this.Y, value) }));
      }
      const plan = planCollaborativeBlockReplacement(snapshot, blockId, replacement, {
        expectedSourceBlock,
        expectedReplacementBlock: replacement,
        expectedPromoteStructure
      });
      // The source may have gained text, metadata, a new type, or a new position
      // while the upload was in flight. In that case preserve it and let the UI
      // fall back to an ordinary attachment insertion instead of deleting data.
      if (!plan) return;

      const snapshotById = new Map(snapshot.map((block) => [block.id, block]));
      for (const update of plan.updates) {
        let value = blocks.get(update.id);
        if (!(value instanceof this.Y.Map)) {
          if (update.id !== replacement.id) {
            throw new Error("The collaborative block hierarchy changed while replacing an attachment");
          }
          value = new this.Y.Map();
          blocks.set(update.id, value);
        }
        const current = update.id === replacement.id ? replacement : snapshotById.get(update.id);
        if (!current) {
          throw new Error("The collaborative block hierarchy changed while replacing an attachment");
        }
        reconcileYMap(this.Y, value, toCollaborativeBlockMapValue(current, {
          parentBlockId: update.parentBlockId,
          sortOrder: update.sortOrder
        }));
      }
      deletedAttachments.delete(replacement.id);

      const targetValue = blocks.get(blockId);
      if (targetValue instanceof this.Y.Map && readYValue(this.Y, targetValue.get("type")) === "ATTACHMENT") {
        deletedAttachments.set(blockId, true);
      }
      blocks.delete(blockId);
      deletedIds = [blockId];
      replaced = true;
    }, { allowDisconnected, beforeCommit });
    return { deletedIds, replaced };
  }

  async placeAttachmentAfterSourceIfUnchanged(sourceBlockId, attachmentBlock, {
    allowDisconnected = false
  } = {}) {
    const attachment = normalizeBlock(attachmentBlock);
    if (attachment.type !== "ATTACHMENT") {
      throw new Error("Collaborative attachment placement requires a canonical attachment block");
    }

    let placed = false;
    let preservedConcurrentPosition = false;
    await this.commitLocalMutation(({ blocks, deletedAttachments }) => {
      // Never resurrect an attachment that was already deleted by another peer.
      if (deletedAttachments.has(attachment.id) || this.knownDeletedAttachmentIds.has(attachment.id)) {
        preservedConcurrentPosition = true;
        return;
      }
      const snapshot = [];
      for (const [id, value] of blocks.entries()) {
        if (!(value instanceof this.Y.Map)) continue;
        snapshot.push(normalizeBlock({ id, ...readYValue(this.Y, value) }));
      }

      const currentAttachment = snapshot.find((block) => block.id === attachment.id);
      if (
        currentAttachment
        && !matchesCollaborativeBlockSnapshot(currentAttachment, attachment)
      ) {
        // Another collaborator already moved or changed the canonical attachment.
        // Preserve that newer state instead of replaying the uploader's stale slot.
        preservedConcurrentPosition = true;
        return;
      }

      const source = snapshot.find((block) => block.id === String(sourceBlockId ?? ""));
      if (!source) {
        // If the source disappeared concurrently, do not invent a new hierarchy
        // decision. The server-canonical attachment can remain where it was created.
        if (!currentAttachment) {
          let map = blocks.get(attachment.id);
          if (!(map instanceof this.Y.Map)) {
            map = new this.Y.Map();
            blocks.set(attachment.id, map);
          }
          reconcileYMap(this.Y, map, toCollaborativeBlockMapValue(attachment));
          deletedAttachments.delete(attachment.id);
          placed = true;
        }
        return;
      }

      const siblings = snapshot
        .filter((block) => block.id !== attachment.id && block.parentBlockId === source.parentBlockId)
        .sort((left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id));
      const sourceIndex = siblings.findIndex((block) => block.id === source.id);
      if (sourceIndex < 0) throw new Error("The collaborative block hierarchy is inconsistent");

      const resultingSiblings = [...siblings];
      resultingSiblings.splice(sourceIndex + 1, 0, {
        ...attachment,
        parentBlockId: source.parentBlockId
      });
      const snapshotById = new Map(snapshot.map((block) => [block.id, block]));

      for (const [sortOrder, block] of resultingSiblings.entries()) {
        let map = blocks.get(block.id);
        if (block.id === attachment.id) {
          if (!(map instanceof this.Y.Map)) {
            map = new this.Y.Map();
            blocks.set(attachment.id, map);
          }
          reconcileYMap(this.Y, map, toCollaborativeBlockMapValue(attachment, {
            parentBlockId: source.parentBlockId,
            sortOrder
          }));
          deletedAttachments.delete(attachment.id);
          continue;
        }

        const current = snapshotById.get(block.id);
        if (!(map instanceof this.Y.Map) || !current) continue;
        reconcileYMap(this.Y, map, toCollaborativeBlockMapValue(current, {
          parentBlockId: source.parentBlockId,
          sortOrder
        }));
      }
      placed = true;
    }, { allowDisconnected });

    return { placed, preservedConcurrentPosition };
  }

  adoptAttachment(block) {
    if (this.destroyed || String(block?.type) !== "ATTACHMENT") return null;
    const normalized = normalizeBlock(block);
    this.reconcileServerAttachments([normalized]);
    return normalized;
  }

  /**
   * @param {unknown[]} blocks
   * @param {{ origin?: unknown, existingOnly?: boolean }} [options]
   */
  reconcileServerAttachments(blocks, { origin = LOCAL_ORIGIN, existingOnly = false } = {}) {
    if (this.destroyed) return 0;
    const candidates = flattenBlocks(blocks ?? [])
      .map(normalizeBlock)
      .filter((block) => block.type === "ATTACHMENT");
    const availableIds = new Set([
      ...[...this.blocks.keys()].filter((id) => !this.deletedAttachments.has(id) && !this.knownDeletedAttachmentIds.has(id)),
      ...candidates
        .filter((block) => !this.deletedAttachments.has(block.id) && !this.knownDeletedAttachmentIds.has(block.id))
        .filter((block) => !existingOnly || this.blocks.has(block.id))
        .map((block) => block.id)
    ]);
    let reconciled = 0;
    this.doc.transact(() => {
      for (const candidate of candidates) {
        if (this.deletedAttachments.has(candidate.id) || this.knownDeletedAttachmentIds.has(candidate.id)) continue;
        let map = this.blocks.get(candidate.id);
        if (existingOnly && !(map instanceof this.Y.Map)) continue;
        const current = map instanceof this.Y.Map
          ? normalizeBlock({ id: candidate.id, ...readYValue(this.Y, map) })
          : null;
        const normalized = reconcileCanonicalAttachment(candidate, current, availableIds);
        if (!(map instanceof this.Y.Map)) {
          map = new this.Y.Map();
          this.blocks.set(normalized.id, map);
        }
        reconcileYMap(this.Y, map, {
          type: normalized.type,
          markdown: normalized.markdown,
          checked: normalized.checked,
          parentBlockId: normalized.parentBlockId,
          sortOrder: normalized.sortOrder,
          metadata: normalized.metadata
        });
        reconciled += 1;
      }
    }, origin);
    return reconciled;
  }

  clearMaterializedAttachmentTombstones(ids) {
    if (this.destroyed || !ids?.length) return 0;
    let cleared = 0;
    this.doc.transact(() => {
      for (const id of ids) {
        this.knownDeletedAttachmentIds.add(id);
        // A concurrent map assignment can coexist with the tombstone at the
        // CRDT level. Once SQL confirms deletion, remove both representations
        // in one Yjs transaction so a later materialization cannot resurrect it.
        if (this.blocks.has(id)) this.blocks.delete(id);
        if (!this.deletedAttachments.has(id)) continue;
        this.deletedAttachments.delete(id);
        cleared += 1;
      }
    }, LOCAL_ORIGIN);
    return cleared;
  }

  setAwareness(state) {
    this.lastAwareness = {
      blockId: typeof state?.blockId === "string" ? state.blockId.slice(0, 64) : null,
      field: typeof state?.field === "string" ? state.field.slice(0, 32) : null,
      control: typeof state?.control === "string" ? state.control.slice(0, 32) : null,
      selection: Number.isSafeInteger(state?.selection?.anchor) && Number.isSafeInteger(state?.selection?.head)
        ? { anchor: Math.max(0, state.selection.anchor), head: Math.max(0, state.selection.head) }
        : null
    };
    clearTimeout(this.awarenessTimer);
    this.awarenessTimer = setTimeout(() => this.sendAwareness(), AWARENESS_DELAY_MS);
  }

  async flushMaterialization({ compact = true } = {}) {
    if (!this.canEdit) return null;
    if (this.destroyed) return null;
    if (!this.isReady || this.needsRecovery) {
      throw new Error("The real-time document is not synchronized yet");
    }
    await this.waitForPendingUpdates();
    if (!this.isReady || this.needsRecovery) throw new Error("The real-time document lost synchronization");
    clearTimeout(this.materializeTimer);
    this.materializeTimer = null;
    this.materializationPending = true;

    this.materializeQueue = this.materializeQueue
      .catch(() => null)
      .then(async () => {
        this.materializationInFlight = true;
        try {
          const submitSnapshot = async () => {
            for (let attempt = 0; attempt < 3; attempt += 1) {
              await this.waitForPendingUpdates();
              const snapshot = this.getSnapshot();
              try {
                const result = await this.api(`/api/pages/${encodeURIComponent(this.page.id)}/collaboration/snapshot`, {
                  method: "PUT",
                  body: {
                    documentEpoch: snapshot.documentEpoch,
                    updateId: snapshot.updateId
                  }
                });
                return { result, snapshot };
              } catch (error) {
                if (error?.code !== "COLLABORATION_SNAPSHOT_STALE" || attempt === 2) throw error;
                await wait(80 * (attempt + 1));
              }
            }
            return null;
          };

          let result = null;
          for (let round = 0; round < 5; round += 1) {
            await this.waitForPendingUpdates();
            if (!this.isReady || this.needsRecovery) {
              throw new Error("The real-time document lost synchronization");
            }
            clearTimeout(this.materializeTimer);
            this.materializeTimer = null;

            const submitted = await submitSnapshot();
            result = submitted?.result ?? null;
            const resultMaterializedUpdateId = Number(result?.materializedUpdateId ?? 0);
            // Only adopt server attachments from a snapshot that is at least as
            // fresh as our Yjs cursor; a stale materialization response could
            // otherwise resurrect an attachment deleted after that update id.
            if (Number.isSafeInteger(resultMaterializedUpdateId) && resultMaterializedUpdateId >= this.lastUpdateId) {
              this.reconcileServerAttachments(result?.blocks ?? []);
            }
            this.clearMaterializedAttachmentTombstones(submitted?.snapshot.deletedAttachmentIds ?? []);
            this.onMaterialized(result);

            await this.waitForPendingUpdates();
            if (!this.isReady || this.needsRecovery) {
              throw new Error("The real-time document lost synchronization");
            }
            const materializedUpdateId = Number(result?.materializedUpdateId ?? 0);
            if (
              Number.isSafeInteger(materializedUpdateId)
              && materializedUpdateId === this.lastUpdateId
              && this.pendingLocalUpdates === 0
              && this.pendingPreparedLocalMutations === 0
              && this.getSnapshot().deletedAttachmentIds.length === 0
            ) {
              this.materializationPending = false;
              this.materializationRetryAttempt = 0;
              if (compact && this.updatesSinceCompaction >= COMPACTION_UPDATE_THRESHOLD) this.requestCompaction();
              return result;
            }
          }
          throw new Error("The document kept changing while it was being materialized");
        } finally {
          this.materializationInFlight = false;
        }
      })
      .catch((error) => {
        this.materializationPending = true;
        this.onError(error);
        throw error;
      });
    return this.materializeQueue;
  }

  async destroy({ flush = true } = {}) {
    if (this.destroyed) return;
    if (flush && this.hasUnconfirmedLocalChanges && !this.isReady) {
      throw new Error("Wait for real-time synchronization before closing the document");
    }
    if (flush && this.isReady) await this.flushMaterialization();
    this.destroyed = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.materializeTimer);
    this.materializeTimer = null;
    this.materializationInFlight = false;
    this.materializationPending = false;
    clearTimeout(this.awarenessTimer);
    this.socket?.close(1000, "Page closed");
    this.socket = null;
    this.resetLocalMutationDoc();
    this.doc.off("update", this.handleDocumentUpdate);
    this.doc.destroy();
    this.resolvePendingWaiters();
  }

  assertWritable({ allowDisconnected = false } = {}) {
    if (this.destroyed) throw new Error("The real-time collaboration session is closed");
    if (!this.canEdit) throw new Error("This collection is shared with read-only permission");
    if (!allowDisconnected && !this.isReady) throw new Error("Wait for real-time synchronization before editing");
  }

  initializeFromPage() {
    if (this.recoveredLocalRecords.length || this.title.length || this.blocks.size) return false;
    const page = this.bootstrapPage ?? this.page;
    this.doc.transact(() => {
      replaceYText(this.title, requirePageTitleWithinLimit(page.title));
      for (const block of flattenBlocks(page.blocks ?? [])) {
        const normalized = normalizeBlock(block);
        const map = new this.Y.Map();
        reconcileYMap(this.Y, map, toCollaborativeBlockMapValue(normalized));
        this.blocks.set(normalized.id, map);
      }
    }, BOOTSTRAP_ORIGIN);
    return true;
  }

  drainPendingCanonicalAttachments(origin = LOCAL_ORIGIN) {
    if (!this.pendingCanonicalAttachments.length) return 0;
    const pending = this.pendingCanonicalAttachments.splice(0);
    return this.reconcileServerAttachments(pending, { origin });
  }

  /** @param {unknown} origin */
  mergeCanonicalAttachments(origin = LOCAL_ORIGIN) {
    const page = this.bootstrapPage ?? this.page;
    const existingOnly = this.lastUpdateId > this.bootstrapMaterializedUpdateId;
    return this.reconcileServerAttachments(page.blocks ?? [], { origin, existingOnly }) > 0;
  }

  async connect() {
    if (this.destroyed || this.connecting) return;
    this.connecting = true;
    this.ready = false;
    this.synced = false;
    this.onStatus("connecting");
    try {
      const session = await this.api(`/api/pages/${encodeURIComponent(this.page.id)}/collaboration/session`, {
        method: "POST",
        body: { documentEpochProtocol: 2 }
      });
      if (this.destroyed) return;
      const documentEpoch = typeof session?.documentEpoch === "string"
        ? session.documentEpoch
        : "";
      if (!documentEpoch || documentEpoch.length > 64) {
        throw new Error("The collaboration server returned an invalid document version");
      }
      this.canEdit = session?.access?.canEdit !== false;
      if (this.documentEpoch && this.documentEpoch !== documentEpoch) {
        if (this.hasUnconfirmedLocalChanges) this.persistLocalRecovery();
        this.onAccessChanged({ code: 4011, reason: "The collaboration document was replaced" });
        return;
      }
      this.documentEpoch = documentEpoch;
      this.blockIdPrefix = session.blockIdPrefix;
      if (this.canEdit && this.recoveryLoadedEpoch !== documentEpoch) {
        this.restoreLocalRecovery(documentEpoch);
        this.recoveryLoadedEpoch = documentEpoch;
      }
      if (session?.document && typeof session.document === "object") {
        const docMaterializedUpdateId = Number(session.document.materializedUpdateId ?? 0);
        this.bootstrapMaterializedUpdateId = Number.isSafeInteger(docMaterializedUpdateId) && docMaterializedUpdateId >= 0
          ? docMaterializedUpdateId
          : 0;
        this.bootstrapPage = {
          ...this.page,
          title: requirePageTitleWithinLimit(session.document.title ?? this.page.title),
          blocks: Array.isArray(session.document.blocks) ? session.document.blocks : this.page.blocks
        };
      }
      const socket = new WebSocket(websocketUrl(session.path), [session.protocol, session.ticketProtocol]);
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      socket.addEventListener("open", () => {
        if (this.socket !== socket) return;
        this.reconnectAttempt = 0;
        this.onStatus("syncing");
      });
      socket.addEventListener("message", (event) => this.handleSocketMessage(socket, event));
      socket.addEventListener("error", () => {
        if (this.socket === socket) this.onStatus("error");
      });
      socket.addEventListener("close", (event) => this.handleSocketClose(socket, event));
    } catch (error) {
      this.onError(error);
      this.onStatus("error");
      const recoveryIntegrityFailure =
        error?.code === "COLLABORATION_RECOVERY_INSPECTION_FAILED"
        || error?.code === "COLLABORATION_RECOVERY_DECODE_FAILED";
      // A page too large for one shared document stays too large on retry.
      const pageTooLargeToShare = error?.code === "SHARED_PAGE_BLOCK_LIMIT_EXCEEDED";
      if (!recoveryIntegrityFailure && !pageTooLargeToShare) this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  handleSocketMessage(socket, event) {
    if (socket !== this.socket || this.destroyed) return;
    if (typeof event.data === "string") {
      this.handleControlMessage(event.data);
      return;
    }
    const data = new Uint8Array(event.data);
    if (data.byteLength < 10 || data[0] !== 1) return;
    const updateId = Number(new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1, false));
    if (!Number.isSafeInteger(updateId)) return;
    this.lastUpdateId = Math.max(this.lastUpdateId, updateId);
    try {
      this.Y.applyUpdate(this.doc, data.subarray(9), REMOTE_ORIGIN);
    } catch (error) {
      this.needsRecovery = true;
      this.onError(new Error(`The collaboration server sent an invalid Yjs update: ${error?.message || error}`));
      socket.close(1003, "Invalid Yjs update");
      return;
    }
    this.updatesSinceCompaction += 1;
    this.scheduleMaterialization();
  }

  handleControlMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.type === "sync-complete") {
      this.connectionId = message.connectionId ?? null;
      this.lastUpdateId = Math.max(this.lastUpdateId, Number(message.lastUpdateId) || 0);
      this.synced = true;
      const mustSendFullState = this.canEdit && Boolean(message.bootstrap || this.needsRecovery);
      let bootstrappedCleanly = false;
      if (message.bootstrap) {
        bootstrappedCleanly = this.initializeFromPage();
      } else {
        this.mergeCanonicalAttachments(
          mustSendFullState || !this.canEdit ? BOOTSTRAP_ORIGIN : LOCAL_ORIGIN
        );
        this.drainPendingCanonicalAttachments(
          mustSendFullState || !this.canEdit ? BOOTSTRAP_ORIGIN : LOCAL_ORIGIN
        );
      }
      if (mustSendFullState) {
        this.initialBootstrapPending = Boolean(
          message.bootstrap
          && bootstrappedCleanly
          && !this.needsRecovery
          && this.recoveredLocalRecords.length === 0
          && !this.hadLocalUserMutation
        );
        let fullStateUpdate;
        try {
          fullStateUpdate = this.Y.encodeStateAsUpdate(this.doc);
        } catch (error) {
          if (this.canResetUnacknowledgedInitialBootstrap()) {
            this.resetForCanonicalBootstrapRetry();
            this.needsRecovery = false;
          } else {
            this.needsRecovery = true;
          }
          this.startupUpdatePending = false;
          this.initialBootstrapPending = false;
          this.onError(new Error(`The collaboration recovery state could not be encoded for synchronization: ${error?.message || error}`));
          try {
            this.socket?.close(1011, "Unable to encode collaboration recovery state");
          } catch {
            // A later connection attempt can retry without clearing the durable copy.
          }
          return;
        }
        this.startupUpdatePending = true;
        if (this.sendDocumentUpdate(fullStateUpdate)) this.needsRecovery = false;
        else {
          this.startupUpdatePending = false;
          if (this.canResetUnacknowledgedInitialBootstrap()) {
            this.resetForCanonicalBootstrapRetry();
            this.needsRecovery = false;
          }
        }
      } else if (this.pendingLocalUpdates > 0) {
        this.startupUpdatePending = true;
      } else {
        this.markReady();
      }
      return;
    }
    if (message.type === "bootstrap-wait") {
      this.synced = false;
      this.onStatus("syncing");
      return;
    }
    if (message.type === "update-ack") {
      this.consecutiveUpdateRejections = 0;
      this.lastUpdateId = Math.max(this.lastUpdateId, Number(message.updateId) || 0);
      this.pendingLocalUpdates = Math.max(0, this.pendingLocalUpdates - 1);
      if (message.snapshot) {
        this.compactionPending = false;
        this.updatesSinceCompaction = 0;
        this.scheduleMaterialization();
      }
      if (this.pendingLocalUpdates === 0) {
        // A different update may have failed to queue while this acknowledgement
        // was in flight. Keep the durable full-document recovery copy until every
        // local change is known to have reached the server.
        this.maybeClearLocalRecoveryAfterAck();
        this.resolvePendingWaiters();
        if (this.startupUpdatePending && !this.needsRecovery) {
          this.startupUpdatePending = false;
          this.initialBootstrapPending = false;
          this.markReady();
        }
      }
      return;
    }
    if (message.type === "repair-notice") {
      const relocatedBlocks = Number(message.relocatedBlocks);
      if (Number.isSafeInteger(relocatedBlocks) && relocatedBlocks > 0) {
        try {
          this.onRepairNotice({ relocatedBlocks });
        } catch (error) {
          this.onError(error);
        }
      }
      return;
    }
    if (message.type === "compaction-complete") {
      this.lastUpdateId = Math.max(this.lastUpdateId, Number(message.updateId) || 0);
      this.updatesSinceCompaction = 0;
      this.scheduleMaterialization();
      return;
    }
    if (message.type === "snapshot-rejected") {
      this.compactionPending = false;
      this.lastUpdateId = Math.max(this.lastUpdateId, Number(message.lastUpdateId) || 0);
      this.pendingLocalUpdates = Math.max(0, this.pendingLocalUpdates - 1);
      if (this.pendingLocalUpdates === 0) this.resolvePendingWaiters();
      return;
    }
    if (message.type === "canonical-attachment") {
      try {
        if (!this.synced) {
          if (message.block && String(message.block.type) === "ATTACHMENT") {
            this.pendingCanonicalAttachments.push(message.block);
          }
        } else {
          this.adoptAttachment(message.block);
        }
      } catch (error) {
        this.onError(error);
      }
      return;
    }
    if (message.type === "presence") {
      this.presence.clear();
      for (const client of message.clients ?? []) this.presence.set(client.connectionId, client);
      this.emitPresence();
      return;
    }
    if (message.type === "awareness-update") {
      if (message.state === null) {
        this.presence.delete(message.connectionId);
      } else {
        const previous = this.presence.get(message.connectionId) ?? {};
        this.presence.set(message.connectionId, { ...previous, ...message });
      }
      this.emitPresence();
      return;
    }
    if (message.type === "error") {
      if (message.code === "COLLABORATION_NOT_SYNCED") {
        // The server dropped an in-flight binary update (e.g. right after
        // demoting this client from bootstrap leader) without closing or
        // sending update-ack. Reclaim the leaked pending counter. If this
        // client only held an unacknowledged initial bootstrap copy with no
        // user edits, discard that local copy instead of flagging recovery, so
        // another leader's edits are never overwritten by a stale Y.Map/title.
        this.pendingLocalUpdates = Math.max(0, this.pendingLocalUpdates - 1);
        this.startupUpdatePending = false;
        if (this.canResetUnacknowledgedInitialBootstrap()) {
          this.resetForCanonicalBootstrapRetry();
          this.needsRecovery = false;
        } else if (this.canEdit) {
          this.needsRecovery = true;
        }
        if (this.pendingLocalUpdates === 0) this.resolvePendingWaiters();
        this.onStatus("syncing");
        return;
      }
      this.onError(new Error(message.message || "Collaboration error"));
    }
  }

  handleSocketClose(socket, event) {
    if (socket !== this.socket) return;
    this.socket = null;
    this.ready = false;
    this.synced = false;
    this.presence.clear();
    this.emitPresence();

    const retryCanonicalBootstrap = (
      event.code === 4012
      && this.startupUpdatePending
      && !this.needsRecovery
      && this.recoveredLocalRecords.length === 0
    ) || (
      this.startupUpdatePending
      && this.canResetUnacknowledgedInitialBootstrap()
    );
    if (retryCanonicalBootstrap) {
      // Discard an unacknowledged initial bootstrap copy (never containing user
      // edits) so a subsequent reconnect cannot merge stale Y.Maps/titles over
      // another collaborator's newer bootstrap or edits.
      this.pendingLocalUpdates = 0;
      this.startupUpdatePending = false;
      this.needsRecovery = false;
      this.resetForCanonicalBootstrapRetry();
      this.resolvePendingWaiters();
    } else if (this.pendingLocalUpdates > 0 || this.startupUpdatePending) {
      this.needsRecovery = true;
      this.pendingLocalUpdates = 0;
      this.startupUpdatePending = false;
      this.initialBootstrapPending = false;
      this.resolvePendingWaiters();
    }
    if (this.destroyed) return;
    if (event.code === 4003 || event.code === 4010 || event.code === 4011) {
      this.onStatus("offline");
      this.onAccessChanged({ code: event.code, reason: event.reason });
      return;
    }
    if (event.code === 4012 && !retryCanonicalBootstrap) {
      const error = new Error(
        "The initial collaboration state did not match the saved page. Local recovery data was preserved instead of being overwritten."
      );
      error.code = "COLLABORATION_BOOTSTRAP_MISMATCH";
      this.onError(error);
      this.onStatus("offline");
      return;
    }
    if (event.code === 1008 && this.needsRecovery) {
      this.consecutiveUpdateRejections += 1;
      if (this.consecutiveUpdateRejections >= MAX_CONSECUTIVE_UPDATE_REJECTIONS) {
        // The server keeps refusing these local changes, and they are resent on
        // every reconnect. Stop instead of retrying forever; the changes stay
        // in this browser's recovery storage and retrySynchronization() tries
        // again (for example after the server was updated).
        const error = new Error(
          "The server refused this browser's changes to the shared page. They are kept in this browser."
        );
        error.code = "COLLABORATION_UPDATE_REJECTED";
        this.onError(error);
        this.onStatus("offline");
        return;
      }
    }
    this.onStatus("reconnecting");
    this.scheduleReconnect();
  }

  /** Reconnects after the session stopped on repeated update rejection. */
  retrySynchronization() {
    if (this.destroyed || this.socket || this.reconnectTimer) return false;
    this.consecutiveUpdateRejections = 0;
    this.reconnectAttempt = 0;
    this.onStatus("reconnecting");
    this.scheduleReconnect();
    return true;
  }

  scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return;
    const delay = Math.min(10_000, 500 * (2 ** Math.min(this.reconnectAttempt, 5)));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  markReady() {
    if (!this.synced || this.destroyed) return;
    this.ready = true;
    const existingOnly = this.lastUpdateId > this.bootstrapMaterializedUpdateId;
    this.reconcileServerAttachments(
      this.bootstrapPage?.blocks ?? this.page.blocks ?? [],
      { origin: this.canEdit ? LOCAL_ORIGIN : BOOTSTRAP_ORIGIN, existingOnly }
    );
    this.drainPendingCanonicalAttachments(this.canEdit ? LOCAL_ORIGIN : BOOTSTRAP_ORIGIN);
    this.onStatus("synced");
    this.emitSnapshot("ready");
    this.sendAwareness();
    this.scheduleMaterialization();
  }

  sendDocumentUpdate(update) {
    if (!this.canEdit) return false;
    const socket = this.socket;
    if (!this.synced || socket?.readyState !== WebSocket.OPEN) {
      this.needsRecovery = true;
      return false;
    }
    this.pendingLocalUpdates += 1;
    try {
      socket.send(createBinaryMessage(1, update));
      return true;
    } catch (error) {
      this.pendingLocalUpdates = Math.max(0, this.pendingLocalUpdates - 1);
      this.needsRecovery = true;
      if (this.pendingLocalUpdates === 0) this.resolvePendingWaiters();
      this.onError(new Error(`The collaboration update could not be queued: ${error?.message || error}`));
      try {
        socket.close(1011, "Unable to queue collaboration update");
      } catch {
        // The reconnect path will resend the durable recovery snapshot.
      }
      return false;
    }
  }

  requestCompaction() {
    if (!this.canEdit) return;
    if (this.compactionPending || !this.isReady || this.pendingLocalUpdates) return;
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    let message;
    try {
      message = createBinaryMessage(2, this.Y.encodeStateAsUpdate(this.doc), this.lastUpdateId);
    } catch (error) {
      this.onError(new Error(`The collaboration snapshot could not be encoded: ${error?.message || error}`));
      return;
    }

    this.compactionPending = true;
    this.pendingLocalUpdates += 1;
    try {
      socket.send(message);
    } catch (error) {
      this.compactionPending = false;
      this.pendingLocalUpdates = Math.max(0, this.pendingLocalUpdates - 1);
      if (this.pendingLocalUpdates === 0) this.resolvePendingWaiters();
      this.onError(new Error(`The collaboration snapshot could not be queued: ${error?.message || error}`));
      try {
        socket.close(1011, "Unable to queue collaboration snapshot");
      } catch {
        // The next materialization can retry compaction on a healthy connection.
      }
    }
  }

  async waitForPendingUpdates() {
    while (this.pendingPreparedLocalMutations > 0 || this.pendingLocalUpdates > 0) {
      if (this.pendingPreparedLocalMutations > 0) {
        await this.localMutationQueue.catch(() => undefined);
      }
      if (this.pendingLocalUpdates > 0) {
        await new Promise((resolve, reject) => this.pendingWaiters.push({ resolve, reject }));
      }
    }
  }

  resolvePendingWaiters() {
    const waiters = this.pendingWaiters.splice(0);
    for (const waiter of waiters) waiter.resolve();
  }

  sendAwareness() {
    clearTimeout(this.awarenessTimer);
    this.awarenessTimer = null;
    if (!this.isReady) return;
    this.socket.send(JSON.stringify({ type: "awareness", state: this.lastAwareness }));
  }

  emitSnapshot(source = "remote") {
    try {
      this.onSnapshot(this.getSnapshot(), { source });
    } catch (error) {
      this.onError(error);
    }
  }

  emitPresence() {
    this.onPresence([...this.presence.values()]);
  }

  scheduleMaterialization(delayMs = MATERIALIZE_DELAY_MS) {
    if (!this.canEdit || !this.isReady || this.destroyed) return;
    this.materializationPending = true;
    clearTimeout(this.materializeTimer);
    this.materializeTimer = setTimeout(() => {
      this.materializeTimer = null;
      void this.flushMaterialization().catch((error) => {
        if (this.destroyed || !this.canEdit || !this.isReady) return;
        const status = Number(error?.status ?? 0);
        const retryable = !Number.isInteger(status)
          || status === 0
          || status === 408
          || status === 409
          || status === 429
          || status >= 500;
        if (!retryable || this.materializationRetryAttempt >= 5) return;
        this.materializationRetryAttempt += 1;
        const retryDelay = Math.min(15_000, MATERIALIZE_DELAY_MS * (2 ** this.materializationRetryAttempt));
        this.scheduleMaterialization(retryDelay);
      });
    }, delayMs);
  }
}

/**
 * @param {number} pendingLocalUpdates
 * @param {number} pendingPreparedLocalMutations
 * @param {boolean} needsRecovery
 */
export function shouldClearLocalRecoveryAfterAck(
  pendingLocalUpdates,
  pendingPreparedLocalMutations,
  needsRecovery
) {
  return pendingLocalUpdates === 0
    && pendingPreparedLocalMutations === 0
    && needsRecovery !== true;
}

export async function decodeCollaborationRecoveryRecords(records) {
  const normalizedRecords = [...(records ?? [])];
  const documentEpochs = new Set(
    normalizedRecords.map((record) => record?.documentEpoch == null
      ? "legacy:"
      : `epoch:${record.documentEpoch}`)
  );
  if (documentEpochs.size > 1) {
    throw new Error("Collaboration recovery records from different document versions cannot be merged");
  }
  const Y = await loadYjs();
  const doc = new Y.Doc();
  try {
    for (const record of normalizedRecords.sort(
      (left, right) => Number(left?.updatedAt ?? 0) - Number(right?.updatedAt ?? 0)
    )) {
      const update = record?.update instanceof Uint8Array
        ? record.update
        : new Uint8Array(record?.update ?? 0);
      if (!update.byteLength) continue;
      Y.applyUpdate(doc, update, RECOVERY_ORIGIN);
    }
    return readDocumentSnapshot(
      Y,
      doc.getText("title"),
      doc.getMap("blocks"),
      doc.getMap("deletedAttachments")
    );
  } finally {
    doc.destroy();
  }
}

export async function createPageCollaboration(options) {
  const Y = await loadYjs();
  const session = new PageCollaborationSession(Y, options);
  return session.start();
}

export { PageCollaborationSession, YJS_MODULE_URL };
