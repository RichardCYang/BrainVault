export const encryptedCollectionMaxBytes = 512 * 1024;
export const encryptedCollectionBackupMaxBytes = 720 * 1024;
export const encryptedCollectionMaxNotes = 256;
export const encryptedCollectionMinPassphrase = 16;

const passwordIterations = 600_000;
const backupFormat = "brainvault-encrypted-collection";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

export function encodeBase64Url(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeBase64Url(value, minBytes, maxBytes = minBytes) {
  if (typeof value !== "string" || value.length < Math.ceil(minBytes * 4 / 3)
    || value.length > Math.ceil(maxBytes * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Invalid encrypted data");
  }
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytes.length < minBytes || bytes.length > maxBytes || encodeBase64Url(bytes) !== value) {
    throw new Error("Invalid encrypted data");
  }
  return bytes;
}

const keyAlgorithm = { name: "AES-GCM", length: 256 };

function additionalData(id, purpose) {
  return encoder.encode(JSON.stringify(["brainvault-encrypted-collection-v1", id, purpose]));
}

// Only explicitly recognized legacy formats use the original AAD. V3 binds
// every envelope, including documents opened with a remembered device key.
function slotPurpose(slots, purpose) {
  if (slots?.version === 1 || slots?.version === 2) return purpose;
  if (slots?.version !== 3) throw new Error("Unsupported collection key format");
  const publicKey = slots.signing?.publicKey;
  decodeBase64Url(publicKey, 65);
  return ["slots", 3, publicKey, purpose];
}

async function seal(key, bytes, id, purpose) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: additionalData(id, purpose) }, key, bytes);
  return { iv: encodeBase64Url(iv), ciphertext: encodeBase64Url(new Uint8Array(cipher)) };
}

function open(key, envelope, id, purpose, minBytes, maxBytes) {
  return crypto.subtle.decrypt({
    name: "AES-GCM",
    iv: decodeBase64Url(envelope.iv, 12),
    additionalData: additionalData(id, purpose)
  }, key, decodeBase64Url(envelope.ciphertext, minBytes, maxBytes));
}

async function passwordKey(passphrase, salt) {
  const input = encoder.encode(passphrase);
  try {
    const secret = await crypto.subtle.importKey("raw", input, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", iterations: passwordIterations, salt },
      secret, keyAlgorithm, false, ["encrypt", "decrypt"]);
  } finally {
    input.fill(0);
  }
}

async function passkeyKey(output, id, salt) {
  if (output.byteLength !== 32) throw new Error("Invalid WebAuthn PRF result");
  const secret = await crypto.subtle.importKey("raw", output, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt,
    info: additionalData(id, "passkey-wrap-key") }, secret, keyAlgorithm, false, ["encrypt", "decrypt"]);
}

function importCollectionKey(bytes) {
  return crypto.subtle.importKey("raw", bytes, keyAlgorithm, false, ["encrypt", "decrypt"]);
}

export function newPasskeySalt() {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

const signingAlgorithm = { name: "ECDSA", namedCurve: "P-256" };

// Use an independent random signing key. Only its public point and the
// authenticated, encrypted PKCS#8 envelope leave this browser.
async function createSigningSlot(key, id) {
  const pair = await crypto.subtle.generateKey(signingAlgorithm, true, ["sign", "verify"]);
  const publicKey = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  try {
    const purpose = slotPurpose({ version: 3, signing: { publicKey } }, "write-key");
    return { publicKey, wrapped: await seal(key, bytes, id, purpose) };
  } finally {
    bytes.fill(0);
  }
}

export async function signCollectionAction(key, { id, keySlots, revision }, action, token, document = null) {
  const { publicKey, wrapped } = keySlots.signing;
  const purpose = keySlots.version === 2 ? `write-key:${publicKey}` : slotPurpose(keySlots, "write-key");
  const bytes = new Uint8Array(await open(key, wrapped, id, purpose, 48, 272));
  try {
    const signingKey = await crypto.subtle.importKey("pkcs8", bytes, signingAlgorithm, false, ["sign"]);
    const payload = encoder.encode(JSON.stringify([
      "brainvault:encrypted-collection:proof:v1", id, action, revision, token,
      document?.iv ?? null, document?.ciphertext ?? null
    ]));
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, payload);
    return encodeBase64Url(new Uint8Array(signature));
  } finally {
    bytes.fill(0);
  }
}

export async function createCollectionKeys(id, passphrase, passkey = null) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const salt = crypto.getRandomValues(new Uint8Array(32));
  try {
    const key = await importCollectionKey(raw);
    const slots = { version: 3, signing: await createSigningSlot(key, id) };
    const wrappingKey = await passwordKey(passphrase, salt);
    const password = { salt: encodeBase64Url(salt), wrapped: await seal(wrappingKey, raw, id, slotPurpose(slots, "password")) };
    let passkeySlot = null;
    if (passkey) {
      const { credentialId, salt: passkeySalt, output } = passkey;
      const prfKey = await passkeyKey(output, id, decodeBase64Url(passkeySalt, 32));
      const wrapped = await seal(prfKey, raw, id, slotPurpose(slots, `passkey:${credentialId}`));
      passkeySlot = { credentialId, salt: passkeySalt, wrapped };
    }
    return { key, keySlots: { version: slots.version, password, passkey: passkeySlot, signing: slots.signing } };
  } finally {
    raw.fill(0);
  }
}

export async function unlockCollectionKey({ id, keySlots }, passphrase, passkey = null) {
  if (![1, 2, 3].includes(keySlots?.version)) throw new Error("Unsupported collection key format");
  const slot = passkey ? keySlots.passkey : keySlots.password;
  if (!slot || (passkey && passkey.credentialId !== slot.credentialId)) throw new Error("Invalid collection key slot");
  const salt = decodeBase64Url(slot.salt, 32);
  const wrappingKey = passkey ? await passkeyKey(passkey.output, id, salt) : await passwordKey(passphrase, salt);
  const raw = new Uint8Array(await open(wrappingKey, slot.wrapped, id,
    slotPurpose(keySlots, passkey ? `passkey:${slot.credentialId}` : "password"), 48, 48));
  try {
    return await importCollectionKey(raw);
  } finally {
    raw.fill(0);
  }
}

function validateCollectionDocument(value) {
  if (typeof value?.title !== "string" || !value.title.trim() || value.title.length > 160
    || !Array.isArray(value.notes) || value.notes.length > encryptedCollectionMaxNotes) {
    throw new Error("Invalid encrypted collection content");
  }
  const ids = new Set();
  const notes = value.notes.map((note) => {
    if (typeof note?.id !== "string" || !uuidPattern.test(note.id) || ids.has(note.id)
      || typeof note.title !== "string" || note.title.length > 160 || typeof note.body !== "string") {
      throw new Error("Invalid encrypted note");
    }
    ids.add(note.id);
    return { id: note.id, title: note.title, body: note.body };
  });
  return { title: value.title, notes };
}

export async function sealCollectionDocument(key, id, revision, document, keySlots) {
  if (![2, 3].includes(keySlots?.version)) throw new Error("A signed collection is required");
  return sealValidatedDocument(key, id, slotPurpose(keySlots, `document:${revision}`), document);
}

async function sealValidatedDocument(key, id, purpose, document) {
  const bytes = encoder.encode(JSON.stringify(document));
  try {
    if (bytes.byteLength > encryptedCollectionMaxBytes) throw new RangeError("Collection exceeds the encrypted size limit");
    validateCollectionDocument(document);
    return await seal(key, bytes, id, purpose);
  } finally {
    bytes.fill(0);
  }
}

// Portable backups authenticate the password slot and revision as AES-GCM
// additional data. Only the public point is needed for v3 password recovery.
function backupPurpose(version, revision, slots) {
  const { password } = slots;
  return slotPurpose(slots, [backupFormat, version, revision, password.salt, password.wrapped.iv, password.wrapped.ciphertext]);
}

export async function openCollectionDocument(key, { id, revision, document, backupVersion, keySlots }) {
  const purpose = backupVersion === 2 || backupVersion === 3
    ? backupPurpose(backupVersion, revision, keySlots)
    : slotPurpose(keySlots, `document:${revision}`);
  const bytes = new Uint8Array(await open(key, document, id, purpose, 17, encryptedCollectionMaxBytes + 16));
  try {
    return validateCollectionDocument(JSON.parse(decoder.decode(bytes)));
  } finally {
    bytes.fill(0);
  }
}

function portablePasswordSlot(slot) {
  decodeBase64Url(slot?.salt, 32);
  decodeBase64Url(slot?.wrapped?.iv, 12);
  decodeBase64Url(slot?.wrapped?.ciphertext, 48);
  return { salt: slot.salt, wrapped: { iv: slot.wrapped.iv, ciphertext: slot.wrapped.ciphertext } };
}

export async function exportCollectionBackup(key, { id, revision, keySlots }, model) {
  const password = portablePasswordSlot(keySlots.password);
  const version = keySlots.version === 3 ? 3 : 2;
  const portable = version === 3
    ? { version: 3, password, passkey: null, signing: { publicKey: keySlots.signing.publicKey } }
    : { version: 1, password, passkey: null };
  const document = await sealValidatedDocument(key, id, backupPurpose(version, revision, portable), model);
  return JSON.stringify({
    format: backupFormat, version, id, revision, keySlots: portable, document
  });
}

export function parseCollectionBackup(text) {
  const value = JSON.parse(text);
  if (value?.format !== backupFormat || ![1, 2, 3].includes(value.version) || !uuidPattern.test(value.id)
    || !Number.isInteger(value.revision) || value.revision < 1 || value.revision > 0xffffffff
    || value.keySlots?.version !== (value.version === 3 ? 3 : 1) || !value.document) {
    throw new Error("Invalid encrypted collection backup");
  }
  const { id, revision, keySlots, document, version: backupVersion } = value;
  const password = portablePasswordSlot(keySlots.password);
  if (backupVersion === 3) {
    const publicKey = keySlots.signing?.publicKey;
    decodeBase64Url(publicKey, 65);
    return { id, revision, keySlots: { version: 3, password, signing: { publicKey } }, document, backupVersion };
  }
  return { id, revision, keySlots: { version: 1, password }, document, backupVersion };
}
