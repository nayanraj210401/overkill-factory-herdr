Limits login attempts to 5 per minute per user; the 6th gets a 429 with Retry-After.

**What changed:** `src/store/counter.ts`, `src/middleware/limit.ts`, `src/routes/login.ts`.
**Why:** the login endpoint accepted unlimited tries.
**How it was verified:** 14 tests in `tests/login.test.ts` and `tests/limit.test.ts`.
**Risk:** a shared NAT could hit the IP fallback; users with an email are keyed by email.
