-- Meta Conversions API (src/meta_capi.ts): what Meta needs to match a later
-- server-side Purchase to the ad click behind the signup. `fbc` and `fbp` are
-- Meta's own first-party click and browser ids (the `_fbc`/`_fbp` cookies,
-- or `fbc` built from the stored fbclid); `user_agent` is the signup
-- browser's, which Meta requires on website events. No email, no IP.
-- Purely additive.
ALTER TABLE signup_attribution ADD COLUMN fbc TEXT;
ALTER TABLE signup_attribution ADD COLUMN fbp TEXT;
ALTER TABLE signup_attribution ADD COLUMN user_agent TEXT;
