-- Existing key slots have no trusted signing key. They remain readable and
-- exportable. A signed copy uses new key slots under a fresh collection ID.
ALTER TABLE encrypted_collections
  ADD COLUMN IF NOT EXISTS unlock_generation BIGINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS previous_iv BINARY(12) NULL,
  ADD COLUMN IF NOT EXISTS previous_ciphertext MEDIUMBLOB NULL,
  ADD COLUMN IF NOT EXISTS deleted_at DATETIME(3) NULL,
  ADD INDEX IF NOT EXISTS idx_encrypted_collections_deleted (deleted_at);
