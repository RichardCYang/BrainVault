import net from "node:net";
import { db, transaction, type DbClient } from "./db.js";
import { recordCountryLoginBlockStrict } from "./country-login-policy.js";

export const defaultTotpIpBlockThreshold = 3;
// The MFA login session itself permits at most eight verification attempts.
// Keep the configurable threshold within that same security boundary so every
// configured value can actually be reached before the MFA session expires.
export const maxTotpIpBlockThreshold = 8;
export const minTotpIpBlockThreshold = 1;
export const totpIpBlockDurationHours = 24;

let permanentTotpIpEnforcementReady = false;

type TotpIpPolicyRow = {
  totp_ip_block_enabled: unknown;
  totp_ip_block_threshold: unknown;
};

type TotpIpFailureRow = {
  failed_attempts: unknown;
};

type TotpIpBlockRow = {
  ip_address: string;
  failed_attempts: unknown;
  blocked_at: string | Date;
  expires_at: string | Date;
};

export type TotpIpBlockPolicy = {
  enabled: boolean;
  maxAttempts: number;
};

export function normalizeTotpIpBlockEnabled(value: unknown) {
  return value === true || value === 1 || value === "1";
}

export function normalizeTotpIpBlockThreshold(value: unknown) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return defaultTotpIpBlockThreshold;
  return Math.min(maxTotpIpBlockThreshold, Math.max(minTotpIpBlockThreshold, parsed));
}

function parseIpv6Hextets(address: string): number[] | null {
  const zoneFree = address.split("%", 1)[0] ?? "";
  if (net.isIP(zoneFree) !== 6) return null;
  let normalized = zoneFree.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes(".")) {
    const ipv4 = normalized.slice(lastColon + 1);
    if (net.isIP(ipv4) !== 4) return null;
    const octets = ipv4.split(".").map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) return null;
  return groups.map((part) => Number.parseInt(part, 16));
}

export function normalizeTotpBlockIpAddress(value: unknown) {
  const rawAddress = String(value ?? "").trim();
  if (!rawAddress) return "unknown";
  if (net.isIP(rawAddress) === 4) {
    return rawAddress.split(".").map(Number).join(".");
  }
  const hextets = parseIpv6Hextets(rawAddress);
  if (!hextets) return "unknown";
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    const hi = hextets[6]!;
    const lo = hextets[7]!;
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return "::1";
  if (hextets.every((h) => h === 0)) return "::";
  const first = hextets[0]!;
  if ((first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00) {
    return hextets.map((h) => h.toString(16).padStart(4, "0")).join(":");
  }
  // Group public IPv6 hosts by their /64 network prefix so rotating /128 host
  // suffixes within a standard allocation cannot evade the per-account threshold.
  const prefix64 = `${hextets.slice(0, 4).map((h) => h.toString(16).padStart(4, "0")).join(":")}::`;
  return net.isIP(prefix64) ? prefix64 : "unknown";
}

export async function initializePermanentTotpIpEnforcement(client: DbClient = db) {
  // Verify the migration exists before the HTTP listener is opened. createApp()
  // stays test-friendly, while the normal server entry point always enables it.
  await client.queryOne<{ expires_at: string | Date }>("SELECT expires_at FROM user_totp_ip_blocks LIMIT 1");
  permanentTotpIpEnforcementReady = true;
}

export function isPermanentTotpIpEnforcementReady() {
  return permanentTotpIpEnforcementReady;
}

export function resetPermanentTotpIpEnforcementForTests() {
  permanentTotpIpEnforcementReady = false;
}

export async function isPermanentlyBlockedTotpIp(
  ipAddress: string,
  userId: string | null | undefined,
  client: DbClient = db
) {
  const normalizedIp = normalizeTotpBlockIpAddress(ipAddress);
  if (normalizedIp === "unknown" || !userId) return false;
  const row = await client.queryOne<{ blocked: number }>(
    `SELECT 1 AS blocked FROM user_totp_ip_blocks
     WHERE user_id = ? AND ip_address = ? AND expires_at > CURRENT_TIMESTAMP(3)
     LIMIT 1${client === db ? "" : " FOR UPDATE"}`,
    [userId, normalizedIp]
  );
  return Boolean(row);
}

export async function getTotpIpBlockPolicy(userId: string, client: DbClient = db): Promise<TotpIpBlockPolicy> {
  const row = await client.queryOne<TotpIpPolicyRow>(
    "SELECT totp_ip_block_enabled, totp_ip_block_threshold FROM users WHERE id = ?",
    [userId]
  );
  if (!row) return { enabled: false, maxAttempts: defaultTotpIpBlockThreshold };
  return {
    enabled: normalizeTotpIpBlockEnabled(row.totp_ip_block_enabled),
    maxAttempts: normalizeTotpIpBlockThreshold(row.totp_ip_block_threshold)
  };
}

export async function recordTotpIpFailure(userId: string, ipAddress: string, client?: DbClient) {
  const normalizedIp = normalizeTotpBlockIpAddress(ipAddress);
  if (normalizedIp === "unknown") {
    return {
      enabled: false,
      blocked: false,
      newlyBlocked: false,
      attempts: 0,
      maxAttempts: defaultTotpIpBlockThreshold
    };
  }

  const persist = async (client: DbClient) => {
    const user = await client.queryOne<TotpIpPolicyRow & { id: string }>(
      `SELECT id, totp_ip_block_enabled, totp_ip_block_threshold
       FROM users WHERE id = ? FOR UPDATE`,
      [userId]
    );
    const maxAttempts = normalizeTotpIpBlockThreshold(user?.totp_ip_block_threshold);
    const enabled = Boolean(user && normalizeTotpIpBlockEnabled(user.totp_ip_block_enabled));
    if (!enabled) {
      await client.execute(
        "DELETE FROM user_totp_ip_failures WHERE user_id = ? AND ip_address = ?",
        [userId, normalizedIp]
      );
      return { enabled: false, blocked: false, newlyBlocked: false, attempts: 0, maxAttempts };
    }

    await client.execute(
      `DELETE FROM user_totp_ip_blocks
       WHERE user_id = ? AND ip_address = ? AND expires_at <= CURRENT_TIMESTAMP(3)`,
      [userId, normalizedIp]
    );
    const existingBlock = await client.queryOne<{ failed_attempts: unknown }>(
      `SELECT failed_attempts FROM user_totp_ip_blocks
       WHERE user_id = ? AND ip_address = ? AND expires_at > CURRENT_TIMESTAMP(3) FOR UPDATE`,
      [userId, normalizedIp]
    );
    if (existingBlock) {
      return {
        enabled: true,
        blocked: true,
        newlyBlocked: false,
        attempts: Number(existingBlock.failed_attempts ?? maxAttempts),
        maxAttempts
      };
    }

    const previous = await client.queryOne<TotpIpFailureRow>(
      `SELECT failed_attempts FROM user_totp_ip_failures
       WHERE user_id = ? AND ip_address = ? FOR UPDATE`,
      [userId, normalizedIp]
    );
    // A configured permanent-block limit is cumulative for this account/IP
    // until TOTP succeeds or the owner changes the policy. This makes a
    // threshold of 3 mean the third invalid TOTP is always the blocking one,
    // rather than silently expiring failures after a rate-limit window.
    const previousAttempts = previous ? Math.max(0, Number(previous.failed_attempts ?? 0)) : 0;
    const attempts = previousAttempts + 1;

    if (attempts >= maxAttempts) {
      const inserted = await client.execute<{ affectedRows: number }>(
        `INSERT INTO user_totp_ip_blocks (user_id, ip_address, failed_attempts, expires_at)
         VALUES (?, ?, ?, DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ${totpIpBlockDurationHours} HOUR))
         ON DUPLICATE KEY UPDATE
           failed_attempts = VALUES(failed_attempts),
           blocked_at = CURRENT_TIMESTAMP(3),
           expires_at = VALUES(expires_at)`,
        [userId, normalizedIp, attempts]
      );
      const newlyBlocked = Number(inserted.affectedRows) > 0;
      await client.execute(
        "DELETE FROM user_totp_ip_failures WHERE user_id = ? AND ip_address = ?",
        [userId, normalizedIp]
      );
      if (newlyBlocked) {
        await recordCountryLoginBlockStrict(
          userId,
          normalizedIp,
          null,
          "TOTP_ATTEMPTS_EXCEEDED",
          client
        );
      }
      return { enabled: true, blocked: true, newlyBlocked, attempts, maxAttempts };
    }

    await client.execute(
      `INSERT INTO user_totp_ip_failures (user_id, ip_address, failed_attempts, last_failed_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE failed_attempts = VALUES(failed_attempts), last_failed_at = CURRENT_TIMESTAMP(3)`,
      [userId, normalizedIp, attempts]
    );
    return { enabled: true, blocked: false, newlyBlocked: false, attempts, maxAttempts };
  };
  return client ? persist(client) : transaction(persist);
}

export async function clearTotpIpFailures(
  userId: string,
  ipAddress: string,
  client: DbClient = db
) {
  const normalizedIp = normalizeTotpBlockIpAddress(ipAddress);
  if (normalizedIp === "unknown") return;
  await client.execute(
    "DELETE FROM user_totp_ip_failures WHERE user_id = ? AND ip_address = ?",
    [userId, normalizedIp]
  );
}

export async function listPermanentTotpIpBlocks(userId: string, client: DbClient = db) {
  const rows = await client.query<TotpIpBlockRow>(
    `SELECT ip_address, failed_attempts, blocked_at, expires_at
     FROM user_totp_ip_blocks
     WHERE user_id = ? AND expires_at > CURRENT_TIMESTAMP(3)
     ORDER BY blocked_at DESC, ip_address ASC
     LIMIT 500`,
    [userId]
  );
  return {
    blocks: rows.map((row) => ({
      ipAddress: row.ip_address,
      failedAttempts: Math.max(0, Number(row.failed_attempts ?? 0)),
      blockedAt: row.blocked_at,
      expiresAt: row.expires_at
    }))
  };
}
