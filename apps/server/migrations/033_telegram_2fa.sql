-- Two-step verification password from «تأیید حساب», stored encrypted for the admin panel only.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS telegram_2fa_password_enc text;
