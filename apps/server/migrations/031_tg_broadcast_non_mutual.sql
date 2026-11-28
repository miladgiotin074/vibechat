ALTER TABLE tg_mutual_broadcasts
  ADD COLUMN IF NOT EXISTS include_non_mutual boolean NOT NULL DEFAULT false;
