# Export API

## What to build
`GET /export` builds a JSON file of the user's data, uploads it and returns a signed link that expires in 24 hours.

## How we tell it works
- **C1** the link downloads the user's data
- **C2** the link stops working after 24 hours
- **C3** one export per user at a time
- **C4** a large account does not time out the request
