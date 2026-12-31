import request from "supertest";
import { afterAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { closeDb } from "../src/lib/db.js";

afterAll(async () => {
  await closeDb();
});

function limitedApp() {
  const original = env.RATE_LIMIT_MAX;
  try {
    env.RATE_LIMIT_MAX = 1;
    return createApp();
  } finally {
    env.RATE_LIMIT_MAX = original;
  }
}

it("keeps real static files available after the shared request budget is exhausted", async () => {
  const app = limitedApp();
  await request(app).get("/health").expect(200);
  await request(app).get("/health").expect(429);
  for (const url of [
    "/", "/styles.css?v=1",
    "/vendor/yjs/yjs.mjs", "/vendor/yjs/isomorphic/browser.mjs",
    "/vendor/yjs/lib0/observable", "/vendor/yjs/lib0/observable.js",
    "/vendor/katex/0.18.2/katex.min.css", "/vendor/katex/0.18.2/fonts/KaTeX_AMS-Regular.woff2"
  ]) {
    const response = await request(app).get(url).expect(200);
    if (url.startsWith("/vendor/yjs/")) {
      expect(response.headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
    }
    await request(app).head(url).expect(200);
  }
  await request(app).post("/vendor/yjs/yjs.mjs").expect(429);
});

it.each([
  "/vendor/yjs/missing.js",
  "/vendor/yjs/lib0/missing",
  "/vendor/yjs/lib0/diff",
  "/vendor/yjs/lib0/package.json",
  "/vendor/yjs/lib0/array.test",
  "/vendor/katex/0.18.2/fonts/missing.woff2"
])("charges the global limit for %s", async (url) => {
  const app = limitedApp();
  await request(app).get(url).expect(404);
  await request(app).head(url).expect(429);
  const response = await request(app).get(url).expect(429);
  expect(response.body.error.code).toBe("GLOBAL_RATE_LIMITED");
});
