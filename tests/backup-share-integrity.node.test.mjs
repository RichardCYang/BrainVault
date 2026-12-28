import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const dataTransferUrl = new URL("../src/lib/data-transfer.ts", import.meta.url);

test("complete backup includes and restores page sharing relationships", async () => {
  const source = (await readFile(dataTransferUrl, "utf8")).replace(/\r\n/g, "\n");
  const routeSource = (await readFile(new URL("../src/routes/data.routes.ts", import.meta.url), "utf8"))
    .replace(/\r\n/g, "\n");
  const clientSource = (await readFile(new URL("../public/app.js", import.meta.url), "utf8"))
    .replace(/\r\n/g, "\n");

  assert.match(source, /const pageShareSchema = z\.object\(/);
  assert.match(source, /ps\.user_id AS shared_user_id/);
  assert.match(source, /u\.username AS shared_username/);
  assert.match(source, /pageShares: snapshot\.pageShares/);
  assert.match(source, /INSERT INTO page_shares \(page_id, user_id, permission, shared_by, generation, created_at\)/);
  assert.match(source, /createId\("share"\)/);
  assert.match(source, /if \(!sharedUser \|\| !isExactBackupPageShareIdentityMatch\(share, sharedUser\)\) continue/);
  assert.match(source, /Legacy sharing grant cannot be verified against a current exact account grant/);
  assert.match(routeSource, /sharing: result\.sharing/);
  assert.match(clientSource, /shares: formatNumber\(counts\.shares \?\? 0\)/);
});

test("both kinds of grant export the issuer and restore it from the locked row", async () => {
  const source = await readFile(dataTransferUrl, "utf8");
  for (const alias of ["ps", "cs"]) {
    assert.ok(source.includes(`${alias}.shared_by AS shared_by_user_id, issuer.username AS shared_by_username`));
    assert.ok(source.includes(`issuer.id = ${alias}.shared_by`));
  }
  assert.match(source, /share\.permission, share\.sharedBy, createId\("share"\)/);
  assert.match(source, /share\.permission, share\.sharedBy, createId\("cshare"\)/);
  assert.doesNotMatch(source, /admission\.sourceKey\.startsWith\("snapshot:"\)/);
});
