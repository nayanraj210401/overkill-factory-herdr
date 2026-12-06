# Intent

## Goal

Rate-limit the login endpoint so one account or address cannot try passwords faster than a person could.

## Done when

- [x] Login returns 429 after 5 failed tries in 60 s, per user
- [x] Anonymous requests fall back to a per-IP limit
- [ ] The limit and window are set in config, not code
- [ ] A test covers the boundary: the 5th try passes, the 6th is refused

## Out of scope

Captcha, lockout emails and any change to the password rules.
