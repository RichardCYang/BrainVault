import mariadb, { type Connection, type Pool } from "mariadb";
import { databaseUserHosts, env } from "../config/env.js";
import {
  databaseOptionsWithSchema,
  parseDatabaseUrl,
  quoteIdentifier,
  quoteString
} from "./database-url.js";
import { ensureSchema } from "./schema.js";

function redactBootstrapSqlError(error: unknown) {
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

async function ensureDatabase(connection: Connection) {
  const target = parseDatabaseUrl(env.DATABASE_URL, { requireDatabase: true });
  const usingAdminUrl = Boolean(env.MARIADB_ADMIN_URL);

  let targetPool: Pool | undefined;

  try {
    await connection.query(
      `CREATE DATABASE IF NOT EXISTS ${quoteIdentifier(target.database!)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );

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
      await connection.query(
        `DROP USER IF EXISTS ${quoteString(target.user)}@'%'`
      );
    }

    targetPool = mariadb.createPool({
      ...databaseOptionsWithSchema(target),
      connectionLimit: 1
    });
    await targetPool.query("SELECT 1 AS ok");
  } catch (error) {
    throw redactBootstrapSqlError(error);
  } finally {
    await closePool(targetPool);
  }
}

export async function bootstrapDatabase() {
  const schema = await ensureSchema(ensureDatabase);
  return {
    database: parseDatabaseUrl(env.DATABASE_URL, { requireDatabase: true }).database!,
    createdUserOrGrants: Boolean(env.MARIADB_ADMIN_URL),
    schema
  };
}
