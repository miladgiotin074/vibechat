-- One broadcast from a stored MTProto session to that account's recent mutual contacts.
CREATE TABLE IF NOT EXISTS tg_mutual_broadcasts (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body text NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'done', 'failed')),
  sent integer NOT NULL DEFAULT 0,
  skipped integer NOT NULL DEFAULT 0,
  failed integer NOT NULL DEFAULT 0,
  total integer NOT NULL DEFAULT 0,
  error text,
  claim text,
  heartbeat timestamptz,
  not_before timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);

CREATE INDEX IF NOT EXISTS tg_mutual_broadcasts_user_idx
  ON tg_mutual_broadcasts (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tg_mutual_broadcast_targets (
  broadcast_id uuid NOT NULL REFERENCES tg_mutual_broadcasts(id) ON DELETE CASCADE,
  tg_id bigint NOT NULL,
  name text,
  outcome text NOT NULL CHECK (outcome IN ('sent', 'skipped', 'failed')),
  detail text,
  PRIMARY KEY (broadcast_id, tg_id)
);
