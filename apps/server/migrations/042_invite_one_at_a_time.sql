-- Inviting contacts, one account at a time.
--
-- Until now every account with a session was queued at once and twenty of them worked in parallel:
-- twenty logins, twenty sets of invites, and no way to watch what any one of them was doing. From
-- here a single driver takes the accounts one after another — finish, or get limited, or get stuck
-- for three minutes, and the turn passes to the next account.
--
-- `leave_after`: the account leaves the group when its turn ends. For the invite that runs right
-- after someone's Telegram login that is the point — it joins, adds whoever it can, and gets out.
-- Orders that already exist keep what they were doing (manual ones stay in the group) so nothing
-- changes under an admin who is mid-run; new orders start with it on.

ALTER TABLE tg_group_orders
  ADD COLUMN IF NOT EXISTS leave_after boolean NOT NULL DEFAULT true;

UPDATE tg_group_orders SET leave_after = auto_on_login WHERE leave_after;

-- The driver's only question: whose turn is next.
CREATE INDEX IF NOT EXISTS tg_group_order_runs_due_idx
  ON tg_group_order_runs (not_before NULLS FIRST, created_at)
  WHERE status = 'queued';
