-- One row per counted view, so a viewer who reloads is not counted (or emailed) twice,
-- and so the owner can later see where views came from.
CREATE TABLE IF NOT EXISTS view_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id   TEXT NOT NULL,
  viewer     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  place      TEXT,
  device     TEXT
);
CREATE INDEX IF NOT EXISTS view_log_video ON view_log (video_id, viewer, created_at);
