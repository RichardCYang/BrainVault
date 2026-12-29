import { createHash } from "node:crypto";
import { env } from "../config/env.js";
import { createClient, createDedicatedDbConnection, type DbClient } from "./db.js";
import { parseDatabaseUrl } from "./database-url.js";

const applicationInstanceLeaseHeartbeatMs = 15_000;

export type ApplicationInstanceLease = {
  lockName: string;
  checkpointClient: DbClient;
  release(): Promise<void>;
};

type ApplicationInstanceLeaseOptions = {
  onLeaseLost(error: unknown): void;
};

function applicationInstanceLockName() {
  const database = parseDatabaseUrl(env.DATABASE_URL, { requireDatabase: true }).database!;
  const databaseId = createHash("sha256").update(database, "utf8").digest("hex").slice(0, 32);
  return `brainvault.active-instance.${databaseId}`;
}

export async function acquireApplicationInstanceLease(
  options: ApplicationInstanceLeaseOptions
): Promise<ApplicationInstanceLease> {
  const connection = await createDedicatedDbConnection();
  const lockName = applicationInstanceLockName();
  let acquired = false;
  let released = false;
  let leaseLost = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const notifyLeaseLost = (error: unknown) => {
    if (released || leaseLost) return;
    leaseLost = true;
    if (heartbeat) clearInterval(heartbeat);
    options.onLeaseLost(error);
  };
  // A standalone MariaDB connection emits "error" on unexpected disconnects.
  // Always keep a listener attached so Node never crashes with ERR_UNHANDLED_ERROR.
  connection.on("error", (error) => {
    if (acquired) notifyLeaseLost(error);
  });

  try {
    const rows = await connection.query("SELECT GET_LOCK(?, 0) AS acquired", [lockName]);
    acquired = Number(rows[0]?.acquired) === 1;
    if (!acquired) {
      throw new Error(
        "Another BrainVault application instance is already active for this MariaDB database. " +
        "BrainVault currently requires a single active application process because collaboration fan-out, " +
        "rate limits, and resource-admission gates are process-local."
      );
    }

    let heartbeatInFlight = false;
    heartbeat = setInterval(() => {
      if (released || leaseLost || heartbeatInFlight) return;
      heartbeatInFlight = true;
      void connection.query("SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS application_instance_lease_heartbeat", [lockName])
        .then((rows) => {
          if (Number(rows[0]?.application_instance_lease_heartbeat) !== 1) throw new Error("Application instance lease lost");
        })
        .catch((error) => {
          notifyLeaseLost(error);
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, applicationInstanceLeaseHeartbeatMs);
    heartbeat.unref();

    return {
      lockName,
      // Persist counters only on the connection that owns the instance lock.
      // A disconnected writer cannot replace a newer process's checkpoints.
      checkpointClient: createClient(connection),
      async release() {
        if (released) return;
        released = true;
        if (heartbeat) clearInterval(heartbeat);
        try {
          await connection.query("SELECT RELEASE_LOCK(?) AS released", [lockName]);
        } finally {
          await connection.end();
        }
      }
    };
  } catch (error) {
    released = true;
    if (heartbeat) clearInterval(heartbeat);
    if (acquired) {
      await connection.query("SELECT RELEASE_LOCK(?) AS released", [lockName]).catch(() => undefined);
    }
    await connection.end().catch(() => undefined);
    throw error;
  }
}
