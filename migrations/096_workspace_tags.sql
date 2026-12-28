-- Avoid retaining a global tag ID or exposing another workspace's first
-- use of the name. Old rows stay intact until every link has been remapped.
ALTER TABLE tags
  ADD COLUMN IF NOT EXISTS owner_id VARCHAR(64) NULL,
  DROP INDEX IF EXISTS name,
  ADD UNIQUE INDEX IF NOT EXISTS uq_tags_owner_name (owner_id, name);

INSERT INTO tags (id, owner_id, name)
SELECT CONCAT('tag_', REPLACE(UUID(), '-', '')), refs.owner_id, refs.name
FROM (
  SELECT DISTINCT p.owner_id, t.name
  FROM page_tags pt
  JOIN tags t ON t.id = pt.tag_id
  JOIN pages p ON p.id = pt.page_id
  WHERE t.owner_id IS NULL
) refs
WHERE NOT EXISTS (
  SELECT 1 FROM tags existing
  WHERE existing.owner_id = refs.owner_id AND existing.name = refs.name
);

UPDATE page_tags pt
JOIN pages p ON p.id = pt.page_id
JOIN tags old_tag ON old_tag.id = pt.tag_id AND old_tag.owner_id IS NULL
JOIN tags new_tag ON new_tag.owner_id = p.owner_id AND new_tag.name = old_tag.name
SET pt.tag_id = new_tag.id;

DELETE t FROM tags t LEFT JOIN page_tags pt ON pt.tag_id = t.id
WHERE t.owner_id IS NULL AND pt.page_id IS NULL;

ALTER TABLE tags
  MODIFY COLUMN owner_id VARCHAR(64) NOT NULL,
  ADD CONSTRAINT fk_tags_owner FOREIGN KEY IF NOT EXISTS (owner_id) REFERENCES users(id) ON DELETE CASCADE;
