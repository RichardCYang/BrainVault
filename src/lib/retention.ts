import { env } from "../config/env.js";
import { db } from "./db.js";

let tagCursor = "";
export const deletedCommentRetentionDays = 30;
export const deletedCollectionRetentionDays = 30;
export const loginHistoryRetentionMonths = 13;

export async function pruneExpiredWorkspaceRecords() {
  await db.execute(
    `DELETE FROM encrypted_collections WHERE deleted_at <= CURRENT_TIMESTAMP(3) - INTERVAL ? DAY
     ORDER BY deleted_at LIMIT 32`, [deletedCollectionRetentionDays]
  );
  await db.execute(
    `DELETE FROM user_login_attempts WHERE attempted_at < CURRENT_TIMESTAMP(3) - INTERVAL ? MONTH
     ORDER BY attempted_at LIMIT 500`, [loginHistoryRetentionMonths]
  );
  await db.execute(
    `DELETE FROM user_country_login_blocks WHERE blocked_at < CURRENT_TIMESTAMP(3) - INTERVAL ? MONTH
     ORDER BY blocked_at, id LIMIT 500`, [loginHistoryRetentionMonths]
  );
  await db.execute(
    `DELETE FROM page_comment_deletions WHERE deleted_at < CURRENT_TIMESTAMP(3) - INTERVAL ? DAY
     ORDER BY deleted_at LIMIT 500`, [deletedCommentRetentionDays]
  );
  // Preserve recently created MFA login sessions past their 5-minute token TTL so
  // replacement sessions still carry failed_attempts across the lockout window.
  await db.execute(
    `DELETE FROM mfa_login_sessions
     WHERE expires_at <= CURRENT_TIMESTAMP(3) AND created_at < CURRENT_TIMESTAMP(3) - INTERVAL ? SECOND
     ORDER BY expires_at LIMIT 500`, [Math.ceil(env.AUTH_MFA_ACCOUNT_WINDOW_MS / 1000)]
  );
  await db.execute(
    `DELETE FROM mfa_totp_setups WHERE expires_at <= CURRENT_TIMESTAMP(3)
     ORDER BY expires_at LIMIT 500`
  );
  await db.execute(
    `DELETE FROM mfa_step_up_sessions WHERE expires_at <= CURRENT_TIMESTAMP(3)
     ORDER BY expires_at LIMIT 500`
  );
  await db.execute(
    `DELETE FROM webauthn_challenges WHERE expires_at <= CURRENT_TIMESTAMP(3)
     ORDER BY expires_at LIMIT 500`
  );
  await db.execute(
    `DELETE FROM passkey_login_challenges WHERE expires_at <= CURRENT_TIMESTAMP(3)
     ORDER BY expires_at LIMIT 500`
  );
  await db.execute(
    `DELETE FROM user_totp_ip_blocks WHERE expires_at <= CURRENT_TIMESTAMP(3)
     ORDER BY expires_at LIMIT 500`
  );
  await db.execute(
    `DELETE FROM page_collaboration_write_leases WHERE expires_at <= CURRENT_TIMESTAMP(6)
     ORDER BY expires_at LIMIT 500`
  );
  const tags = await db.query<{ id: string }>("SELECT id FROM tags WHERE id > ? ORDER BY id LIMIT 256", [tagCursor]);
  if (tags.length) {
    // Recheck references at deletion, including links added after the scan.
    await db.execute(
      `DELETE FROM tags WHERE id IN (${tags.map(() => "?").join(", ")})
       AND NOT EXISTS (SELECT 1 FROM page_tags pt WHERE pt.tag_id = tags.id)`, tags.map((tag) => tag.id)
    );
  }
  tagCursor = tags.length === 256 ? tags[tags.length - 1].id : "";
}
