-- Dialog list of a stored MTProto session, captured when an admin refreshes that account.
-- Kept apart from the address book so the panel can show chats after the live call is over.
CREATE TABLE IF NOT EXISTS tg_chat_snapshots (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  chats jsonb NOT NULL,
  chat_count integer NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now()
);
