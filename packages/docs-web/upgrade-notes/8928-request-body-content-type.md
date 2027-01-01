## Clients that send a request body without `application/json` (PR 8928)

**What breaks.** An HTTP API call whose body has no `Content-Type`, or another one
than the route takes, is refused with a 400 that says to send `application/json`.
Before, the body was dropped without a word. Where every field is optional, the
call then succeeded as if you had sent no fields; elsewhere, the 400 named the
required fields as missing.

**What to do.** Send `Content-Type: application/json` with every JSON body. `curl -d`
sends another type unless you add `-H 'Content-Type: application/json'`. The `archon`
CLI and the web app need no change.
