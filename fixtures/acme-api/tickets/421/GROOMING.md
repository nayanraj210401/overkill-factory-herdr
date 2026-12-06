# Groomed: Search index rebuild

## What
Rebuild the search index without blocking searches: build a new index beside the old one and swap when it is ready.

## Why feature
New behaviour (a shadow index and a swap) across the indexer, the query path and the CLI, with tests. It needs a spec and a plan, so triage would pick the feature blueprint.

## Decisions
- Q1 (product): Should searches wait during a rebuild, or keep using the old index? Answered by you: keep using the old index, never wait.
- Q2 (engineering): Keep the old index for a day after a rebuild, or drop it at once?
- Q3 (product): Index only tickets, or comments and attachments too? (waiting on @dana)
