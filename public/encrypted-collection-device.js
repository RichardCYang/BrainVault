const storeName = "keys";
const deviceKeyLifetimeMs = 24 * 60 * 60 * 1000;

function isDeviceKey(value) {
  return value instanceof CryptoKey && value.type === "secret"
    && value.algorithm.name === "AES-GCM" && !value.extractable;
}

function isCurrentRecord(value, now) {
  return isDeviceKey(value?.key) && Number.isSafeInteger(value.expiresAt)
    && value.expiresAt > now && value.expiresAt <= now + deviceKeyLifetimeMs;
}

function deviceKeyTarget(id) {
  try {
    const target = JSON.parse(id);
    if (Array.isArray(target) && target.length === 2) return target;
  } catch {
    // Leave unrelated local records alone.
  }
  return null;
}

async function useKeyStore(mode, target, action) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("brainvault-encrypted-collections", 1);
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("The browser's collection key store is busy"));
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const request = action(transaction.objectStore(storeName), JSON.stringify(target));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error);
    });
  } finally {
    db.close();
  }
}

// Give existing, undated CryptoKeys one fixed transition window. Checking or
// using a dated record never extends it. Read and clean up in one transaction
// so a concurrent save in another tab cannot be deleted by an older read.
function checkDeviceRecord(store, id, value) {
  const now = Date.now();
  if (isDeviceKey(value)) {
    const record = { key: value, expiresAt: now + deviceKeyLifetimeMs };
    store.put(record, id);
    return record;
  }
  if (isCurrentRecord(value, now)) return value;
  if (value !== undefined) store.delete(id);
  return null;
}

async function readDeviceRecord(target) {
  let record;
  await useKeyStore("readwrite", target, (store, id) => {
    const request = store.get(id);
    request.onsuccess = () => { record = checkDeviceRecord(store, id, request.result); };
    return request;
  });
  return isCurrentRecord(record, Date.now()) ? record : null;
}

// The non-extractable key is local to this browser profile and application
// origin. TOTP authorizes the separate server request for the ciphertext.
export const deviceCollectionKeys = {
  // Older signed slots share the v1 document AAD. Pin the authenticated
  // format locally once the collection has been unlocked on this device.
  observeFormat: async (target, slots) => {
    if (!globalThis.indexedDB) return true;
    const format = slots.version === 1 ? null : JSON.stringify([slots.version, slots.signing.publicKey]);
    const previous = await useKeyStore("readwrite", [...target, "format"], (store, id) => {
      const request = store.get(id);
      request.onsuccess = () => {
        if (request.result === undefined && format) store.put(format, id);
      };
      return request;
    });
    return previous === undefined || format === previous;
  },
  // Keep metadata separate from the optional device key. IndexedDB serializes
  // read-write transactions, including across tabs of the same origin.
  observeRevision: async (target, revision) => {
    if (!globalThis.indexedDB) return true;
    const previous = await useKeyStore("readwrite", [...target, "revision"], (store, id) => {
      const request = store.get(id);
      request.onsuccess = () => {
        if (!Number.isSafeInteger(request.result) || revision > request.result) store.put(revision, id);
      };
      return request;
    });
    return !Number.isSafeInteger(previous) || revision >= previous;
  },
  prune: () => useKeyStore("readwrite", null, (store) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (deviceKeyTarget(cursor.key)) checkDeviceRecord(store, cursor.key, cursor.value);
      cursor.continue();
    };
    return request;
  }),
  has: async (target) => Boolean(await readDeviceRecord(target)),
  expiresAt: async (target) => (await readDeviceRecord(target))?.expiresAt,
  read: async (target) => (await readDeviceRecord(target))?.key,
  remember: async (target, key) => {
    if (!isDeviceKey(key)) throw new Error("Invalid collection device key");
    return useKeyStore("readwrite", target, (store, id) =>
      store.put({ key, expiresAt: Date.now() + deviceKeyLifetimeMs }, id));
  },
  forget: (target) => useKeyStore("readwrite", target, (store, id) => store.delete(id)),
  // Sign-out removes decryption keys. Keep the format and highest revision
  // across sign-ins so the next unlock can still detect a rollback.
  forgetAccount: (accountTargetKey) => {
    if (!accountTargetKey || !globalThis.indexedDB) return Promise.resolve();
    return useKeyStore("readwrite", accountTargetKey, (store) => {
      const request = store.openKeyCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (deviceKeyTarget(cursor.key)?.[0] === accountTargetKey) store.delete(cursor.key);
        cursor.continue();
      };
      return request;
    });
  }
};
