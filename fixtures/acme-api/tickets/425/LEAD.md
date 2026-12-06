# Lead notes for #425

- Parked: verify failed 4 times on tests/export/upload.test.ts (a timeout under the full suite; it passes alone).
- Likely cause: the shared localstack container answers slowly when suites run in parallel.
- Needs you: fix the test's isolation, raise its timeout, or skip it. Send it back with the answer and it resumes at implement.
- #430 (Audit log retention) is blocked behind this ticket.
