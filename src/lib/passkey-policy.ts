import { COSEALG, cose, decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { z } from "zod";

// Keep room for existing ML-DSA-87 signatures (4,627 bytes, unpadded base64url).
export const passkeySignatureSchema = z.string().min(1).max(6_170).regex(/^[A-Za-z0-9_-]+$/)
  .refine(value => Buffer.from(value, "base64url").toString("base64url") === value);

// Use the same list when issuing and verifying the challenge. Some phone
// providers cannot handle EdDSA in a hybrid registration request.
export function registrationAlgorithmIDs(target: unknown) {
  return target === "remote"
    ? [COSEALG.ES256, COSEALG.RS256]
    : [COSEALG.EdDSA, COSEALG.ES256, COSEALG.RS256];
}

export function passkeyAlgorithm(publicKey: Uint8Array) {
  try {
    const key = decodeCredentialPublicKey(new Uint8Array(publicKey));
    const alg = key.get(cose.COSEKEYS.alg);
    if (!cose.isCOSEAlg(alg)) return null;
    // With "none" attestation the key won't be used to verify a signature
    // until login. Check that the advertised algorithm matches the key now.
    const { crv, x, y, n, e } = cose.COSEKEYS;
    if (alg === COSEALG.ES256) {
      if (!cose.isCOSEPublicKeyEC2(key) || key.get(crv) !== cose.COSECRV.P256) return null;
      if (key.get(x)?.byteLength !== 32 || key.get(y)?.byteLength !== 32) return null;
    } else if (alg === COSEALG.EdDSA) {
      if (!cose.isCOSEPublicKeyOKP(key) || key.get(crv) !== cose.COSECRV.ED25519) return null;
      if (key.get(x)?.byteLength !== 32) return null;
    } else if (alg === COSEALG.RS256) {
      if (!cose.isCOSEPublicKeyRSA(key) || !key.get(n)?.byteLength || !key.get(e)?.byteLength) return null;
    }
    return { id: alg, name: COSEALG[alg].replaceAll("_", "-") };
  } catch {
    return null;
  }
}
