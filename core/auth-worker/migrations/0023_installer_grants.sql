-- THE INSTALLER'S TIME-BOUND WAY IN (src/installer.ts). Whoever holds the mind's Cloudflare
-- account writes a row here through Cloudflare's D1 API (`iterate installer`,
-- core/lib/src/cli/installer.ts), as `iterate recover` writes a ticket: that holding is the proof.
-- Only the hash of the token is kept. Times are epoch ms.
create table installer_grants (
  -- the SHA-256 of the token, in hex
  hash text primary key,
  -- who the row says made it: 'installer-command', and what else it named (a deploy run)
  made_by text not null,
  made_at integer not null,
  -- the Worker takes the token until then, and never for longer than its own limit after made_at
  expires_at integer not null,
  -- set by whoever ended it: the holder of the token, a member, or the command; null while live
  ended_at integer,
  ended_by text
);
