-- Earlier versions wrote local IPv6 hosts as eight zero-padded hextets.
-- Keep active blocks and outstanding failures when moving to /64 keys.
INSERT INTO user_totp_ip_blocks (user_id, ip_address, failed_attempts, blocked_at, expires_at)
SELECT user_id, CONCAT(LEFT(ip_address, 19), '::'), MAX(failed_attempts), MAX(blocked_at), MAX(expires_at)
FROM user_totp_ip_blocks
WHERE CHAR_LENGTH(ip_address) = 39 AND ip_address REGEXP '^(f[cd]|fe[89ab])'
GROUP BY user_id, LEFT(ip_address, 19)
ON DUPLICATE KEY UPDATE
  failed_attempts = GREATEST(user_totp_ip_blocks.failed_attempts, VALUES(failed_attempts)),
  blocked_at = GREATEST(user_totp_ip_blocks.blocked_at, VALUES(blocked_at)),
  expires_at = GREATEST(user_totp_ip_blocks.expires_at, VALUES(expires_at));

DELETE FROM user_totp_ip_blocks
WHERE CHAR_LENGTH(ip_address) = 39 AND ip_address REGEXP '^(f[cd]|fe[89ab])';

INSERT INTO user_totp_ip_failures (user_id, ip_address, failed_attempts, last_failed_at)
SELECT user_id, CONCAT(LEFT(ip_address, 19), '::'), LEAST(SUM(failed_attempts), 65535), MAX(last_failed_at)
FROM user_totp_ip_failures
WHERE CHAR_LENGTH(ip_address) = 39 AND ip_address REGEXP '^(f[cd]|fe[89ab])'
GROUP BY user_id, LEFT(ip_address, 19)
ON DUPLICATE KEY UPDATE
  failed_attempts = GREATEST(user_totp_ip_failures.failed_attempts, VALUES(failed_attempts)),
  last_failed_at = GREATEST(user_totp_ip_failures.last_failed_at, VALUES(last_failed_at));

DELETE FROM user_totp_ip_failures
WHERE CHAR_LENGTH(ip_address) = 39 AND ip_address REGEXP '^(f[cd]|fe[89ab])';
