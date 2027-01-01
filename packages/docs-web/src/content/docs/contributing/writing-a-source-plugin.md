---
title: Write a source plugin
description: Read this when you want events from a system that Archon cannot read yet to start work.
category: contributing
area: adapters
audience: [developer]
status: current
sidebar:
  order: 4
---

A source plugin turns deliveries or polls from one system into starts. Write one only when neither a [signed webhook nor a poll script](/guides/event-sources/) will do.

A source file names the plugin by the absolute path of an ES module: `"module": "/srv/archon/my-source.mjs"`. The default export is a factory:

```ts
export default function create({ sourceInstanceId, config, bindings, observingOnly }) {
  return { receive, observe, bells, kept, bindings: describe(bindings) };
}
```

The types and schemas are in [`webhook-source-plugin.ts`](https://github.com/coleam00/Archon/blob/dev/packages/workflows/src/webhook-source-plugin.ts). The bundled [Standard Webhooks plugin](https://github.com/coleam00/Archon/blob/dev/packages/adapters/src/sources/standard-webhooks/source-plugin.ts) is a small example.

## What you get

- `config`: the `config` of the source file.
- `bindings`: `{ binding, settings }` for each binding file. Only your plugin knows what `binding` may hold, apart from its `bindingId`.
- `observingOnly`: true in a process that takes no deliveries for your source. Do not require the webhook secret then.

## What you return

- `receive(request)` checks the signature and returns the receipt with the bindings it starts. A binding that matched the event but cannot map it goes in `evaluatedBindings`, with `status: 'rejected'`, a `reason` and:
  - `fault`: the part of the binding that did not fit. [Attention groups messages by it](/guides/event-sources/#when-a-message-does-not-fit-its-binding). It is `{ kind: 'input', input, field, problem }`, `{ kind: 'item', field, problem }` or `{ kind: 'wake', field, problem }`, where `problem` is `missing` or `unusable`, or `{ kind: 'checkout' }` when the event names no pull request to check out. Without it, attention says that the source did not name the field.
  - `intent`: the start as the binding configures it, without values from the event. Attention takes the workflow and the project from it.
- `kept`, if you can map a verified message again later: `{ headers, map }`. Archon then keeps a message that a binding refused, and [one command starts it](/guides/event-sources/#when-a-message-does-not-fit-its-binding) after the binding is fixed. Without `kept`, only the system sending the message again starts it.
  - `headers` names the request headers that the mapping reads, in lower case. Archon stores those and the body. Leave out every signature.
  - `map(message)` gets `{ body, headers, receivedAt }` and returns the acceptance that `receive` returned for it, by the bindings as they are now, with the same `deliveryId` and `contentDigest`. Archon calls it only for a message that `receive` verified, so do not check the signature or require the secret. It is also called when `observingOnly` is true.
- `bells: { remoteAliases }`, if a delivery can say what to read for bindings that `observe` serves. `receive` then also returns `changes`, and Archon reads those at once. Only a source with `bells` can use the [webhook address](/deployment/public-url/#the-webhook-address). When only its configuration keeps a source from having them, return `noBells` instead: why, and what to change. `archon event list` shows it.
- `observe(input)`, if the system can be polled, reads through the forge reader it is given. Return a wait in `unserved`, with a `reason`, only when none of your bindings can meet it as things stand. Archon tells the operator on that wait that it cannot end, until a read succeeds. When a binding rejects an event but a later one can still meet the wait, put it in `rejected`, which Archon only reports. Leave `rejected` out when it is empty.
- `bindings` describes every binding you were given. Archon learns what a binding starts only from here:
  - A binding you cannot run: `{ bindingId, refused: [{ path, message }] }`, where `path` names the field.
  - Any other: `{ bindingId, event, repo?, workflow, cwd, reads, delivered, unserved?, wake? }`. `reads` lists the reads that serve it. `delivered` says whether a delivery starts it. When `reads` is empty, `unserved` says why.

## Rules

- Throw from the factory only when the whole source cannot run, such as a missing secret. Refuse one bad binding in `bindings`, so the others still work.
- Name every binding in `bindings`. One you leave out is shown as not described by `archon event list`.
- Give each delivery an id that stays the same when it is sent again. Archon uses it to start work once.
- Put only the binding's own words in a `fault`, never a value from the event. Attention prints it.
- A plugin cannot choose the models or run config of a start.
- Restart `archon serve` and the wake job after you change the code.
