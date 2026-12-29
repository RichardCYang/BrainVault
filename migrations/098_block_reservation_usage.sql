-- This ledger lives as long as the backup ownership map, including across a
-- workspace restore. Deleting live blocks cannot release historical IDs.
CREATE TABLE IF NOT EXISTS workspace_block_reservation_usage (
  owner_id VARCHAR(64) NOT NULL PRIMARY KEY,
  reserved_count BIGINT UNSIGNED NOT NULL,
  CONSTRAINT fk_block_reservation_usage_owner FOREIGN KEY (owner_id)
    REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO workspace_block_reservation_usage (owner_id, reserved_count)
SELECT owner_id, COUNT(*) FROM backup_resource_owners WHERE kind = 'block' GROUP BY owner_id
ON DUPLICATE KEY UPDATE reserved_count = VALUES(reserved_count);
