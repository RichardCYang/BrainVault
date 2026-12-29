export const dataTransferResourceLimits = Object.freeze({
  maxPages: 20_000,
  maxBlocks: 50_000,
  maxTags: 20_000,
  maxPageTags: 100_000,
  maxPageShares: 20_000,
  maxPageComments: 200_000,
  maxPageVersions: 200_000,
  maxAttachments: 5_000,
  maxPageCovers: 20_000,
  maxCustomIcons: 20_000,
  maxCustomIconPublications: 200_000,
  maxCustomIconLibraryRemovals: 50_000,
  // manifest + uploaded attachment files (active + retained) + page covers + uploaded custom icons
  maxZipEntries: 45_001,
  maxCentralDirectoryBytes: 8 * 1024 * 1024,
  // Version 7 backups also carry their largest sections as separate JSON
  // shards. Their count is bounded here; their total bytes by the data budget.
  maxShardEntries: 4_096,
  shardTargetBytes: 8 * 1024 * 1024,
  maxShardBytes: 16 * 1024 * 1024
});

// v7+ removed the inline array ceilings to support larger workspaces. Bound
// the work per section by the same row overheads used by workspace storage,
// while retaining at least the legacy allowance for each section.
export function backupShardRowLimits(budgetBytes: number) {
  const limits = dataTransferResourceLimits;
  const contentRows = Math.floor(budgetBytes / 384);
  const relationRows = Math.floor(budgetBytes / 256);
  return {
    blocks: Math.max(limits.maxBlocks, contentRows),
    pageComments: Math.max(limits.maxPageComments, contentRows),
    pageVersions: Math.max(limits.maxPageVersions, relationRows),
    // Every restored tag needs a page link. Retain the previous v8 allowance.
    tags: Math.max(limits.maxPageTags, relationRows),
    pageTags: Math.max(limits.maxPageTags, relationRows),
    pageShares: Math.max(limits.maxPageShares, relationRows),
    collectionShares: Math.max(limits.maxPageShares, relationRows),
    customIconPublications: Math.max(limits.maxCustomIconPublications, relationRows)
  };
}

/**
 * Bytes of backup JSON one export or restore may hold in memory. A restore
 * keeps roughly twice its JSON size as objects, and up to every configured
 * export and import can run at once, so each gets an equal share of the heap.
 * Never below the legacy manifest limit, so nothing that restored before is
 * refused now.
 */
export function computeBackupDataBudgetBytes({
  configuredBytes,
  heapLimitBytes,
  concurrentOperations,
  minimumBytes
}: {
  configuredBytes: number;
  heapLimitBytes: number;
  concurrentOperations: number;
  minimumBytes: number;
}) {
  const operations = Math.max(1, Math.floor(concurrentOperations));
  const heapShare = Math.floor(heapLimitBytes / (2 * operations));
  return Math.max(minimumBytes, Math.min(configuredBytes, heapShare));
}

function jsonStringByteLength(value: string) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function isOmittedJsonValue(value: unknown) {
  const type = typeof value;
  return type === "undefined" || type === "function" || type === "symbol";
}

/**
 * Measures the exact UTF-8 byte length of JSON-compatible data without first
 * creating one aggregate JSON string. Returns null as soon as the limit is
 * exceeded. BrainVault uses this before serializing a backup manifest so an
 * oversized workspace cannot force a much larger temporary string allocation.
 */
export function measureJsonUtf8BytesWithinLimit(value: unknown, maxBytes: number): number | null {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError("JSON byte limit must be a non-negative safe integer");
  }

  let total = 0;
  const ancestors = new Set<object>();
  const add = (bytes: number) => {
    total += bytes;
    return total <= maxBytes;
  };

  const visit = (current: unknown, arrayItem = false): boolean => {
    if (current === null) return add(4);
    // The database connector can return timestamp columns as Date objects.
    // Match JSON.stringify's ISO/null projection instead of counting them as {}.
    if (current instanceof Date) return visit(current.toJSON());

    switch (typeof current) {
      case "string":
        return add(jsonStringByteLength(current));
      case "number": {
        const serialized = JSON.stringify(current);
        return add(Buffer.byteLength(serialized ?? "null", "utf8"));
      }
      case "boolean":
        return add(current ? 4 : 5);
      case "bigint":
        throw new TypeError("BigInt values cannot be serialized to JSON");
      case "undefined":
      case "function":
      case "symbol":
        if (arrayItem) return add(4);
        throw new TypeError("Top-level JSON value is not serializable");
      case "object":
        break;
    }

    const objectValue = current as object;
    if (ancestors.has(objectValue)) throw new TypeError("Converting circular structure to JSON");
    ancestors.add(objectValue);
    try {
      if (Array.isArray(current)) {
        if (!add(1)) return false;
        for (let index = 0; index < current.length; index += 1) {
          if (index > 0 && !add(1)) return false;
          const item = current[index];
          if (isOmittedJsonValue(item)) {
            if (!add(4)) return false;
          } else if (!visit(item, true)) {
            return false;
          }
        }
        return add(1);
      }

      if (!add(1)) return false;
      let emitted = false;
      for (const key of Object.keys(current as Record<string, unknown>)) {
        const item = (current as Record<string, unknown>)[key];
        if (isOmittedJsonValue(item)) continue;
        if (emitted && !add(1)) return false;
        if (!add(jsonStringByteLength(key) + 1)) return false;
        if (!visit(item)) return false;
        emitted = true;
      }
      return add(1);
    } finally {
      ancestors.delete(objectValue);
    }
  };

  return visit(value) ? total : null;
}
