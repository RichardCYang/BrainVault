-- Existing short-lived setups have no originating session and must be restarted.
ALTER TABLE mfa_totp_setups
  ADD COLUMN IF NOT EXISTS context_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL;
