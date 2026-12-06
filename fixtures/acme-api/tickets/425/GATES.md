# Questions

**Grooming · answered by you:** How long should the link live? → *24 hours, as in the issue thread.*

# Decisions made for you

- Exports run as a background job; the route returns 202 and the link by email.
- The upload test needs the shared localstack container, which is slow when other suites run in parallel.
