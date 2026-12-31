import { createSecretKey, hkdfSync } from "node:crypto";
import { env } from "../config/env.js";

// Existing installations can upgrade before provisioning an independent
// root. Only the new root survives JWT_SECRET rotation. Never use the root
// directly to authenticate a message.
function deriveKey(purpose: string) {
  const root = env.HMAC_ROOT_KEY ?? env.JWT_SECRET;
  const info = `brainvault:hmac:v1:${purpose}`;
  return createSecretKey(Buffer.from(hkdfSync("sha256", root, "brainvault", info, 32)));
}

export const hmacKeys = Object.freeze({
  ceremony: deriveKey("ceremony"),
  bookmark: deriveKey("bookmark-preview"),
  collectionGrant: deriveKey("encrypted-collection-grant"),
  pageDeletion: deriveKey("page-deletion-preview"),
  rateLimit: deriveKey("rate-limit")
});
