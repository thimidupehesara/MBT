ALTER TABLE suggestions ADD COLUMN device_token TEXT;
ALTER TABLE suggestions ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0;
ALTER TABLE suggestions ADD COLUMN admin_reply TEXT;
ALTER TABLE suggestions ADD COLUMN replied_at TEXT;

CREATE INDEX IF NOT EXISTS idx_suggestions_device_token ON suggestions(device_token);
