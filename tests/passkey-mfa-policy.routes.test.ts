import { createHash, randomBytes, sign } from "node:crypto";
import { SettingsService } from "@simplewebauthn/server";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { signAuthToken } from "../src/lib/auth.js";
import { signCeremonyBinding } from "../src/lib/mfa.js";
import { mfaCeremonyCookieName } from "../src/lib/mfa-ceremony-cookie.js";
import { authSessionCookieName } from "../src/lib/session-cookie.js";
import { createPasskeyFixture } from "./helpers/passkey.js";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("../src/lib/db.js", () => ({
  db,
  transaction: (run: (client: typeof db) => unknown) => run(db)
}));

const origin = "http://localhost:4000";
const user = { id: "usr_mfa", username: "test-user", auth_version: 1, country_login_mode: "OFF" };

function passkey(algorithm: "ec" | "ml-dsa-87") {
  const { publicKey, privateKey } = createPasskeyFixture(algorithm);
  const row = {
    id: `pky_${algorithm}`,
    user_id: user.id,
    credential_id: randomBytes(32),
    webauthn_user_id: Buffer.from(user.id),
    public_key: publicKey,
    transports: null,
    counter: 0
  };
  return { row, privateKey };
}

function assertion(challenge: string, { row, privateKey }: ReturnType<typeof passkey>) {
  const id = row.credential_id.toString("base64url");
  const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", origin, challenge }));
  const authenticatorData = Buffer.concat([
    createHash("sha256").update("localhost").digest(),
    Buffer.from([0x05, 0, 0, 0, 1]) // User present and verified, counter = 1
  ]);
  const data = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
  const signature = sign(privateKey.asymmetricKeyType === "ec" ? "sha256" : null, data, privateKey);
  return {
    id, rawId: id, type: "public-key" as const, clientExtensionResults: {},
    response: {
      clientDataJSON: clientDataJSON.toString("base64url"),
      authenticatorData: authenticatorData.toString("base64url"),
      signature: signature.toString("base64url"),
      userHandle: row.webauthn_user_id.toString("base64url")
    }
  };
}

function mockAccount(rows: ReturnType<typeof passkey>["row"][]) {
  let challenge: unknown;
  db.query.mockReset().mockImplementation(async (sql: string) => sql.includes("FROM user_passkeys") ? rows : []);
  db.queryOne.mockReset().mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM users WHERE id")) return user;
    if (sql.includes("FROM user_auth_sessions")) return { id: params[0] };
    if (sql.includes("FROM mfa_login_sessions")) {
      return { user_id: user.id, failed_attempts: 0, source_ip: "127.0.0.1" };
    }
    if (sql.includes("FROM webauthn_challenges")) return { challenge };
    if (sql.includes("FROM user_passkeys")) return rows.find(row => row.credential_id.equals(params[1] as Buffer));
  });
  db.execute.mockReset().mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("INSERT INTO webauthn_challenges")) challenge = params[3];
    return { affectedRows: 1 };
  });
}

function ceremony(path: string) {
  const scope = path === "login" ? { mfaToken: randomBytes(32).toString("base64url") } : { action: "password-change" };
  const cookie = path === "login"
    ? `${mfaCeremonyCookieName}=${signCeremonyBinding(mfaCeremonyCookieName, randomBytes(32).toString("base64url"))}`
    : `${authSessionCookieName}=${signAuthToken({ sub: user.id, username: user.username, authVersion: 1 })}`;
  const app = createApp();
  const post = (endpoint: string) => request(app)
    .post(`/api/auth/mfa/${path}/passkey/${endpoint}`).set("Origin", origin).set("Cookie", cookie);
  return { post, scope };
}

describe("WebAuthn MFA", () => {
  for (const path of ["login", "step-up"]) {
    it(`${path} requires at least one registered passkey`, async () => {
      mockAccount([]);
      const { post, scope } = ceremony(path);
      const { body } = await post("options").send(scope).expect(400);
      expect(body.error.code).toBe("MFA_METHOD_UNAVAILABLE");
      expect(body.challengeToken).toBeUndefined();
    });

    const algorithms = SettingsService.runtimeSupportsPQC() ? ["ec", "ml-dsa-87"] as const : ["ec"] as const;
    it.each(algorithms)(`${path} offers all registered keys and verifies %s`, async algorithm => {
      const key = passkey(algorithm);
      const other = passkey("ec");
      const rows = [key.row, other.row];
      mockAccount(rows);
      const { post, scope } = ceremony(path);
      const { body: { options, challengeToken } } = await post("options").send(scope).expect(200);
      expect(options.userVerification).toBe("required");
      expect(options.allowCredentials.map(({ id }: { id: string }) => id))
        .toEqual(rows.map(row => row.credential_id.toString("base64url")));

      const response = assertion(options.challenge, key);
      const result = await post("verify").send({ ...scope, challengeToken, response }).expect(200);
      if (path === "login") {
        expect(result.body.user.id).toBe(user.id);
        expect(String(result.headers["set-cookie"])).toContain(`${authSessionCookieName}=`);
      } else {
        expect(result.body.stepUpToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      }
    });
  }
});
