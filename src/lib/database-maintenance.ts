import { createHash } from "node:crypto";
import mariadb, { type Connection } from "mariadb";
import { databaseOptionsWithoutSchema, type ParsedDatabaseUrl } from "./database-url.js";

export function applicationInstanceLockName(database: string) {
  const databaseId = createHash("sha256").update(database, "utf8").digest("hex").slice(0, 32);
  return `brainvault.active-instance.${databaseId}`;
}

// The runtime account and schema may not exist yet. Hold the same named lock
// as a serving instance, on the very connection that issues every DDL statement.
// A disconnect therefore stops the work as well as releasing the lock.
export async function withDatabaseMaintenance<T>(
  admin: ParsedDatabaseUrl,
  database: string,
  work: (connection: Connection) => Promise<T>
): Promise<T> {
  const connection = await mariadb.createConnection({
    ...databaseOptionsWithoutSchema(admin),
    bigIntAsNumber: true,
    checkNumberRange: true
  });
  // The pending or next query also reports a lost standalone connection.
  connection.on("error", () => {});
  const lockName = applicationInstanceLockName(database);
  try {
    const rows = await connection.query("SELECT GET_LOCK(?, 0) AS acquired", [lockName]);
    if (Number(rows[0]?.acquired) !== 1) {
      throw new Error("Database maintenance requires exclusive access. Stop other BrainVault instances and setup jobs first.");
    }
    try {
      return await work(connection);
    } finally {
      await connection.query("SELECT RELEASE_LOCK(?) AS released", [lockName]).catch(() => undefined);
    }
  } finally {
    await connection.end().catch(() => connection.destroy());
  }
}
