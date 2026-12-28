-- An accepted edit can precede its SQL snapshot. Reserve the id for the
-- document until the snapshot commits or the entire lineage is retired.
CREATE TABLE IF NOT EXISTS pending_collaboration_blocks (
  block_id VARCHAR(64) PRIMARY KEY,
  page_id VARCHAR(64) NOT NULL,
  KEY idx_pending_collaboration_page (page_id),
  CONSTRAINT fk_pending_collaboration_page FOREIGN KEY (page_id)
    REFERENCES page_collaboration_state(page_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
