-- An admin can mark a stored Telegram session as reviewed so it leaves the sessions list.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS session_reviewed_at timestamptz;
