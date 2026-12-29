-- Match the exact spelling used by the editor, snapshots and portable backups.
UPDATE blocks child
JOIN blocks parent ON parent.id = child.parent_block_id AND parent.page_id = child.page_id
SET child.parent_block_id = parent.id, child.updated_at = child.updated_at
WHERE BINARY child.parent_block_id <> BINARY parent.id;

UPDATE custom_icon_page_publications pub
JOIN pages p ON p.id = pub.page_id AND p.owner_id = pub.owner_id
SET pub.page_id = p.id
WHERE BINARY pub.page_id <> BINARY p.id;

UPDATE user_navigation_collapsed_pages nav
JOIN pages p ON p.id = nav.page_id
SET nav.page_id = p.id
WHERE BINARY nav.page_id <> BINARY p.id;

-- The unique owner/name index must distinguish accents and ligatures.
ALTER TABLE tags MODIFY COLUMN name VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;
