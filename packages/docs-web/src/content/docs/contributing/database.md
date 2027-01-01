---
title: Database changes
description: Read this when you change a table, a column or a JSON document that Archon stores.
category: contributing
area: database
audience: [developer]
sidebar:
  order: 5
---

[`migrations/000_combined.sql`](https://github.com/coleam00/Archon/blob/dev/migrations/000_combined.sql) is the schema for PostgreSQL, and its comments say what each table and column holds. SQLite gets the same tables from `packages/core/src/db/adapters/`. This page covers what those files cannot show: how versions of Archon share one database.

## Columns and tables

- Changes only add. Never rename, retype or drop what has shipped, because an older version may open the same database. A new `NOT NULL` column needs a default that is right for an older writer.
- Describe a new table with a comment directly above it. A test checks this.
- Any change to the file, also a comment, makes each PostgreSQL database apply it again once.
- A PostgreSQL table that existed and is gone is reported and not made again: `archon.lost_tables` keeps its backfill from running over the loss.
- `started_at` is when a run was created and never changes. `active_phase_started_at` is its last resume. Age is counted from `completed_at`, which every end writes and every resume clears.

## Persisted JSON

A JSON document stored in a column, a run's `metadata` key, or a file-store document is
a persisted shape like a column, and more than one binary version may read it. Such a
document is read so that a key the reader does not know is ignored, not refused. The
records below marked as kept on write-back also keep that key when a store writes them
back from what it read, so an older binary that drains, claims or updates one does not
remove what a newer one wrote.

The engine-written records read this way:

- the prepared launch in `remote_agent_resource_start_requests.launch`, including its
  `run`, `run.origin`, `execution` and lane. A version 2 launch is kept on write-back. A
  version 1 launch is converted to version 2 when it is read: the conversion drops unknown
  keys at the top level and in `run`, and keeps those in `execution` and its lane;
- the run's `origin`;
- the `checkout_handoff`, `asks_checkout`, `resource_start` and `owned_worktree` keys of
  run `metadata`, and the hand-off in `remote_agent_start_receipt_bindings.checkout_from`;
- each entry of the `archon_builds` key of run `metadata`, which a resume keeps as stored when
  it adds its own. An older binary that resumes the run adds no entry;
- the `installed_pack` of run `metadata.workflow_source`. One the reader cannot read counts
  as not recorded, and does not refuse a resume as the rest of that record does;
- the `ai_configuration` key of run `metadata`, version 1 at every level. Its provider
  defaults under `assistants` drop only the keys that provider's `run` validator reports
  as unknown; anything else the validator refuses, such as a new key inside an `anyOf` or
  `oneOf`, still refuses the record. A run that records the configuration again, such as
  a child run, records what its binary read: a key dropped as unknown is gone, while a
  provider-default key the provider's validator accepts, such as one in an open object, is
  kept as stored;
- the `tool_call_attention` key of run `metadata`, where a write by one stream keeps the
  other streams' entries as stored;
- a receipt's `source_actor`;
- the file store's request and receipt documents and the `origin` in its run documents,
  kept on write-back;
- the top-level keys of `metadata.wait`. Its nested options, recommendation and answer
  stay strict (see the table below);
- the refusal reason: the `reason` of each `refused` entry in `metadata.item_stopped` and
  of a binding row's `refusal`. A reason code the reader does not know reads as that code,
  shows as a reason this version does not know, quoting the code, and leaves the start
  refused. A `fault` of a kind it does not know reads as one its source did not name. A stop
  writer patches the stored `item_stopped` object: it changes only the part
  it means to change (the limit, one refused entry, or the hand-off files) and writes every
  other top-level key, limit field, entry and value back as stored.

Only the records marked above are held to keeping an unknown key on write-back. For any
other record, do not rely on a key the reader does not know surviving a write. Two places
where it is known to be dropped:

- The SQL run row's `origin` column is written from the known origin fields, so an
  unknown key in a launch's `run.origin` does not reach the run it starts.
- The file store drops unknown top-level keys of its run documents, and unknown keys of a
  receipt's bindings, including those inside a binding intent's `checkoutFrom`, when it
  writes the receipt back.

A record that is wrong, not merely newer, is still refused: a wrong type, a missing
required field, a `version` or discriminator value the reader does not know, or a record
that mixes two variants. An in-place launch lane that names a branch is refused. An
`asks_checkout` record that carries `refused` is a refusal whatever else it carries, and
one whose `refused` is not a reason is invalid, which also refuses the checkout. In the
SQL stores, a queued launch the reader cannot read holds its queue and is listed in attention.

So an optional field can be added to such a record without breaking an older reader,
which acts as if the field were absent. A field that cannot go into the record this way,
because its record stays strict or because an older reader must not act as if it were
absent, goes one of two other ways. Each has a limit:

- **A column of its own**, which the older binary does not read. The intent's
  `event_input_names`, `checkout_from`, `item_key`, `start_limit` and `grants_limit`
  columns are built this way, beside an intent older binaries parse strictly. The older
  binary still reads the row and carries on with its older behaviour, so this fits only a
  field whose absence is acceptable to the older binary. `checkout_pr`, the pull request a
  `checkout: pr-head` binding starts on, is a column too, and is the one exception: an
  older binary that prepares such a start runs it from the base branch, not the pull
  request's head. A start prepared by a binary that has the column is not affected,
  because its prepared launch names the head commit.
- **A new `version` of the record**, which the older binary refuses as unreadable. This
  protects only a reader that checks a version. The prepared launch has one. The run
  metadata records above do not: an added `version` key is ignored like any other
  unknown key. For the launch, a downgrade must wait until no queued request has the
  newer version and no run admitted with one is still live. An admitted run's launch is
  read on every admission on its resource, so one the older binary cannot read blocks that
  resource until the run ends.

A binary released before this rule (0.16.0 and earlier) may refuse a record above that
carries a key it does not know. A new field in one of them is safe only once every binary
that opens the database reads them this way.

These records stay strict, each for the invariant it protects:

| Record | Why it stays strict |
| --- | --- |
| `remote_agent_start_receipt_bindings.intent` | The same schema validates bindings an operator writes (trigger files, source and pack bindings), where a misspelled key must fail. Shipped binaries parse the column strictly, so a newer field goes into its own column (see `storableIntent` in `packages/core/src/db/start-receipt-writes.ts`). A pending binding whose row the binary cannot read is reported as damaged, naming its receipt and binding, and is not prepared; the host's other bindings still are. |
| The binding intents in a file-store receipt (`bindings[].intent`) | The same schema and reason as the SQL intent. The file store has no separate columns, so a binary that does not know an intent field reports that binding as damaged and does not prepare it. On a file store, a new intent field needs every binary that opens the store to know it. |
| Trigger files (`~/.archon/triggers/*.json`) | Operator-written config: a misspelled `limit` must fail, not run without a limit. |
| An answer and its answerer (`remote_agent_item_asks.answer`, the answer in `metadata.wait`, `wait_answered` event data) | The union's variants are told apart by their keys: without strictness `{ decisions, text }` would read as `{ text }`. |
| The options and recommendation in `metadata.wait` | They share their schema with workflow YAML, where a misspelled key must fail. |
| `remote_agent_state_revisions.operation` and the file store's state revisions | The patch operations are the script API's input contract. A new operation is a new `op`, which an older reader cannot apply in any case. |
| A file-store state revision's `writer` and `lease`, and its name record's `scope` | The SQL store keeps these in columns, so only the file store holds them as JSON. The scope decides which document a revision belongs to, and the lease decides which run may write it: an older reader must not ignore a field of either. The writer is part of the script API's `StateRevision` output, so its shape changes with that contract, not silently. |
| The `asks` and `waits` a returns node outputs (`returns.asks`, `returns.waits`), stored with the node's completion and read again when a resumed run completes | They are the workflow's authored output, checked against the ask and wait shapes the language defines, where a misspelled key must fail the run rather than open an ask or wait without it. A resumed run checks the stored output again at completion, so a field the resuming binary does not know fails the run there and opens none of its asks or waits. A new ask or wait field needs every binary that may resume such a run to know it. |
| `metadata.run_config` | An older binary that silently dropped a provider option would change what the run may do. |
