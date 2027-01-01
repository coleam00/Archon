## Tokens and hosted AI clients can read a run's files and log (issue 9188)

Two new operations, `runArtifacts` and `runLog`, read what a run wrote, over HTTP, MCP and chat.
`archon workflow artifacts` and `archon workflow logs` now run them.

**What changes without your doing.** A hosted AI client that is already connected over `/mcp`,
such as ChatGPT or claude.ai, can read the files and the full log of every run from now on, also
when it was allowed only `operator:read`. Nobody is asked again. A log can hold a secret that an
agent repeated.

**What to do.** If a client should not have this, an admin ends its grant. The list shows both
ids:

```bash
archon operator oauth-grant list
archon operator oauth-grant revoke --client-id <client-id> --user-id <user-id>
```

**What breaks: `workflow artifacts`**

| | Before | Now |
|---|---|---|
| `--json`, the list | `files`: a list of paths | `files`: a list of `{ path, size, modifiedAt }`. Read the paths with `jq -r '.files[].path'` |
| | `internalFiles`, and a line for it in the text | Gone. Archon's own files are not listed |
| | | `ok: true`, `kind: "listing"` and `omitted`, which is 0 on the CLI |
| `--json`, one file | `{ runId, path, content }` | Also `ok`, `kind: "file"`, `size`, `modifiedAt`, `offset`, `next` and `encoding` |
| `--json`, a file that is not UTF-8 text | Failed with exit 1 | `encoding` is `base64`, and `content` holds the bytes that way |
| The run has no folder for its files, or retention removed them | An empty list, or `unknown_artifact` for a path | The refusal `files_absent`, exit 2. An empty list now always means that the run wrote nothing |
| Where the files are is not known | Exit 1 | The refusal `location_unknown`, exit 2 |
| `--chat-project-id` | Limited the command to one project | Refused: the command reads the run its id names, in any project |

**What breaks: `workflow logs`**

| | Before | Now |
|---|---|---|
| No such run, a start that still waits, or no log | Exit 1 | A refusal, exit 2. With `--follow` or `--format` still exit 1 |
| A log that is empty | Exit 1 | Prints nothing, exit 0 |
| `--json` | Refused | One document with the log as text in `content`. Leave it out to get the JSON lines, as before |
| `--chat-project-id` | Limited the command to one project | Refused, also with `--follow` and `--format` |

**What breaks: HTTP.** `GET /api/runs/<id>/artifacts` is gone. Send `{ "run": "<id>" }` to
`POST /api/run/artifacts` instead. It answers with the same `files` and `unreadable`, and with a
refusal where the old route answered 404 or an empty list for a folder that is not there.
`GET /api/artifacts/<id>/<path>` still gives the raw bytes to a signed-in person.
