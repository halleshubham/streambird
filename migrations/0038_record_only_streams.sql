-- Record only: a studio session with no platform destination. The host uses the studio (camera, guests, layouts,
-- brand kit...) and records the picture to their own computer; nothing is published and no MediaMTX path is created.
-- `record_only` marks such a stream so the studio can say "Start recording" instead of "Go live" and the stale-stream
-- logic knows there is no publisher to wait for.
-- Backward compatible: DEFAULT false, so every existing row and every insert from the previous release (which never
-- sets the column) is a normal stream. Re-running changes nothing (IF NOT EXISTS).

ALTER TABLE live_streams ADD COLUMN IF NOT EXISTS record_only BOOLEAN NOT NULL DEFAULT false;
