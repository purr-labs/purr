CREATE TABLE installs (
  install_id TEXT PRIMARY KEY,
  login      TEXT,                     -- most recent; may be NULL
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  version    TEXT NOT NULL,
  os         TEXT NOT NULL,
  arch       TEXT NOT NULL
);
CREATE INDEX installs_last_seen ON installs (last_seen);
CREATE INDEX installs_login ON installs (login);

-- Every login an install has reported. Without this, an account switch
-- silently reassigns history to the new user and erasure-by-login can no
-- longer find the install the first user actually used.
CREATE TABLE install_logins (
  install_id TEXT NOT NULL,
  login      TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  PRIMARY KEY (install_id, login)
);
-- Capped at 8 logins per install, evicting the oldest `last_seen`: an
-- unauthenticated caller can post unlimited distinct valid logins for one
-- install, and same-day ping dedup does not bound this table.
-- Rows also expire 24 months after their OWN last_seen, independently of
-- whether the install is still active -- otherwise one day of Alice's use
-- is retained for as long as Bob keeps using the same machine.

CREATE TABLE pings (
  install_id TEXT NOT NULL,
  day        TEXT NOT NULL,
  host       TEXT NOT NULL,            -- §2.3; the day's most recent
  PRIMARY KEY (install_id, day)
);
CREATE INDEX pings_day ON pings (day);
CREATE INDEX pings_host ON pings (host);
