import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deviceCollectionKeys } from "../public/encrypted-collection-device.js";

const day = 86_400_000;
const target = ["owner", "collection"];
const id = JSON.stringify(target);
const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
let rows;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  rows = new Map();
  vi.stubGlobal("indexedDB", {
    open() {
      const request = { result: { close() {}, transaction() {
        const tx = { objectStore: () => store };
        const store = {
          get(key) {
            const read = { result: rows.get(key) };
            queueMicrotask(() => { read.onsuccess(); tx.oncomplete(); });
            return read;
          },
          put(value, key) {
            rows.set(key, structuredClone(value));
            queueMicrotask(() => tx.oncomplete());
            return { result: key };
          },
          delete(key) { rows.delete(key); },
          openCursor() {
            const request = {};
            const entries = [...rows];
            function step() {
              const entry = entries.shift();
              request.result = entry ? { key: entry[0], value: entry[1], continue: step } : null;
              request.onsuccess();
              if (!entry) tx.oncomplete();
            }
            queueMicrotask(step);
            return request;
          }
        };
        return tx;
      } } };
      queueMicrotask(() => request.onsuccess());
      return request;
    }
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("allows fresh non-extractable keys, never slides the expiry, and rejects a key at the deadline", async () => {
  const expiresAt = Date.now() + day;
  await deviceCollectionKeys.remember(target, key);
  expect(await deviceCollectionKeys.has(target)).toBe(true);
  expect(await deviceCollectionKeys.expiresAt(target)).toBe(expiresAt);
  vi.setSystemTime(expiresAt - 1);
  expect((await deviceCollectionKeys.read(target)).extractable).toBe(false);
  expect(await deviceCollectionKeys.expiresAt(target)).toBe(expiresAt);
  vi.setSystemTime(expiresAt);
  expect(await deviceCollectionKeys.read(target)).toBeUndefined();
  expect(await deviceCollectionKeys.has(target)).toBe(false);
  expect(rows.has(id)).toBe(false);
});

it("migrates old CryptoKeys once and prunes expired keys without touching revision or format pins", async () => {
  const expiresAt = Date.now() + day;
  const revision = JSON.stringify([...target, "revision"]);
  const format = JSON.stringify([...target, "format"]);
  rows.set(revision, 12);
  rows.set(format, "pinned");
  rows.set(id, key);
  rows.set(JSON.stringify(["other", "collection"]), { key, expiresAt: "invalid" });
  await deviceCollectionKeys.prune();
  expect(rows.size).toBe(3);
  vi.setSystemTime(expiresAt - 1);
  await deviceCollectionKeys.prune();
  expect(await deviceCollectionKeys.expiresAt(target)).toBe(expiresAt);
  vi.setSystemTime(expiresAt);
  await deviceCollectionKeys.prune();
  expect([...rows]).toEqual([[revision, 12], [format, "pinned"]]);
});

it("refuses extractable keys and malformed expiry records", async () => {
  const unsafe = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  await expect(deviceCollectionKeys.remember(target, unsafe)).rejects.toThrow();
  rows.set(id, { key, expiresAt: Date.now() + 2 * day });
  expect(await deviceCollectionKeys.expiresAt(target)).toBeUndefined();
  expect(rows.size).toBe(0);
});
