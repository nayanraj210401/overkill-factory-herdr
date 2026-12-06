# Story

## What it does

- Adds a per-user attempt limiter to the delivery route
- Retries after a 429 with backoff

## What it does not do

- No IP limit, no persistence
