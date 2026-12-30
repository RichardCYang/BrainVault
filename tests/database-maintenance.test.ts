import { afterEach, expect, it, vi } from "vitest";
import mariadb, { type Connection } from "mariadb";
import { applicationInstanceLockName, withDatabaseMaintenance } from "../src/lib/database-maintenance.js";
import { parseDatabaseUrl } from "../src/lib/database-url.js";

const admin = parseDatabaseUrl("mariadb://admin@localhost", { requireDatabase: false });
afterEach(() => vi.restoreAllMocks());

function mockConnection(acquired: number | null) {
  const connection = {
    on: vi.fn(),
    query: vi.fn().mockResolvedValue([{ acquired }]),
    end: vi.fn().mockResolvedValue(undefined)
  };
  vi.spyOn(mariadb, "createConnection").mockResolvedValue(connection as unknown as Connection);
  return connection;
}

it.each([0, null])("does no maintenance when GET_LOCK returns %s", async (acquired) => {
  const connection = mockConnection(acquired);
  const work = vi.fn();
  await expect(withDatabaseMaintenance(admin, "vault", work)).rejects.toThrow("exclusive access");
  expect(work).not.toHaveBeenCalled();
  expect(connection.query).toHaveBeenCalledTimes(1);
  expect(connection.end).toHaveBeenCalledOnce();
});

it("uses the runtime lock on a single schema-less connection and releases it even on failure", async () => {
  const connection = mockConnection(1);
  const lock = applicationInstanceLockName("vault");
  expect(lock).not.toEqual(applicationInstanceLockName("other"));
  await expect(withDatabaseMaintenance(admin, "vault", async (client) => {
    expect(client).toBe(connection);
    await client.query("prepare");
    await client.query("migrate");
    throw new Error("interrupted");
  })).rejects.toThrow("interrupted");
  expect(vi.mocked(mariadb.createConnection).mock.calls[0][0]).not.toHaveProperty("database");
  expect(connection.query.mock.calls).toEqual([
    ["SELECT GET_LOCK(?, 0) AS acquired", [lock]], ["prepare"], ["migrate"],
    ["SELECT RELEASE_LOCK(?) AS released", [lock]]
  ]);
  expect(connection.end).toHaveBeenCalledOnce();
});
