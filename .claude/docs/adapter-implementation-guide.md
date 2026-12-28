# Adapter Implementation Guide

> **Purpose**: Reference for maintaining existing bundled platform adapters.
> **When to use**: Debugging bundled adapter behavior and understanding cross-platform message flow.

New chat platforms ship as plugins in contributor-owned repositories using `ChatPlugin` from `@archon/chat-contract`. Follow the [chat plugin publishing guide](../../packages/docs-web/src/content/docs/guides/publishing-plugins.md#chat-plugins) and the [chat contract](../../packages/chat-contract/README.md). New forges use the [forge plugin publishing guide](../../packages/docs-web/src/content/docs/guides/publishing-plugins.md#tags-and-executable-release-assets). Do not add a bundled adapter or register a new platform in the server. The bundled adapters are GitHub and Web; the Telegram, Discord, Gitea and GitLab adapters were removed and can return only as community plugins.

---

## The Interface: `IPlatformAdapter`

Defined at `packages/core/src/types/index.ts` — search for `export interface IPlatformAdapter`.

| Method | Signature | Required |
|--------|-----------|----------|
| `capabilities` | readonly property; its fields are on the declaration. A platform whose threads others can read must declare `publicThreads`, or failure replies show server paths | Yes |
| `sendMessage` | `(conversationId: string, message: string, metadata?: MessageMetadata): Promise<void>` | Yes |
| `ensureThread` | `(originalConversationId: string, messageContext?: unknown): Promise<string>` | Yes |
| `getStreamingMode` | `(): 'stream' \| 'batch'` | Yes |
| `getPlatformType` | `(): string` | Yes |
| `start` | `(): Promise<void>` | Yes |
| `stop` | `(): void` | Yes |
| `sendStructuredEvent` | `(conversationId: string, event: MessageChunk): Promise<void>` | Optional |
| `emitRetract` | `(conversationId: string): Promise<void>` | Optional |
| `prepareBackgroundConversation` | `(context: { workerConversationId; parentConversationId }): Promise<() => Promise<void>>` — implement it only if the platform shows worker conversations (the web does): each run it starts then gets a hidden worker conversation and a worktree of its own, and core awaits the returned finalizer when the run settles. Without it, a run lives in the conversation that started it. | Optional |

`WebAdapter` (`packages/server/src/adapters/web.ts`) adds web-only methods such as `setConversationDbId` and `emitLockEvent`. The server holds the concrete `WebAdapter` and calls them directly; core sees only `IPlatformAdapter`.

---

## Common Template (All Adapters Share)

### 1. Lazy Logger Pattern

Every adapter file uses this at module scope:

```typescript
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('adapter.<name>');
  return cachedLog;
}
```

Never initialize the logger at module scope — test mocks must intercept `createLogger` before first use.

### 2. Auth: Constructor Whitelist + Silent Rejection

Every adapter reads its env var in the constructor and stores the parsed whitelist:

| Adapter | Env Var | ID Type | Auth File |
|---------|---------|---------|-----------|
| Slack | `SLACK_ALLOWED_USER_IDS` | descriptor `allowlist`, enforced by the chat host | `packages/chat-slack/src/descriptor.ts` |
| GitHub | `GITHUB_ALLOWED_USERS` | `string[]` (lowercase normalized) | `forge/github/auth.ts` |

Each auth module exports `parseAllowedXxx(envValue)` and `isXxxAuthorized(userId, allowedIds)`. Empty whitelist = open access. On failure: log with `userId.slice(0, 4) + '***'` masking, then `return` silently (no error sent to user).

### 3. Message Handler Registration

```typescript
// In adapter class
onMessage(handler: MessageHandler): void {
  this.messageHandler = handler;
}

// In start() — fire-and-forget
void this.messageHandler(event);
```

### 4. Message Splitting

Bundled adapters use `splitIntoParagraphChunks(message, maxLength)` from `packages/adapters/src/utils/message-splitting.ts`:

| Platform | Limit | Buffer | Effective Split At |
|----------|-------|--------|-------------------|
| GitHub | 65,000 | 500 | 64,500 |

Two-pass algorithm: split on `\n\n+` first, then `\n` for oversized paragraphs.

### 5. `ensureThread()` is a No-op

GitHub and Web have no separate thread concept; an issue or PR already is the thread.

---

## Per-Adapter Deep Dive

### Slack (chat plugin)

Slack is not a bundled adapter. It ships as the `@archon/chat-slack` chat plugin (`packages/chat-slack/`), which the server hosts through `@archon/chat-contract`. Its allowlist row above points at its descriptor; see `guides/publishing-plugins.md#chat-plugins` for the contract.

---

### GitHub (`GitHubAdapter`)

**File:** `packages/adapters/src/forge/github/adapter.ts`, which delegates to `webhook-intake.ts`, `check-run-signal.ts`, `registration.ts`, `repository-readiness.ts` and `comment-delivery.ts` in the same folder.

**Receiving:** Webhooks. `start()` is a no-op. Server registers `POST /webhooks/github` which calls `receiveWebhook()`; conversational events run `handleWebhook()` in the background.

**Webhook processing flow (`handleWebhook()`):**
1. HMAC-SHA256 signature verification
2. Auth check against `GITHUB_ALLOWED_USERS` (username from `event.sender.login`)
3. `parseWebhookEvent()` extracts fields — **only handles `issue_comment.created`, `issues.closed`, `pull_request.closed`** — NOT `issues.opened` or `pull_request.opened` (descriptions contain docs, not commands; see #96)
4. Self-loop prevention: ignores comments containing `<!-- archon-bot-response -->`
5. Bot mention check via `hasMention()`
6. `getOrCreateCodebaseForRepo()` upserts codebase record
7. `ensureRepoReady()` clones (new) or syncs (existing) the repository
8. Builds `IsolationHints` for PR/issue workflows

**Conversation ID:** `owner/repo#number` (e.g., `acme/api#42`).

**Sending:** `octokit.rest.issues.createComment` with retry logic (3 attempts, exponential backoff). Appends `<!-- archon-bot-response -->` marker to every comment.

**Streaming mode:** Always `'batch'` (hardcoded).

**Unique:**
- Only adapter with its own `ConversationLockManager` (injected in constructor)
- Only adapter that calls `handleMessage()` directly (not via server.ts)
- Has `ensureRepoReady()` for on-demand repo clone/sync
- Builds `IsolationHints` with PR branch, SHA, fork detection

---

### Web (`WebAdapter`)

**File:** `packages/server/src/adapters/web.ts`

**Receiving:** None — purely output-driven. Messages arrive via REST API (`POST /api/conversations/:id/message`). The adapter's job is SSE streaming + message persistence.

**Architecture:** Facade over three injected components:
- `SSETransport` (`web/transport.ts`): manages `Map<string, SSEWriter>` of active connections
- `MessagePersistence` (`web/persistence.ts`): buffers text + tool calls, flushes to DB
- `WorkflowEventBridge` (`web/workflow-bridge.ts`): forwards workflow events from workers to parent SSE

**`sendMessage()` (line 44):**
1. Calls `persistence.appendText()` first (always buffer for DB)
2. Skips SSE for `tool_call_formatted` and `isolation_context` categories
3. Emits `{ type: 'text', content, isComplete: true }` via `SSETransport.emit()`
4. Forces immediate `persistence.flush()` for `workflow_result` category

**`sendStructuredEvent()` (line 81):** Handles `'tool'`, `'result'` (session info), `'workflow_dispatch'` message chunks.

**`emitRetract()` (line 212):** Removes last buffered segment from persistence, emits `{ type: 'retract' }` over SSE.

**Streaming mode:** Always `'stream'` (hardcoded).

**Unique:**
- No auth (single-developer tool on local machine)
- No polling/WebSocket — output-only
- Message persistence layer (other adapters don't persist)
- `emitLockEvent()` for UI lock indicators
- `SSETransport.scheduleCleanup()` with `RECONNECT_GRACE_MS = 5000ms`

---

## How Adapters Are Registered (`server/src/index.ts`)

GitHub starts when its env vars are set (see the configuration reference) and handles its own lock acquisition internally. Web is always enabled. Slack and any other chat platform are hosted through `@archon/chat-contract` from an installed plugin, not registered here.

---
