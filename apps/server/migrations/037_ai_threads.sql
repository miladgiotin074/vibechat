-- What the app remembers about a conversation one of its own profiles is having.
--
-- Until now it remembered nothing: every turn was the last sixteen messages and a fresh guess at
-- how friendly to be. So a profile forgot what it had been told the week before, contradicted
-- itself, and answered the hundredth «سلام» exactly as warmly as the first.
--
-- `ai_threads` is one row per conversation: how interested she is, a rolling summary of what has
-- been said, the few facts worth keeping, and — the important part — when her next turn is due.
-- The due time lives here rather than in a queue entry because a new message has to be able to move
-- it, and because it must survive a restart and a change of settings.
--
-- `ai_turns` is the log the panel reads: what was asked, what came back, how long it took.
-- `ai_openers` makes sure a profile never opens a conversation with the same man twice.

CREATE TABLE IF NOT EXISTS ai_threads (
  match_id      uuid NOT NULL,
  bot_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  peer_id       uuid NOT NULL,
  -- active: talking. fading: losing interest (slower, shorter, often silent).
  -- done: she has stopped. blocked: he blocked her, or the conversation closed.
  state         text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'fading', 'done', 'blocked')),
  -- 0–100, starts at 50 and moves with every message he sends.
  interest      smallint NOT NULL DEFAULT 50,
  -- A rolling summary of the conversation so far, written every dozen turns.
  summary       text NOT NULL DEFAULT '',
  -- The handful of things she should not forget: his name for his dog, where he works.
  facts         jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- When her next turn is due, and what kind. NULL: nothing owed.
  next_due_at   timestamptz,
  due_reason    text CHECK (due_reason IN ('reply', 'followup', 'open')),
  -- The last message of his she has seen, and the id the summary was written up to.
  last_seen_id  bigint NOT NULL DEFAULT 0,
  summarised_at bigint NOT NULL DEFAULT 0,
  replies       smallint NOT NULL DEFAULT 0,
  -- How many of his messages she has let go unanswered, in a row.
  ignored       smallint NOT NULL DEFAULT 0,
  opened_by_bot boolean NOT NULL DEFAULT false,
  followed_up   smallint NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, bot_id)
);

-- The ticker's only query: whose turn is due. Partial, so it stays the size of the work outstanding.
CREATE INDEX IF NOT EXISTS ai_threads_due_idx ON ai_threads (next_due_at) WHERE next_due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_threads_bot_idx ON ai_threads (bot_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ai_turns (
  id         bigserial PRIMARY KEY,
  bot_id     uuid NOT NULL,
  match_id   uuid,
  kind       text NOT NULL,
  model      text NOT NULL DEFAULT '',
  prompt     text,
  reply      text,
  latency_ms integer,
  error      text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_turns_bot_idx ON ai_turns (bot_id, id DESC);
CREATE INDEX IF NOT EXISTS ai_turns_age_idx ON ai_turns (created_at);

CREATE TABLE IF NOT EXISTS ai_openers (
  id         bigserial PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id     uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One profile never writes to the same man out of the blue twice.
CREATE UNIQUE INDEX IF NOT EXISTS ai_openers_pair_idx ON ai_openers (user_id, bot_id);
-- And no man hears from any of them more than once a fortnight.
CREATE INDEX IF NOT EXISTS ai_openers_user_idx ON ai_openers (user_id, created_at DESC);
