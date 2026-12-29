import { generateKeyPairSync } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const algorithms = { "ml-dsa-44": -48, "ml-dsa-65": -49, "ml-dsa-87": -50 };

export function createPasskeyFixture(algorithm: keyof typeof algorithms | "ec" | "ed25519" | "rsa" = "ec") {
  const cose = new Map<number, number | Uint8Array>();
  if (algorithm === "ec") {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = pair.publicKey.export({ format: "jwk" });
    cose.set(1, 2).set(3, -7).set(-1, 1);
    cose.set(-2, Buffer.from(jwk.x!, "base64url")).set(-3, Buffer.from(jwk.y!, "base64url"));
    return { privateKey: pair.privateKey, publicKey: Buffer.from(isoCBOR.encode(cose)) };
  }
  if (algorithm === "ed25519") {
    const pair = generateKeyPairSync("ed25519");
    const jwk = pair.publicKey.export({ format: "jwk" });
    cose.set(1, 1).set(3, -8).set(-1, 6).set(-2, Buffer.from(jwk.x!, "base64url"));
    return { privateKey: pair.privateKey, publicKey: Buffer.from(isoCBOR.encode(cose)) };
  }
  if (algorithm === "rsa") {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = pair.publicKey.export({ format: "jwk" });
    cose.set(1, 3).set(3, -257);
    cose.set(-1, Buffer.from(jwk.n!, "base64url")).set(-2, Buffer.from(jwk.e!, "base64url"));
    return { privateKey: pair.privateKey, publicKey: Buffer.from(isoCBOR.encode(cose)) };
  }
  const pair = generateKeyPairSync(algorithm);
  cose.set(1, 7).set(3, algorithms[algorithm]).set(-1, pair.publicKey.export({ format: "raw-public" }));
  return { privateKey: pair.privateKey, publicKey: Buffer.from(isoCBOR.encode(cose)) };
}
