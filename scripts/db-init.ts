import "dotenv/config";
import { withDatabaseMaintenance } from "../src/lib/database-maintenance.js";
import mariadb, { type Pool } from "mariadb";
import {
  assertSecureDatabaseTransport,
  databaseOptionsWithSchema,
  parseDatabaseUrl,
  quoteIdentifier,
  quoteString
} from "../src/lib/database-url.js";

const knownInsecureDatabasePasswords = new Set(
  ["brainvault_password", "generated_database_password", "password", "change-me", "changeme"]
);

function redactInitSqlError(error: unknown) {
  if (!(error instanceof Error)) return error;
  const redactedMessage = error.message.replace(/IDENTIFIED\s+BY\s+'(?:''|[^'])*'/gi, "IDENTIFIED BY '[REDACTED]'");
  const hasSqlProperty = "sql" in error;
  if (redactedMessage === error.message && !hasSqlProperty) return error;
  const sanitized = new Error(redactedMessage);
  sanitized.name = error.name;
  sanitized.stack = error.stack?.replace(/IDENTIFIED\s+BY\s+'(?:''|[^'])*'/gi, "IDENTIFIED BY '[REDACTED]'");
  for (const key of ["code", "errno", "sqlState"] as const) {
    if (key in error) {
      (sanitized as unknown as Record<string, unknown>)[key] = (error as unknown as Record<string, unknown>)[key];
    }
  }
  return sanitized;
}

async function closePool(pool: Pool | undefined) {
  if (pool) {
    await pool.end().catch(() => undefined);
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL must be configured");
  const databaseUserHosts = (process.env.DB_USER_HOSTS ?? "localhost,127.0.0.1,::1")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);
  if (!databaseUserHosts.length || databaseUserHosts.some((host) => host.includes("%") || host.includes("_"))) {
    throw new Error("DB_USER_HOSTS must contain exact MariaDB account hosts without wildcards");
  }
  const production = process.env.NODE_ENV === "production";
  assertSecureDatabaseTransport(databaseUrl, { production, name: "DATABASE_URL" });
  if (process.env.MARIADB_ADMIN_URL) {
    assertSecureDatabaseTransport(process.env.MARIADB_ADMIN_URL, { production, name: "MARIADB_ADMIN_URL" });
  }
  const target = parseDatabaseUrl(databaseUrl, { requireDatabase: true });
  if (!target.password.trim() || knownInsecureDatabasePasswords.has(target.password.trim().toLowerCase())) {
    throw new Error("DATABASE_URL must include a strong, non-placeholder database password");
  }
  const admin = parseDatabaseUrl(process.env.MARIADB_ADMIN_URL ?? databaseUrl, { requireDatabase: false });
  const usingAdminUrl = Boolean(process.env.MARIADB_ADMIN_URL);

  let targetPool: Pool | undefined;

  try {
    await withDatabaseMaintenance(admin, target.database!, async (connection) => {
      await connection.query(
        `CREATE DATABASE IF NOT EXISTS ${quoteIdentifier(target.database!)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );
      console.log(`Database ready: ${target.database}`);

      if (usingAdminUrl) {
        for (const accountHost of databaseUserHosts) {
          const account = `${quoteString(target.user)}@${quoteString(accountHost)}`;
          await connection.query(
            `CREATE USER IF NOT EXISTS ${account} IDENTIFIED BY ${quoteString(target.password)}`
          );
          await connection.query(
            `ALTER USER ${account} IDENTIFIED BY ${quoteString(target.password)}`
          );
          await connection.query(
            `GRANT SELECT, INSERT, UPDATE, DELETE ` +
            `ON ${quoteIdentifier(target.database!)}.* TO ${account}`
          );
        }
        await connection.query(`DROP USER IF EXISTS ${quoteString(target.user)}@'%'`);
        console.log(`User ready on exact hosts: ${databaseUserHosts.join(", ")}`);
      } else {
        console.log("MARIADB_ADMIN_URL is not set. Skipped user creation/grants and used DATABASE_URL credentials.");
      }

      targetPool = mariadb.createPool({
        ...databaseOptionsWithSchema(target),
        connectionLimit: 1
      });
      await targetPool.query("SELECT 1 AS ok");
      console.log("Connection check passed.");
    });
  } catch (error) {
    console.error("MariaDB initialization failed.");
    console.error("Make sure a MariaDB server is running and DATABASE_URL points to it.");
    console.error("If the database/user does not exist yet, set MARIADB_ADMIN_URL to an admin account and rerun npm run db:init.");
    throw redactInitSqlError(error);
  } finally {
    await closePool(targetPool);
  }
}

main().catch((error) => {
  console.error(redactInitSqlError(error));
  process.exitCode = 1;
});
