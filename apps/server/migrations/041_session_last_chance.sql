-- The one last chance after being blocked for losing the Telegram session too often.
--
-- Being wrong about someone costs more than being lenient once: a session can break for honest
-- reasons (a reinstalled Telegram, a tidy-up of old sessions, a phone that was lost). So the block
-- message carries a button that gives the account back — once, ever, and only to the person whose
-- own Telegram chat the button is in. After that the next block is final and offers nothing.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS session_chance_used_at timestamptz;
