-- Who each profile is, kept apart from the free text an admin types in `persona`.
--
-- `traits` is the profile's facts and habits as the prompt needs them (where she lives, what
-- she does, what bores her, what she will not talk about). `style` is how she writes — message
-- length, whether she uses emoji at all, how much punctuation — which used to be one blanket rule
-- for every profile, so they all sounded like the same person. `schedule` is her own hours, in
-- Tehran time (see modules/ai/schedule.ts). `seed` keeps anything random about her stable across
-- restarts.
--
-- (`traits` rather than `character`, which is also the name of a SQL type.)
--
-- All four are empty to begin with: an empty object means «derive it», which is what the code does
-- for every profile made before today.

ALTER TABLE ai_bots
  ADD COLUMN IF NOT EXISTS traits    jsonb   NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS style     jsonb   NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS schedule  jsonb   NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS seed      integer NOT NULL DEFAULT floor(random() * 1000000000);
