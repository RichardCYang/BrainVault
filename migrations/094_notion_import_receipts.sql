CREATE TABLE IF NOT EXISTS notion_import_receipts (
  user_id VARCHAR(64) NOT NULL,
  operation_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  archive_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  workspace_generation BIGINT UNSIGNED NOT NULL,
  first_page_id VARCHAR(64) NOT NULL,
  page_count INT UNSIGNED NOT NULL,
  attachment_count INT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, operation_id),
  CONSTRAINT fk_notion_import_receipts_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
