import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => readFileSync(join(rootDir, relativePath), "utf8").replace(/\r\n/g, "\n");

function assertVersionAtLeast(version, floor) {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const actual = version.split(".").map(Number);
  const minimum = floor.split(".").map(Number);
  const firstDifference = actual.findIndex((part, index) => part !== minimum[index]);
  assert.ok(firstDifference < 0 || actual[firstDifference] > minimum[firstDifference], `${version} must be >= ${floor}`);
}

test("the patched lockfile excludes vulnerable ip-address releases", () => {
  const packageJson = JSON.parse(read("package.json"));
  const packageLock = JSON.parse(read("package-lock.json"));
  const installed = packageLock.packages?.["node_modules/ip-address"];

  assertVersionAtLeast(installed?.version, "10.3.1");
  assert.equal(packageJson.overrides?.["ip-address"], installed.version);
  assert.equal(installed.resolved, `https://registry.npmjs.org/ip-address/-/ip-address-${installed.version}.tgz`);
  assert.match(installed.integrity, /^sha512-/);
});


test("dependency installation rejects Node releases below the December 2026 security floor", () => {
  const packageJson = JSON.parse(read("package.json"));
  const packageLock = JSON.parse(read("package-lock.json"));
  const npmrc = read(".npmrc");
  const expectedRange = "^22.24.0 || ^24.24.0 || >=26.15.0";

  assert.equal(packageJson.engines?.node, expectedRange);
  assert.equal(packageLock.packages?.[""]?.engines?.node, expectedRange);
  assert.match(npmrc, /^engine-strict=true$/m);
});

test("the collaboration runtime is same-origin and the import map matches its CSP hash", () => {
  const appSource = read("src/app.ts");
  const collaborationSource = read("public/collaboration.js");
  const indexSource = read("public/index.html");
  const importMapMatch = indexSource.match(/<script type="importmap">([\s\S]*?)<\/script>/);

  assert.ok(importMapMatch, "index.html must include an import map");
  const importMap = JSON.parse(importMapMatch[1]);
  assert.deepEqual(importMap, {
    imports: {
      "lib0/": "/vendor/yjs/lib0/",
      "isomorphic.js": "/vendor/yjs/isomorphic/browser.mjs"
    }
  });

  const digest = createHash("sha256").update(importMapMatch[1], "utf8").digest("base64");
  assert.equal(digest, "AQrGHmNf2ToDPODxkNyXldxWl9tWr2pnwbahY0pFneE=");
  assert.ok(appSource.includes(`'sha256-${digest}'`));
  assert.ok(collaborationSource.includes('const YJS_MODULE_URL = "/vendor/yjs/yjs.mjs";'));
  assert.ok(appSource.includes('app.get("/vendor/yjs/yjs.mjs"'));
  assert.ok(appSource.includes('app.get("/vendor/yjs/isomorphic/browser.mjs"'));
  assert.ok(appSource.includes('"/vendor/yjs/lib0"'));
  assert.ok(!appSource.includes("https://cdn.jsdelivr.net/npm/yjs@"));
  assert.ok(!collaborationSource.includes("https://cdn.jsdelivr.net/npm/yjs@"));
});

test("server highlighting cannot execute code through a Node VM context", () => {
  const source = read("src/lib/code-highlighting.ts");
  assert.doesNotMatch(source, /node:vm|vm\.createContext|vm\.runInContext|new vm\.Script|runInContext/);
  assert.match(source, /return \{ definition, source, html: escapeHtml\(source\) \}/);
  assert.match(source, /<code class="language-\$\{highlighted\.definition\.grammar\}">/);
});

test("shared content cannot auto-load arbitrary third-party images", () => {
  const app = read("src/app.ts");
  const markdown = read("src/lib/markdown.ts");
  const bookmark = read("src/lib/bookmark.ts");
  const blockRoutes = read("src/routes/block.routes.ts");
  const browser = read("public/app.js");

  assert.match(app, /imgSrc:\s*\[[^\]]*"'self'"[^\]]*"data:"[^\]]*"blob:"[^\]]*"https:\/\/cdn\.jsdelivr\.net\/gh\/jdecked\/twemoji@17\.0\.3\/assets\/svg\/"[^\]]*\]/);
  assert.doesNotMatch(app, /imgSrc:\s*\[[^\]]*(?:"http:"|"https:")/);
  assert.match(markdown, /function normalizeRenderedImageSource/);
  assert.match(markdown, /allowedSchemesByTag: \{ img: \["data"\] \}/);
  assert.match(markdown, /function getAiChatExternalImageLink/);
  assert.match(markdown, /rendered-ai-chat-image-link/);
  assert.match(markdown, /decodedRenderedPathForPolicy\(parsed\.pathname\)/);
  assert.doesNotMatch(markdown, /img:\s*\[[^\]]*"srcset"/);
  assert.match(bookmark, /const \{ url, addresses \} = await validateFetchUrl\(value, deadline\)/);
  assert.doesNotMatch(bookmark, /fetchAiChatImage|AI_CHAT_IMAGE_/);
  assert.doesNotMatch(blockRoutes, /blockRouter\.get\(\s*"\/ai-chat\/image"/);
  assert.match(browser, /url\.origin !== window\.location\.origin/);
  assert.match(browser, /getRenderableImageSource\(item\?\.faviconUrl, \{ allowData: false \}\)/);
  assert.match(browser, /allowedApplicationApiPath: page\?\.id \? `\/api\/pages\/\$\{encodeURIComponent\(page\.id\)\}\/cover` : ""/);
  assert.match(browser, /policyPath !== allowedPath/);
});

test("rendered HTML explicitly excludes foreign and raw-text parser contexts", () => {
  const markdown = read("src/lib/markdown.ts");

  assert.ok(markdown.includes('const forbiddenRenderedTags = new Set(["script", "style", "svg", "math", "textarea", "xmp"]);'));
  assert.ok(markdown.includes(".filter((tagName) => !forbiddenRenderedTags.has(tagName))"));
});

test("the documented advisory hostname canonicalizes to the private IPv4 target", () => {
  const parsed = new URL("http://012.0.0.1/");
  assert.equal(parsed.hostname, "10.0.0.1");
});

test("collaboration updates are semantically validated off the event loop before durable persistence", () => {
  const source = read("src/lib/collaboration-server.ts");
  const worker = read("src/lib/collaboration-update-worker.ts");
  const pool = read("src/lib/collaboration-update-worker-pool.ts");
  const validationIndex = source.indexOf("validation = await this.validationPool.validate({");
  const insertIndex = source.indexOf("INSERT INTO page_yjs_updates", validationIndex);

  assert.ok(validationIndex >= 0);
  assert.ok(insertIndex > validationIndex);
  assert.match(source.slice(validationIndex, insertIndex), /CollaborationDocumentError/);
  assert.match(source.slice(validationIndex, insertIndex), /client\.socket\.close\(1008, "Invalid collaboration update"\)/);
  assert.match(worker, /applyValidatedYjsStateUpdate/);
  // The worker validates through validateCollaborationCandidate, which reads
  // (and, for a repairable concurrent merge, repairs then re-reads) the candidate.
  assert.match(worker, /validateCollaborationCandidate\(candidate,/);
  assert.match(read("src/lib/collaboration-materialization.ts"), /readCollaborationMaterialization\(candidate\.document\)/);
  assert.match(pool, /maxPendingValidationTasks = 64/);
  assert.match(pool, /maxPendingValidationBytes = 128 \* 1024 \* 1024/);
  assert.match(pool, /maxPendingValidationTasksPerPrincipal = 1/);
  assert.match(pool, /resourceLimits:/);
  assert.match(pool, /ERR_WORKER_OUT_OF_MEMORY/);
  assert.match(pool, /validationTaskTimeoutMs = 5_000/);
  assert.match(pool, /availableParallelism\(\)/);
  assert.match(source, /principalKey: client\.user\.id/);
  const yjsValidation = read("src/lib/yjs-validation.ts");
  assert.match(yjsValidation, /class BoundedUpdateDecoderV1 extends Y\.UpdateDecoderV1/);
  assert.match(yjsValidation, /class PreflightDecoderV1 extends BoundedUpdateDecoderV1/);
  assert.match(yjsValidation, /Y\.parseUpdateMetaV2\(update, PreflightDecoderV1\)/);
  assert.match(yjsValidation, /assertYjsDeleteSetBudget\(decoderHolder\.value\.restDecoder\)/);
  assert.ok(source.indexOf("revalidateClientPageAccess(room, client)") < validationIndex);
  assert.match(source, /const authorizedTargets = \(await Promise\.all/);
  assert.match(source, /for \(const target of authorizedTargets\) target\.socket\.sendBinary\(envelope\)/);
});

test("collaboration tickets are bound to the authenticated browser session", () => {
  const tokenSource = read("src/lib/collaboration-token.ts");
  const routeSource = read("src/routes/collaboration.routes.ts");
  const serverSource = read("src/lib/collaboration-server.ts");

  assert.match(tokenSource, /sessionBinding: string/);
  assert.match(tokenSource, /createHash\("sha256"\).*?authSessionToken/s);
  assert.match(routeSource, /const authSessionToken = readAuthSessionCookie\(req\)/);
  assert.match(routeSource, /sessionBinding: createCollaborationSessionBinding\(authSessionToken\)/);
  assert.match(serverSource, /const authSessionToken = readUniqueCookieValue\(request\.headers\.cookie, authSessionCookieName\)/);
  assert.match(serverSource, /authPayload\.sub !== payload\.sub/);
  assert.match(serverSource, /createCollaborationSessionBinding\(authSessionToken\) !== payload\.sessionBinding/);
});

test("password login outcomes use uniform padding and hide pre-auth policy denials", () => {
  const source = read("src/routes/auth.routes.ts");
  const loginStart = source.indexOf('authRouter.post(\n  "/login"');
  const loginEnd = source.indexOf('authRouter.post("/logout"', loginStart);
  const login = source.slice(loginStart, loginEnd);

  assert.ok(loginStart >= 0 && loginEnd > loginStart);
  assert.ok((login.match(/await padLoginResponse\(startedAt\);/g) ?? []).length >= 4);
  assert.match(source, /const targetDurationMs = 500 \+ randomInt\(0, 101\)/);
  assert.doesNotMatch(login, /isPermanentlyBlockedTotpIp/);
  assert.match(source, /error\.code === "COUNTRY_LOGIN_BLOCKED"/);
  assert.doesNotMatch(login, /new ApiError\(\s*403,\s*"TOTP_IP_PERMANENTLY_BLOCKED"/);
});

test("backup import enforces the same preferred-language enum as profile mutations", () => {
  const source = read("src/lib/data-transfer.ts");
  assert.match(source, /supportedProfileLanguages/);
  assert.match(source, /const preferredLanguageSchema = z\.enum\(supportedProfileLanguages\)/);
  assert.match(source, /preferred_language: preferredLanguageSchema\.nullable\(\)/);
});

test("bookmark numeric entity decoding rejects invalid Unicode code points without throwing", () => {
  const source = read("src/lib/bookmark.ts");
  assert.match(source, /Number\.isSafeInteger\(codePoint\)/);
  assert.match(source, /codePoint <= 0x10ffff/);
  assert.match(source, /!\(codePoint >= 0xd800 && codePoint <= 0xdfff\)/);
});

test("password account-enumeration paths perform comparable cryptographic and database work", () => {
  const routes = read("src/routes/auth.routes.ts");
  const lockout = read("src/lib/login-lockout.ts");
  const history = read("src/lib/login-history.ts");

  const registerStart = routes.indexOf('authRouter.post(\n  "/register"');
  const loginStart = routes.indexOf('authRouter.post(\n  "/login"');
  assert.ok(registerStart >= 0 && loginStart > registerStart);
  const register = routes.slice(registerStart, loginStart);
  assert.ok(register.indexOf("await hashPassword(password)") < register.indexOf("INSERT IGNORE INTO users"));
  assert.doesNotMatch(register, /SELECT \* FROM users WHERE username/);

  const login = routes.slice(loginStart, routes.indexOf('authRouter.post("/logout"', loginStart));
  assert.match(login, /const result = await transaction/);
  assert.match(login, /snapshotApproved \? snapshotHash! : await dummyPasswordHash/);
  assert.match(login, /SELECT \* FROM users WHERE username = \? FOR UPDATE/);
  assert.match(login, /lockedUser!\.password_hash === snapshotHash/);
  assert.match(login, /approved \? lockedUser!\.id : syntheticLoginUserId/);
  assert.match(login, /evaluatePasswordLogin\(client, workingUserId, approved && passwordMatches\)/);
  assert.match(login, /evaluatePasswordLogin\(client, workingUserId/);
  assert.match(login, /recordLoginAttempt\(workingUserId/);
  assert.match(lockout, /UPDATE users SET failed_login_attempts = failed_login_attempts WHERE id = \?/);
  assert.match(history, /SELECT \?, id, \?, \? FROM users WHERE id = \?/);
});

test("bearer authentication enforces the same revocable session row as cookie authentication", () => {
  const source = read("src/middleware/auth.ts");
  assert.match(source, /const authSessionId = await ensureAuthSessionForRequest\(token, payload, req\)/);
  assert.doesNotMatch(source, /source === "cookie"[\s\S]{0,120}ensureAuthSessionForRequest/);
});

test("restore journals are authenticated before startup recovery can derive destructive paths", () => {
  const transfer = read("src/lib/data-transfer.ts");
  const recoveryStart = transfer.indexOf("export async function recoverInterruptedDataRestores");
  const recovery = transfer.slice(recoveryStart, transfer.indexOf("export async function cleanupStaleDataTransferTempFiles", recoveryStart));
  assert.match(transfer, /createHmac\("sha256", env\.MFA_ENCRYPTION_KEY\)/);
  assert.match(transfer, /timingSafeEqual\(actual, expected\)/);
  assert.match(transfer, /JSON\.stringify\(signRestoreJournal\(journal\)\)/);
  assert.match(transfer, /recoverDataRestoreJournal\(journalInput: unknown\)[\s\S]{0,160}verifyRestoreJournalEnvelope\(journalInput\)/);
  assert.ok(recovery.indexOf("verifyRestoreJournalEnvelope") < recovery.indexOf("getRestorePaths(journal)"));
  assert.match(recovery, /Ignoring unauthenticated data restore journal/);
});

test("data-transfer temp cleanup and collaboration lifecycle defenses are active", () => {
  const transfer = read("src/lib/data-transfer.ts");
  const server = read("src/server.ts");
  const collaboration = read("src/lib/collaboration-server.ts");

  assert.match(transfer, /export async function cleanupStaleDataTransferTempFiles/);
  assert.match(transfer, /env\.ATTACHMENT_TEMP_MAX_AGE_MS/);
  assert.match(server, /await cleanupStaleDataTransferTempFiles\(\)/);
  assert.match(collaboration, /const bootstrapLeaderTimeoutMs = 15_000/);
  assert.match(collaboration, /ensureBootstrapLeaderTimeout\(room\)/);
  assert.match(collaboration, /const idleRoomTtlMs = 30_000/);
  assert.match(collaboration, /idleRemovalTimer/);
  assert.match(collaboration, /requiresDurableRecheck/);
  assert.match(
    collaboration,
    /SELECT id AS max_update_id, SHA2\(update_data, 256\) AS update_hash[\s\S]*ORDER BY id DESC[\s\S]*LIMIT 1/
  );
  assert.match(collaboration, /durableUpdateHash !== room\.maxUpdateHash/);
});

test("page sharing has dedicated account and IP abuse ceilings", () => {
  const routes = read("src/routes/collaboration.routes.ts");
  const limiter = read("src/middleware/auth-rate-limit.ts");
  const env = read("src/config/env.ts");

  const start = routes.indexOf('collaborationRouter.post(\n  "/pages/:pageId/shares"');
  const end = routes.indexOf("collaborationRouter.delete(", start);
  assert.ok(start >= 0 && end > start);
  const route = routes.slice(start, end);
  assert.match(route, /collaborationShareIpRateLimit/);
  assert.match(route, /collaborationShareAccountRateLimit/);
  assert.match(limiter, /keyGenerator: \(req\) => authenticatedAccountKey\("page-share-account", req\)/);
  assert.match(limiter, /keyGenerator: clientIpKey/);
  assert.match(env, /COLLABORATION_SHARE_ACCOUNT_MAX:[\s\S]*?default\(30\)/);
  assert.match(env, /COLLABORATION_SHARE_IP_MAX:[\s\S]*?default\(60\)/);
});

test("navigation order writes are request-bounded, single-statement, and account-rate-limited", () => {
  const routes = read("src/routes/auth.routes.ts");
  const limiter = read("src/middleware/auth-rate-limit.ts");
  const start = routes.indexOf('authRouter.patch(\n  "/navigation-order"');
  const end = routes.indexOf('authRouter.get("/sessions"', start);
  assert.ok(start >= 0 && end > start);
  const route = routes.slice(start, end);

  assert.match(routes, /const navigationOrderMaxPageIds = 4_096/);
  assert.match(routes, /\.max\(navigationOrderMaxPageIds\)/);
  assert.match(route, /navigationOrderRateLimit/);
  assert.match(route, /const values = pageIds\.map\(\(\) => "\(\?, \?, \?\)"\)\.join\(", "\)/);
  assert.doesNotMatch(route, /for \(let offset = 0; offset < pageIds\.length/);
  assert.equal((route.match(/INSERT INTO user_navigation_page_order/g) ?? []).length, 1);
  assert.match(limiter, /authenticatedAccountKey\("navigation-order-account", req\)/);
});

test("block reorder validates block and parent identifiers before request hashing", () => {
  const routes = read("src/routes/block.routes.ts");
  const schemaStart = routes.indexOf("const reorderSchema = z.object({");
  const routeStart = routes.indexOf('blockRouter.post(\n  "/pages/:pageId/blocks/reorder"');
  assert.ok(schemaStart >= 0 && routeStart > schemaStart);
  const schema = routes.slice(schemaStart, routes.indexOf("const attachmentFormSchema", schemaStart));
  const route = routes.slice(routeStart, routes.indexOf("blockRouter", routeStart + 20));

  assert.match(schema, /id: routeIdSchema/);
  assert.match(schema, /parentBlockId: routeIdSchema\.nullable\(\)\.optional\(\)/);
  assert.match(route, /validate\(\{ params: idParamSchema, body: reorderSchema \}\)/);
  assert.match(route, /createMutationRequestHash\(\{ pageId, items \}\)/);
  assert.match(route, /const requestedParentById = new Map<string, string \| null>\(\)/);
  assert.match(route, /const affectedParentIds = new Set<string \| null>\(\)/);
  assert.match(route, /finalSiblingIds\.length !== requestedSiblings\.length/);
  assert.match(route, /finalSiblingIds\.some\(\(id\) => !requestedSiblingIds\.has\(id\)\)/);
  assert.match(route, /"The sibling list changed in another session\. Your stale order was not applied\."/);
  assert.match(route, /requestedSortOrders\.some\(\(sortOrder, index\) => sortOrder !== index\)/);
  assert.match(route, /"INVALID_BLOCK_ORDER"/);

  const snapshotFence = route.indexOf("const requestedParentById");
  const firstWrite = route.indexOf("UPDATE blocks");
  assert.ok(snapshotFence >= 0 && firstWrite > snapshotFence);
});



test("archived pages reject direct REST mutations while preserving the restore-only path", () => {
  const access = read("src/lib/page-access.ts");
  const blocks = read("src/routes/block.routes.ts");
  const pages = read("src/routes/page.routes.ts");

  assert.match(access, /export function assertPageNotArchived/);
  assert.match(access, /throw new ApiError\(409, "PAGE_ARCHIVED"/);
  assert.equal((blocks.match(/assertPageNotArchived\(/g) ?? []).length, 6);
  assert.match(blocks, /assertDirectBlockMutationAllowed\(lockedAccess\);\n\s*assertPageNotArchived\(lockedAccess\.page\);/);
  assert.match(blocks, /assertDirectBlockMutationAllowed\(sourceAccess\);[\s\S]*?assertPageNotArchived\(sourceAccess\.page, "Restore the source page before moving a block"\);/);
  assert.match(blocks, /assertDirectBlockMutationAllowed\(targetAccess\);[\s\S]*?assertPageNotArchived\(targetAccess\.page, "Restore the destination page before moving a block"\);/);
  assert.match(blocks, /isMatchingMutationReplay\([\s\S]*?isAuthoritativePartialMutationReplay\(basePageContentVersion, currentContentVersion\)[\s\S]*?assertPageNotArchived\(lockedPage\);/);
  assert.match(pages, /updates\.isArchived === false && tags === undefined && Object\.keys\(updates\)\.length === 1/);
  assert.match(pages, /if \(existingPage\.is_archived && !isArchivedRestoreOnly\)/);
  assert.match(pages, /pageRouter\.put\("\/:pageId\/tags"[\s\S]*?assertPageNotArchived\(existingPage\);/);
});

test("password login account limiter is account-wide across source networks", () => {
  const limiter = read("src/middleware/auth-rate-limit.ts");

  assert.match(limiter, /return hashRateLimitKey\("account", raw\);/);
  assert.match(limiter, /const ip = clientIpKey\(req\);/);
  assert.match(limiter, /if \(!raw\) return `login-account-ip:\$\{ip\}`;/);
  assert.doesNotMatch(limiter, /loginAccountKeysByIp/);
  assert.doesNotMatch(limiter, /loginAccountOverflowKey/);
  assert.doesNotMatch(limiter, /maxDistinctLoginAccountKeysPerIpWindow/);
  assert.doesNotMatch(limiter, /hashRateLimitKey\("account-network"/);
  assert.match(limiter, /export const loginIpRateLimit = rateLimit\(/);
  assert.match(limiter, /export const loginAccountRateLimit = rateLimit\([\s\S]*?keyGenerator: usernameKey/);
});

test("404 responses do not reflect the raw request URL", () => {
  const errorMiddleware = read("src/middleware/error.ts");

  assert.match(errorMiddleware, /new ApiError\(404, "ROUTE_NOT_FOUND", "Route not found"\)/);
  assert.doesNotMatch(errorMiddleware, /`Route \$\{req\.method\} \$\{req\.originalUrl\} not found`/);
});

test("collaboration awareness control frames are strictly validated before access revalidation", () => {
  const source = read("src/lib/collaboration-server.ts");
  const handlerStart = source.indexOf("private async handleTextMessage");
  const handlerEnd = source.indexOf("private async revalidateClientPageAccess", handlerStart);
  const handler = source.slice(handlerStart, handlerEnd);

  assert.match(source, /const awarenessMessageSchema = z\.object\([\s\S]*?\)\.strict\(\);/);
  assert.match(source, /const awarenessStateSchema = z\.object\([\s\S]*?\)\.strict\(\);/);
  assert.match(handler, /awarenessMessageSchema\.safeParse\(value\)/);
  assert.ok(handler.indexOf("awarenessMessageSchema.safeParse(value)") < handler.indexOf("revalidateClientPageAccess"));
  assert.doesNotMatch(handler, /value as Record<string, unknown>/);
  assert.doesNotMatch(source, /function normalizeAwareness/);
});

test("stored block metadata is revalidated before rendering and response projection", () => {
  const integrity = read("src/lib/structured-metadata-integrity.ts");
  const mappers = read("src/lib/mappers.ts");
  const markdown = read("src/lib/markdown.ts");
  const history = read("src/lib/page-version-history.ts");

  assert.match(integrity, /export function validateStoredBlockMetadata/);
  assert.match(integrity, /metadataSchema\.safeParse\(decoded\)/);
  assert.match(integrity, /assertStructuredBlockMetadataIntegrity\(type, envelope\.data\)/);
  assert.match(mappers, /const stored = validateStoredBlockMetadata\(row\.type, row\.metadata\)/);
  assert.match(mappers, /const bookmark = row\.type === "BOOKMARK" && stored \? normalizeBookmarkMetadata\(stored\) : null/);
  assert.match(mappers, /const metadata = bookmark \?\? stored/);
  assert.match(mappers, /renderBlockHtml\(row\.type, markdown, Boolean\(row\.checked\), metadata\)/);
  assert.match(markdown, /const safeMetadata = validateStoredBlockMetadata\(type, metadata\)/);
  assert.match(history, /metadata: validateStoredBlockMetadata\(block\.type, block\.metadata\)/);
});


test("bookmark preview modes share the same egress policy and translated IPv6 is classified", () => {
  const network = read("src/lib/network-address.ts");
  const bookmark = read("src/lib/bookmark.ts");

  assert.match(network, /parts\.slice\(0, 4\).*?parts\[4\] === "ffff".*?parts\[5\] === "0000"/s);
  assert.match(network, /const translated = embeddedIpv4Translation\(parts\);[\s\S]*?if \(translated\) return isPrivateIpv4\(translated\)/);
  assert.doesNotMatch(bookmark, /BookmarkFetchHostPolicy|hostPolicy/);
  assert.match(bookmark, /if \(!isBookmarkFetchHostAllowed\(url\.hostname\)\)/);
  assert.match(bookmark, /fetchDatabaseUrlPreview[\s\S]*?fetchHtml\(value, bookmarkLimits\.redirects, deadline\)/);
  assert.match(bookmark, /fetchDatabaseFaviconBytes[\s\S]*?validateFetchUrl\(value, deadline\)/);
});

test("active password lockout is evaluated before accepting a correct password", () => {
  const source = read("src/lib/login-lockout.ts");
  const lockCheck = source.indexOf("lockedUntil !== null && lockedUntil > nowMs");
  const passwordSuccess = source.indexOf("if (passwordMatches)");

  assert.ok(lockCheck >= 0);
  assert.ok(passwordSuccess > lockCheck);
});

test("server startup fails closed when NODE_ENV was not explicitly configured", () => {
  const envSource = read("src/config/env.ts");
  const serverSource = read("src/server.ts");

  assert.match(envSource, /export function assertExplicitRuntimeEnvironment\(\)/);
  assert.match(envSource, /if \(!configured\)[\s\S]*?NODE_ENV must be explicitly configured/);
  assert.ok(serverSource.indexOf("assertExplicitRuntimeEnvironment();") >= 0);
  assert.ok(serverSource.indexOf("assertExplicitRuntimeEnvironment();") < serverSource.indexOf("assertSupportedNodeRuntime();"));
});

test("declared markdown and sanitizer dependency floors stay on patched releases", () => {
  const packageJson = JSON.parse(read("package.json"));
  const packageLock = JSON.parse(read("package-lock.json"));

  for (const [name, floor] of [["markdown-it", "14.3.0"], ["sanitize-html", "2.17.7"]]) {
    const declared = packageJson.dependencies?.[name];
    assert.match(declared, /^\^\d+\.\d+\.\d+$/);
    assertVersionAtLeast(declared.slice(1), floor);
    assert.equal(packageLock.packages?.[""]?.dependencies?.[name], declared);
    assertVersionAtLeast(packageLock.packages?.[`node_modules/${name}`]?.version, declared.slice(1));
  }
  const htmlparser = packageLock.packages?.["node_modules/sanitize-html/node_modules/htmlparser2"]
    ?? packageLock.packages?.["node_modules/htmlparser2"];
  assertVersionAtLeast(htmlparser?.version, "12.0.0");
});
