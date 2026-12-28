import {
  SettingsService,
  verifyAuthenticationResponse,
  type VerifyAuthenticationResponseOpts
} from "@simplewebauthn/server";
import { COSEALG, cose, decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { ApiError } from "./http.js";

// RFC 9964 AKP public keys and FIPS 204 signature sizes, in bytes.
const variants = [
  { id: COSEALG.ML_DSA_87, name: "ML-DSA-87", keyBytes: 2592, signatureBytes: 4627 },
  { id: COSEALG.ML_DSA_65, name: "ML-DSA-65", keyBytes: 1952, signatureBytes: 3309 },
  { id: COSEALG.ML_DSA_44, name: "ML-DSA-44", keyBytes: 1312, signatureBytes: 2420 }
] as const;

export const mlDsaAlgorithmIDs = variants.map(({ id }) => id);
export const maxPasskeySignatureChars = Math.ceil(Math.max(...variants.map(v => v.signatureBytes)) * 4 / 3);

export function requireMlDsaSupport() {
  if (!SettingsService.runtimeSupportsPQC()) {
    throw new ApiError(503, "PASSKEY_ML_DSA_UNAVAILABLE", "This server cannot verify ML-DSA passkeys");
  }
}

export function mlDsaVariant(publicKey: Uint8Array) {
  try {
    const key = decodeCredentialPublicKey(new Uint8Array(publicKey));
    // WebAuthn credential keys must contain only kty, alg and the public key material.
    if (!(key instanceof Map) || key.size !== 3 || !cose.isCOSEPublicKeyAKP(key)) return null;
    const pub = key.get(cose.COSEKEYS.pub);
    const alg = key.get(cose.COSEKEYS.alg);
    if (!(pub instanceof Uint8Array)) return null;
    return variants.find(v => v.id === alg && v.keyBytes === pub.byteLength) ?? null;
  } catch {
    return null;
  }
}

export function verifyMlDsaAssertion(options: VerifyAuthenticationResponseOpts) {
  requireMlDsaSupport();
  // Authentication has no pubKeyCredParams. Enforce the policy on the stored
  // COSE key even for discoverable credentials and previously issued challenges.
  const variant = mlDsaVariant(options.credential.publicKey);
  const encoded = options.response.response.signature;
  const signature = Buffer.from(encoded, "base64url");
  if (!variant || signature.length !== variant.signatureBytes || signature.toString("base64url") !== encoded) {
    throw new Error("Invalid ML-DSA credential or signature encoding");
  }
  return verifyAuthenticationResponse(options);
}
