import { brotliCompressSync, gzipSync } from "node:zlib";
import request from "supertest";
import { afterAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { closeDb } from "../src/lib/db.js";

const app = createApp();

afterAll(async () => {
  await closeDb();
});

it.each([
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/passkey/options",
  "/api/auth/mfa/login",
  "/Api/Auth/Mfa/Login/Passkey/Verify"
])("requires bounded uncompressed JSON at %s", async (url) => {
  const json = Buffer.from("{}");
  for (const [encoding, body] of [["br", brotliCompressSync(json)], ["gzip", gzipSync(json)]] as const) {
    const response = await request(app).post(url).type("json").set("Content-Encoding", encoding)
      .send(body).expect(415);
    expect(response.body.error.code).toBe("UNSUPPORTED_MEDIA_ENCODING");
  }
  const oversized = await request(app).post(url).send({ value: "a".repeat(64 * 1024) }).expect(413);
  expect(oversized.body.error.code).toBe("REQUEST_BODY_TOO_LARGE");
});

it("parses login JSON immediately and defers profile JSON until authentication", async () => {
  const invalid = await request(app).post("/api/auth/login").type("json").send("{").expect(400);
  expect(invalid.body.error.code).toBe("INVALID_JSON");
  await request(app).patch("/api/auth/profile").type("json").send("{").expect(401);
});
