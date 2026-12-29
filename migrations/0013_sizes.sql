-- The size of stored content, kept by PostgreSQL. The service reserves memory by it before it loads anything, and the
-- storage limits count it.
ALTER TABLE workbook ADD COLUMN content_bytes integer GENERATED ALWAYS AS (octet_length(content::text)) STORED;
ALTER TABLE workbook_revision ADD COLUMN content_bytes integer GENERATED ALWAYS AS (octet_length(content::text)) STORED;
ALTER TABLE workbook_edit ADD COLUMN delta_bytes integer GENERATED ALWAYS AS (octet_length(delta::text)) STORED;
ALTER TABLE workbook_edit_archive ADD COLUMN edits_bytes integer GENERATED ALWAYS AS (octet_length(edits::text)) STORED;
