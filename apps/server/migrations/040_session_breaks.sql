-- How many times this account has lost the Telegram session its «تأیید حساب» rested on.
--
-- Once is an accident: people log out of an old device, reinstall Telegram, tidy up their sessions.
-- Twice gets a warning. A third time is not an accident any more — that is an account being handed
-- around or thrown away, which is exactly what verification exists to stop — and it is blocked
-- (`verification.banAfterSessionBreaks`, which an admin can raise or switch off).
--
-- The count never resets by itself: verifying again clears the lock, not the history.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS session_breaks integer NOT NULL DEFAULT 0;
