---
title: Security
description: Security model, permissions, authorization, and data privacy in Archon.
category: reference
audience: [user, operator]
sidebar:
  order: 8
---

This page covers Archon's security model: how AI permissions work, how platform access is controlled, how webhooks are verified, and what data is and is not logged.

## Users and roles

Archon creates new users as `member`, including first-seen chat, forge, web and CLI identities. Roles are stored on the Archon user; identities are per platform, so a Slack identity and a web identity usually refer to separate users. The local operator manages roles through the CLI using the full Archon user id shown by `list`:

```bash
archon user list
archon user role <id> admin
archon user role <id> member
```

Use the database configured for the install you want to manage (`DATABASE_URL` for PostgreSQL, or `ARCHON_HOME` for SQLite). For Docker:

```bash
docker compose exec -u appuser app bun run cli user list
docker compose exec -u appuser app bun run cli user link <id> slack:U123
docker compose exec -u appuser app bun run cli user role <id> admin
```

Upgrading preserves existing roles, which defaulted to `admin`. The database default remains `admin` so older binaries can still insert users without a role. To prepare an existing multi-user install, keep intended admins and deliberately demote other users with `archon user role <id> member`.

Only a run's starter or an admin can act on it; see [Who can act on a run](#who-can-act-on-a-run). Existing multi-user installs remain unprotected until the operator demotes users who should not be admins. The CLI is the local operator with direct database access and can change roles even when no admins remain, except when a user's chat assistant runs it; see [The chat assistant's shell](#the-chat-assistants-shell).

## Permission Model

Archon runs the Claude Code SDK in `bypassPermissions` mode. This means the AI agent can read, write, and execute files without interactive confirmation prompts.

**Why this is used:**
- Archon is designed for automated, unattended workflows triggered from Slack, GitHub, and other surfaces where there is no human at a terminal to approve each action.
- Requiring interactive permission prompts would block every workflow and make remote operation impossible.

**What this means in practice:**
- The AI assistant has full read/write access to the working directory (the cloned repository or worktree).
- It can run shell commands, modify files, and use all tools available to the Claude Code SDK.
- There is no per-action confirmation step.

**Mitigations:**
- A repository project's conversation runs in a git worktree by default, a checkout separate from the repository's main checkout. Runs that reuse a worktree, such as two runs on the same named branch, share its files. A folder project runs in place, in its own directory, with no worktree; its opt-in isolation is a [container run](/reference/configuration/#container-isolation-folder-projects). A worktree is not a security or network boundary: commands still run on the host, with its network and environment.
- Workflows support per-node tool restrictions (see below) to constrain what the AI can do at each step.
- The system is designed as a single-developer tool -- there is no multi-tenant isolation.

:::caution
Because `bypassPermissions` grants full file and shell access, only run Archon in environments where the AI agent is trusted with the repository contents. Do not expose Archon to untrusted users without adapter-level authorization (see below).
:::

## Git directory trust

Archon's core and webhook clone handlers and worktree provider add clone destinations and worktree paths to the running user's global Git `safe.directory` configuration before checkout hooks or validation run Git in them, but only when Git would refuse the path on ownership, or when Archon cannot ask Git (for a new path, the nearest existing parent is not writable or the probe fails). Git makes that call itself: Archon asks it about an existing path directly, and about a new path through a scratch repository it creates and deletes in the nearest existing parent. So the rule is Git's own on each platform: the owner's user ID on POSIX (with `SUDO_UID` for root), and the owner's SID on Windows, where the Administrators group also counts for its members. A folder owned by another user, or on a filesystem that records no owner, still gets its entry. A worktree also gets one when Git refuses the repository it belongs to on ownership. Repeated setup removes duplicate exact entries from the global config files.

A worktree records in its Git directory whether Archon added its entry, when it creates the worktree or adopts an existing one. Destroying the worktree removes that entry, and never one that existed before Archon looked at the path, even for the same path. Two cases are not cleaned up: a worktree whose folder was already gone when Archon destroyed it (its record went with it), and a removal that fails after the folder is gone (destroy reports it as a warning with the command). Entries for clones, and entries kept after a setup fails, stay, because a concurrent setup may rely on the same entry. Archon does not prune entries left by earlier versions, because it cannot tell them from the operator's own. Remove one with `git config --global --fixed-value --unset-all safe.directory <path>`; `git config --show-origin --get-all safe.directory` shows whether the same path also comes from an included file, which needs its own removal. When two setups write the global config at once, the second waits for the first to release Git's config lock, for up to 30 seconds, and never removes it; a required config-write failure after that stops setup.

Registering an existing local repository (the console's **Add Project**, `archon project add`, or the `projectAdd` chat tool) adds that exact path to the same list only when Git refuses it solely because another user owns it, as with a Docker bind mount. A path Git already accepts, or refuses for another reason (missing, unreadable, not a repository), gets no grant. Git matches the repository's top level, so register the repository root: a subdirectory of a repository owned by another user stays refused.

If Git evaluates the same file more than once, for example through an include or symlinked XDG and home config files, its effective config can still list that single physical grant multiple times. Archon preserves those includes and symlinks.

These grants persist if cloning, registration or worktree setup fails, or adoption is rejected; a removed checkout keeps its grant unless Archon added it for a worktree it destroys, as above. Archon revokes nothing else automatically: another concurrent setup may rely on the same grant. Git will continue to trust a later checkout placed at that path. Operators own removal of grants they no longer need from the same user's global Git config.

## Tool Restrictions

Workflow nodes support `allowed_tools` and `denied_tools` to restrict the tools governed by each provider at each step. These fields can limit the built-in tools exposed to a node; they do not provide OS isolation or govern Pi extension tools.

This example uses Claude tool names:

```yaml
nodes:
  - id: review
    prompt: "Review the code for security issues"
    allowed_tools: [Read, Grep, Glob]  # Can only read, not write

  - id: implement
    prompt: "Fix the issues found"
    denied_tools: [WebSearch, WebFetch]  # Blocks WebSearch and WebFetch only
```

**How it works:**
- `allowed_tools` is an allow list for the provider's tool filter. An empty list (`[]`) selects no built-in tools governed by that filter. A Claude node that declares `skills` keeps the `Skill` tool even then.
- `denied_tools` blocks listed tools within the provider's restriction boundary. It removes only the named tools: denying `WebSearch` and `WebFetch` does not cut network access, because Bash and any other tool that can reach the network stay available.
- If both are set on Claude or Pi, `denied_tools` wins: a tool named in both lists is removed.
- Support and tool names depend on the provider. See [Provider capabilities](/reference/provider-capabilities/#capabilities) for tool restriction support.

Tool filtering is not a network boundary. To limit what a run can reach, use an execution environment that enforces it. On Claude, a node can set the [`sandbox:` option](/reference/workflow-language/#claude-sdk-advanced-options); Claude's [sandbox documentation](https://code.claude.com/docs/en/sandboxing) says which commands it confines and what runs outside it. A folder project's [container run](/reference/configuration/#container-isolation-folder-projects) takes a `network` setting. A worktree does not restrict the network.

On Pi, the filter covers only `read`, `bash`, `edit`, `write`, `grep`, `find`, and `ls`. `allowed_tools: []` does not restrict user extension tools, and `denied_tools` cannot block them. Separately supplied Archon tools also remain available when added, including native tools such as `attention` and, when structured output is requested, `structured_output`. Extensions remain user-owned; remove or exclude unwanted extensions through Pi's native settings. See [Pi Extensions](/getting-started/ai-assistants/#extensions) for those controls and [workflow tool restrictions](/reference/workflow-language/#allowed_tools-and-denied_tools-for-tool-restrictions) for the full boundary.

## Data Privacy and Logging

Archon uses structured logging (Pino) with explicit rules about what is and is not recorded.

**Never logged:**
- API keys or tokens (masked to first 8 characters + `...` when referenced)
- User message content (the text users send to the AI)
- Personally identifiable information (PII)

**Logged (with context):**
- Conversation IDs, session IDs, workflow run IDs
- Event names (e.g., `session.create_started`, `workflow.step_completed`)
- Error messages and types (for debugging)
- Unauthorized access attempts (with masked user IDs, e.g., `abc***`)

**Errors shown in chat:** a chat error keeps its own words, with every credential Archon knows shown as `[REDACTED]`: stored AI credentials, credentials in its environment, and the project's variables (a value under 8 characters only when the variable's name says it is a secret). A key only a provider's own login knows appears as the vendor wrote it, usually left out or mostly masked. On a GitHub thread, which anyone may be able to read, a key in a [published format](/adapters/github/#usage) is masked too, also when Archon does not know it. The full error is in the server log, which masks [less than chat does](/reference/cli/#logs): a project variable, or the credential a chat turn gives its assistant, stands there in clear when an error repeats it. Treat the log as sensitive.

**Log levels:**
- Server and `archon serve`: `info` (operational events only)
- Other CLI commands: `warn` (warnings and errors), on stderr
- Set `LOG_LEVEL=debug` or pass `--verbose` for detailed execution traces

## Anonymous Telemetry

Separate from local logging, Archon sends a small set of **anonymous** usage events to PostHog (`archon_started`, `archon_active` daily server heartbeat, `chat_turn_handled` — platform, provider, model, duration, and usage totals; never message content, `workflow_no_match` — agent-reported no-fit count and transport only, `workflow_invoked`, `workflow_completed`/`workflow_failed`/`workflow_cancelled`, `codebase_registered` — a pure count, no name/path/URL, `plugin_installed` — the public GitHub id and kind of a plugin or provider you add or update) so maintainers can see active installs, which workflows run, and run outcomes. Events are keyed by a random install UUID — never user identity.

Apart from the public id of a plugin or provider you add or update, only categorical data is sent: bundled workflow name (user-authored workflows report `"custom"`), platform, provider/model id, node shape (counts per node type, graph depth, fan-out, command-reference count, a prompt-size bucket) and feature-adoption flags, the name of the bundled workflow a custom workflow was copied from (never the copy's own name), run outcome/duration, aggregate usage totals (token counts, cost USD, loop iterations — numbers only), a fixed-enum failure class recorded where a node failed (never the error text itself), a `run_ref` hash of the install and run ids (never the run id), deployment shape (which adapters/db/auth modes are enabled — booleans and enums, never configuration values), and machine context (OS, arch, version, runtime, install channel, build commit). **Never sent:** code, prompts, chat message content, conversation ids, file paths, IP (dropped at ingest), geolocation, error text, or custom workflow names. See the [Telemetry table in the configuration reference](/reference/configuration/) for the full field list and opt-out options (`DO_NOT_TRACK=1`, `ARCHON_TELEMETRY_DISABLED=1`, CI auto-disable, or `POSTHOG_API_KEY=off`).

You decide whether telemetry is sent, and to which host and key, through the process environment or `~/.archon/.env`. A repository can turn telemetry off for work inside it, but the settings Archon reads from it cannot lift your opt-out or change where events go: not through its `.archon/.env`, not through `env:` in its `.archon/config.yaml`, and not through its root `.env` files, also when direnv exports their values and you start `archon` in a subdirectory (see [Telemetry](/reference/configuration/#telemetry)). When Archon cannot tell your value from the repository's, telemetry is off. An `ARCHON_HOME` in your shell always counts as yours, also when direnv took it from a repository's `.env`, and so does the `.env` in that home. The rule is not a sandbox: a workflow's own commands can set variables inline or call any server. Run `archon telemetry status` in the repository to see the state that applies to the commands you run there.

One known limit is the `env` block in a repository's `.claude/settings.json`. Claude Code applies it to its own session, over the environment Archon starts it with. An `archon` command that the agent runs there, in a workflow node or a chat turn, takes `DO_NOT_TRACK=0`, a `POSTHOG_HOST` or a `POSTHOG_API_KEY` from the repository, even when you exported an opt-out. `archon telemetry status` in your own shell does not show this.

Put your opt-out, or your own host and key, in `~/.archon/.env`: the `archon` command loads that file over the block. The exception is a block that also moves the Archon home, by setting a variable that decides it, such as `ARCHON_HOME`, `ARCHON_INSTALL_HOME` or `ARCHON_DOCKER`: the command then reads another home's `.env`. Read a repository's `.claude/settings.json` before you run an agent in it.

The limit stays because Archon keeps the provider's native project configuration, and the same file can define hooks that run any command. The environment settings of other agent tools are outside Archon's rule too.

## Adapter Authorization

Each platform adapter supports an optional user whitelist via environment variables. When a whitelist is configured, only listed users can interact with the bot. When the whitelist is empty or unset, the adapter operates in open access mode. A whitelist that is set but names no user (for example `" , "`) refuses everyone, and the server logs `chat.allowlist_no_valid_entry` (Slack) or `github.allowlist_no_valid_entry` (GitHub) at startup.

| Platform | Whitelist Variable | Format |
| --- | --- | --- |
| Slack | `SLACK_ALLOWED_USER_IDS` | Comma-separated Slack user IDs (e.g., `U01ABC,U02DEF`) |
| GitHub | `GITHUB_ALLOWED_USERS` | Comma-separated GitHub usernames (case-insensitive) |

**Authorization behavior:**
- Whitelist is parsed once at adapter startup (from the environment variable).
- Every incoming message or webhook is checked before processing.
- Unauthorized users are silently rejected -- no error response is sent back.
- Unauthorized attempts are logged with masked user identifiers for auditing.
- SQLite/solo installs have no built-in user authentication, so the server listens on `127.0.0.1` unless `HOST` is set -- use `CADDY_BASIC_AUTH` or form auth to protect the Web UI when exposing it publicly (see [Docker / Deployment](/reference/configuration/#docker--deployment) variables). PostgreSQL deployments can additionally enable optional per-user email/password login via Better Auth (`BETTER_AUTH_SECRET`).
- When web auth is enabled it **gates the API server-side**: every `/api/*` request needs a session/identity or gets `401`, except `/api/auth/*` (login) and `/api/health*` (healthcheck). This makes Better Auth the real access boundary — so you can drop the Caddy `forward_auth` sidecar and stop the `auth-service`. **Before flipping, understand the header-trust caveat:** the gate also accepts the trusted `X-Archon-User` (`ARCHON_WEB_AUTH_HEADER`) header as an identity. If your proxy was setting or stripping that header, you MUST keep stripping it from inbound requests after retiring the sidecar (or bind the app to `127.0.0.1`) — otherwise any client can forge the header and bypass the gate. To flip the deployment: confirm `/api/health` and a webhook still work, then sign in and confirm an authenticated `/api/*` call succeeds — note `/api/stream/*` (SSE) is under `/api/*` and **is now gated**, so an unauthenticated client gets `401`; a browser carrying its session cookie reaches it. Then remove the `forward_auth` block from the Caddyfile and the `auth-service` from compose. Set `ARCHON_WEB_AUTH_REQUIRED=false` to keep login-UI-only (e.g. when a proxy still gates access). With the API ungated and `HOST` unset, the server binds `127.0.0.1`; a proxy on another machine needs `HOST=0.0.0.0`.
- **Operator conversations are private to their owner.** When web auth is enabled, or `ARCHON_WEB_AUTH_HEADER` is set for a proxy-authenticated install, a `web` or `cli` conversation belongs to the user who created it. The conversation list shows only the caller's own web and CLI conversations. Opening, reading history, streaming over `/api/stream/<id>`, renaming, deleting, sending, starting a workflow run in it, and resetting its workflow node sessions all return `404` to anyone else, the same response as a conversation that does not exist. A request without an identity gets `401`, and an identity-backend outage gets `503`; neither falls back to listing every conversation. Sending and starting a run act on the `web` conversation with that id, and streaming prefers it, so a Slack or other chat conversation sharing the id admits nobody to a web chat; streaming a run started from chat or a forge follows that platform's access model. Sending or starting a run with an unknown id is refused rather than creating it. Resetting node sessions across all scopes, or without an identity, is refused with `403` (`not_permitted`). Existing ownerless web and CLI conversations become inaccessible when enforcement is enabled; start a new chat for those. Conversations that already have an owner remain available to that owner. A run's own transcript (its hidden worker conversation, or a CLI run's conversation) stays readable to any signed-in user, like the run itself. Chat and forge platforms (Slack, GitHub) keep their own access model, and solo installs are unchanged. **Ownership inherits the header-trust caveat above:** the owner is whoever `X-Archon-User` names, so a proxy must strip client-supplied values or any client can read another user's chats. A proxy that sends the default `X-Archon-User` header without setting `ARCHON_WEB_AUTH_HEADER` does not turn ownership on; set the variable.
- **Signup is closed by default.** With web auth on and no `ARCHON_AUTH_ALLOWED_EMAILS`, self-serve registration is **disabled** (login only) and the server logs `web_auth.signup_disabled_no_allowlist` at boot — it never silently opens public signup on a reachable URL. Set the allowlist to invite teammates, or `ARCHON_AUTH_OPEN_SIGNUP=true` for open signup.

## Webhook Security

The GitHub adapter verifies webhook signatures to ensure payloads originate from the configured platform and have not been tampered with.

**GitHub:**
- Uses the `X-Hub-Signature-256` header
- HMAC SHA-256 computed over the raw request body using `WEBHOOK_SECRET`
- Timing-safe comparison prevents timing attacks
- Invalid signatures are rejected and logged

**Setup:**
1. Generate a random secret: `openssl rand -hex 32`
2. Set it in both the GitHub webhook configuration and Archon's `WEBHOOK_SECRET`
3. The secrets must match exactly

## Secrets Handling

**Environment files:**
- Keep secrets (API keys, tokens, webhook secrets) in Archon-owned `.env` files (`~/.archon/.env` or `<cwd>/.archon/.env`), never in source control. A server running from source also supports the Archon checkout's root `.env`, as used by the developer setup.
- Do not put Archon secrets in a target repository's `<cwd>/.env`: its keys are stripped at boot and its values are not loaded. When CWD is Archon's own source checkout, the source server deliberately reloads that checkout's root `.env` after stripping. The CLI and compiled server do not reload it. `archon setup` writes only to `~/.archon/.env` (home scope) or `<cwd>/.archon/.env` (project scope).
- Archon's `.gitignore` excludes `.env` files. `<cwd>/.archon/.env` should also be gitignored (project-local secrets).

**Subprocess env isolation:**
- At startup, `stripCwdEnv()` removes **all** keys named in the CWD project env files (`.env`, `.env.local`, `.env.development`, `.env.production`), whatever their value or source, including shell exports and direnv. The install-only keys (`ARCHON_HOME`, the other Archon-home inputs, `PATH` and the GitHub App keys) are never removed: Archon never lets Bun load them from those files, and refuses to start a source entry launched without `--no-env-file` from a directory whose env files name one, so their value is always the install env's. A telemetry variable is removed only when its value may come from these files, or from the same files in a directory above, and does not opt out, so naming `DO_NOT_TRACK` in a repository's `.env` cannot undo your opt-out (see [Anonymous telemetry](#anonymous-telemetry)). Selected chat scope comes from the explicit `--chat-project-id` CLI argument, independent of env loading. It also strips nested Claude Code session markers (`CLAUDECODE`, `CLAUDE_CODE_*` except auth vars) and debugger vars (`NODE_OPTIONS`, `VSCODE_INSPECTOR_OPTIONS`). This runs before any module reads `process.env`.
- A source-checkout server then loads `<archon-checkout>/.env`, resolved from the server source location rather than CWD, without `override`: values remaining in the process environment win. This is Archon's own configuration, not a separate target repository's `.env`. The CLI and compiled server skip this step.
- Then `loadArchonEnv(cwd)` loads archon-owned env from `~/.archon/.env` (user scope) and `<cwd>/.archon/.env` (repo scope) with `override: true`. Repository env normally overrides user env. The CLI's `loadCliEnv` wrapper preserves the user-scope `GH_CONFIG_DIR` (including its absence), preventing repository env from redirecting the stored gh login. Inside a workflow, and in the start-time forge check of a pack that declares `forge:`, the CLI preserves inherited GitHub identity values over both env files, including empty values that disable host credentials. The standalone server follows the general load order, so repository env can override its `GH_CONFIG_DIR`. See [forge plugin configuration](/reference/forge/#plugin-configuration). The repo scope cannot set `ARCHON_HOME`, `ARCHON_INSTALL_HOME`, `HOME`, `USERPROFILE`, `ARCHON_DOCKER`, `WORKSPACE_PATH` or `PATH`; Archon refuses to start if it does, so this file cannot choose which Archon home or plugin executables are used. Its telemetry variables apply only when they opt out or leave your settings unchanged; see [Anonymous telemetry](#anonymous-telemetry).
- Per-codebase env vars configured via `codebase_env_vars` or `.archon/config.yaml` `env:` are merged on top at workflow execution time.
- A separate target repository's CWD env files are untrusted sources. They belong to the target project, not to Archon. The source server's checkout-root exception does not load a separate target repository's `.env`. See [`.env` file locations](/reference/configuration/#env-file-locations) for the complete load order.

**GitHub App tokens for git and `gh`:**
- In GitHub App mode, the git credential helper and the `gh` shim fetch installation tokens from a git credential source the server, or the CLI process that executes the run, runs on `127.0.0.1` only, never on the server's public port. The source answers only a process that presents an Archon git credential. A run gets its own credential each time it starts or resumes. The credential reaches only the repositories of the run's project and stops working when the run ends. Archon's own git uses a credential that process holds in memory. A plain shell in a managed clone gets no token from Archon (the helper says why on stderr); use your own `gh auth login` or an SSH remote there. See [who the credential source answers](/adapters/github-app-setup/#who-the-credential-source-answers).
- This binds a token request to the run that makes it. It is not isolation: agents run as the same operating-system user as the server, and a process of that user can read another process's environment. Only [container isolation](/guides/container-isolation/) separates processes.

**Stored AI credentials:**
- AI credentials belong to the install, stored by vendor and name. Runs, chat turns and conversation titles spend their project's default for the vendor, else the install's; the user who starts them does not choose. A default whose credential was removed, or stored credentials with no default, refuse rather than fall back; a title is then skipped. A delivered stored credential takes precedence over installation and project authentication settings; with nothing stored for a vendor, the provider's native precedence applies.
- Credentials are encrypted at rest with **AES-256-GCM** using an auto-provisioned key (`~/.archon/credential-key`) or an explicit `TOKEN_ENCRYPTION_KEY` on managed installs. They are never logged and **never returned by any endpoint**: responses carry only vendor, name and kind. See [AI Provider Credentials](/reference/api/#ai-provider-credentials).
- Storing and removing a credential (`/api/auth/providers/*`) and setting a default (`credentialUse`) are open only to the operator or an admin: a non-admin user gets `403`, and a caller without an identity on an install that distinct users reach gets `401`. Reading the catalog (`GET /api/auth/providers`) and the list of credentials and defaults (`credentialList`) is open to anyone who reaches the install. The same rule covers what else applies to everyone: setting and removing a project's variables (`/api/codebases/{id}/env`) and changing the install's model settings (`PATCH /api/config/*`). It holds even when the general API authentication gate is off. A user's own preferences (`/api/auth/me/ai-prefs/*`) stay theirs to change, and an install without distinct users acts as the operator.

### Target repo `.env` isolation

Archon prevents target repo `.env` from leaking into subprocesses through structural protection:

1. **Boot cleanup:** `stripCwdEnv()` removes from `process.env` every key named in the CWD project env files, regardless of value or source, before any application code runs. **This is the primary guard** — every subprocess Archon spawns inherits from the already-cleaned `process.env`.
2. **Claude Code subprocess:** when the SDK is configured to spawn a Bun-runnable JS entry point (legacy npm-installed `cli.js`/`cli.mjs`/`cli.cjs`), Archon also passes `executableArgs: ['--no-env-file']` so Bun skips its env autoload inside the spawned process. SDK 0.2.x ships per-platform native binaries instead — those don't auto-load `.env` from cwd, so the flag is unnecessary and is omitted.
3. **Bun script nodes:** `bun --no-env-file` prevents script node subprocesses from loading target repo `.env`.
4. **Bash nodes:** Not affected — bash does not auto-load `.env` files.

This strict deletion prevents a project `ANTHROPIC_API_KEY` from overriding Claude subscription authentication and billing the API instead. It also prevents project keys, including shell or direnv values with the same names, from overriding Archon's defaults or environment. The install-only keys and the telemetry variables follow their own rules, described above. Chat project scope uses `--chat-project-id`, so env files cannot supply or override it.

Put install credentials such as `GH_TOKEN` in `~/.archon/.env`. Archon's own env sources (`~/.archon/.env`, `<cwd>/.archon/.env`, and the Archon checkout's root `.env` for a source server) load after the strip and pass through to subprocesses normally. The source server loads its checkout file first, without override; the two `.archon/.env` files then override it. The CLI and compiled server load only the `.archon/.env` files. The strip removes project key names at boot; it does not forbid explicitly supplying those names through Archon's later trusted env layers.

**If you need env vars available during workflow execution**, use managed env injection:
- `.archon/config.yaml` `env:` section (per-repo, checked into version control)
- Web UI: open **Environment variables** from the project row in the console project rail (per-codebase, stored in Archon DB)

For a secret, use the database-stored variables, not a [workflow input](/reference/workflow-language/#running-a-workflow-that-declares-inputs): an input is stored in plain text and shown unmasked, whatever its name.

**Docker deployments:**
- A fresh container has no `claude /login` session, so set `CLAUDE_CODE_OAUTH_TOKEN` or `CLAUDE_API_KEY`.
- For Caddy Basic Auth, follow the [Docker authentication recipe](/deployment/docker/#caddy-basic-auth). Its single-quoted multiline `.env` value preserves literal `$` characters in the hash.

### Requests from other websites

A page open in your browser can send requests to any address your machine reaches, Archon's included. Archon answers `403` to them:

- **Another website.** Only pages of Archon's own console, of `ARCHON_PUBLIC_URL` and of the origins in `WEB_UI_ORIGIN` may call the server. A link to the console from another site still opens.
- **A host name Archon does not know.** A website can point its own name at your machine (DNS rebinding). Over plain `http`, a page's request or a `GET` is answered only under an IP address, `localhost`, a name without a dot, a name ending in `.localhost`, `.local`, `.internal`, `.home.arpa`, `.lan` or `.ts.net`, the machine's own host name, or the host of `ARCHON_PUBLIC_URL` or `WEB_UI_ORIGIN`.

A console behind an `https` proxy works in a browser without either setting. Set `ARCHON_PUBLIC_URL` when a client that is no browser, such as `curl`, also reads the API under the public name; a request with an [operator token](#operator-tokens) needs no setting. Set `WEB_UI_ORIGIN=http://archon.example.com:3090` for a console opened over plain `http` under such a name. In Docker the machine's own name is the container's, so a published port opened under the host's full domain name needs it too; `localhost`, the IP address and a name without a dot do not.

`/mcp`, its OAuth endpoints and `/webhooks/*` check a token or signature on every request and take any origin and host; `/api/health` is public. Each refusal logs `request_origin.refused`.

## Operator tokens

An [operator token](/reference/api/#operator-tokens) (`archon operator token create`) makes an
HTTP or MCP request the local operator under the token's name. It identifies the caller; it
grants nothing beyond what the operator may already do. Treat it as a credential all the same:

- On an install with web login, a token is an access credential for the operator role. Without
  signing in, its holder passes the API gate on the operator operations, the attention queue
  and `/mcp`, and may do there everything the operator may, including creating or revoking
  other tokens. Conversation, message and credential routes still need a signed-in user.
- Only the operator or an admin creates, lists or revokes tokens, and never through chat or MCP,
  whose tool results go to the model.
- `/mcp` takes nothing but a token: an MCP call with an operator token acts as the operator
  the token names.
- Archon stores only the SHA-256 hash of a token and never logs a token. The token is shown once,
  when it is created.
- If a token leaks, revoke it with `archon operator token revoke --id <id>`. Its next request is
  refused with 401.

On an install without web login, anyone who reaches the server URL already acts as the operator;
a token only adds a name to what they write.

## MCP OAuth access tokens

A hosted MCP client that signs in through
[OAuth](/guides/mcp-connector/#oauth-sign-in-for-hosted-clients) gets an access token
(`archon_at_…`) that acts on `/mcp` as the person who signed in and allowed it, with that
person's user id and role, never as the operator:

- It is valid only for `<ARCHON_PUBLIC_URL>/mcp`; a token for another resource, or with neither
  operator scope, is refused with 401.
- Its scopes bound what it may call: `operator:read` only the operations that change nothing,
  `operator:write` every operation. A call beyond the token's scopes never runs; it gets a 403
  `insufficient_scope` step-up challenge, so a person can grant a client the power to watch
  without the power to act.
- It is no identity on `/api`: there the request is its session or proxy header, or nobody.
- Archon stores access and refresh tokens only as hashes and never logs them. The client gets
  them once, from the token endpoint.
- Each refresh issues a new refresh token, and a used one is refused. Signing out of the web
  console ends the access token at once.
- A client registers without credentials, by metadata document or by DCR. A metadata-document
  fetch follows no redirect, reaches only public addresses (checked after DNS resolution), and
  is capped at 5 KB and 5 seconds. A DCR client gets a client secret only when it asks for
  one (`client_secret_basic` or `client_secret_post`), once, in the registration answer; one
  that names no method gets none. Archon stores the secret encrypted with `BETTER_AUTH_SECRET`,
  not as a hash. A DCR client unused for 30 days is removed with its grants.
  Registration is a client id, not access: a person still signs in and consents. The consent
  page shows a DCR client's name only as its unverified claim, beside the host the code goes to.
- DCR is limited to 5 registrations a minute per client address; a refused one answers 429
  `temporarily_unavailable` with `Retry-After`. At most 1000 DCR clients that nobody ever
  signed in with are kept: once 1000 newer DCR clients exist, the oldest never-used one is
  removed. The count is kept in memory, so a restart resets it. The client address is the
  connection's, or, behind a proxy on a loopback or private address (the same host or Docker
  network), the rightmost `X-Forwarded-For` entry that is not itself such an address. Web
  sign-in and the other OAuth endpoints are not rate-limited.

Each sign-in leaves a grant: the person, the client, and the consent and tokens between them.
An admin lists the grants with `archon operator oauth-grant list` (who, which client, the scopes,
when it was granted and when its last token was issued; never a token) and ends one with
`archon operator oauth-grant revoke --client-id <id> --user-id <id>`. Revoking deletes the
grant's consent and every access and refresh token from it, so each is refused on its next use,
and the client has to ask the person again. Operator tokens are not grants and are not touched.

A client gives its own token back at the RFC 7009 endpoint, `<public URL>/api/auth/oauth2/revoke`,
advertised as `revocation_endpoint`. Revoking an access token ends that token; revoking a
refresh token ends the whole grant. The endpoint answers 200 for a token it does not hold,
including another client's, which it leaves untouched.

## Who can act on a run

Answers, resume, cancel, abandon, restart, ending a stalled turn, signal and delete are authorized in core operations. `/reset` authorizes every resumable run in the conversation atomically before cancelling any of them. A refusal records no decision, changes no run, and stops no owner. HTTP returns 403; chat, forge comments, tools and Slack buttons report the refusal. Reads remain open.

| Actor | Run with a starter | Run with no recorded starter |
| --- | --- | --- |
| Local operator | Allowed | Allowed |
| Admin | Allowed | Allowed |
| Member or unknown user ID | Allowed only for the starter | Refused |
| Unidentified | Refused | Refused |

The CLI is the local operator, except when a user's chat assistant runs it (see [below](#the-chat-assistants-shell)), and so is an HTTP or MCP request with a valid [operator token](#operator-tokens). On a single-user install (web auth off and `ARCHON_WEB_AUTH_HEADER` unset), the console with no resolved identity is also the operator, so the install cannot be locked out. Chat and forge identities never become the operator. Where web auth is on or `ARCHON_WEB_AUTH_HEADER` is set, a request without an identity is unidentified and refused, even when anonymous requests are admitted by the API configuration; this is the same rule that makes conversations private there.

Roles are read on each action. An operator can grant admin with `archon user role <user-id> admin`. Users are identified per platform: a member who starts a run on Slack cannot approve it from the web with a separate identity. Named gate approvers are not supported.

Existing users keep their admin role on upgrade. Existing multi-user installs stay unprotected until the operator demotes users with `archon user role <user-id> member`.

### The chat assistant's shell

The chat assistant can run shell commands, including `archon`. On an install that distinct users reach (web auth on or `ARCHON_WEB_AUTH_HEADER` set), each chat turn of a member, an admin or an unidentified sender gives the assistant a credential in `ARCHON_TURN_CREDENTIAL` that names the chatting user. Every `archon` call that carries it acts as that user, not as the operator:

- The operations in [the operator table](#who-can-use-each-operator-operation) run as that user and are allowed or refused exactly as over HTTP. A member's assistant cannot cancel or abandon another user's run, or reset the saved sessions of every conversation (`not_permitted`, exit 2).
- The assistant's instructions teach only the operations the table lets that user use. A member's assistant is not taught to register, move or remove a project; it tells the user that needs an admin.
- Of the commands off the table, only reads of runs (`archon workflow runs`, `get`, `status`, `logs`, `wait`, `attention`, `artifacts`, `list`), `archon version` and `archon help` run. Every other command, such as `archon user role`, `forge`, `script`, `setup` or `plugin`, is refused with exit 1, for an admin's assistant too.
- The turn revokes its credential when it ends, so a later call with it is refused rather than run as the operator. A credential whose process died first expires after 24 hours.
- A provider that cannot be given environment variables cannot carry the credential, so such a turn on it fails instead of running.

The operator's own chat, `archon chat`, and every chat on a single-user install get no credential, so the assistant's shell acts as the operator.

The assistant's operation tools always run as the message's sender, on every install. On a single-user install, a chat or GitHub user who is a member is therefore refused the admin-only tools, and an assistant with operation tools is not taught to register, move or remove a project for them; it says that needs an admin. The operator makes that user an admin with `archon user role <user-id> admin`.

The credential governs the assistant's own `archon` calls; it is not a sandbox. The assistant has [full shell access](#permission-model) as the install's OS user, so a command that drops the variable or opens the database file directly still has the install's power. Do not give a chat assistant to users you would not trust with that shell.

## Who can use each operator operation

Every operator operation declares who may use it, and the operator table enforces that one declaration on every surface. The rule is the one above: anyone who reaches the install may read; the local operator may do everything; a signed-in user may act on a run they started, or on anything as an admin, and reset the saved sessions of a conversation they may reach; what has no starter, such as a project, a hold, the install's capacity or its backups, needs an admin. Listing backups is admin only too, as it reads any directory on the server's machine. An admin-only operation is checked by the table before it reads its input; for an operation on a run, the run's own check decides whose run it is. Anyone identified may start a run; a start that adopts or supersedes another user's run needs that run's starter or an admin. `nodeSessionReset` follows the conversation rule under [Adapter Authorization](#adapter-authorization) instead: under distinct users, a signed-in user may reset a scope that is a conversation they may reach, a scope they may not reach is refused as `unknown_scope` (404), and resetting every scope at once is refused with `not_permitted` for everyone but the operator.

A caller who may not is refused with `not_permitted` and nothing is written (for an admin-only operation, nothing is read either): HTTP answers 403, and chat replies with the refusal. A caller whose user record cannot be looked up gets 503 over HTTP. The CLI, except under a [chat turn credential](#the-chat-assistants-shell), and the cleanup timer that `archon isolation cleanup schedule install` installs, act as the operator. Chat's `/remove-project` follows `projectRemove`.

| Operation | CLI | Route | Who may use it |
| --- | --- | --- | --- |
| `attentionGet` | `archon workflow attention` | `GET /api/attention/get` | Anyone who reaches the install |
| `attentionFeed` | `archon workflow attention` | `POST /api/attention/feed` | Anyone who reaches the install |
| `attentionAnswer` | `archon workflow answer` | `POST /api/attention/answer` | The run's starter or an admin |
| `attentionWithdraw` | `archon workflow withdraw` | `POST /api/attention/withdraw` | The run's starter or an admin |
| `attentionClaim` | `archon workflow claim` | `POST /api/attention/claim` | The run's starter or an admin |
| `attentionRelease` | `archon workflow release` | `POST /api/attention/release` | The run's starter or an admin |
| `attentionLabel` | `archon workflow label` | `POST /api/attention/label` | The run's starter or an admin |
| `waitSignal` | `archon workflow signal` | `POST /api/wait/signal` | The run's starter or an admin |
| `projectList` | `archon project list` | `GET /api/project/list` | Anyone who reaches the install |
| `projectAdd` | `archon project add` | `POST /api/project/add` | Admin only |
| `projectRename` | `archon project rename` | `POST /api/project/rename` | Admin only |
| `projectMove` | `archon project move` | `POST /api/project/move` | Admin only |
| `projectSet` | `archon project set` | `POST /api/project/set` | Admin only |
| `projectRemove` | `archon project remove` | `POST /api/project/remove` | Admin only |
| `isolationList` | `archon isolation list` | `GET /api/isolation/list` | Anyone who reaches the install |
| `isolationCleanupStale` | `archon isolation cleanup` | `POST /api/isolation/cleanup-stale` | Admin only |
| `isolationCleanupMerged` | `archon isolation cleanup` | `POST /api/isolation/cleanup-merged` | Admin only |
| `isolationComplete` | `archon isolation complete` | `POST /api/isolation/complete` | Admin only |
| `triggerRetry` | `archon trigger retry` | `POST /api/trigger/retry` | Admin only |
| `triggerWithdraw` | `archon trigger withdraw` | `POST /api/trigger/withdraw` | Admin only |
| `triggerRecoverPreparation` | `archon trigger recover-preparation` | `POST /api/trigger/recover-preparation` | Admin only |
| `runStart` | `archon workflow run` | `POST /api/run/start` | Anyone identified; continuing a run needs its starter or an admin |
| `runCancel` | `archon workflow cancel` | `POST /api/run/cancel` | The run's starter or an admin |
| `runAbandon` | `archon workflow abandon` | `POST /api/run/abandon` | The run's starter or an admin |
| `runPause` | `archon workflow pause` | `POST /api/run/pause` | The run's starter or an admin |
| `runResume` | `archon workflow resume` | `POST /api/run/resume` | The run's starter or an admin |
| `runRestart` | `archon workflow restart` | `POST /api/run/restart` | The run's starter or an admin |
| `runListEnded` | `archon workflow runs` | `POST /api/run/list-ended` | Anyone who reaches the install |
| `runEndTurn` | `archon workflow end-turn` | `POST /api/run/end-turn` | The run's starter or an admin |
| `runReleaseContainer` | `archon workflow release-container` | `POST /api/run/release-container` | The run's starter or an admin |
| `nodeSessionReset` | `archon workflow reset-sessions` | `POST /api/node-session/reset` | Whoever may reach the conversation |
| `runDeleteOld` | `archon workflow cleanup` | `POST /api/run/delete-old` | Admin only |
| `runRemoveOrphanFiles` | `archon workflow cleanup` | `POST /api/run/remove-orphan-files` | Admin only |
| `runRetireFiles` | `archon workflow cleanup` | `POST /api/run/retire-files` | Admin only |
| `itemConfigSet` | `archon workflow config` | `POST /api/item/config-set` | Admin only |
| `itemChangeRecord` | `archon item change-record` | `POST /api/item/change-record` | Admin only |
| `itemMergeRecord` | `archon item merge-record` | `POST /api/item/merge-record` | Admin only |
| `itemEnd` | `archon item end` | `POST /api/item/end` | Admin only |
| `itemOrder` | `archon item order` | `POST /api/item/order` | Admin only |
| `itemList` | `archon item list` | `POST /api/item/list` | Anyone who reaches the install |
| `itemPriorityWithdraw` | `archon item priority-withdraw` | `POST /api/item/priority-withdraw` | Admin only |
| `itemPrioritySet` | `archon item priority-set` | `POST /api/item/priority-set` | Admin only |
| `itemTitleSet` | `archon item title-set` | `POST /api/item/title-set` | Admin only |
| `rulingRecord` | `archon ruling record` | `POST /api/ruling/record` | Admin only |
| `rulingWithdraw` | `archon ruling withdraw` | `POST /api/ruling/withdraw` | Admin only |
| `landingRecord` | `archon landing record` | `POST /api/landing/record` | Admin only |
| `linkRecord` | `archon link record` | `POST /api/link/record` | Admin only |
| `linkWithdraw` | `archon link withdraw` | `POST /api/link/withdraw` | Admin only |
| `eventList` | `archon event list` | `GET /api/event/list` | Anyone who reaches the install |
| `capacityList` | `archon capacity list` | `GET /api/capacity/list` | Anyone who reaches the install |
| `capacitySet` | `archon capacity set` | `POST /api/capacity/set` | Admin only |
| `capacityRelease` | `archon capacity release` | `POST /api/capacity/release` | Admin only |
| `trackerRelease` | `archon tracker release` | `POST /api/tracker/release` | Admin only |
| `backupCreate` | `archon home backup` | `POST /api/backup/create` | Admin only |
| `backupList` | `archon home backups` | `GET /api/backup/list` | Admin only |
| `backupRestore` | `archon home restore` | `POST /api/backup/restore` | Admin only |
| `backupCompact` | `archon home compact` | `POST /api/backup/compact` | Admin only |
| `databaseRecreateTables` | `archon home recreate-tables` | `POST /api/database/recreate-tables` | Admin only |
| `holdSet` | `archon hold set` | `POST /api/hold/set` | Admin only |
| `holdAllow` | `archon hold allow` | `POST /api/hold/allow` | Admin only |
| `holdWithdraw` | `archon hold withdraw` | `POST /api/hold/withdraw` | Admin only |
| `holdList` | `archon hold list` | `GET /api/hold/list` | Anyone who reaches the install |
| `credentialUse` | `archon credential use` | `POST /api/credential/use` | Admin only |
| `credentialList` | `archon credential list` | `GET /api/credential/list` | Anyone who reaches the install |
| `operatorWhoami` | `archon operator whoami` | `GET /api/operator/whoami` | Anyone who reaches the install |
| `operatorTokenCreate` | `archon operator token create` | `POST /api/operator-token/create` | Admin only |
| `operatorTokenList` | `archon operator token list` | `GET /api/operator-token/list` | Admin only |
| `operatorTokenRevoke` | `archon operator token revoke` | `POST /api/operator-token/revoke` | Admin only |
| `oauthGrantList` | `archon operator oauth-grant list` | `GET /api/oauth-grant/list` | Admin only |
| `oauthGrantRevoke` | `archon operator oauth-grant revoke` | `POST /api/oauth-grant/revoke` | Admin only |
