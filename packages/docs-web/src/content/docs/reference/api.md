---
title: Call Archon over HTTP
description: Read this when your own program should start runs, answer questions or read Archon over HTTP.
category: reference
area: server
audience: [developer, operator]
sidebar:
  order: 6
---

`archon serve` offers everything an operator can do as an HTTP API. The running server describes that API itself, so this page has only what the description does not say: how to reach it, who you act as, and how calls, refusals and streams behave. An agent that speaks MCP uses [`/mcp`](/guides/mcp-connector/) instead.

The base address is `http://localhost:3090/api`. `PORT` changes the port, and Docker uses 3000. `GET /api/health` answers without a login.

## Find a route

`GET /api/openapi.json` is the full contract of the version you run: every route, its input, its result and, for each error status, every refusal code with its meaning. Read it from the server and not from memory.

```bash
curl -s http://localhost:3090/api/openapi.json -o openapi.json

# every route with one line about it
jq -r '.paths | to_entries[] | .key as $p | .value | to_entries[] | "\(.key) \($p)  \(.value.summary)"' openapi.json

# one route: its input, and how it can refuse
jq '.paths["/api/run/start"].post.responses | map_values(.description)' openapi.json
jq '.components.schemas.RunStartInput' openapi.json
```

You can also generate a typed client from it. Two streams, listed below, and `/mcp` are not in it.

## Say who you are

| The server has | A request without credentials | A program sends |
|---|---|---|
| No login (default) | Acts as the operator, so whoever reaches the port may do everything | Nothing, or a token to have its own name on what it writes |
| [Web login](/deployment/public-url/) | 401, except on `/api/health` and `/api/auth/` | A token |

Make one token for each program, on the machine:

```bash
archon operator token create --name my-app      # shown once
curl -s -H "Authorization: Bearer archon_op_..." http://localhost:3090/api/operator/whoami
```

- A token acts as the operator, and there is no read-only one. Keep it on your server and never in a web page. Everything it writes carries its name.
- An unknown or revoked token gets 401 on every install, also where no login is needed.
- **With web login on, a token reaches only the operator operations and the attention routes.** Conversations, credentials, a run's record (`/api/workflows/runs/...`) and `openapi.json` need the session of a signed-in person. A run's files and log are operations: `POST /api/run/artifacts` and `POST /api/run/log`. Only the raw download under `/api/artifacts/` needs the session too. Your program then learns how a run ended from the attention stream.
- `ARCHON_WEB_AUTH_HEADER` lets a proxy name the person. Read [public URL](/deployment/public-url/) before you use it.

Do not open the port to others to make a call work. See [security](/reference/security/).

## Call an operation

Whatever an operator command of the CLI does is one route, `/api/<resource>/<action>`, with the same input, result and refusals. `archon workflow cancel` is `POST /api/run/cancel`. The names are not always the command's, so look the route up. In the example, `check` stands for a workflow of your own.

- A `POST` takes one JSON object. The keys are those of the command's `--data-file`. Send `{}` when there is nothing to say.
- A `GET` takes its input in the query.
- The body has no `as`. The token's name is recorded instead.
- The files of the CLI's machine do not exist here: `config` is the settings object itself, and a long input is sent as its text.

```bash
curl -s -X POST http://localhost:3090/api/run/start \
  -H "Content-Type: application/json" \
  -d '{ "workflow": "check", "project": "my-app", "message": "Check the release" }'
```

The answer has `status` (`admitted`, `queued` or `pending`) and `runId`, which is null while a [hold](/guides/starts/#hold-new-work) keeps the start. The call does not wait for the run.

**The same call twice starts two runs.** After the refusal `start_not_prepared` the start is recorded and waits, so do not send it again. If a request was cut off, look at `GET /api/workflows/runs` and `GET /api/dashboard/starts` before you send it again. The second lists the starts that have no run yet (`waiting`), each with what it waits for in `lines`, and the open refused ones (`refused`) with the reason. When a sender may repeat itself, use a [signed webhook](/guides/event-sources/#receive-any-signed-webhook) instead: a message with the same id starts nothing new.

## Read an error

Every error is `{ "error": "<text>" }`. The text is for reading, not for parsing. When an operation refused, `refusal` stands beside it. Branch on `refusal.code`:

```json
{ "error": "No run has id '...'", "refusal": { "code": "unknown_run", "message": "No run has id '...'" } }
```

| Status | Meaning |
|---|---|
| 400 | The input does not fit |
| 401 | No login, or a bad token |
| 403 | You may not do this, or the request came from [another website](/reference/security/#requests-from-other-websites) |
| 404 | What the input names does not exist |
| 409 | The state does not allow it now |
| 415 | The body is not JSON |
| 500 with `refusal` | Part of the work was done, or could not be. The refusal says what |
| 500 without | Archon failed. The server's log has the reason |
| 503 | Archon could not look up who you are. Nothing was started. Try again |

An action on all runs of an item (`all: true`) is not one step. When it stops halfway, the error lists what was done to each run.

## Wait and answer

To work through questions, call the feed. The first call returns what is open now. The next one waits until something changes, for 240 seconds at most:

```bash
curl -s -X POST http://localhost:3090/api/attention/feed -H "Content-Type: application/json" -d '{}'
curl -s -X POST http://localhost:3090/api/attention/feed -H "Content-Type: application/json" \
  -d '{ "after": "<cursor>", "timeout": 60 }'
curl -s -X POST http://localhost:3090/api/attention/answer -H "Content-Type: application/json" \
  -d '{ "ref": "<ref>", "choose": ["approve"], "text": "Tests pass" }'
```

[Watch runs](/getting-started/operate/#what-an-entry-means) says what each entry means. Only entries of the kind `ask` take an answer. `continuation` in the reply says whether the run goes on by itself.

A run has two facts. `status` says whether it ran, and `outcome` is the workflow's own verdict, so a `completed` run can have the outcome `failed`.

## Follow a stream

These are server-sent events:

| Route | Sends |
|---|---|
| `GET /api/runs/attention/stream` | Everything that needs someone, and each run that ends. [The attention stream](/reference/attention-stream/) is its contract |
| `GET /api/stream/<conversation>` | One conversation: the reply as it is written |
| `GET /api/stream/__dashboard__` | The progress of all runs, for a live display |

```bash
curl -N http://localhost:3090/api/runs/attention/stream
```

The progress stream takes no filter: pick your run by `runId`. Each message is JSON with a `type`. `workflow_status` says that a run started, changed or ended, `dag_node` that a node did, and `heartbeat` comes every 30 seconds. `workflow_step` says that one iteration of a loop started, completed or failed, with its number in `iteration`. The loop node's own end is its `dag_node`. `starts_changed` names nothing: a start, a hold or a run may have changed, so read the lists again. It is the only message before a run begins to work, and none is kept for a client that is away. Ignore types you do not know. A message can be missed and none has the outcome, so read `GET /api/workflows/runs/<id>` when a run ends. `DagNodeSseEvent` and `WorkflowStepSseEvent` in `openapi.json` have the fields of a node's and an iteration's message.

A conversation's stream also sends JSON with a `type`. `messages_stored` says that new messages can be read at `GET /api/conversations/<id>/messages`. `warning` has a `message` to show, for example when a reply could not be saved. `conversation_lock` with `locked: false` says that the turn ended. Here too, ignore types you do not know.

## Talk to the assistant

`POST /api/conversations` makes a conversation, and `POST /api/conversations/<id>/message` sends `{ "message": "..." }`. The answer comes later, on the conversation's stream or in `GET /api/conversations/<id>/messages`.

A conversation has two ids. Paths take `conversationId`. `run/start` takes `id`, as `conversation`, to show a run's progress in that chat.
