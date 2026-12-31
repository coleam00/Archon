# `@archon/forge`

This package owns the contract between Archon and a forge: repository, issue and pull request identities, the operations a forge plugin serves, and the normalized events a webhook source reports.

To build a forge plugin with it, follow [Write a forge plugin](../docs-web/src/content/docs/contributing/writing-a-forge-plugin.md).

## Exports

A plugin imports these:

| Import                      | Holds                                                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| `@archon/forge`             | Identities, operation requests and results, plugin metadata, events and `parseRemoteUrl` |
| `@archon/forge/operations`  | The operation part of the above on its own                                               |
| `@archon/forge/conformance` | The suites that check a plugin's reads, writes and normalized events                     |

A process that runs plugins imports these:

| Import                        | Holds                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------- |
| `@archon/forge/host-plugins`  | Where an Archon host finds its plugins and their configuration                              |
| `@archon/forge/plugin-config` | The schema of the `forge:` block in Archon's config                                         |
| `@archon/forge/discovery`     | Finding plugins, reading their metadata and matching hosts to them                          |
| `@archon/forge/dispatch`      | Running an operation: credential choice, read retries, response checks and the audit record |

`@archon/forge/test-fixtures` serves tests in this repository only.

## Hosts, remotes and credentials

A plugin claims exact `host[:port]` values in its metadata, and an operator can map more under `forge.hosts`. A claim has no path, so a forge served under a sub-path is not supported. Dispatch selects the plugin by the remote's host, then the plugin's `resolve` turns the remote into `{host, path}`. `parseRemoteUrl` reads a URL remote and keeps an explicit default port. It does not read the `git@host:path` form.

Dispatch reads the credential from the variables the plugin or the operator names and passes it as `ARCHON_FORGE_TOKEN`. It repeats a read only when the plugin reports `unavailable`, and never repeats a write. For a run-owned caller it waits out a `rate_limited` call that applied nothing (a read, or a refused write) until the plugin's `retryAt`, at most 65 minutes, and sends it once more. A plugin chooses those kinds from a status, a header or an error code, never from message text.

## Inbound events

Forge adapters authenticate vendor deliveries, validate their payloads, and translate supported events into these schemas. Generic workflow admission does not import this package.

The maintained GitHub plugin owns the first source implementation, `normalizeGitHubWebhook`, its raw payload schemas, and its capability fixtures. Its inbound module entrypoint lives under `packages/adapters/src/forge/github/source-plugin.ts`; it exports its source capabilities and returns resolved receipts to the generic host and imports no core database or server implementation. It performs no network lookup. `@archon/forge/conformance` accepts source-owned fixtures and normalization callbacks to verify their normalized contract.

Authored selectors match exact event actions, repository and subject identity, plus the small variant-specific predicate set in `forgeEventSelectorSchema`. Input mappings accept direct fields or literals. The trigger host creates the literal binding schema with its existing workflow `jsonValueSchema`:

```ts
const bindingSchema = createForgeBindingSchema(jsonValueSchema);
```

A missing direct field rejects that binding. Source actors record forge provenance only; the trigger host separately resolves and authorizes the binding's Archon run-as identity. A label event's `actor` and a comment or review event's `author` are event facts a binding may map into inputs (`label.actor.id`, `label.actor.login`, `comment.author.id`, `comment.author.login`, `review.author.id`, `review.author.login`), so a workflow can check who acted against its own list; they never select an Archon identity.

## Outbound operations

`@archon/forge/operations` owns operation requests, results, metadata and audit payloads, re-exporting the work-item and pull-request lifecycle contract from `./lifecycle`. `@archon/forge/dispatch` executes optional plugins; generic workflow execution imports neither. The independently executable GitHub plugin in `packages/adapters/src/forge/github/plugin.ts` implements every operation through the same handshake as installed plugins.

Writes carry evidence rather than a bare failure. `workitem.create`, `workitem.labels.set`, `workitem.label.add`, `workitem.label.remove`, `workitem.assignee.add`, `workitem.assignee.remove`, `workitem.comment.upsert`, `workitem.close`, `repo.label.ensure`, `pr.create`, `pr.edit`, `pr.ready`, `pr.draft`, `pr.close` and `comment.upsert` each resolve to exactly one of four outcomes — applied and read back, refused before anything was written, applied but unverified, or unknown — so a caller can tell a refusal from a write whose fate it does not know, and never retries blindly past the last one. Dispatch checks an applied result against the request that asked for it instead of trusting the plugin's claim.

See the [forge reference](../docs-web/src/content/docs/reference/forge.md) for the CLI, trusted configuration, UTF-8 process protocol, credentials and check semantics. Run `bun run test` from this package to exercise contract, mapping and process conformance, and `bun run type-check` from the repository root to type-check it.
