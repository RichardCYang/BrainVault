const storeName = "keys";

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
  has: (target) => useKeyStore("readonly", target, (store, id) => store.getKey(id)).then(Boolean),
  read: (target) => useKeyStore("readonly", target, (store, id) => store.get(id)),
  remember: (target, key) => useKeyStore("readwrite", target, (store, id) => store.put(key, id)),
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
        try {
          const parsed = JSON.parse(String(cursor.key));
          if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === accountTargetKey) {
            store.delete(cursor.key);
          }
        } catch {
          // Ignore unrelated or malformed local key records.
        }
        cursor.continue();
      };
      return request;
    });
  }
};
