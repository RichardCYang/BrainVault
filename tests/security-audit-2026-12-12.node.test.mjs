import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { createHmac, timingSafeEqual } from "node:crypto";

process.env.NODE_ENV ??= "test";

const { iconMutationValueSchema, iconValueSchema } = await import("../src/lib/icon-value.js");
const { exportCollectionBackup, createCollectionKeys } = await import(
  "../public/encrypted-collection-crypto.js"
);
const { ApiError } = await import("../src/lib/http.js");

const readProjectFile = async (relativePath) =>
  (await readFile(new URL(`../${relativePath}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

function sliceSection(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = endMarker ? source.indexOf(endMarker, start + startMarker.length) : source.length;
  assert.ok(start >= 0 && end > start, `Missing section ${startMarker}`);
  return source.slice(start, end);
}

test("F-01: delegated collection ADMIN cannot modify or remove grants issued by the owner or another ADMIN", async () => {
  const source = await readProjectFile("src/routes/collection-sharing.routes.ts");
  const patchSection = sliceSection(
    source,
    'collectionSharingRouter.patch(\n  "/collections/:collectionId/shares/:userId"',
    'collectionSharingRouter.delete(\n  "/collections/:collectionId/shares/:userId"'
  );
  const deleteSection = sliceSection(
    source,
    'collectionSharingRouter.delete(\n  "/collections/:collectionId/shares/:userId"',
    null
  );

  assert.match(patchSection, /collaborationShareIpRateLimit,\s*collaborationShareAccountRateLimit,\s*requireRecentAuthentication,/);
  assert.match(
    patchSection,
    /if \(actor\.id !== ownerId && existing\.shared_by !== actor\.id\) \{\s*throw new ApiError\(403, "COLLECTION_GRANT_ISSUER_REQUIRED"/
  );
  assert.doesNotMatch(
    patchSection,
    /collectionSharePermissionRank\[permission\] > collectionSharePermissionRank\[existing\.permission\]/
  );

  assert.match(
    deleteSection,
    /collaborationShareIpRateLimit,\s*collaborationShareAccountRateLimit,\s*requireRecentAuthForCollectionShareRemoval,/
  );
  assert.match(
    deleteSection,
    /if \(actor\.id !== ownerId && actor\.id !== sharedUserId && actor\.id !== existing\.shared_by\) \{\s*throw new ApiError\(403, "COLLECTION_GRANT_ISSUER_REQUIRED"/
  );
});

test("F-02: all password-reauthenticated endpoints run bcrypt outside FOR UPDATE transactions and consume MFA step-up before password oracle", async () => {
  const [authSource, mfaSource] = await Promise.all([
    readProjectFile("src/routes/auth.routes.ts"),
    readProjectFile("src/routes/mfa.routes.ts")
  ]);

  assert.match(authSource, /async function precheckReauthenticationPassword\(/);
  for (const [method, routePath, stepUpAction] of [
    ["put", "/totp-ip-block-policy", "totp-ip-policy"],
    ["delete", "/totp-ip-blocks/:ipAddress", "totp-ip-unblock"],
    ["put", "/country-login-policy", "country-policy"],
    ["post", "/password", "password-change"]
  ]) {
    const start = authSource.indexOf(`authRouter.${method}(\n  "${routePath}"`);
    assert.ok(start >= 0, `Missing route ${method.toUpperCase()} ${routePath}`);
    const nextRoute = authSource.indexOf("\nauthRouter.", start + 20);
    const route = authSource.slice(start, nextRoute >= 0 ? nextRoute : undefined);
    const precheckIndex = route.indexOf("await precheckReauthenticationPassword(");
    const txIndex = route.indexOf("await transaction(async (client) =>");
    const stepUpIndex = route.indexOf(`consumeMfaStepUpIfRequired(client, user.id, authScope, stepUpToken, "${stepUpAction}"`);
    const lockoutIndex = route.indexOf("await evaluatePasswordLogin(client, user.id, passwordMatches)");
    assert.ok(precheckIndex > 0 && txIndex > precheckIndex, `${routePath}: bcrypt precheck must run before transaction`);
    assert.ok(stepUpIndex > txIndex && lockoutIndex > stepUpIndex, `${routePath}: MFA step-up must precede password decision`);
    assert.doesNotMatch(route.slice(txIndex), /await (?:verifyPassword|hashPassword)\(/);
  }

  assert.match(mfaSource, /async function precheckMfaReauthenticationPassword\(/);
  for (const [method, routePath, stepUpAction] of [
    ["post", "/totp/setup", "totp-setup"],
    ["delete", "/totp", "totp-disable"],
    ["post", "/passkeys/options", "passkey-register"],
    ["patch", "/passkeys/:id", "passkey-rename"],
    ["delete", "/passkeys/:id", "passkey-delete"]
  ]) {
    const start = mfaSource.indexOf(`mfaRouter.${method}(\n  "${routePath}"`);
    assert.ok(start >= 0, `Missing MFA route ${method.toUpperCase()} ${routePath}`);
    const nextRoute = mfaSource.indexOf("\nmfaRouter.", start + 20);
    const route = mfaSource.slice(start, nextRoute >= 0 ? nextRoute : undefined);
    const precheckIndex = route.indexOf("await precheckMfaReauthenticationPassword(");
    const txIndex = route.indexOf("await transaction(async (client) =>");
    const stepUpIndex = route.indexOf(`consumeMfaStepUpIfRequired(client, lockedUser.id, authScope, stepUpToken, "${stepUpAction}"`);
    const decisionIndex = route.indexOf("await mfaReauthenticationFailure(client, lockedUser, precheck, req)");
    assert.ok(precheckIndex > 0 && txIndex > precheckIndex, `${routePath}: bcrypt precheck must run before transaction`);
    assert.ok(stepUpIndex > txIndex && decisionIndex > stepUpIndex, `${routePath}: MFA step-up must precede password decision`);
    assert.doesNotMatch(route.slice(txIndex), /await verifyPassword\(/);
  }
});

test("F-03 & F-08: direct page share deletion fences Yjs tail under FOR UPDATE and snapshot materialization summarizes ACCORDION/TREEVIEW", async () => {
  const collabRoutes = await readProjectFile("src/routes/collaboration.routes.ts");
  const deleteShare = sliceSection(
    collabRoutes,
    'collaborationRouter.delete(\n  "/pages/:pageId/shares/:userId"',
    'collaborationRouter.post(\n  "/recovery/pages/:pageId/candidates"'
  );

  assert.match(
    deleteShare,
    /collaborationShareIpRateLimit,\s*collaborationShareAccountRateLimit,\s*\(req, res, next\) => req\.user\?\.id === req\.params\.userId \? next\(\) : requireRecentAuthentication\(req, res, next\),/
  );
  assert.match(
    deleteShare,
    /SELECT id AS max_update_id FROM page_yjs_updates WHERE page_id = \? ORDER BY id DESC LIMIT 1 FOR UPDATE/
  );
  assert.doesNotMatch(deleteShare, /SELECT MAX\(id\) AS max_update_id FROM page_yjs_updates/);

  const prepareFn = await readProjectFile("src/lib/collaboration-block-content.ts");
  assert.match(collabRoutes, /import \{ prepareBlockContent \} from "\.\.\/lib\/collaboration-block-content\.js"/);
  assert.match(prepareFn, /if \(type === "ACCORDION"\)[\s\S]*summarizeAccordionData\(getAccordionData\(metadata\)\)/);
  assert.match(prepareFn, /if \(type === "TREEVIEW"\)[\s\S]*summarizeTreeViewData\(getTreeViewData\(metadata\)\)/);
  assert.match(collabRoutes, /changedAccordionImages\(block\.type, block\.metadata, existing\?\.metadata\)/);
  assert.match(collabRoutes, /assertMaterializedAccordionImages\(addedAccordionImages, attachmentOwnerId\)/);
  const server = await readProjectFile("src/lib/collaboration-server.ts");
  assert.match(server, /assertNewAccordionImages\(validation\.newAccordionImages \?\? \[\], access\.page\.owner_id, client\.user\.id, dbClient\)/);
});

test("F-04: backup restore preserves notion_import_receipts and notion-import requires recent authentication", async () => {
  const [dataTransfer, dataRoutes] = await Promise.all([
    readProjectFile("src/lib/data-transfer.ts"),
    readProjectFile("src/routes/data.routes.ts")
  ]);

  assert.doesNotMatch(dataTransfer, /DELETE FROM notion_import_receipts/);
  const notionRoute = sliceSection(dataRoutes, 'dataRouter.post(\n  "/notion-import"', null);
  const recentIndex = notionRoute.indexOf("requireRecentAuthentication");
  const uploadIndex = notionRoute.indexOf("acceptNotionUpload");
  assert.ok(recentIndex > 0 && uploadIndex > recentIndex, "requireRecentAuthentication must run before multipart upload");
});

test("F-05 & F-06: encrypted collection write grants enforce 2h max lifetime, DELETE consumes MFA step-up, and backups omit passkey credentialId", async () => {
  const [encRoutes, mfaRoutes, encClient, appClient] = await Promise.all([
    readProjectFile("src/routes/encrypted-collection.routes.ts"),
    readProjectFile("src/routes/mfa.routes.ts"),
    readProjectFile("public/encrypted-collections.js"),
    readProjectFile("public/app.js")
  ]);

  assert.match(mfaRoutes, /"encrypted-collection-delete"/);
  assert.match(encRoutes, /const writeGrantTtlMs = 30 \* 60_000;/);
  assert.match(encRoutes, /const writeGrantMaxLifetimeMs = 2 \* 60 \* 60_000;/);
  assert.match(encRoutes, /function parseStoredKeySlots\(raw: string\): KeySlots/);
  assert.match(encRoutes, /consumeMfaStepUpIfRequired\(client, ownerId, scope, stepUpToken, "encrypted-collection-delete", id\)/);
  assert.match(encClient, /"encrypted-collection-delete"/);
  assert.match(appClient, /\["SESSION_REVOKED", "COUNTRY_LOGIN_BLOCKED", "ACCOUNT_NOT_APPROVED"\]\.includes\(data\?\.error\?\.code\)/);

  // Execute the actual writeGrant / assertWriteGrant / parseStoredKeySlots logic in isolation.
  const stripped = stripTypeScriptTypes(encRoutes)
    .replace(/^import[\s\S]*?;\r?$/gm, "")
    .replace(/^export /gm, "");
  const helperCode =
    "const writeGrantTtlMs = 30 * 60_000;\nconst writeGrantMaxLifetimeMs = 2 * 60 * 60_000;\n" +
    sliceSection(stripped, "function writeGrantMac(", "async function assertRecentAuthenticationIfNoMfa(");
  let nowMs = 1_700_000_000_000;
  const FakeDate = { now: () => nowMs };
  const { writeGrant, assertWriteGrant } = new Function(
    "createHmac",
    "timingSafeEqual",
    "hmacKeys",
    "Buffer",
    "ApiError",
    "Date",
    `${helperCode}\nreturn { writeGrant, assertWriteGrant };`
  )(createHmac, timingSafeEqual, { collectionGrant: "test-secret-for-grant-hmac" }, Buffer, ApiError, FakeDate);

  const scope = { sessionId: "ses_1", authVersion: 1, workspaceGeneration: 1 };
  const initial = writeGrant("usr_1", "col_1", scope, nowMs, nowMs).toString("base64url");
  assert.deepEqual(assertWriteGrant(initial, "usr_1", "col_1", scope), { unlockedAtMs: 1_700_000_000_000 });

  nowMs += 30 * 60_000 + 1;
  assert.throws(
    () => assertWriteGrant(initial, "usr_1", "col_1", scope),
    (err) => err instanceof ApiError && err.statusCode === 403 && err.code === "ENCRYPTED_COLLECTION_GRANT_REQUIRED"
  );
  nowMs = 1_700_000_000_000;

  // Refreshing every 25 minutes succeeds while under the 2-hour cap, then fails past 2 hours.
  let currentGrant = initial;
  for (let step = 1; step <= 4; step += 1) {
    nowMs += 25 * 60_000;
    const { unlockedAtMs } = assertWriteGrant(currentGrant, "usr_1", "col_1", scope);
    currentGrant = writeGrant("usr_1", "col_1", scope, unlockedAtMs, nowMs).toString("base64url");
  }
  nowMs += 25 * 60_000; // Total 125 minutes (> 120 minutes cap), even though idle age is only 25m (< 30m).
  assert.throws(
    () => assertWriteGrant(currentGrant, "usr_1", "col_1", scope),
    (err) => err instanceof ApiError && err.statusCode === 403 && err.code === "ENCRYPTED_COLLECTION_GRANT_REQUIRED"
  );

  // Portable backup strips passkey credentialId.
  const id = crypto.randomUUID();
  const passkey = { credentialId: "cGFzc2tleV9pZA", salt: "A".repeat(43), output: crypto.getRandomValues(new Uint8Array(32)) };
  const { key, keySlots } = await createCollectionKeys(id, "test-passphrase-12345", passkey);
  const exported = JSON.parse(await exportCollectionBackup(key, { id, revision: 1, keySlots }, { title: "Vault", notes: [] }));
  assert.equal(exported.keySlots.passkey, null);
});

test("F-07: collaboration WebSocket invalid handshakes consume per-IP budget and recheckAccess bounds concurrency", async () => {
  const serverSource = await readProjectFile("src/lib/collaboration-server.ts");
  assert.match(serverSource, /const rejectInvalidUpgradeHandshake = \(reason: string\) =>/);
  assert.match(serverSource, /this\.consumeUnauthenticatedUpgradeBudget\(`unauth\\0\$\{sourceIp\}`\)/);

  const recheckSection = sliceSection(
    serverSource,
    "private async recheckAccess()",
    "export function attachPageCollaborationServer("
  );
  assert.match(recheckSection, /const roomStatePromises = new Map/);
  assert.match(recheckSection, /const maxConcurrentRechecks = 4;/);
});

test("F-09, F-10, F-11, F-12: passkey limits, TOTP setup IP failure tracking, remote icon blocking, retention cleanup, and CLI reset cleanup", async () => {
  const [mfaRoutes, pageRoutes, retention, resetCli] = await Promise.all([
    readProjectFile("src/routes/mfa.routes.ts"),
    readProjectFile("src/routes/page.routes.ts"),
    readProjectFile("src/lib/retention.ts"),
    readProjectFile("scripts/reset-password.ts")
  ]);

  // F-09
  assert.match(mfaRoutes, /const maxPasskeysPerAccount = 20;/);
  assert.match(mfaRoutes, /"PASSKEY_LIMIT_REACHED"/);
  assert.match(mfaRoutes, /isDuplicatePasskeyEntryError\(error\)/);
  assert.match(mfaRoutes, /const totpVerifySchema = z\.object\(\{\s*setupToken: opaqueTokenSchema,/);
  const verifySection = sliceSection(
    mfaRoutes,
    'mfaRouter.post(\n  "/totp/verify"',
    'mfaRouter.delete(\n  "/totp"'
  );
  assert.match(verifySection, /recordTotpIpFailure\(lockedUser\.id, sourceIp, client\)/);

  // F-10
  assert.equal(iconValueSchema.safeParse("image:https://example.com/legacy.png").success, true);
  assert.equal(iconMutationValueSchema.safeParse("image:https://example.com/legacy.png").success, false);
  assert.match(pageRoutes, /async function assertWorkspaceBlockCapacity\(/);
  assert.match(pageRoutes, /if \(creation\.initialMarkdown\) await assertWorkspaceBlockCapacity\(client, pageOwnerId, 1\);/);
  assert.match(pageRoutes, /"INVALID_PAGE_ICON"/);

  // F-12
  for (const table of [
    "user_country_login_blocks",
    "mfa_login_sessions",
    "mfa_totp_setups",
    "mfa_step_up_sessions",
    "webauthn_challenges",
    "passkey_login_challenges",
    "user_totp_ip_blocks",
    "page_collaboration_write_leases"
  ]) {
    assert.ok(retention.includes(`DELETE FROM ${table}`), `retention.ts must prune ${table}`);
  }
  assert.match(retention, /created_at < CURRENT_TIMESTAMP\(3\) - INTERVAL \? SECOND/);
  assert.match(retention, /Math\.ceil\(env\.AUTH_MFA_ACCOUNT_WINDOW_MS \/ 1000\)/);
  assert.match(resetCli, /UPDATE user_auth_sessions SET revoked_at = CURRENT_TIMESTAMP\(3\) WHERE user_id = \? AND revoked_at IS NULL/);
  assert.match(resetCli, /DELETE FROM user_totp_ip_failures WHERE user_id = \?/);
  assert.match(resetCli, /DELETE FROM user_totp_ip_blocks WHERE user_id = \?/);
});
