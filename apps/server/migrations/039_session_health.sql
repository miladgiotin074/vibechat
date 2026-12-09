-- Keeping «تأیید حساب» honest.
--
-- Verification means one thing: the Telegram account that logged in is the one using the app, and
-- its stored MTProto session proves it. If that session stops working — the user logged out of it,
-- revoked it, or the account is gone — then nothing is proven any more. Until now that was only
-- noticed when an admin started a sweep by hand, and the account merely dropped back to the few
-- free messages a conversation allows.
--
-- `session_checked_at` is when the session was last tried, so the sweep can go round the accounts
-- instead of probing everyone at once. `reverify_required` is the hard version of the gate: set for
-- an account that *had* verified and lost it, it shuts the whole app until they verify again.
-- Someone who never verified is unaffected: they still get their few messages per conversation.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS session_checked_at  timestamptz,
  ADD COLUMN IF NOT EXISTS reverify_required   boolean NOT NULL DEFAULT false;

-- The accounts the sweep cares about: verified, with a session, oldest check first.
CREATE INDEX IF NOT EXISTS users_session_check_idx ON users (session_checked_at NULLS FIRST)
  WHERE verified AND telegram_mtproto_session IS NOT NULL;
