import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyValidatedYjsStateUpdate,
  applyValidatedYjsUpdate,
  createValidatedYjsDocument,
  createValidatedYjsStateUpdate,
  InvalidYjsUpdateError
} from "../src/lib/yjs-validation.js";

const limit = 1024 * 1024;

function titleOf(document: Y.Doc) {
  return document.getText("title").toString();
}

function encodeVarUint(value: number) {
  const bytes: number[] = [];
  let remaining = value;
  do {
    const digit = remaining % 128;
    remaining = Math.floor(remaining / 128);
    bytes.push(digit | (remaining > 0 ? 0x80 : 0));
  } while (remaining > 0);
  return Uint8Array.from(bytes);
}

function buildSkipFloodUpdate(structCount: number) {
  const prefix = [
    ...encodeVarUint(1),
    ...encodeVarUint(structCount),
    ...encodeVarUint(1),
    ...encodeVarUint(0)
  ];
  const update = new Uint8Array(prefix.length + structCount * 2 + 1);
  update.set(prefix, 0);
  let offset = prefix.length;
  for (let index = 0; index < structCount; index += 1) {
    update[offset++] = 0x0a;
    update[offset++] = 0x00;
  }
  update[offset] = 0x00;
  return update;
}

describe("server-side Yjs validation", () => {
  it.each(["insert", "delete"])("requires the predecessor of a dependent %s in each committed row", (operation) => {
    const source = new Y.Doc();
    const empty = Y.encodeStateAsUpdate(source);
    const title = source.getText("title");
    title.insert(0, "A");
    const base = Y.encodeStateAsUpdate(source);
    const before = Y.encodeStateVector(source);
    title.insert(1, "B");
    const predecessor = Y.encodeStateAsUpdate(source, before);
    const after = Y.encodeStateVector(source);
    if (operation === "insert") title.insert(2, "C");
    else title.delete(1, 1);
    const dependent = Y.encodeStateAsUpdate(source, after);

    // Neither bootstrap nor a live room may accept a partial edit. A later
    // row must not be allowed to complete an invalid earlier row on replay.
    const partial = Y.mergeUpdates([base, dependent]);
    expect(() => applyValidatedYjsStateUpdate(empty, partial, limit)).toThrow(InvalidYjsUpdateError);
    expect(() => applyValidatedYjsStateUpdate(base, dependent, limit)).toThrow(InvalidYjsUpdateError);
    expect(() => applyValidatedYjsStateUpdate(partial, predecessor, limit)).toThrow(InvalidYjsUpdateError);
    expect(() => createValidatedYjsDocument([partial], limit)).toThrow(InvalidYjsUpdateError);
    expect(() => createValidatedYjsStateUpdate([base, dependent, predecessor], limit)).toThrow(InvalidYjsUpdateError);

    const ordered = createValidatedYjsDocument([base, predecessor, dependent], limit);
    const merged = applyValidatedYjsStateUpdate(base, Y.mergeUpdates([predecessor, dependent]), limit);
    expect(titleOf(ordered)).toBe(titleOf(source));
    expect(titleOf(merged.document)).toBe(titleOf(source));
    for (const doc of [source, ordered, merged.document]) doc.destroy();
  });

  it("merges concurrent updates deterministically while leaving the live document isolated", () => {
    const base = new Y.Doc();
    base.getText("title").insert(0, "BrainVault");
    const baseUpdate = Y.encodeStateAsUpdate(base);
    const baseVector = Y.encodeStateVector(base);

    const left = new Y.Doc();
    const right = new Y.Doc();
    Y.applyUpdate(left, baseUpdate);
    Y.applyUpdate(right, baseUpdate);
    left.getText("title").insert(10, " left");
    right.getText("title").insert(0, "shared ");
    const leftUpdate = Y.encodeStateAsUpdate(left, baseVector);
    const rightUpdate = Y.encodeStateAsUpdate(right, baseVector);

    const live = createValidatedYjsDocument([baseUpdate], limit);
    const candidate = applyValidatedYjsUpdate(live, leftUpdate, limit);
    const cachedCandidate = applyValidatedYjsUpdate(live, leftUpdate, limit, baseUpdate);
    const stateCandidate = applyValidatedYjsStateUpdate(baseUpdate, leftUpdate, limit);
    expect(titleOf(live)).toBe("BrainVault");
    expect(titleOf(candidate.document)).not.toBe(titleOf(live));
    expect(Buffer.from(cachedCandidate.stateUpdate)).toEqual(Buffer.from(candidate.stateUpdate));
    expect(Buffer.from(stateCandidate.stateUpdate)).toEqual(Buffer.from(candidate.stateUpdate));

    const leftThenRight = createValidatedYjsDocument([candidate.stateUpdate, rightUpdate], limit);
    const rightThenLeft = createValidatedYjsDocument([baseUpdate, rightUpdate, leftUpdate], limit);
    expect(titleOf(leftThenRight)).toBe(titleOf(rightThenLeft));
    expect(Buffer.from(Y.encodeStateVector(leftThenRight))).toEqual(
      Buffer.from(Y.encodeStateVector(rightThenLeft))
    );

    for (const document of [
      base,
      left,
      right,
      live,
      candidate.document,
      cachedCandidate.document,
      stateCandidate.document,
      leftThenRight,
      rightThenLeft
    ]) {
      document.destroy();
    }
  });

  it("normalizes a redundant full-state client update to the actual missing delta", () => {
    const base = new Y.Doc();
    base.getText("title").insert(0, "x".repeat(64 * 1024));
    const baseUpdate = Y.encodeStateAsUpdate(base);

    const client = new Y.Doc();
    Y.applyUpdate(client, baseUpdate);
    client.getText("title").insert(client.getText("title").length, "!");
    const redundantFullState = Y.encodeStateAsUpdate(client);

    const live = createValidatedYjsDocument([baseUpdate], limit);
    const candidate = applyValidatedYjsUpdate(live, redundantFullState, limit, baseUpdate);
    expect(candidate.incrementalUpdate.byteLength).toBeLessThan(redundantFullState.byteLength / 10);

    const replayed = createValidatedYjsDocument([baseUpdate, candidate.incrementalUpdate], limit);
    expect(Buffer.from(Y.encodeStateAsUpdate(replayed))).toEqual(Buffer.from(candidate.stateUpdate));

    for (const document of [base, client, live, candidate.document, replayed]) document.destroy();
  });

  it("rejects a document whose canonical state exceeds the configured limit", () => {
    const source = new Y.Doc();
    source.getText("title").insert(0, "x".repeat(4096));
    const update = Y.encodeStateAsUpdate(source);
    expect(() => createValidatedYjsDocument([update], 128)).toThrowError(InvalidYjsUpdateError);
    source.destroy();
  });

  it("rejects malformed update bytes", () => {
    expect(() => createValidatedYjsDocument([Uint8Array.of(0xff, 0xff, 0xff)], limit)).toThrowError(
      InvalidYjsUpdateError
    );
  });

  it("rejects pathological declared client-section counts before Yjs apply", () => {
    const pathologicalHeader = encodeVarUint(100_001);
    expect(() => createValidatedYjsDocument([pathologicalHeader], limit)).toThrowError(
      InvalidYjsUpdateError
    );
  });

  it("rejects aggregate struct-count amplification before Yjs apply", () => {
    const skipFlood = buildSkipFloodUpdate(100_001);
    expect(skipFlood.byteLength).toBeLessThan(limit);
    expect(() => createValidatedYjsDocument([skipFlood], limit)).toThrowError(
      InvalidYjsUpdateError
    );
  });
});
