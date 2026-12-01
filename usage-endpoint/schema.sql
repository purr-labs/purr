CREATE TABLE installs (
  install_id TEXT PRIMARY KEY,
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  version    TEXT NOT NULL,
  os         TEXT NOT NULL,
  arch       TEXT NOT NULL
);
CREATE INDEX installs_last_seen ON installs (last_seen);

-- Every identity an install has reported: a public github.com handle, an
-- Enterprise Managed User company signal (the shortcode), or just the host.
-- handle and company are '' when absent, not NULL: SQLite treats NULLs in a
-- composite key as distinct, so a NULL would let one identity repeat.
-- Without this table an account switch silently reassigns history to the new
-- user and erasure by handle can no longer find the install the first user
-- actually used.
CREATE TABLE install_identities (
  install_id TEXT NOT NULL,
  provider   TEXT NOT NULL,
  host       TEXT NOT NULL,
  handle     TEXT NOT NULL DEFAULT '',
  company    TEXT NOT NULL DEFAULT '',
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  PRIMARY KEY (install_id, provider, host, handle, company)
);
CREATE INDEX install_identities_handle ON install_identities (handle);
CREATE INDEX install_identities_last_seen ON install_identities (last_seen);
-- Capped at 8 rows per install, evicting named (handle or company) rows last
-- and the oldest `last_seen` first: an unauthenticated caller can post
-- unlimited distinct valid identities for one install, and same-day dedup
-- does not bound this table.
-- Because named rows outrank host rows, an install holding eight named rows has
-- no host row left: the host breakdown is a lower bound for such installs.
-- Rows also expire 24 months after their OWN last_seen, independently of
-- whether the install is still active -- otherwise one day of Alice's use
-- is retained for as long as Bob keeps using the same machine.

CREATE TABLE install_days (
  install_id TEXT NOT NULL,
  day        TEXT NOT NULL,
  PRIMARY KEY (install_id, day)
);
CREATE INDEX install_days_day ON install_days (day);
