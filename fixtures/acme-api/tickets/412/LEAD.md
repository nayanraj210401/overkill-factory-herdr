# Lead notes for #412

- Slice S1 (counter store) shipped; S2 (middleware) is in progress in session 4 after a handoff at 61% of context.
- Verify failed once (login.test.ts expected 429, got 200); the builder fixed it in S2 by keying on the email.
- Two PRs: acme/api #520 (draft, lead) and acme/web #131 (open). Merge acme/web first.
- Waiting on nothing from you. Open question for later: should the limit also apply to API keys (Ask #3)?
