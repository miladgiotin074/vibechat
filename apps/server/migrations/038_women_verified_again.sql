-- Women meet no gate. Migration 032 put them behind the same «تأیید حساب» as men; that is being
-- undone, so every woman is verified again — the ones 032 un-verified, and anyone who signed up in
-- between. A woman who confirmed with Telegram keeps that (`verified_via_phone` is untouched), and
-- men are unaffected: an unverified man still gets a few messages per conversation and then the gate.
--
-- 032 stays in place: it has already run everywhere, and removing the file would not undo it.

UPDATE users
SET verified = true,
    verified_at = coalesce(verified_at, activated_at, created_at)
WHERE gender = 'female' AND NOT verified;
