-- Women used to be marked verified just for finishing their profile. They now meet the same
-- gate as men: a few messages per conversation, then «تأیید حساب». A woman who already confirmed
-- with Telegram keeps that, and so does every profile the app runs itself.

UPDATE users
SET verified = false, verified_at = NULL
WHERE gender = 'female'
  AND NOT is_ai
  AND NOT verified_via_phone
  AND verified;
