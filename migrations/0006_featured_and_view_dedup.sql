-- LinkHub v0.6.0. Backward-compatible migration: existing visits/links remain intact.
-- Null event_key keeps legacy outbound events compatible.
ALTER TABLE settings ADD COLUMN feature_first_link INTEGER NOT NULL DEFAULT 1 CHECK (feature_first_link IN (0,1));
ALTER TABLE events ADD COLUMN event_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_event_key ON events(event_key) WHERE event_key IS NOT NULL;
-- Existing idx_events_visitor_time is retained for the short repeat-request guard.
