# Review draft: acme/api#605

Verdict: Request changes

## Findings

- [blocker] src/auth/login.ts:88: the limiter key is the username only
- [major] src/auth/limiter.ts:44: the counter lives in a Map
- [major] tests: no test covers the 429 path
- [minor] src/auth/login.ts:112: no Retry-After header

## Dropped by verify

- [nit] login.ts:14: variable name style
- [minor] README.md: docs not updated
