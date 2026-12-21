-- Personal links: a short token in the link (?r=...) says who it was sent to.
-- Made automatically when you send a Gmail with a video in it, or by hand
-- ("Personal link" on the video page) for LinkedIn and other places.
CREATE TABLE IF NOT EXISTS recipients (
  token      TEXT PRIMARY KEY,
  video_id   TEXT NOT NULL,
  names      TEXT,          -- "Sam Lee, Jane Doe"
  emails     TEXT,          -- "sam@acme.com, jane@acme.com"
  channel    TEXT,          -- email | linkedin | other
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS recipients_video ON recipients (video_id);
-- Where each view came from.
ALTER TABLE view_log ADD COLUMN source TEXT;      -- "Email (Gmail)", "LinkedIn", ...
ALTER TABLE view_log ADD COLUMN recipient TEXT;   -- recipients.token
ALTER TABLE view_log ADD COLUMN network TEXT;     -- the viewer's network, e.g. a company or an ISP
