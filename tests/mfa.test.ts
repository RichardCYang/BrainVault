import { describe, expect, it } from "vitest";
import {
  createOpaqueToken,
  signCeremonyBinding,
  verifyCeremonyBinding,
  decodeBase32,
  decryptMfaSecret,
  encodeBase32,
  encryptMfaSecret,
  findMatchingTotpStep,
  generateTotpCode
} from "../src/lib/mfa.js";

const rfc6238Sha1Secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("MFA cryptography helpers", () => {
  it("binds ceremony cookies to the expected purpose and rejects unsigned values", () => {
    const binding = createOpaqueToken();
    const signed = signCeremonyBinding("mfa", binding);
    expect(verifyCeremonyBinding("mfa", signed)).toBe(binding);
    expect(verifyCeremonyBinding("passkey", signed)).toBeNull();
    expect(verifyCeremonyBinding("mfa", binding)).toBeNull();
    expect(verifyCeremonyBinding("mfa", createOpaqueToken() + signed.slice(43))).toBeNull();
  });

  it("generates six-digit TOTP values from the RFC 6238 SHA-1 vectors", () => {
    expect(generateTotpCode(rfc6238Sha1Secret, 59_000)).toBe("287082");
    expect(generateTotpCode(rfc6238Sha1Secret, 1_111_111_109_000)).toBe("081804");
    expect(generateTotpCode(rfc6238Sha1Secret, 1_111_111_111_000)).toBe("050471");
  });

  it("accepts only a code in the configured time window", () => {
    const timestampMs = 1_111_111_111_000;
    const code = generateTotpCode(rfc6238Sha1Secret, timestampMs);
    expect(findMatchingTotpStep(rfc6238Sha1Secret, code, { timestampMs, window: 1 })).toBe(
      Math.floor(timestampMs / 1000 / 30)
    );
    expect(findMatchingTotpStep(rfc6238Sha1Secret, "000000", { timestampMs, window: 1 })).toBeNull();
    expect(findMatchingTotpStep(rfc6238Sha1Secret, "not-a-code", { timestampMs, window: 1 })).toBeNull();

    const previousStepCode = generateTotpCode(rfc6238Sha1Secret, timestampMs - 30_000);
    expect(findMatchingTotpStep(rfc6238Sha1Secret, previousStepCode, { timestampMs })).toBeNull();
  });

  it("round-trips Base32 and AES-256-GCM encrypted secrets", () => {
    const source = Buffer.from("BrainVault MFA secret", "utf8");
    expect(decodeBase32(encodeBase32(source))).toEqual(source);

    const encrypted = encryptMfaSecret(rfc6238Sha1Secret, "user1", "setup");
    expect(encrypted.ciphertext).not.toContain(rfc6238Sha1Secret);
    expect(decryptMfaSecret(encrypted, "user1", "setup")).toBe(rfc6238Sha1Secret);
    expect(() => decryptMfaSecret(encrypted, "user2", "setup")).toThrow();
    expect(() => decryptMfaSecret(encrypted, "user1", "credential")).toThrow();
    expect(() => decryptMfaSecret({ ...encrypted, tag: encrypted.tag.slice(0, 16) }, "user1", "setup")).toThrow();
  });
});
