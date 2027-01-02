---
title: Write a chat plugin
description: Read this when you connect another chat platform to Archon with a plugin.
sidebar:
  order: 2
---

A chat plugin lets people and agents talk to Archon from a chat platform other than Slack. It is a process that the Archon server starts and keeps running. This guide builds a small one for an invented platform, Example Chat, checks it with the conformance suite, publishes it and loads it into a server.

You need [Bun](https://bun.sh) and Git. The contract is TypeScript, but the protocol is JSON-RPC over stdin and stdout, so a plugin can be written in any language from the [generated schema](https://github.com/coleam00/Archon/blob/dev/packages/chat-contract/schema/chat-contract.schema.json).

The maintained Slack plugin, [`packages/chat-slack`](https://github.com/coleam00/Archon/tree/dev/packages/chat-slack), is the full-size example. It uses only this contract and Slack's own library.

## What Archon decides for you

The host is the Archon server that runs your plugin. Do not repeat these decisions in the plugin:

| Question | Who decides |
| --- | --- |
| Who may talk to Archon | The host reads the allowlist variable your descriptor names and checks every message and run action. |
| Which Archon user a sender is | The host maps your platform's user id to an Archon user. |
| Who may act on a run | The host allows the run's starter or an admin. |
| Message order in a conversation | The host handles one message at a time for each conversation. |
| History and sessions | The host stores them. The plugin stores no messages. |
| Restarts | The host restarts a plugin that exits or reports a retryable start failure, waiting longer after each failure. |

The contract package also gives you `splitMessage`, for replies longer than your platform accepts.

Your plugin connects to the platform, passes on who wrote what, and posts replies.

A chat plugin has no webhook intake on Archon's port yet, so it must open the connection itself, for example with a WebSocket or polling. Nor can it bind a repository to a conversation or ask for issue and pull request isolation. [Issue 6920](https://github.com/coleam00/Archon/issues/6920) adds these.

## Get the contract

`@archon/chat-contract` is not published to npm. Until it is, copy it and the one Archon package it depends on, `@archon/provider-contract`, from the Archon repository into your own. `main` is the latest release:

```sh
git clone --depth 1 --branch main https://github.com/coleam00/Archon.git archon-src
mkdir -p archon-chat-example/vendor archon-chat-example/src
cp -R archon-src/packages/chat-contract archon-src/packages/provider-contract archon-chat-example/vendor/
git -C archon-src rev-parse HEAD > archon-chat-example/vendor/ARCHON_COMMIT
cd archon-chat-example
```

Commit `vendor/`. To update the contract, replace both directories from a newer release.

The workspace entry in `package.json` makes the copies resolve under their own names:

```json title="package.json"
{
  "name": "archon-chat-example",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "workspaces": ["vendor/*"],
  "dependencies": { "@archon/chat-contract": "workspace:*", "zod": "^4" },
  "devDependencies": { "@types/bun": "latest", "typescript": "^5" }
}
```

```json title="tsconfig.json"
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022"],
    "types": ["bun"],
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "resolveJsonModule": true
  },
  "include": ["src", "conformance.test.ts"]
}
```

```sh
bun install
```

## Write the plugin

A plugin is a descriptor, a `start` that connects, and a `send` that posts:

```ts title="src/plugin.ts"
import {
  ChatStartError,
  splitMessage,
  type ChatContext,
  type ChatPlugin,
  type ChatPluginDescriptor,
  type ChatSend,
} from '@archon/chat-contract';
import { z } from 'zod';

const MESSAGE_LIMIT = 4000;

export const descriptor = {
  protocol: 'archon-chat/1',
  id: 'example',
  displayName: 'Example Chat',
  version: '0.1.0',
  capabilities: {},
  policy: { workspaceRetention: 'age-based' },
  allowlist: { envVar: 'EXAMPLE_CHAT_ALLOWED_USER_IDS' },
} satisfies ChatPluginDescriptor;

/** What the platform sends: a message in a room, or a click on "cancel run". */
const platformEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message'),
    room: z.string(),
    user: z.string(),
    name: z.string().optional(),
    text: z.string(),
  }),
  z.object({ type: z.literal('cancel'), room: z.string(), user: z.string(), runId: z.string() }),
]);

export class ExampleChatPlugin implements ChatPlugin {
  readonly descriptor = descriptor;
  private socket?: WebSocket;
  private stopping = false;

  async start(ctx: ChatContext): Promise<void> {
    const url = process.env.EXAMPLE_CHAT_URL;
    const token = process.env.EXAMPLE_CHAT_TOKEN;
    if (!url || !token)
      throw new ChatStartError('EXAMPLE_CHAT_URL and EXAMPLE_CHAT_TOKEN are required', false);
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    this.socket = socket;
    socket.onmessage = event => {
      this.receive(ctx, String(event.data)).catch((error: unknown) => {
        // The name only: an error's message can hold a credential or what a user wrote.
        console.error(`receive failed: ${error instanceof Error ? error.name : 'Error'}`);
      });
    };
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onclose = () => reject(new ChatStartError('Example Chat is unreachable', true));
    });
    // A lost connection ends the process, and the host restarts it with backoff.
    socket.onclose = () => {
      if (!this.stopping) process.exit(1);
    };
  }

  async send({ conversationId, text }: ChatSend): Promise<void> {
    for (const part of splitMessage(text, MESSAGE_LIMIT)) this.post(conversationId, part);
  }

  stop(): void {
    this.stopping = true;
    this.socket?.close();
  }

  private async receive(ctx: ChatContext, data: string): Promise<void> {
    const event = platformEventSchema.parse(JSON.parse(data));
    const sender = { platformUserId: event.user };
    if (event.type === 'message') {
      await ctx.inbound({
        conversationId: event.room,
        text: event.text,
        sender: { ...sender, displayName: event.name },
      });
      return;
    }
    const answer = await ctx.runAction({ action: 'cancel', runId: event.runId, sender });
    if (answer.status === 'forbidden' || answer.status === 'refused')
      this.post(event.room, answer.message, event.user);
  }

  /** With `onlyTo`, Example Chat shows the message to that user and nobody else. */
  private post(room: string, text: string, onlyTo?: string): void {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('Example Chat is not connected');
    this.socket.send(JSON.stringify({ room, text, onlyTo }));
  }
}
```

### The descriptor

The descriptor tells the host what the plugin is. `archon plugin add` records it, and the server refuses a plugin whose descriptor later differs, so it must not depend on the environment.

- `id` is the platform's name in Archon: lowercase words joined by hyphens. `RESERVED_CHAT_PLATFORMS` in [`descriptor.ts`](https://github.com/coleam00/Archon/blob/dev/packages/chat-contract/src/descriptor.ts) lists the ids you cannot use.
- `capabilities` declares the optional operations the plugin implements; an empty object declares none. A workflow started from a conversation always returns the conversation at once: the run works in that conversation's checkout, posts its questions and progress there, and ends with a result card. A descriptor from an older plugin may still carry `capabilities.defaultWorkflowDispatch` or `workflowCommand`; the host ignores both.
- `workspaceRetention` says whether Archon may clean up this platform's worktrees by age (`age-based`) or keeps them (`retain`).
- `allowlist.envVar` names the variable that holds the allowed user ids, separated by commas.

Always declare an allowlist. Without one, anyone who can reach the bot can use Archon. The host reads the variable this way:

| Value | Who is admitted |
| --- | --- |
| Unset or blank | Everyone |
| `u1,u2` | Only those ids, matched exactly |
| Set, but with no valid entry, such as `,` | Nobody, and the server logs `chat.allowlist_no_valid_entry` |

The host returns `rejected` for a sender who is not admitted. The example stays silent then, so a stranger learns nothing.

### Start

Read credentials in `start`, not when the process begins. Installation starts the plugin without credentials to read its descriptor.

Throw `ChatStartError(message, retryable)` when you cannot start. Pass `false` for something the operator must fix, such as a missing token: the host stops trying until the server restarts. Pass `true` for an outage. Any other error counts as not retryable.

### Receive

`conversationId` is yours to choose. Archon sends replies back to the same value, so put in it what `send` needs to find the place, such as a channel and a thread. `platformUserId` must be the platform's stable, authenticated user id, never a display name: the allowlist and the user's identity depend on it.

`inbound` returns when the host accepts the message. The reply comes later through `send`.

Pass the platform's id for the message as `messageId` when you render run events against it, such as a reaction on the message that started a run. A run the assistant starts for the message carries it back as `triggerMessageId` on its first `workflow_started` event. A message that continues a run, such as a typed answer, is not its trigger, and a `workflow_started` event without the field keeps the trigger you already have for that run.

Pass the text on whole. Archon's agent reads what the user means, so do not look for commands or intent in it.

### Send

`splitMessage(text, limit)` cuts at a paragraph, then at a line, and never inside a character pair. `limit` counts UTF-16 code units. If you label the parts, such as `part 1/3`, pass a smaller limit to leave room.

Throw if a message could not be posted. The host stops waiting after 30 seconds, and restarts the plugin after two timeouts in a row.

## Serve the process

```ts title="src/main.ts"
#!/usr/bin/env bun
import { serveChat } from '@archon/chat-contract';
import { ExampleChatPlugin } from './plugin';

const plugin = new ExampleChatPlugin();
try {
  await serveChat(plugin);
} finally {
  plugin.stop();
}
```

`serveChat` returns when the host closes stdin. Close your platform connection then, so the process can exit. Stdout carries the protocol, so never write to it. The host discards stderr, so nobody sees what you log there in production.

Check the handshake:

```sh
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' | bun src/main.ts
```

It prints one line with your descriptor as `result`, and exits.

## Prove conformance

The suite acts as the host. You supply a fake platform and functions that make something happen on it. This test starts the real process and reads the host's answers from the pipes between them, so the plugin needs no test code:

```ts title="conformance.test.ts"
import { expect, test } from 'bun:test';
import {
  chatInboundResponseSchema,
  chatRunActionResponseSchema,
  connectChat,
} from '@archon/chat-contract';
import {
  PluginRemoteError,
  runChatConformance,
  type ChatConformanceFixture,
} from '@archon/chat-contract/conformance';
import type { ServerWebSocket } from 'bun';
import { descriptor } from './src/plugin';

// PLUGIN_BINARY runs the same suite against a compiled executable.
const command = process.env.PLUGIN_BINARY
  ? [process.env.PLUGIN_BINARY]
  : [process.execPath, `${import.meta.dir}/src/main.ts`];

/** A fake Example Chat: it accepts one socket and records what the plugin posts. */
function fakePlatform() {
  let client: ServerWebSocket | undefined;
  const posted: { room: string; text: string }[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      open(socket) {
        client = socket;
      },
      message(_socket, data) {
        posted.push(JSON.parse(String(data)));
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}`,
    posted,
    emit: (event: object) => client?.send(JSON.stringify(event)),
    stop: () => server.stop(true),
  };
}

/** Pass newline-delimited JSON through `edit`, which may return a changed message. */
function tap(edit: (message: any) => unknown): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines)
        controller.enqueue(encoder.encode(`${JSON.stringify(edit(JSON.parse(line)))}\n`));
    },
  });
}

async function connect(platform: ReturnType<typeof fakePlatform>): Promise<ChatConformanceFixture> {
  const child = Bun.spawn(command, {
    env: { ...process.env, EXAMPLE_CHAT_URL: platform.url, EXAMPLE_CHAT_TOKEN: 'placeholder' },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  });

  // The plugin's next request, and the host's answer to it as the plugin receives it.
  let pending: { id?: unknown; corrupt: boolean; settle: (reply: any) => void } | undefined;
  const fromPlugin = tap(message => {
    if (!pending || pending.id !== undefined || !message.method) return message;
    pending.id = message.id;
    return pending.corrupt ? { ...message, params: { ...message.params, sender: {} } } : message;
  });
  const toPlugin = tap(message => {
    if (pending?.id !== undefined && !message.method && message.id === pending.id) {
      pending.settle(message);
      pending = undefined;
    }
    return message;
  });
  async function exchange(event: object, corrupt = false): Promise<unknown> {
    const reply = new Promise<any>(settle => {
      pending = { corrupt, settle };
    });
    platform.emit(event);
    const { error, result } = await reply;
    if (error) throw new PluginRemoteError(error.code, error.message, error.data);
    return result;
  }

  void toPlugin.readable.pipeTo(
    new WritableStream({
      async write(chunk) {
        child.stdin.write(chunk);
        await child.stdin.flush();
      },
      async close() {
        await child.stdin.end();
      },
    })
  );
  const chat = await connectChat(
    { readable: child.stdout.pipeThrough(fromPlugin), writable: toPlugin.writable },
    descriptor
  );
  return {
    chat,
    inbound: async ({ conversationId, text, sender }) =>
      chatInboundResponseSchema.parse(
        await exchange({ type: 'message', room: conversationId, user: sender.platformUserId, text })
      ),
    runAction: async ({ runId, sender }) =>
      chatRunActionResponseSchema.parse(
        await exchange({ type: 'cancel', room: 'fixture', user: sender.platformUserId, runId })
      ),
    malformedInbound: () =>
      exchange({ type: 'message', room: 'fixture', user: 'allowed', text: 'fixture' }, true),
    failNextRunEvent: () => Promise.reject(new Error('runEvents is not declared')),
    stopped: child.exited.then(code => {
      if (code !== 0) throw new Error(`the plugin exited with ${code}`);
    }),
  };
}

test('the plugin process conforms', async () => {
  const platform = fakePlatform();
  try {
    expect(await runChatConformance(() => connect(platform))).toEqual([]);
    // The suite sends one long message; the platform must get all of it, in parts it accepts.
    const received = platform.posted.map(({ text }) => text).join('');
    expect(received.match(/🦊/gu)).toHaveLength(20_000);
    expect(platform.posted.length).toBeGreaterThan(1);
    expect(platform.posted.every(({ text }) => text.length <= 4000)).toBe(true);
  } finally {
    await platform.stop();
  }
  // Each check may wait five seconds, so leave time for the suite to list every violation.
}, 60_000);
```

```sh
bunx tsc -p .
bun test ./conformance.test.ts
```

Expect no output from `tsc` and `1 pass` from the test. It also prints `receive failed: PluginRemoteError`: the suite corrupts one message on purpose, and the plugin reports that the host refused it. Give `bun test` the file path, or it also runs the tests inside `vendor/`.

The example has a "cancel run" event, so its test supplies the `runAction` driver. A plugin that offers buttons must supply it. If yours has none, leave the driver out: the suite then skips run actions and prints that it did.

## Add capabilities

Each optional feature is a capability in the descriptor plus a method on the plugin. `serveChat` refuses to start when one is present without the other.

| Capability | Method | What it adds |
| --- | --- | --- |
| `files` | `readFile` | The files people send with a message |
| `runEvents` | `onRunEvent` | Workflow progress and results for runs started in one of your conversations |
| `attentionNotices` | `attentionNotice` | A message to a place the operator chose when any run needs attention |
| `stallNotices` | `attentionNotice` | Also a `stalled` notice when a running run's tool calls report no progress; needs `attentionNotices` |
| `resultFooter` | `resultFooter` | Cost and token use after a reply |

To pass on files, name each in the message's `files` with an `id` that `readFile` can find it by, and download nothing yet. When the host handles the message it calls `readFile({ id, maxBytes })` for each. Return the name, type and base64 content, or `{ status: 'unavailable', message }` when you cannot, or when the file is larger than `maxBytes`. Archon posts that `message` in the conversation and the assistant does not get the person's message, so write what the person can do, and leave out credentials and raw errors. Answer within 30 seconds; stop a slow download yourself before that. Send your platform's token only to the platform's own addresses. In the conformance test, the `inbound` driver must then pass `files` on, and your fake platform must hold the file.

To render an attention notice, offer each of its options as a control and send the click with `ctx.runAction` as `{ action: 'answer', ref, sender, choose: [<id>], text? }`, or `recommended: true` in place of `choose`. When the notice has `other`, also offer a control that collects text, and send `choose: [other.id]` with that `text`; without text the answer is refused. Every `attention` notice carries the pause's `ref`. The ref names one pause, so a click on an old message cannot answer a newer question. `answer` is the only action that decides a pause: the other run actions are `resume` and `cancel`. The result is `{ kind: 'answered', resumed }`. Show the `message` of a `forbidden` or `refused` answer only to the person who clicked.

An attention notice goes to a [route the operator configures](/guides/notifications/#in-a-chat-channel). You receive the route's `destination` unchanged and decide what it means. Return a `conversationId` if you can post the follow-up in the same thread. Slack's [`attention.ts`](https://github.com/coleam00/Archon/blob/dev/packages/chat-slack/src/attention.ts) shows every form.

When you declare `runEvents`, implement `failNextRunEvent` in the test. The suite uses it to check that a failed rendering does not end the connection. The [contract README](https://github.com/coleam00/Archon/blob/dev/packages/chat-contract/README.md) describes every message and the other descriptor fields.

## Load it into Archon

Add the plugin to the global config, `~/.archon/config.yaml`, with absolute paths. `which bun` prints the path for `command`:

```yaml
chat:
  plugins:
    - plugin: example
      command: /absolute/path/to/bun
      args: [--no-env-file, /absolute/path/to/archon-chat-example/src/main.ts]
```

`plugin` is the `id` in your descriptor. `archon doctor` checks the entry without starting it. The command runs as the server's user with the server's environment, so only the global config can hold an entry. On Windows it must be an `.exe` file. An entry the server refuses is logged as `Chat plugin not loaded`; a plugin that fails after it loaded is logged as `chat.plugin.failed`, and `GET /api/health` lists it as failed.

Stop a running server, set the plugin's variables and start it again, with your platform's own values:

```sh
export EXAMPLE_CHAT_URL='wss://chat.example.com/socket'
export EXAMPLE_CHAT_TOKEN='your-token'
export EXAMPLE_CHAT_ALLOWED_USER_IDS='your-user-id'
archon serve
```

The server logs `chat.plugin.started`, and `activePlatforms` in `GET /api/health` lists `Chat: example`. A plugin that is not connected shows its state there. `Chat: example (failed)` means a setting is missing or the plugin cannot start. `Chat: example (starting)` that does not change means the platform cannot be reached. If it is not listed at all, the server log has `Chat plugin not loaded` with the entry and the reason.

Restart the server after you change the plugin's code. Remove the entry to unload the plugin at the next start.

## Publish it

Put `archon-plugin.json` at the root of a public GitHub repository:

```json title="archon-plugin.json"
{
  "schemaVersion": 1,
  "kind": "chat",
  "name": "example-chat",
  "description": "Example Chat conversations.",
  "executable": "archon-chat-example"
}
```

Then [build and release the executable](/contributing/writing-a-forge-plugin/#build-and-release-the-executable). Before you create the release, run the suite against the executable for the runner's own platform, here Linux x64:

```sh
PLUGIN_BINARY="$PWD/dist/archon-chat-example-linux-x64" bun test ./conformance.test.ts
```

Remove the `chat.plugins` entry before you run the release. While both are there, the server uses the installed plugin and refuses the entry.

```sh
archon plugin add owner/repo@v0.1.0
```

Installation starts the plugin, reads its descriptor and stops it. It has ten seconds for that and must need no credentials. An id that another installed chat plugin uses is refused. Restart the server after you install, update or remove a chat plugin.

The plugin runs as the operator's user with the server's environment. Say so in your README: the separate process is not a sandbox.
