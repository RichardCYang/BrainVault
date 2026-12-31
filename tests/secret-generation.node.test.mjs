import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const scriptPath = join(rootDir, "scripts", "generate-secrets.mjs");
const assignmentPattern = /^(JWT_SECRET|HMAC_ROOT_KEY|MFA_ENCRYPTION_KEY)="([A-Za-z0-9_-]+)"$/gm;

function run(args, cwd = rootDir) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8"
  });
}

function parseAssignments(contents) {
  const values = new Map();
  for (const match of contents.matchAll(assignmentPattern)) {
    values.set(match[1], match[2]);
  }
  return values;
}

function assertValidSecrets(values) {
  assert.equal(values.size, 3);
  assert.equal(new Set(values.values()).size, 3);
  for (const value of values.values()) assert.equal(Buffer.from(value, "base64url").length, 32);
}

test("secret generation prints independent 32-byte base64url values", () => {
  const result = run([]);
  assert.equal(result.status, 0, result.stderr);
  assertValidSecrets(parseAssignments(result.stdout));
});

for (const command of ["db-configure.mjs", "env-init.ts"]) {
  test(`${command} provisions three independent keys from the shipped template`, () => {
    const workDir = mkdtempSync(join(tmpdir(), "brainvault-env-"));
    try {
      writeFileSync(join(workDir, ".env.example"), readFileSync(join(rootDir, ".env.example")));
      const result = spawnSync(process.execPath, [join(rootDir, "scripts", command)], {
        cwd: workDir, input: "fixture\nfixture-password\n", encoding: "utf8"
      });
      assert.equal(result.status, 0, result.stderr);
      const contents = readFileSync(join(workDir, ".env"), "utf8");
      assert.doesNotMatch(contents, /GENERATED_BY_NPM_RUN_ENV_INIT|GENERATED_DATABASE_PASSWORD/);
      const secrets = parseAssignments(contents);
      assert.equal(new Set(secrets.values()).size, 3);
      for (const value of secrets.values()) assert.equal(Buffer.from(value, "base64url").length, 48);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
}

test("database configuration writes replacement metacharacters literally and preserves adjacent values", () => {
  const workDir = mkdtempSync(join(tmpdir(), "brainvault-db-config-"));
  try {
    const envPath = join(workDir, ".env");
    const password = "test$&$$$'end";
    writeFileSync(envPath, 'A=keep\r\nDATABASE_URL="mariadb://old:old@localhost/db"\r\nB=keep\r\n');
    const result = spawnSync(process.execPath, [join(rootDir, "scripts", "db-configure.mjs")], {
      cwd: workDir, input: "new\n" + password + "\n", encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    const url = new URL("mariadb://new@localhost/db");
    url.password = password;
    assert.equal(readFileSync(envPath, "utf8"), `A=keep\r\nDATABASE_URL="${url}"\r\nB=keep\r\n`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("--write fills placeholder values and protects existing secrets", () => {
  const workDir = mkdtempSync(join(tmpdir(), "brainvault-secret-test-"));
  const envPath = join(workDir, ".env");
  try {
    writeFileSync(
      envPath,
      'JWT_SECRET="GENERATED_BY_NPM_RUN_ENV_INIT"\nMFA_ENCRYPTION_KEY="GENERATED_BY_NPM_RUN_ENV_INIT"\nOTHER_VALUE="keep-me"\n',
      "utf8"
    );

    const first = run(["--write"], workDir);
    assert.equal(first.status, 0, first.stderr);
    const firstContents = readFileSync(envPath, "utf8");
    const firstValues = parseAssignments(firstContents);
    assertValidSecrets(firstValues);
    assert.match(firstContents, /^OTHER_VALUE="keep-me"$/m);

    const protectedRun = run(["--write"], workDir);
    assert.notEqual(protectedRun.status, 0);
    assert.match(protectedRun.stderr, /Refusing to overwrite existing secrets without --force/);
    assert.equal(readFileSync(envPath, "utf8"), firstContents);

    const forcedRun = run(["--write", "--force"], workDir);
    assert.equal(forcedRun.status, 0, forcedRun.stderr);
    const forcedValues = parseAssignments(readFileSync(envPath, "utf8"));
    assertValidSecrets(forcedValues);
    assert.notEqual(forcedValues.get("HMAC_ROOT_KEY"), firstValues.get("HMAC_ROOT_KEY"));
    assert.notEqual(forcedValues.get("JWT_SECRET"), firstValues.get("JWT_SECRET"));
    assert.notEqual(forcedValues.get("MFA_ENCRYPTION_KEY"), firstValues.get("MFA_ENCRYPTION_KEY"));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
