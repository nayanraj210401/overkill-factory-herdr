# Evidence

| Check | Result | When |
| --- | --- | --- |
| `npm test -- export` | PASS (11) | after S2 |
| `npm test -- upload` | FAIL | verify try 4 |
| C1: link downloads the data | PASS | after S3 |
| C2: link expires in 24 hours | PASS | after S3 |
| C3: one export at a time | PASS | after S2 |
| C4: large account | pending | |
