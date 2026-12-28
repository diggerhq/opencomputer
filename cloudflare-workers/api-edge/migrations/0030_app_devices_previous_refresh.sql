-- The refresh token a device last presented. It stays good until its
-- replacement is used, so a reply lost on the way (a laptop going to sleep)
-- does not sign the app out.
ALTER TABLE app_devices ADD COLUMN previous_refresh_hash TEXT;

CREATE INDEX IF NOT EXISTS app_devices_previous_refresh ON app_devices (previous_refresh_hash);
