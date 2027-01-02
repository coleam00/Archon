# @archon/chat-contract

The `archon-chat/1` contract for long-lived, out-of-process chat plugins. It depends
on `@archon/provider-contract` for the symmetric NDJSON JSON-RPC peer and token
usage schema. It has no engine, database, platform SDK or server dependency.

To build a plugin with it, follow
[Write a chat plugin](../docs-web/src/content/docs/contributing/writing-a-chat-plugin.md).
This README describes the contract itself.

`serveChat(plugin, io?)` serves a `ChatPlugin`, using stdin/stdout by default.
`connectChat(io, expectedDescriptor)` initializes a host connection and checks
the live descriptor against the installed descriptor. Register `onInbound` and
`onRunAction` before calling `start()`. Close the connection to close plugin stdin;
`serveChat` drains in-flight requests and rendering before returning. Plugins own
shutdown of their platform connection after `serveChat` returns.

## Wire

| Direction | Method | Result |
| --- | --- | --- |
| Host to plugin | `initialize` (`{}`) | `ChatPluginDescriptor` |
| Host to plugin | `chat/start` (`{}`) | `{}` or RPC error `-32000` with `{retryable}` |
| Plugin to host | `chat/inbound` | Accepted or rejected (`not_allowed`) |
| Plugin to host | `chat/run_action` | Done, rejected, forbidden or refused |
| Host to plugin | `chat/send` | `{}` |
| Host to plugin | `chat/read_file` (`{id, maxBytes}`) | The file's name, type and base64 content, or `unavailable` with a message; requires `files` capability |
| Host to plugin | `chat/result_footer` | `{}`; requires `resultFooter` capability |
| Host to plugin | `chat/run_event` notification | Requires `runEvents` capability |
| Host to plugin | `chat/attention_notice` | `{conversationId?}`; requires `attentionNotices` capability, and `stallNotices` for a `stalled` notice |

All payloads have exported Zod schemas and inferred TypeScript types. Malformed
request arguments get JSON-RPC `-32602`. Malformed reply payloads reject the
affected call with `PluginProtocolError`; the connection remains usable. An
invalid initialization reply prevents connection setup and closes the peer.
Malformed JSON-RPC messages or run-event notifications fail the connection;
`closed` exposes that failure.
Rendering exceptions are contained and reported to stderr without event contents,
so a rendering failure does not disconnect chat. Start implementations can throw
`ChatStartError(message, retryable)`; unclassified start errors are non-retryable.

Plugins authenticate platform traffic and assert only `sender.platformUserId`
and an optional display name. The host owns allowlists, identity resolution and
authorization, stamps the platform from the installed descriptor, and dispatches
accepted messages without awaiting the full assistant turn. `ChatActor` contains
only `user` and `unidentified`; it is a host type, never a plugin-supplied actor.
Plugin message persistence is always owned by core.

`ChatRunEvent` is a presentation projection: workflow start, node state and terminal status with outcome and cost. Engine events and database rows stay on the host.
A terminal event or notice of a run that completed with a declared outcome carries
`completedOutcome`: `succeeded` or `failed` for a boolean outcome, or the value of a
named one. `authoredOutcome` carries the boolean form only, for plugins that predate
`completedOutcome`. 
A failed `node_state` carries `failureKind`, the kind the engine recorded for that node
(such as `schema_unmet`, the name a `retry.on_error` policy targets). A failed run's
terminal event carries the kind of the node it failed at. The value is a display string
read from the stored record, never derived from the error text; a plugin shows it as
given, including kinds added after it was built.
The host routes events only to the plugin owning the run's conversation.
An inbound message may carry the platform's `messageId`; a run the assistant starts for that
message carries it back as `triggerMessageId` on its first `workflow_started` event, so a plugin
can mark the message that started each run. A message that continues a run is not its
trigger: a later `workflow_started` of the same run carries none. The host keeps that link in memory only, so a
run whose start event follows a host restart has none.

An inbound message may name the files sent with it in `files`, each by an `id` that only the
plugin understands. The host asks for each with `chat/read_file` after it checked the sender,
when it handles the message, so the plugin downloads nothing for a stranger. The host owns
which files are allowed, where they are stored and when they go. The `message` of an
`unavailable` answer is posted in the conversation, and the assistant does not get the message.
`serveChat` fails an answer with more than `maxBytes` of content. A host from before the field
ignores `files`.

`ChatAttentionNotice` goes to an install-level route the operator configured, not to
a run's own conversation. `destination` is the route's opaque value. An `attention` notice carries the
attention wait's form (`message`, `approval`, `select` or `multi_select`), its
options (each with an optional `does`) and an optional recommendation; an option's
`value` is never sent to a plugin. `other`, when present, is one more choice, answered in the
person's own words: a control for it collects text, because the host refuses it without.
It is not in `options`; a host from before the field sends none. An `attention` notice carries `cliAnswer`: how to answer the pause from the CLI, spelled by
the host. `command` answers the pause by its ref, `see` lists the full question and every
choice, and `choices` holds each choice the pause accepts with its label, optional `does`
and whole command. A plugin shows commands whole, never cut; where it cannot fit every
choice it shows `command` and `see` and summarises the rest. `artifacts`, when the question
names files to read, holds one line of text for each: its path and the command that prints it,
or why there was nothing to read. A plugin shows each line whole or leaves it out; `see` lists
them all. A host from before either field sends none. A `terminal` notice closes a run the route was told about, with the
`conversationId` the plugin returned for that run's earlier pause notice. A `stalled`
notice says a running run's open tool calls report no progress: the node, the time of the
last progress and the tool names, never a title or command line. It is sent once per stall,
only to a plugin that declares `stallNotices`; it takes no answer, and nothing follows when
the stall clears or the run ends. A plugin that can
thread a follow-up returns `conversationId`; otherwise it returns `{}`.

Run actions are answer, resume and cancel. Answer decides an attention wait by
the ref a notice carries, with the chosen option ids (or the recommendation) and
optional text. The host refuses an answer to a pause that is no longer open.
Resume continues a paused or failed run; cancel cancels it. `RunActionResult`
carries an answer or resume and whether it resumed, a stop its executor carries
out (`stopping`, with cleanup warnings and the sub-runs it could not reach), or a
stopped live owner with cleanup warnings, cascade failures and a blocked parent.
Unexpected host operation failures should become RPC errors, not a successful
action result.

The descriptor declares retention, streaming defaults and their environment key,
an optional allowlist environment key, and optional file, footer, run-event, attention-notice
and stall-notice support.

## Splitting a reply

`splitMessage(text, limit)` splits a reply that is longer than a platform accepts into
parts of at most `limit` UTF-16 code units. A reply within `limit` comes back whole and an
empty one as no parts. Otherwise each part ends at the last paragraph break that fits, else
the last line break, else a hard cut that never splits a surrogate pair; the newlines at a cut
are dropped, and so is a blank paragraph at the start; nothing else is. A plugin that labels parts (`part 1/3`) passes its platform
limit minus room for the label. `limit` must be at least 2; a smaller one throws.

## Compatibility

Within `CHAT_PLUGIN_PROTOCOL` (`archon-chat/<n>`), changes are additive: every
message valid for the baseline shape stays valid for the current receiver.
Plugins parse host messages without rejecting unknown fields, so behavior a plugin
must honor is introduced behind a descriptor capability, as `files`, `resultFooter`,
`runEvents`, `attentionNotices` and `stallNotices` are. Removing or narrowing a field, making one
required, adding an enum value the receiver parses, or changing a field's meaning
bumps the protocol. One removal does not: an optional descriptor field that no host reads
any more. A plugin may still declare it, and the host ignores it. Two went this way:
`capabilities.defaultWorkflowDispatch` and `workflowCommand`. An older host still reads
such a field, so it refuses a plugin that declares it when a newer host wrote the plugin's
receipt; updating the plugin with the older host writes the receipt again.

`connectChat` and `inspectChat` read the protocol a plugin advertises before
parsing its descriptor. A plugin on another protocol fails with
`PluginProtocolMismatchError` from `@archon/provider-contract/plugin`, whose
message and `hostProtocol`/`pluginProtocol` fields name both versions; the host
does not restart it.

`src/fixtures/archon-chat-1-baseline.schema.json` is the baseline the promise
starts from. `compat.test.ts` sends baseline-shaped host messages to the current
plugin and current host messages to a plugin pinned to the baseline. A protocol
bump replaces the snapshot; a test fails while its protocol differs from
`CHAT_PLUGIN_PROTOCOL`.

## Conformance and schema

`runChatConformance(connect)` is exported from `@archon/chat-contract/conformance`
and returns a list of violations. The factory returns a `ChatConformanceFixture`:
a connected host, plugin-owned drivers for inbound messages and actions, a
malformed inbound driver that bypasses local validation, a next-render failure
driver, and a promise that resolves once the plugin stops. Drivers must exercise
the real transport and platform implementation; they must not fabricate results.
The `runAction` driver is optional. A plugin that offers buttons must supply it; without it
the runner skips the run-action checks and prints that it did.
The runner installs fixture host handlers for sender ids `allowed` and `denied`.
`PluginRemoteError` is exported from the conformance subpath for process-fixture
drivers that carry a remote error through a separate control channel.
It checks start success or typed failure, long sends, both sender outcomes,
invalid-params without delivery, an optional file, render-error containment, optional footer, an
optional attention notice and its terminal follow-up, an optional stall notice, and stdin closure. Each check has a bounded grace period (5 seconds by default).

Generate the language-independent schema with
`bun run generate:chat-contract-schema` from the root; verify it with
`bun run check:chat-contract-schema`. The published document's `$defs` includes
each wire payload and the JSON-RPC envelope. Package tests run with
`bun run --cwd packages/chat-contract test`.
