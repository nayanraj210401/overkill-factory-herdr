# Groomed: Webhook retries

## What
Stop the webhook sender from retrying a delivery while the first attempt is still in flight (issue #450).

## Why feature
A change in the sender's queue with tests; it needs a spec and a plan.

## Decisions
- Retry on timeout, or only on a 5xx? Answered by you: only on a 5xx; a timeout waits for the first attempt.
