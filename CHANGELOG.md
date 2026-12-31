# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.21.2] - 2026-12-29

A security fix for everyone who runs `archon serve`, most of all without web login. Nothing else changes.

### Security

- A website open in your browser could call an Archon server on your machine or network. Without web login it could read your projects and runs, add a project and start a workflow, which runs commands. The server now answers web pages of its own console only. If you run `archon serve`, update now. Until you have, stop the server while you browse.
- The console works as before on localhost, an IP address, a local or Tailscale name, and behind an https proxy. Three setups need a setting:
  - The console over plain `http` under a full domain name, also in Docker: set `WEB_UI_ORIGIN` to that address, such as `http://archon.example.com:3090`.
  - A page of your own at another address that calls the API, also on another localhost port: set `WEB_UI_ORIGIN` to its address. Several are separated by commas. `*` is no longer taken.
  - Scripts that read from the server under a public name without a token: set `ARCHON_PUBLIC_URL` to that address. `/api/health` stays open under any name.

## [0.21.1] - 2026-12-29

A security fix for servers with web login. Nothing else changes.

### Security

- A server with web login on accepted the request header `X-Archon-User` as a signed-in user, also when nobody had set up a proxy to send it. Anyone who could reach the server could use it without signing in. Archon now reads such a header only when you name it in `ARCHON_WEB_AUTH_HEADER`. If you run a server with login that others can reach, update now. If you cannot, set `ARCHON_WEB_AUTH_HEADER` to a long random name and restart. An install on your own machine without web login is not affected.

### Changed

- **If a proxy of yours signs people in and sends `X-Archon-User`, set `ARCHON_WEB_AUTH_HEADER=X-Archon-User` before you update,** and make the proxy remove that header from what clients send. Without the setting Archon ignores the header: with web login on, people have to sign in, and without it, everyone your proxy lets through acts as the operator, with full rights. The setting keeps the same users.
- The README recommends keeping an install off the public internet.

## [0.21.0] - 2026-12-28

A plugin marketplace, events that no longer need a restart, and an Archon that keeps working when PostgreSQL, a plugin or one project does not. Read [Upgrading to 0.21](https://archon.diy/upgrading/0-21/) first: until you run `archon event move`, no label or webhook starts work.

Not tested against the real services: signing in from claude.ai through the new MCP sign-in, and a GitHub webhook that starts a run. Tell us if either fails for you.

### Breaking

- Event sources and bindings are files of their own in `~/.archon/events`. The file that `ARCHON_WEBHOOK_SOURCES` or `--sources` names is no longer read: run `archon event move` once. A running watcher now uses a change without a restart. (#8365)
- A GitHub webhook makes Archon read what changed, and that read starts the work. A webhook source without `observe` no longer loads its label, new issue and settled check bindings: run `archon event source set <id> --every 180`. (#8325)
- `archon pack bindings --apply` also adds, replaces and removes the pack's event bindings. One you removed stays removed, and a file you edited is kept, also with `--force`. The shape of its `--json` changed. (#8380)
- A release binary runs `bun` script steps on its own Bun, so the machine needs no `bun`. A package that a step imports must be installed in the project: it is no longer downloaded while the step runs. (#7391)
- Claude nodes need Claude Code 2.1.327 or newer. `archon doctor` and the start of a node name the version and `claude update`. (#8180, #8183)
- An include whose id is also a node inside an included block is refused at load. It used to take that node's place without a word. (#8376)
- A run is refused before it starts when its tier, alias or default sets an effort its model does not offer. (#8177)
- A shell or script node that reads a run value over 128 KiB from its environment fails before it starts, and the error says how to read it from its file. Nodes that do not read it now start on Linux. (#8196, #8213)
- `ARCHON_DOCKER=false` overrides Docker detection. Before, only `true` meant anything. (#8366)
- While a forge plugin does not answer, a repository on a host that no working plugin serves is refused, instead of being registered a second time. (#8407)
- For code that embeds Archon: `WorkflowDeps.githubApp` is a function, `conversations.updateConversation` is gone, and `codebases.withRegistrationLock` replaces `removeUnregisteredCheckout`. (#8415, #7895, #8374)

### Security

- A repository can turn telemetry off, but never on or to another host, through its env files, config or an exported `.env`. (#8340, #8353)
- An `archon` command in a chat turn, a worktree setup or a dry run uses the operator's Archon home, not one a project's env names. (#8366)
- A captured GitHub delivery about a label, a new issue or checks starts nothing by itself when it is sent again: only what Archon then reads on GitHub counts. (#8325)
- Replies on GitHub threads no longer show server paths when a chat turn or command fails. The server log has the full text. (#8423, #8431)
- Sessions of the form login end on the server after `COOKIE_MAX_AGE` and when the username or password changes. Everyone is signed out once. (#8186)
- A remote's password is masked also when its path holds an `@`, and the log uses the same credential names as the other masks. (#8262, #8014)
- An approved container write-back refuses when the live folder changed after the review, and asks again with the current changes. (#8015)
- A run the server starts reads its worktree and submodules as the run's user, not as the server. (#8424)

### Added

- [archon.diy/plugins](https://archon.diy/plugins/) is a marketplace with official plugins, search, install counts and a warning on plugins nobody has checked. `archon plugin search` finds them from the terminal. (#7915, #8344, #8448)
- `archon plugin list` shows available updates and prints JSON. (#8343)
- `archon item order --url <issue>` orders an issue by its address, also over HTTP, chat and MCP. (#8316)
- An operator can list the items in flight on a project, from the CLI, HTTP, chat and MCP. (#8273)
- A project can be renamed to another `owner/repo` and keeps its items, runs, storage and history. `archon doctor` reports a repository that was renamed or transferred on GitHub, with the command that follows it. On a shared database, update every Archon before you rename. (#8317, #8364)
- A block can take the agent session of the workflow that includes it and continue it. (#8164, #8165)
- `archon home recreate-tables` recreates lost PostgreSQL tables. Archon reports a lost table and no longer starts with an empty one in its place. (#8268)
- A chat plugin can show what a cancel could not clean up. (#8398)

### Changed

- Installing a plugin sends its public GitHub id with the telemetry event, so the marketplace can count installs. `archon provider add` and `archon setup` count too. Nothing is sent when telemetry is off. (#8332, #8455)
- Reading a forge again costs no GitHub quota when nothing changed. (#8321)
- Archon no longer writes a starter `~/.archon/config.yaml` when it reads its config. (#8295)
- `archon workflow run` exits 0 when the run's own `cancel:` node ended it. (#8173)
- `archon workflow get`, `wait`, `logs` and `artifacts` know a start that is still queued, and `wait` waits for it. (#8392)
- `archon trigger withdraw` also takes a start that a hold keeps, and says what it knows about any other id. (#8434)
- After `archon hold withdraw`, each start that was refused is named with its reason and its retry command, in `refusedStarts`. (#8432)
- Restarting a run whose restart is queued or running answers with that restart. It used to start, and bill, the same work twice. (#8456)
- `archon project add` refuses a `--name` that differs from the registered one, instead of dropping it. (#8142)
- A failed `archon workflow dry-run --json` prints one document, the trace. (#8191)
- An MCP client gets only an auth method the server advertises. A local client can register a loopback address without `application_type`. (#8297, #8335)
- A caller that cannot be looked up is answered as a failure, HTTP 503, and no longer as not permitted. (#7732, #8021)

### Fixed

Server and login:

- In GitHub App mode, runs that `archon serve` started had no GitHub login. (#8415)
- A PostgreSQL restart or dropped connection no longer ends the server. (#8414, #8428)
- A start for a connected user no longer needs the GitHub App to answer. (#8424)
- A server in GitHub App mode no longer advises setting `GH_TOKEN`, which stopped it from starting. (#8429)
- `archon setup`, run again, applies the settings you type, or asks before it keeps the saved ones. (#8433)
- `archon setup` asks for the GitHub @mention by name. (#8413)

Projects and git:

- One project with a relative stored path no longer stops commands for every other project. (#8375)
- Parallel first registrations of one folder, checkout or URL all return the one project. (#8158, #8189, #8275, #8338)
- Adding a project again after its checkout was deleted waits for a complete clone, and a webhook shows a checkout only once its clone is complete. (#8374, #8393)
- A mention reaches a project that was registered from GitHub's port 443 SSH address. (#6700, #8407)
- A GitHub mention gets a reply when its repository cannot be cloned or synced, and a clone or fetch that fails gives git's own reason. (#8423, #8388)
- Starts at the same moment in one repository each get their worktree. Finishing or removing one waits for another start instead of leaving it behind, and a worktree left locked is reported with the command that unlocks it. (#8306, #8342, #8352, #8359, #8368)
- Every git call Archon makes ends within a time limit, also when a credential helper hangs. (#8242, #8252)
- `archon` finishes a branch whose only remote is not called `origin`, or that has none. (#8274)
- A source install starts and resumes runs in a project whose `.env` names a GitHub App key. (#8369)

Runs:

- Cancelling, pausing, abandoning or resetting a run finds the process that really runs it, takes its sub-runs along, and names a command that works when it refuses. (#8153, #8167, #8194, #8264, #8290, #8378, #8389)
- A cancelled run that still reads paused shows as stopping, and an answer cannot undo the cancel. (#8363)
- Cancelling a paused sub-run releases its scratch files and images. (#8398)
- A run whose workflow source is gone fails with that reason, and is never offered a resume. (#8156, #8161)
- A start that is refused, or that fails, says why everywhere, and no run stays pending or running because of it. (#8221, #8237, #8250, #8254, #8301, #8371)
- An ended run whose commands may still be alive keeps its slot and checkout until an operator releases it. (#8278)
- A restart keeps its resource's limit, and a queued one says what it waits for. (#8381, #8391, #8454)
- Starts no longer fail while old workflow sources are swept. (#8303)
- A start whose checkout git cannot read says so, instead of that it shares no history with the base branch. (#8459)
- A resumed loop continues each session where it last completed. (#8277)
- A run paused on a usage limit names the credential, and goes on soon after you switch it. (#8302, #8399)
- Runs from 0.18 that list a removed provider can be resumed. (#7799)
- A Pi shell command that never returns ends as an error, not as a stuck turn. (#6632)
- On macOS, a finished node no longer fails with `kill() failed: EPERM`, and loses its answer, while a child process of its agent is still exiting. (#8476)
- A failed land step no longer stops when GitHub's answer lags behind the merge, and an item's landing cut leaves the managed clone alone. (#8280, #8294)
- A checks wait ends for a pull request from a fork, and only on events from the right repository. (#8229, #8263, #8266)

Triggers and packs:

- A start that waits for its host is refused once its trigger file is removed. It used to start with the removed binding. (#8154, #8163, #8300)
- One unreadable binding no longer stops the others, or hides its receipt. (#8226, #8276)
- `archon pack bindings` refuses the live triggers directory as `--out`, and rewrites an old trigger file that equals the pack's without `--force`. (#8326, #8019)
- `archon event add` refuses while an old sources file is not moved, so one label cannot start work twice. (#8452)
- `archon pack bindings --apply --dry-run` and `archon validate` refuse what the apply refuses. (#8171, #8172)
- `archon trigger check` reports a wake job whose executable is gone. (#8181)
- A retry an operator grants takes the start limit off the run's stop. (#8140)

Attention and the console:

- Attention lists a refused start, a broken binding, a lost host and an unknown outcome once, with the step that clears it. (#8155, #8175, #8176, #8188, #8228, #8260, #8401, #8416, #7751)
- The console can end any paused run, offers Resume first when a run's error says to fix and resume, and keeps a restart's result on the page. (#8402, #8289, #8454)
- A failed run page can be retried. (#8149)
- A finished run reports to its conversation the same way from the server and the terminal. (#7895)
- Text about a hold names the project an item is on. (#7801, #8151)

Speed, files and output:

- On PostgreSQL, starts hold the install-wide lock for less time, and reports no longer wait for it. Finding the retry of a refused start uses an index. (#8195, #8202, #8204)
- On Windows, replacing a file that another process reads no longer fails, and runs start fewer git processes. (#8208, #8236)
- A write that fails leaves no temporary file behind. (#8190)
- Metadata that is not an object no longer hides later changes. (#6960, #8016)
- `--json` and `--quiet` print no log lines. (#8379)
- `archon workflow runs --all` and `status --all` answer from any directory. (#8282)
- Workflow inputs named like a credential are shown again, and no longer corrupt a plugin's reply. (#8187, #8192, #8272)
- `archon forge` answers a stop signal that arrives as it starts to wait for a rate limit. (#8453)
- Errors from Slack, plugin installs, forge reads, attention flags and a missing default branch name the real cause. (#8174, #8178, #8298, #7711, #8022)
- `archon workflow test` no longer fails in other projects on Archon's own examples. (#8400)
- An include of a workflow that failed to load names the file. (#8157)
- Run lists leave out input payloads. (#8023)
- Ctrl-C on a queued start says that it is queued, and how to withdraw it. (#8408)

## [0.20.2] - 2026-12-19

A patch for 0.20: commands work from the home directory again, scheduled runs work on Windows, and a reply cut off at the output limit can no longer pass as a node's structured output.

### Changed

- `archon chat` exits 1 when its message fails, still printing the error reply; it used to exit 0. Scripts that read its exit status now see the failure. (#8125)
- `archon doctor`'s Database check names every engine table the connected SQLite or PostgreSQL store lacks, and fails (exit 1) when any are missing. The troubleshooting and database docs use it instead of raw `psql` probes. (#8108)
- A detached node's timeout is reported only after its whole process group is gone: a child that ignores SIGTERM is killed and confirmed gone first. If the process tracker has died and absence cannot be confirmed, the node fails as a cleanup failure instead of a clean timeout. (#8129)
- A failed `bash:` node names the executable it ran in its error, such as `failed [exit 66] running 'C:\Program Files\Git\bin\bash.exe'`, and the `dag_node_failed` log carries it as `command`. (#8124)

### Fixed

- Every `archon` command run from the home directory exited 1 when `~/.archon/.env` set a GitHub App key, because the install's own env file was also read as a repository's and refused. It now loads once, as the install's file; a repository's `.archon/.env` that sets those keys is still refused. (#8123)
- On Windows, a run started by an `archon trigger schedule install` timer failed at its first `bash:` node with exit 66 and no output. The schedule launcher closed its hidden desktop before the detached run attached to it; the desktop now stays open for the whole run. Installed timers pick this up once their `archon` binary is updated. (#8130)
- A reply a provider cut off at its output-token limit could still be accepted as a node's structured output, after JSON repair closed the truncated object: a review cut between two findings read as a shorter, valid review. Such a reply is now never accepted. (#8141)
- A compiled Archon finds Codex installed at `~/.local/bin/codex` or on PATH, after `CODEX_BIN_PATH`, `codexBinaryPath`, the vendor folder and the npm install folders. Claude and Codex share one lookup. (#8128)
- `archon trigger retry` of a fired start that is refused again names the file it was fired from and its fix, as the first refusal does. (#8139)
- The console's runs feed and draft run card show a Retry after a failed load and recover without a page reload, keeping a re-run's inputs. (#8138)
- The docs say how to delete an Archon home whose workflow sources are sealed read-only (`chmod -R u+w` first). (#8122)

## [0.20.1] - 2026-12-18

The first 0.20 release with binaries: 0.20.0 was tagged but its release build failed, so it shipped none.

Updating from 0.19? Follow https://archon.diy/upgrading/0-20/ : 0.20.1 carries every 0.20.0 change listed there.

### Fixed

- **First release with working binaries after v0.20.0's missing-provider smoke failure.** v0.20.0 was tagged, but its release build stopped at the missing-provider smoke test, so it shipped no binaries; its GitHub release was removed and the tag is kept for history. `install.sh` and Homebrew never moved to v0.20.0. (#8114)
- A workflow start on an install with no AI provider says `no AI provider is installed` and names `archon provider add <claude|codex|pi>`, instead of telling a new install to set a default provider it does not have. (#8114)

## [0.20.0] - 2026-12-18

Every operator action is one operation on one table that the CLI, HTTP, chat and a new MCP server at `/mcp` all reach, hosted AI clients sign in over OAuth, operators claim attention and name themselves with tokens, projects spend named AI credentials, `archon update` and home backups cover every install kind, and the approval gate is gone.

Updating from 0.19? Follow https://archon.diy/upgrading/0-20/ : it lists the update steps and every change that needs an action, and each entry below that needs one is described there.

### Breaking

#### Every install

- Provider plugins speak protocol 8. Reinstall your providers on a release binary; a provider built for an older protocol reports a version mismatch and a run that needs it fails before it starts. (#7482, #7512)
- `archon serve` binds `127.0.0.1` when `HOST` is unset and no login gates the API. Set `HOST=0.0.0.0` to reach such a server from another machine; the Docker image already does. (#7985)
- Chat's `/workflow` starts a run through `runStart`, as every other surface does: a thread's runs share its checkout, a pull request comment runs detached at the pull request's head, definitions are read from the base branch with the checkout's uncommitted files on top, and a start with no identified sender is refused. (#7897)
- Chat no longer operates runs or worktrees by command. `/workflow status`, `get`, `cancel`, `resume`, `abandon`, `approve`, `reject`, `respond` and `reset-sessions`, `/worktree`, `/register-project`, `/update-project` and the `manage_run` and `register_project` tools are removed; the assistant gets the operator operations as tools instead, and a removed command names the CLI command that replaces it. (#7525, #7769, #7820, #7821, #7887)
- A parent blocked on sub-runs pauses on a `children` wait, and a restart is a queued start. A 0.19 binary on the same database handles neither correctly: update every archon process on the install together. (#7526, #7710)
- A target repo's `.env` can no longer set `ARCHON_HOME`, `PATH` or the GitHub App keys; Archon keeps the value you exported. Start a source CLI with `bun --no-env-file` or as `archon`. (#8046)
- Attention items change shape: an item you can claim and answer has kind `ask` (was `attention`), `stopped` and `run_failed` items no longer carry `checkout`, and a refused restart shows on its `stopped` item instead of as its own `refused_start`. (#7924, #7993, #8037)

#### Workflow authors

- The `approval:` gate, interactive loops, the prose `until:` signal and workflow-level `modelReasoningEffort:` are removed, and a workflow that declares one fails to load naming its replacement: a `wait:` attention node, `until_field` or `until_bash`, and `effort:`. (#7649, #7527)
- A workflow is refused before it spends when a provider cannot apply what a node asks: `agents:` on a `loop:` node, tool limits or inline agents on a provider without them, and `maxBudgetUsd` or `budget.max_spend_usd` on a provider that cannot cap or report cost. `archon validate workflows` reports each as an error. (#6850, #7497)
- A run fails when a node writes into its frozen source, when it ends with its worktree off its own branch (`checkout_off_branch`), or when a `mutates_checkout: false` node moves HEAD. (#8032, #7771, #7487)
- An agent node's shell gets an empty `ARCHON_HOME`; read `ARCHON_INSTALL_HOME` or call `archon`. (#7571)

#### Config

- `workflows.quotaFallbackDelayMs`, `workflows.quotaMaxAttempts` and `workflows.quotaDeadlineMs` are removed and fail the config load. (#7527)
- `BETTER_AUTH_URL` is removed. `ARCHON_PUBLIC_URL` is the install's one public base URL, for web login, `/mcp` and console links, and must be `https` except on a loopback host. A Docker cloud install derives it from `DOMAIN`, and `Caddyfile.example` lets `/mcp` and the OAuth paths past Caddy's logins. (#7945, #7953, #7949, #7965)

#### GitHub App mode

- `worktree.postCreate` gets no authenticated `git` or `gh`, and a folder project's git reaches only the repositories listed for it under `githubApp.tokenRepositories`. (#7436)
- A repository's `.archon/.env` that sets a `GITHUB_APP_*` key stops boot; App settings come only from the install env. (#7500)

#### HTTP API clients

- Operator routes follow from each operation's resource and action, with no aliases: run start, cancel, resume, abandon, pause, end-turn and signal move under `/api/run/*` and `/api/wait/signal`; projects under `/api/project/*`; holds, items, rulings, links and node-session reset under their own resources; old routes answer 404. (#7828, #7629, #7668, #7667, #7633, #7821, #7560, #7820, #7630, #7767, #7748, #7783, #7730)
- The run gate routes (`approve`, `reject`, `respond`, `answer`) and `GET /api/runs/{runId}/attention` are removed; `POST /api/attention/answer` by ref is the one answer, and its refusals are typed. (#7588, #7412)
- Operations share their refusals, permissions and result shapes: `project_ambiguous` with `{ id, name }` candidates, `unknown_project` for an unregistered project in item reads and attention, admin or operator only for project changes, and `undrainedHosts` and `continuation` on writes that start waiting work. (#7709, #7718, #7719, #7730, #7781, #7792, #7793, #7796, #7560, #7820, #7717, #7720)
- The workflow builder routes (`GET`, `PUT`, `DELETE /api/workflows/{name}`, `POST /api/workflows/validate`) and two unused run routes are removed. (#7599, #7590, #7527)
- `GET /api/providers/pi/models` is `GET /api/providers/{id}/models?scope=install|user`, `PATCH /api/config/assistants` deletes a field sent as `null`, the `blocked_on_child` and `awaiting_response` attention kinds are gone, and `GET /api/forge/subjects` masks the change URLs it returns. (#7512, #7541, #7526, #7649, #8071)
- Holds name the whole install with `install: true`, and new routes cover worktree listing and cleanup, run cleanup and landing records. (#7969, #7626, #7825, #7764)

#### CLI

- `archon workflow run` takes `--workflow` and `--project`, starts through `runStart` and follows the run; dry runs are `archon workflow dry-run` and a local checkout runs with `archon workflow try`. (#7864)
- Run commands take flags, not positionals: `resume`, `cancel`, `abandon`, `pause` and `end-turn` take `--run`, `reset-sessions` takes `--workflow`, `signal` and `attention` take `--ref`, `trigger retry`, `withdraw` and `recover-preparation` take `--receipt`, `--binding` and `--request`, `workflow cleanup` takes `--days` and `--yes`, `isolation cleanup` takes `--days`, and `ai capacity release` and `tracker release` become `capacity release --attempt` and `tracker release --project`. (#7668, #7629, #7667, #7666, #7821, #7633, #7412, #7632, #7884, #7825, #7626, #7815)
- `workflow approve`, `reject` and `respond` and `--pause-at-gates` are removed; `workflow answer --ref` decides a pause, and `workflow withdraw --ref` withdraws an answer. (#7588, #7649, #7412)
- Item and record commands moved off `archon workflow` to their own resources: `item end`, `item title-set`, `item priority-set`, `item priority-withdraw`, `item change-record`, `item merge-record`, `landing record`, `ruling record`, `ruling withdraw`, `link record`, `link withdraw`, `isolation complete` and `workflow restart`. Every undo is `withdraw`, and `hold` names the install with `--install`. (#7767, #7765, #7760, #7764, #7748, #7761, #7814, #7710, #7783, #7630, #7969)
- `archon project add` takes `--path` or `--url`, `project rename` is new, and `project list` is the `projectList` operation. (#7820, #7969)
- Every command refuses a flag it does not read, only commands that record who acted take `--as`, whole-number flags take only digits, and attention refusals exit `2` as `{ ok: false, refusal }`. (#7570, #7745, #7721, #7412)
- A chat assistant runs `archon` as the chatting user. (#7997)
- An item records its run config, which `workflow config` changes. (#7689)
- Output and exit codes change for worktree listing and cleanup, `workflow wake --watch --json`, `archon validate` on a malformed config, a kept remote branch, a worktree with uncommitted work, and a base branch missing on a repository with no remote. (#7626, #8067, #8055, #8047, #8033, #8083, #8057)

#### Chat plugin authors

- In `archon-chat/1`, a pause is decided only with `answer` by ref; `approve`, `reject` and `respond`, the `gate` notice and the `approval_pending` event are removed. (#7588, #7649)

#### Provider plugin authors

- Protocol 8: a plugin asks the host for a credential's current grant with `_archon/current_credential`, and `listModels` is required and receives the Settings scope. (#7482, #7512)

### Security

- A target repo's `.env` can no longer replace an operator's exported `ARCHON_HOME`, `PATH` or GitHub App keys, and its values never reach Archon or its runs. (#8046)
- Forge answers in `GET /api/forge/subjects`, its cache file and its logs mask secrets in URLs and reasons, and distinct remotes no longer share cached answers. Log lines also mask URL credentials, as operator text already did. (#8071, #7988)
- A run's frozen workflow source is read-only, so a node cannot change the source other runs share. (#8032)
- Tests started inside an agent node no longer inherit the node's git credential helper, and every test process starts without the operator's GitHub credentials or the checkout's `.env`. (#8066, #7604, #7557)
- `archon serve` no longer exposes an install without a login to the network by default. (#7985)
- Every operator operation declares who may use it and the table enforces it; the CLI, chat host and server routes cannot call a store write around the table, and `bun run lint` fails a surface that reaches an operation directly. (#7709, #7846, #7827, #7914, #7883)
- A member's chat assistant runs `archon` as that member and no longer offers admin-only project operations. (#7997, #8000)
- Anonymous OAuth client registration is rate limited per address, and DCR clients nobody signed in with are capped. (#7980)
- An agent node's shell no longer holds `ARCHON_HOME`, and GitHub App settings come only from the install env, never from a repository. In App mode, worktree setup gets no authenticated git and a folder project reaches only its listed repositories. (#7571, #7500, #7436)

### Added

#### Operator operations

- Every operator action is one entry on the operator operation table, which declares its input, refusals and permission once and serves the CLI, HTTP, chat tools and `/mcp` from it. (#7572, #7709, #7730, #7755, #7769)
- Starting a run is the `runStart` operation on every surface, and a run started for a conversation streams into that conversation on its platform. (#7828, #7897, #7864, #7888, #7885)
- Cancel, resume, abandon, pause, restart, end-turn and node session reset work by run id or by item on the CLI, HTTP, chat and the console, and a refused cancel offers abandon. (#7629, #7668, #7667, #7666, #7710, #7821, #7718)
- Items are ended, titled, prioritised, linked and ruled on, and their change, merge and landing recorded, through the table on the CLI and HTTP. (#7767, #7765, #7760, #7764, #7761, #7748)
- Projects are added, renamed, moved, removed, listed and given a base branch through the table, so no operator edits the database. (#7560, #7820, #7887, #7969)
- Worktrees are listed, cleaned up and completed, runs are cleaned up after a listing, holds are set, allowed, withdrawn and listed, resource capacity is set and read, and a stuck tracker pass or provider attempt is released, all through the table. (#7626, #7814, #7825, #7630, #7627, #7815)
- Withdrawing a queued trigger start, recovering a lost preparation, labelling an attention item and signalling an event wait work by ref on the CLI, HTTP and chat. (#7884, #7624, #7633, #7720)
- `archon workflow config` changes the run config of items in flight, for one item or every open item of a project. (#7689)

#### MCP and sign-in

- `archon serve` serves MCP at `/mcp` with attention tools, `whoami` and `operate`, which reaches every operation a model may call; the `archon-attention` skill and each operation's input are readable resources, and `archon skill export` writes the skill for clients that do not load skills over MCP. (#7868, #7872, #7927, #7947, #7961, #7946)
- Hosted AI clients such as ChatGPT and claude.ai add Archon by URL: `/mcp` answers with an OAuth challenge and discovery metadata, a person signs in and consents per client, and clients register by metadata document or dynamic client registration. (#7949, #7965, #7970)
- OAuth tokens can be read-only (`operator:read`), and a write asks the client to step up. Admins list and revoke grants, and a client's own revocation ends its grant. (#7971, #7972)

#### Credentials and operator tokens

- Operators store named AI credentials per vendor and choose which one each project's runs spend. Switching the default reaches runs paused on a usage limit and the starts it holds, and the pause names the credential and the switch in attention, `workflow get`, `status` and chat. (#7833, #7867, #8029)
- HTTP and MCP callers name their operator with a named operator token (`archon operator token create|list|revoke`), and a recorded answer says whether a token proved the name. `archon operator whoami` names the caller, its role, and a signed-in person's name and email. (#7848, #7957, #7923, #7961, #8082)

#### Attention

- Operators claim an attention item with a lease, so two never work or answer the same one. (#7849)
- `archon workflow attention --wait` returns what changed since a cursor, and waiters wake on writes from any process and at clock deadlines instead of polling. (#7702, #7904, #7912, #7928)
- Answering a run's gate says who continues the run, and names the commands that start a waker when no host will. (#8097)

#### Starts, limits and triggers

- `archon trigger retry` starts again a refused fire, schedule, webhook, label or run-caused start once its cause is fixed, and finishes a hand-off an unreadable trigger file left. An admin can grant a start refused at its used start limit one more with `--grant`. (#7450, #7632, #7670, #8030)
- A run can wait on a branch and is woken the first time its head settles green. (#7600)
- A refused start's stop record and refusal carry `retryable`, `route`, `stopRecord` and the source's `problem`, so attention and `trigger list` offer only the route that works. (#8060, #8070, #8080)

#### Install upkeep

- `archon update` updates source, quick-installer and Homebrew installs in one safe sequence: hold, drain, back up, update, check, restart the wake job, and withdraw only its own hold. (#7411, #7524, #7552, #7882)
- `archon home backup` backs up a running install, `home backup-schedule` keeps the newest backups on a timer, and `home restore` puts one back, refused while anything uses the store. (#7622, #7645, #7653)
- `archon serve --no-wake` runs a server that leaves paused runs to the CLI. (#7502)
- `archon doctor` and `archon validate commands` warn when a workflow's `bun` or `uv` script runtime is missing on this host. (#7499, #7587)

#### Workflows, packs and providers

- A pack can group its workflow folders one folder deep, such as `flows/<workflow>/` and `steps/<workflow>/`. (#7504)
- Every provider lists the models its install or personal connection offers, and Settings model fields offer them, searchable, with each model's reasoning levels. (#7512, #7541)
- A container run's write-back pauses at an attention wait that `archon workflow answer` resolves with apply or discard. (#7523)
- A settled result card ends with the run's usage report. (#6487)
- `archon home compact` shrinks the SQLite store, and refuses while a server, waker, hold, live run or open connection uses the home, when disk space is short, or on PostgreSQL and the file store; the database reference no longer prescribes a VACUUM recipe. (#8109)

### Changed

- Refusals and next-step messages name the real cause and a command or input that works on the surface that shows them, and every surface tells you how to answer a paused run the same way: by its ref, with only the choices it accepts. (#7993, #7782, #7741, #7746, #7744, #7758, #7784, #7984, #7991, #8058, #7679, #7850, #8059, #7546, #8092)
- Commands Archon prints quote their words for the platform's shell, so Windows paths are no longer POSIX-quoted. (#8077)
- A stage that reads an item's answers also gets rulings and the answers to waits in the item's runs, ordered by when they happened. (#7644, #8084, #8094)
- An item with parts reads `failed` or `stopped` whenever attention lists its stop, and `archon project list` lists every project with a `problem` and its repair when a stored path is relative or its checkout is gone. (#8069, #8045)
- Run cleanup by age counts from when a run ended, the same way in the database and the file store. (#8028, #8068)
- A folder project configured for containers runs in one from every start, or the start is refused. (#7854)
- An AI node's provider receives `ARTIFACTS_DIR`, like bash and script nodes. (#7456)
- Chat's `/workflow run` sends no "Starting workflow" line. (#8042)
- The console says what the CLI says for stopped items, failed runs and why a binding started a run. (#7685, #7594)
- `archon update` refuses a wake job whose executable is gone before it holds anything, and reinstalling the wake job keeps its interval. A hand-started wake watch warns when an env file it loaded changes. (#8044, #8054, #8055, #8067)

### Deprecated

- The bundled `sdlc` pack stays deprecated, as announced in 0.19. It still ships and runs in 0.20, and a later release removes it; install the Archon software factory with `archon plugin add dynamous-community/archon-software-factory`, or keep the frozen copy with `archon plugin add Wirasm/archon-sdlc-pack`.

### Removed

- The console's experimental workflow builder; edit workflow files and run `archon validate workflows`. (#7521)
- Leftover names of the removed approval gate, such as the `respond` run action and the `malformed_gate` unreadable reason. (#7759)

### Fixed

#### Windows

- A Windows run that ends on an engine the install replaced during the run now starts the starts queued behind it. (#7930)
- The full test suite passes on Windows. (#7533, #7545, #7544, #7555, #7598, #7636, #7639, #7690, #7756, #8027)

#### Runs and starts

- A run that ends after a Homebrew upgrade hands off to the installed engine, and the wake job keeps running after the upgrade. (#7582, #7408)
- A start queued behind a run that ended is admitted, a failed drain stays in attention as one item until its starts are admitted, and a start no drain covers shows in attention. (#7903, #7933, #7956)
- A refused start, and the stop that names it, clear once work starts on its item, and ending an item closes its refused starts. A source-rejected start shows in its project's attention. (#7966, #7922, #8081)
- Attention no longer reports an item as stopped while its next stage is handed on, and shows a failed run on the tick that delivers its event. (#7724, #7766, #7962)
- A refusal reason an older Archon does not know shows as unknown instead of being dropped. (#7995)
- A webhook start refused before it was recorded names the route that starts it again, and redelivering it works. (#7686)
- A node row that cannot be read, a node in retry backoff, an abandoned launch failure, a detached resume's receipts and nested `loop_group` exports are each read correctly. (#7597, #7586, #7584, #7581, #6893, #6842)
- A detached owner whose signalled wait another process completed exits `0`, and a file-store lock wait that times out names its holder. (#7567, #6881)
- A container run's container is gone by the time the run is reported ended, write-back works on a rootful Linux daemon, and artifacts stay owned by the operator on rootless Docker. (#7896, #7603, #8072)

#### Worktrees and git

- Worktree removal no longer discards edits hidden by skip-worktree or assume-unchanged flags. (#7583)
- A checkout on `main` fast-forwards on sync when a tag is also named `main`, linked worktrees of one repository share one project, and a project whose checkout is gone refuses registration on any of its remotes. (#7558, #7492, #7596)
- `isolation cleanup --merged --release-gone` releases worktrees whose repository is gone. (#7563)

#### Providers, forge and chat

- Concurrent Pi nodes on one ChatGPT subscription both complete when a refresh rotates the token, Pi image reads reach the model, and a node's effort applies to Pi extension providers. (#7482, #7501, #7488)
- Agents read background helpers' results before answering, instead of answering twice. (#7490)
- `archon setup` no longer reports a natively logged-in Claude, Codex or Pi as not configured. (#8056)
- `pr.draft` and `pr.ready` no longer fail when GitHub's read-back lags, a long forge rate limit is answered at once, and the forge creates a labelled issue as a GitHub App that may. (#7486, #7444, #8093)
- A Slack reply is never posted twice when a send fails with an unknown outcome, and a project switch during a queued chat start keeps its binding. (#8025, #7591)
- The SDLC review comment lists its discoveries inline and never publishes a host path. (#7496)

#### CLI, server and console

- CLI output says what happened once, help shows only the flags an operation accepts, withdrawing a hold reads "Withdrew the hold", and an unknown workflow subcommand prints the workflow help. (#7990, #7620, #7791, #7780)
- Saving settings keeps a CRLF `config.yaml` valid, a relative `ARCHON_HOME` reaches detached children intact, and a workflow route answers 400 for a `cwd` beneath a regular file. (#7491, #7684, #7422)
- Restore's waker refusal for another host's watch record says to delete it. (#8079)
- The console board no longer marks an item Queued for a pending observer run, and keeps short item keys on one line. (#7595, #7628, #7729)
- The `no_waker` attention item on a `--no-wake` server no longer tells the operator to start `archon serve`, and lists the same waker commands an answer does. (#8107)

## [0.19.0] - 2026-12-10

Pi and ChatGPT subscriptions reach providers as request data, Claude, Codex and Pi run on their latest SDKs, the full suite passes on Windows, a run's GitHub token is bound to the run and its repositories, holds can cover one project or item, a pack applies and retires its bindings as one set, the Console says why work is stuck, and Copilot, OpenCode and the bundled Telegram, Discord, Gitea and GitLab adapters are removed.

Updating from 0.18? Follow https://archon.diy/upgrading/0-19/ : it lists the update steps and every change that needs an action.

### Breaking

#### Every install

- A run's GitHub token request is bound to the run and its project's repositories, and ends with the run. A run that 0.18 started has no GitHub token until it is resumed, and `git fetch` or `gh` in a managed clone from your own shell no longer gets a token from Archon; the credential helper says so on stderr. Drain before the update and resume such runs after it. (#7118)
- Provider plugin protocol 6. The system prompt, spend limit, fallback model and output schema travel only on the request (`systemPromptText`, `maxBudgetUsd`, `fallbackModel`, `outputFormat`), not in `nodeConfig`, and Pi and subscription credentials arrive as request data in memory instead of `auth.json` files. A protocol 4 or 5 plugin fails at connect. On a release binary, reinstall the providers you use (`archon provider add claude codex`) and update each third-party provider once its author ships protocol 6; plugin authors rebuild against `@archon/provider-contract`. A multi-part system prompt is now the same instructions on every provider; Pi dropped one before. (#6889, #6924, #7208)
- Claude nodes run on Claude Agent SDK 0.3.337. Where Archon runs a Claude Code you installed yourself, a version older than 2.1.334 no longer gets the fresh-session retry for a missing resumed session, and an `mcp:` node on one older than 2.1.326 fails at startup. Update Claude Code to 2.1.334 or newer. (#7434)
- The unprefixed Codex setup variables `CODEX_ID_TOKEN`, `CODEX_ACCESS_TOKEN`, `CODEX_REFRESH_TOKEN` and `CODEX_ACCOUNT_ID` are no longer read. Rename them to `ARCHON_CODEX_ID_TOKEN`, `ARCHON_CODEX_ACCESS_TOKEN`, `ARCHON_CODEX_REFRESH_TOKEN` and `ARCHON_CODEX_ACCOUNT_ID`. (#7209)
- `~/.archon/config.yaml` and a repository's `.archon/config.yaml` are each read through one schema by every part of Archon. A value of the wrong type or outside its set now fails the load with the file, the key path and what was expected, never the value: for example a `store` other than `database` or `files`, a non-string `env` value (`PORT: 3000` must be quoted), a `container.network` other than `bridge` or `none`, or a `concurrency` value that is not a positive whole number. Unknown keys still load, with a warning that `archon doctor` lists. Run `archon doctor` and fix what it names. (#6891, #6892)
- A repository config refuses more settings it used to accept: a blank or whitespace-only `worktree.baseBranch`, `worktree.remote`, `worktree.path` or `worktree.copyFiles` entry (delete the key; the default applies), a `worktree.copyFiles` entry that names the repository root, and `assistants.pi.maxConcurrent` and `assistants.pi.env`, which belong in the global config. (#6925, #7200, #6697)
- An invalid `MAX_CONCURRENT_CONVERSATIONS`, such as `0`, `abc`, `2.5` or an empty assignment, stops boot instead of falling back to the default. Set a positive whole number or remove the variable. (#7239)
- The bundled Copilot and OpenCode providers are removed, with their SDKs, the embedded OpenCode runtime and its `GET /api/providers/opencode/credentials` route, and their Console model pickers. A config, workflow, tier, alias or run config that names `copilot` or `opencode` fails with a message that the provider was removed and that a community provider plugin can register it again. The `github-copilot` credential vendor and its subscription login stay, for Pi. (#6807)
- The bundled Telegram, Discord, Gitea and GitLab adapters are removed, with the `/webhooks/gitea` and `/webhooks/gitlab` routes, the Telegram step of `archon setup` and its `archon doctor` check. Archon maintains Slack (the `chat-slack` plugin) for chat and GitHub for forges; other platforms are plugins. An install that still sets their variables boots and logs `platform.bundled_adapter_removed` naming the variable and the plugin guide. `GITLAB_TOKEN`, `GITLAB_URL`, `GITEA_TOKEN`, `GITEA_URL` and `FORGEJO_URL` still authenticate clones, stored conversations from those platforms still read, and resuming a run that started on one says its adapter was removed. Unset the variables, or install the platform as a plugin. (#6802)
- An allowlist that is set but names no user, such as `SLACK_ALLOWED_USER_IDS=" , "` or `GITHUB_ALLOWED_USERS=" , "`, now refuses everyone and logs `chat.allowlist_no_valid_entry` or `github.allowlist_no_valid_entry` at startup. It let everyone in before. An unset or empty allowlist is still open. (#6910)
- AI preferences that cannot be read or are not valid refuse what needs them: a run, dry run, validation or chat message used to continue on the install config. The error names the fix (`archon doctor`, or `archon ai tier`, `archon ai alias` or `archon ai default` with `--scope user`). Validation now resolves your user-scope aliases as a run does, and `archon doctor` checks workflows against your preferences. (#6926, #6940)
- A run or chat message is refused when its user cannot be looked up, before a worktree or run exists. Over HTTP the run route and the conversation message and create routes answer 503, and `?mine=true` on run and conversation lists answers 500. Run `archon doctor`, then repair the user store. (#6939)
- Holds can cover the install, one project or one item, and `archon hold allow` lets a project or item through a broader hold. `hold set`, `allow`, `lift` and `list` take `--project`, `--item` and `--reason`. In JSON, `hold` is now `holds` on the item read, `trigger list`, `trigger fire` and `workflow status`; the resume refusal kind `install_held` is now `held`; and `trigger drain` under an install hold drains what no hold keeps and returns `holds` instead of `drained: false`. Update scripts and agents that read these. (#7380)
- `archon workflow run`, a web or HTTP start, or an embedder's `submit` on a checkout another run holds now waits as `pending` until the holder ends, and says which run that is; it used to be cancelled at once. Pass `--no-wait` (`options.noWait: true`) where a script needs the immediate refusal. (#7023)

#### GitHub App mode

- Run git credentials come from a loopback-only source on `127.0.0.1` at a random port, which runs read from `ARCHON_GIT_CREDENTIAL_PORT`. `POST /internal/git-credential` on the public port, `ARCHON_ALLOW_INTERNAL_ON_PUBLIC_BIND` and the reverse-proxy rule that dropped `/internal/*` are gone, and exporting `ARCHON_PORT` so a CLI run refreshes `gh` through a running server no longer works. App mode now starts on any `HOST`. Remove the variable and the proxy rule, and resume runs the old server started. (#7350)
- A token reaches only the run's own repository. A run's `GH_TOKEN`, the `gh` shim and the credential helper used to reach every repository in the App installation; a push elsewhere now fails with GitHub's permission error, and a folder project reaches nothing unless listed. List what each project's runs must reach under `githubApp.tokenRepositories` in `~/.archon/config.yaml`, keyed by project (`owner/repo`, or `_folder/<slug>` for a folder project), each entry `owner/repo` or `owner/*` (`owner/*` on the project's own owner restores the installation-wide token). A repository's own config cannot widen it, and a listed repository the App is not installed on fails the run at start. (#7017, #7021, #7268)
- Boot refuses `GH_TOKEN` or `GITHUB_TOKEN` beside GitHub App credentials, with or without `WEBHOOK_SECRET`, and a partial App config (an App id without a private key, or the reverse) fails boot with `AppPrivateKeyError` instead of skipping GitHub silently. An App-mode server without `WEBHOOK_SECRET` now serves run credentials and the clone helper. Remove the token from the server's environment, and set both App values or neither. (#7232, #7294)
- PAT mode follows the token Archon uses: `GH_TOKEN` with `WEBHOOK_SECRET` now starts the PAT webhook adapter, where it was skipped, and logs and errors name `GH_TOKEN` when it is the token in use. Unset `WEBHOOK_SECRET` if that install should not receive webhooks. (#7232)

#### HTTP API clients

- `/api/health` is the only health route. `/health`, `/health/db`, `/health/concurrency` and `GET /api/commands` answer 404, and so do an unmatched `/api/*` and a non-HTML request for a Console page. `GET /api/health` has the same keys, plus `schema.createdAt`. (#7245)
- `PUT /api/workflows/{name}` without `cwd` answers 400 `CWD_REQUIRED` and writes nothing, and a `cwd` inside a project now acts on the project root. A non-integer `limit` or an unknown `status` on run lists and messages answers 400. Workflow routes fetch, save and delete by the name the list shows, can answer 409 for a `PUT` onto another workflow's file, refuse a `DELETE` when two files declare one name, and report an invalid workflow as one `Workflow file is invalid: ...` message. (#7254, #7248)
- `POST /api/workflows/{name}/run` answers 200 with `runId` once the run exists, and 400, 409 or 500 with `{ error, refusal: { kind } }` when it starts none, where it answered 200 and reported the refusal on the conversation stream. The body is checked against its published schema, and `configPath` is refused on both media types. An adoption that cannot start answers 400 before anything is saved. (#7022, #7117, #7234, #6473, #6684)
- `POST /api/workflows/runs/{runId}/resume` gives the real reason a resume was refused instead of "created outside the web UI, use the CLI": 409 when another run holds the item or another process continues the run, 400 with the reason when the run cannot be resumed (its files were retired, or this server cannot resume it), and 500 for an unexpected failure, each with `refusal`. A refused resume of a web-started run no longer answers 200. The CLI and chat show the same reason. (#6820, #6991)
- `GET /api/auth/providers` answers `readiness` (`ready`, `not ready` or `not checked`) instead of `ready`; a natively signed-in agent reads `not checked`, and `CLAUDE_USE_GLOBAL_AUTH` is no longer set automatically. (#7255)
- A node's `kind` in `GET /api/workflows`, `GET /api/packs/{pack}/graph` and `archon pack graph --json` is the node kind (`bash`, `prompt`, `approval` and so on), not the engine's `exec`, `agent` or `gate`. (#7251)
- `current_step_name`, `current_step_status`, `total_steps`, `agents_completed`, `agents_failed` and `agents_total` are gone from `GET /api/dashboard/runs`, `GET /api/runs/attention` and `archon workflow runs --json`. Nothing ever wrote them. (#7207)
- Registering a local path follows one rule on the CLI, `POST /api/codebases`, chat and the Console: a path inside a git repository registers the repository root, and a path in no repository needs an explicit folder choice. `POST /api/codebases` with such a path and no `"folder": true` answers 422, and `/register-project` answers with the `--folder` command. `DELETE /api/codebases/{id}` answers 409 naming the holder while a run, a start or open asks or waits hold one of the project's worktrees or its clone; `?force=true` skips that check. Chat `/remove-project` runs the same deletion and now also removes the project's worktrees and Archon's clone. (#6901, #6821, #7310)
- An alias named `@` alone, and a launch `aliases` entry without the `@` form, are refused with one message on every surface. (#7237)

#### Plugin authors

- A provider plugin receipt loads only the executable named for its platform (a receipt that owns only `x.exe` off Windows is refused), and only from the folder its id names. (#7241, #7192)

#### Workflow and pack authors

- More workflows fail to load instead of failing mid-run: a `name:` the HTTP API cannot address, such as `v1..2`, `.hidden` or `a/b/c`; a `command:` or `loop.command:` file that is empty or only whitespace, including inside an included or fanned-out block; and a named `script:` whose `runtime:` disagrees with its file's extension (`uv` on `.ts`, `bun` on `.py`). Run `archon validate workflows` and fix what it reports. (#7206, #6843, #6835)
- A `workflow:` fan-out keeps a text-only child's output as text in its aggregate, even when the text is valid JSON: a child printing `{"v":1}` without declaring structured output now contributes the string `"{\"v\":1}"`, as the composed (`include:` with `fan_out:`) fan-out already did. A child that should contribute an object declares `output_format` on its `returns:` node. (#6836)
- `workflow run --dry-run` and `archon validate workflows` refuse what a real run refuses: an AI node with no provider when no default is set, and an alias or tier whose provider is not installed. Set a default (`archon ai default <provider>`) or fix the alias in CI jobs. (#6964, #6977)
- A forge host key with a path (`host/path`) is refused in `archon forge resolve`, `archon doctor`, the Console's forge tab and `archon tracker sync` instead of being ignored. Use a bare host key. (#6959)
- Every binding file `archon pack bindings` writes records its pack in a top-level `pack`, and event binding files are `{ version, pack, binding }`; copy only `binding` into the GitHub source plugin's config. `--apply` registers a pack's whole set, unregisters and unschedules what an update dropped, and refuses a hand-written file at a pack path unless `--force`. Run the apply with `--dry-run` first after the update, and replace hand deletion of trigger files with `--apply`. (#7384, #7397, #7466)
- A pack binding that restarts the workflow whose end fires it is refused by `archon validate workflows` as well as `archon pack bindings`. (#7276)
- For embedders of the engine, `IWorkflowEngine.submit` with a pre-created run that recorded another directory than `cwd` is refused, and `resume` runs only in the recorded checkout. (#6931)

#### CLI scripts

- `archon plugin install` and `archon skill install` are removed. Use `archon plugin add` and `archon skill add`. (#7244)
- `archon complete` checks for an open pull request on the configured `worktree.remote` (else `origin`), by branch name and by local tip commits, and refuses with a non-zero exit when one is open or when it cannot tell. A failed lookup used to be a warning. `--force` still overrides. (#7257)
- A project name resolves exactly on every chat and CLI path: by id, then by exact, case-sensitive name. Prefix, suffix and case-insensitive matches are gone, and two projects with one name are refused, listing both ids. (#7250)

### Security

- Every GitHub token Archon mints or selects is masked in logs and captured output, and one redactor covers every surface. Credentials in a repository address are shown as `***` in git errors, logs, the chat prompt, `isolation list` and `cleanup` output, project API responses, source reports and a failed forge plugin's output. `POST /api/codebases` with a masked address answers 400. (#7292, #7236, #6965, #6986, #6992)
- A run's GitHub token is never stored by your own git credential helpers, such as the macOS login keychain or `gh auth git-credential`. (#7290)
- Per-user GitHub credentials reach only github.com forge reads; another forge plugin reading `GH_TOKEN` on a per-user install gets the server's token, never the user's. (#6624)
- A run action without an identity, when `ARCHON_WEB_AUTH_HEADER` is set and Better Auth is off, is refused with 403 as conversation routes already did; it acted as the local operator before. (#7223)
- The item tracker breaks `@` mentions in the question, ask and ruling text it quotes on a forge issue, so free text cannot notify someone. (#6646)
- Logs no longer carry a vendor error's message or stack from the item tracker, a malformed request body, or the text of a workflow event row that fails to parse. (#7099, #7442, #6683)

### Added

#### Triggers, items and attention

- `on.runFailed` trigger bindings start a stage on an item when a top-level run of a workflow fails there, in the same transaction as the failure. (#7040)
- A workflow input can declare `history_of: <workflow>` to receive every completed run of that workflow on the same item, oldest first, with its id, completion time, result and the asks it left with their answers. `reset_on: <workflow>` counts only the runs since that workflow last completed on the item. (#6764)
- A PR-only binding can declare `checkout: pr-head` to start its run at the pull request head the forge reports, in its own worktree, and records it as the run's `prHead`. A forge that cannot answer refuses the start. (#6766)
- `archon trigger fire --binding <file>` names the binding file, `--config <file>` runs the fired starts on that run config layer, and `--model <tier|@alias>=<spec>` rebinds a tier or alias for them. `--config` alone is still read as the binding file, with a note. (#6372)
- `archon trigger remove <id>` turns off one binding, and `archon trigger check --require-bindings` exits 1 when no binding is registered or the triggers directory is missing. (#7384, #7303)
- Attention lists more of what needs an operator, each with its action: a stalled run with its open calls (also as a push notification), a failed run on no item or one that only observes its item (`run_failed`), a bound run refused at launch, work whose owner is gone (`owner_lost`, `preparation_lost`), a linked start refused before launch (`refused_start`, with `causedBy`), and an item left with nothing to move it. (#6934, #6970, #7038, #6975, #7281, #6885, #6890, #7305)
- A start whose provider is usage-limited queues before it gets a run, worktree or branch, and the first drain after the reset admits the queued starts in order. (#7264)

#### Workflows and packs

- A node can declare `asks: true` to get the engine's ask schema, built from the same options as the `returns:` node's. (#6762)
- Blocks in a workflow pack can share command prompts from `.shared/commands/` and output schemas from `.shared/schemas/` (`output_format: <name>`). (#6655)
- A pack can declare `deprecated: <message>` in `.pack/pack.yaml`. Each top-level run of one of its workflows gives the message once, in its startup message and as a `workflow_notice`, and `archon workflow list` (and `--json`, as `deprecated`) marks the pack's workflows. Archon 0.18.0 and earlier refuse the key. (#6792)
- `checks.commit` reads a named branch's head with `at: {kind: "branch", name}`, returning the head it read and the set that branch requires. (#7339)
- Dry-run fixtures can give each loop round its own output and run real `until_bash` completion probes. (#6258)
- A forge call from a `script:` or `bash:` node refused by a rate limit is sent once more after the limit resets; a reset that already passed is resent at once. (#7406, #7475)
- A run reports recorded usage with how complete it is, in `workflow run`, `workflow get` (`usage` in `--json`), the run detail API, the item read and `archon:script`'s `ItemRead`. (#6460, #6486, #6484)

#### Console and server

- The Web UI can be served under a path prefix with `ARCHON_BASE_PATH`. (#6640)
- A chat plugin can run from a command in the global config, `chat.plugins: [{ plugin, command, args }]`, so an author can try one without publishing a release. (#6979)
- The Console says when a run or item is stuck, why, and what moves it on: owner gone, not started, cannot continue, repair needed, stalled, waiting for a provider slot or for its checkout's holder, and why a start or resume was refused, with a link to the run in the way. A stalled tool call can be ended from the run page, and Resume and Abandon work from a runs card. (#6982, #6996, #6998, #6999, #7007, #7011, #7012, #7013, #7031, #7034, #7037, #6642, #6954, #7212)
- Running cards say what a run works on, how far along it is and whether it has gone quiet, with Cards and Rows layouts; the run log shows each turn with its tool calls; runs show their item and, for a binding run with no message, why the binding started it (`start_origin`). (#6463, #6493, #6448, #7258)
- Needs you shows every kind of entry `workflow attention` lists, with the CLI's text, and a project's tab shows everything that waits in the project. (#6740, #6941, #6997)
- Completed and failed runs offer Continue with note, and the run page shows returns, current asks and waits, and adoption lineage. (#6473)
- Settings shows which of your AI preferences cannot be used and why, and saving a tier or alias reports the invalid stored entries it removed (`dropped`). (#6972, #6935)
- The Console marks the required inputs a refused start is missing. (#7117)
- The plugins catalog shows each plugin's GitHub stars and last push, sortable on the index. (#7253)

#### CLI

- `archon workflow status` and `get` say when an ended run ended and how long it ran, instead of its age. (#7030)
- `archon doctor` reports the project a run in the current directory would use, and lists chat and forge plugins the config runs. (#7216, #6979)

### Changed

#### Providers

- Pi nodes and chat turns run on Pi 1.9.0, and source and Docker installs run Codex 0.175.0. An OpenAI spend cap stops a run as `quota_exhausted`, which is not retried; resume once the cap is raised. (#7428, #7429)
- A Pi chat turn uses the user's connected ChatGPT or Copilot subscription as a Pi workflow node does, as request data in memory. A ChatGPT subscription runs on `openai-codex/<model>`; `openai/<model>` with only the subscription is refused as `misconfigured`. (#7208)
- Boot without Claude or Codex credentials no longer exits; it logs one `agent_credential_not_checked` warning per agent, and the Console shows a natively signed-in agent as not checked, with a Check button. (#7255)
- `archon setup`, server boot and the Settings page read each provider's declared env names: `CODEX_API_KEY` alone counts for Codex, `OPENAI_API_KEY` alone no longer does, and `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` alone counts for Claude. Provider plugins should declare `envVars` on their credential spec to keep the install-env readiness indicator. (#6882, #6804)
- An uninstalled provider named in a workflow loads, saves and is listed; validate warns on the node, and a run is refused only where a node runs on it. (#7213)
- An install chat model written as an alias or tier resolves as it does for a workflow node. (#7002)
- When chat or titles cannot resolve a model tier, the error names the tier (`large` for chat, `small` for titles) and points to Settings. (#6638)
- `archon doctor` skips diagnostics for a provider nothing selects, and checks Pi credentials against the model a tier, alias or node binds to Pi. (#7044, #7116, #7280)

#### Workflows

- `archon validate workflows`, the builder and a run's preflight judge the same graph the run executes: every field the node's provider will ignore is a warning; `persist_session`, `context: same` and a cross-provider `context.resume` are checked against the provider a node resolves to, before any node runs; the MCP config is checked with the provider's own rules; and a node inside a loop group or fanned-out block is named by its path, such as `g/ask` or `a__fan/fan__ask`. The builder validates with the server as you edit, and its `when:` field is plain text. (#6805, #6866, #7196, #6877, #6902, #7266, #6803, #6917)
- A continued run is checked against the replay plan it executes, so a reused node is no longer refused at start. (#7274)
- A run ended by its own `cancel:` node reports that node and its reason, exits 0, and shows "Ended by the workflow". (#6659, #6755)
- A chain of named resumes continues each middle step's turns. (#6760)
- A `loop:` iteration streams through the agent node's turn, keeps the run's activity current, and retries and reasks structured output exactly as an agent node does. (#6823, #7221)
- A node waiting for a provider slot shows as waiting and no longer counts toward its `idle_timeout`. (#6739, #7034)
- Chat workflow starts no longer hold the thread: the start notice comes at once with the run id, and the result as a card at the end. `defaultWorkflowDispatch` is removed from the chat plugin contract; a plugin that still declares it connects and the host ignores it. (#7267)
- Chat `/help` and `/workflow` list every command and verb, and a gate's attention reads the same in chat, `manage_run` and the CLI. (#7227, #7240)
- An item's `standing.state` reads `failed` or `stopped` only when `archon workflow attention` lists a stop for it; a failed item a later run moved on reads `resting`, and a failed run waiting for a scheduled resume reads `waiting`. (#6856)
- A worktree's setup runs the config the run records, so a changed `worktree.postCreate` on the base applies without a pull. (#7018)
- A detached restart with `--supersedes` starts the superseded run's workflow from its recorded source and config layer. (#7369)
- An HTTP API start that supersedes a run on an item is cut from the item's landing branch, as `archon workflow run --supersedes` is. (#6880)
- A trigger start takes the landing branch its preparation recorded, and reads it again as its run-as user. (#6903)
- A paused read-only run no longer holds its checkout against later read-only starts. (#7265)
- A run's change size counts only its own diff, not the landing branch merged into it. (#7396)
- A label-created work item is created with its labels in one write. (#6536)
- The installed wake watcher records why it exited, recreates a lost record directory, and restarts itself when the install's `.env` changes. (#7014, #7027, #7337, #7437)

#### Projects and worktrees

- Project identity reads a git remote through one parser: an `ssh://` and an `https://` URL of one repository are one project, a remote that logs in as another SSH user (`deploy@github.com:acme/app.git`) registers as `acme/app` and clones over SSH, and an SSH or `git://` path keeps a literal `#` or `?`. Some odd spellings that used to merge are now separate projects. (#6949, #6806, #6895)
- A directory reached through a link and by its real path is one checkout. (#7010, #7049, #7194)
- Unless forced, no route removes a worktree something still holds, and every start onto a worktree respects a removal in progress. (#6821, #6825, #6772)
- Merged cleanup removes an ended run's worktree whose commits are all on the remote, or whose only changes are untouched `copyFiles` copies, and keeps one that open asks will hand over. `archon isolation cleanup` skips a stale worktree with uncommitted work instead of failing. (#6733, #6983, #7217)
- Worktrees stop growing the global `safe.directory` list. (#6720)

### Deprecated

- The bundled `sdlc` pack is deprecated. It still ships in 0.19 and a later release removes it; every top-level run of one of its workflows says so, and `archon workflow list` marks its workflows. The Archon software factory replaces it: `archon plugin add dynamous-community/archon-software-factory`. To keep the SDLC pack as it is, install its frozen copy with `archon plugin add Wirasm/archon-sdlc-pack`. (#6792)

### Removed

- `@archon/core/schemas` no longer exports `userGithubTokenRowSchema`, `userAiPrefsRowSchema` or `codebaseEnvVarSchema`, nor their row types. (#6876)
- The Console's `/console/_preview` demo page. (#7067)

### Fixed

#### Runs and recovery

- Concurrent runs on SQLite no longer stall each other: a transaction takes the write lock at BEGIN, a run waiting for a full slot does not take it, and ending a large run no longer reads its provider payloads under it. (#6715, #6711, #6738)
- Run reads stay fast as history grows: admission, the path lock, the wake pass, the holder read, the stopped-item read, the tracker and the dashboard run list use indexes instead of scanning history. (#6717, #6921, #6665, #6634, #6469, #6746, #7055)
- A run keeps its checkout until it ends, and a refused resume stays failed. A resume whose checkout is gone, or that holds an unknown outcome, says why and ends instead of waiting forever. (#6931, #7019, #6907)
- Under the install hold a failed run's resume and a due scheduled retry wait for the lift, and child runs are never held. (#7033)
- A node waiting for its next retry attempt no longer reads as failed, and a store error between retries leaves the run resumable. (#7275, #7193)
- An unreadable usage row leaves a run resumable with its cost marked partial, and a provider cost counts only when it is a finite, non-negative number. (#7242, #7184, #6823)
- A restarted run keeps its number and boolean inputs, and a run a newer binary recorded still resumes on an older one. (#7260, #7252)
- A thread's second workflow start waits until the first is admitted. (#7431)
- A queued start whose checkout was promised is refused without a run, naming the holder. (#6984)
- A launch executes the capture its gates judged, and a run reference gets one answer on every surface. (#7226)
- A broken trigger file refuses only its own start, not every run on the install. (#7400)
- A binding's check and its start read the same copy of a workflow pinned in place, and a script made executable or a repointed link counts as a change to a run's definitions. (#7024, #7015)
- A fan-out child cannot forge the `archon_failed` marker, and a composed fan-out reports its unfinished instances in chat. (#7026, #7190)
- A reference-shaped quoted literal in `when:` loads, and including a gated block reads `||` as the `when:` grammar does. (#6840, #7186)
- A read-only node's stray scratch file is moved to the run's artifacts with a warning when its run holds its worktree alone. (#6773)
- A large checkout rolls back its half-built worktree, and a guarded worktree release no longer reports a path that still holds something as clean. (#6516, #7199)
- Stored metadata that is not an object reads as `{}` on every table, so worktree cleanup no longer fails on PostgreSQL for such a row. (#6839)
- Every timestamp a database reader returns is ISO 8601 on both SQLite and PostgreSQL. (#7228)
- An agent node's `num_turns` counts every structured-output reask pass, and a Claude step records the model that answered it. (#7205, #6989)
- `archon workflow types --check` on a fresh home creates no database. (#6719)

#### Providers

- A Codex turn whose HTTP status is 600 or above, or missing, is classified `unknown`, as Claude and Pi do; a Pi turn reports the failure class its HTTP status justifies; and a Pi turn whose result cannot be read fails instead of hanging. (#6833, #6342, #7092)
- A healthy Codex credential check no longer forces a refresh, and a Codex install with no login reads as not connected. (#6695, #7293)
- Tool calls a provider refused are recorded as refused, not as ordinary failures. (#6698)
- Values Archon writes into Pi's per-call `models.json`, such as a key containing `$`, read back unchanged. (#7224)
- Setup refuses to save a Pi model while `config.yaml` does not load, and model setup no longer changes other settings. (#7246, #6696)
- `archon setup` and `doctor` count Slack, Pi and global Claude auth as configured only when the value is not blank, and doctor checks your trimmed CLI identity without creating a user. (#7211, #7219)
- The OpenAI subscription logs in and refreshes through the shared OAuth provider. (#7231)

#### GitHub and forges

- GitHub App mode works against a GitHub Enterprise Server: git, `gh` in runs and the device flow use the `GITHUB_URL` host. Issue reads work behind a proxy. (#7029, #7202)
- A pull request finds its linked issues in GitHub App mode without a `gh` login, and the Console's forge tab reads with the project's installation token. (#7201, #6625)
- A GitHub reply is never posted twice when a gateway error hides a stored comment: a comment post is retried on a 429 or a rate-limited 403, never on a 502, 503, 504, lost response or message text. A reply with a line longer than a comment allows arrives in parts. (#7204, #6832, #6834)
- A GitHub token refresh that finishes after a disconnect or reconnect no longer writes the old grant back. (#6796)
- A fixed forge config is picked up without a restart. (#7210, #7308)
- Forge write receipts report the stored body's digest, so a forge that rewrites Markdown reports a write truthfully. (#7256)
- A landing-branch check asks the remote for branches only, and a timed-out read says it timed out. (#7284)

#### Console, server and chat

- Messages of a web conversation are saved after a server restart. (#6985)
- The Console shows a failed request's full server message and `detail`, a plugin chat run's platform, every workflow node kind, and coloured borders. (#6851, #7238, #7251, #7235)
- The dashboard stream sends each workflow event once. (#7259)
- A request whose JSON body does not parse gets a 400, not a 500. (#7442)
- Batched chat replies keep every paragraph the model writes, and a chat button's result says why the run did not continue. (#6765, #6824)
- An approve comment or "other" text is accepted over HTTP, as on the CLI. (#6811)
- `/status` reports the branch of a repository with no commits. (#7229)
- `multi_user` telemetry is true only when distinct users can reach the install. (#7261)
- CLI advice names the `archon` command, not `bun run cli`. (#6660)
- Retention on PostgreSQL reports every run past the window as kept for a shared database. (#7043)

#### Windows

- No workflow run opens a console window, and a process-tree stop neither leaves a child running nor fails on a tree already gone. (#6517, #7076, #7112)
- Archon never signals a process group it no longer owns: a plugin probe, the chat host and a node's process tree stop only processes still provably theirs, and a Windows tree stop ends only processes it pinned, never one that reuses a PID. (#7111, #7263, #7270, #7291, #7295)

## [0.18.0] - 2026-12-02

Ended runs' files are removed after 14 days by default, the home reports what it holds, item merges are recorded however a change was merged, and an install can limit who starts work with a label.

This is a minor release: retention is on by default, and it adds stored shapes (`files_retired_at` on runs, the shared workflow-source store, the item-change table), all additive, so an older binary can still open the same database. The software factory pack 0.18.0 needs this version: it calls `runResult()`, `repository()` and `recordChange()` from `archon:script` and writes its label bindings with `--labellers`.

### Breaking

- Retention is on by default at 14 days; `retention.days: false` turns it off. Runs that ended more than `retention.days` ago lose their frozen workflow-source snapshot, artifacts directory and JSONL log, and keep their row and events. `archon serve` and `archon workflow wake --watch` run the pass on their own; `archon workflow cleanup --retention` lists what it would free per project and frees it with `--yes`. A run that has not ended, is inside the window, has open asks or waits, a live sub-run, or a live run continuing from it is never touched, and nothing that links out of the Archon home is removed, even when its target is gone. Resuming a run whose files were retired is refused with that reason. (#6538, #6563, #6604)

### Security

- An install limits who may start work on it with a label. `archon pack bindings <pack> --labellers <login,...>` writes label bindings that only those logins start; a label anyone else adds selects no binding, so no run starts and nothing is refused or stopped. `archon trigger check` shows who can start each observed label binding. Without `--labellers` the bindings are written as before. (#6591)

### Added

- `archon home status [--json]` reports what the Archon home holds, for the home and each project: the bytes of frozen workflow sources, artifacts, logs and worktrees, each split into what the next retention pass frees, orphans, recent and held, plus the database's size and event rows per project, the runs retention keeps and why, and every path that links elsewhere. It changes nothing. (#6558)
- Retention also deletes ended runs' streamed provider events (blocks of reply and reasoning text, and heartbeats) from the events table and the archive. Every other event stays, including tool calls, asks, answers and audit records. `workflow cleanup --retention` reports the row count. (#6562)
- The engine records an item's merge however the change was merged: by `archon forge pr.merge`, `gh pr merge`, the forge's web UI or a merge queue. When a run on an item ends and the item has a recorded change (its pull request) but no merge, the engine reads the merge from the forge and records the commit, time and landing branch. `archon forge pr.create` records the change by itself; `archon workflow change --item <key> --change <url>` and `recordChange()` in `archon:script` record one made another way. Forge plugins can report `merge_commit` on `pr.view`. A merge made after an item's last run has ended is recorded when the next run on it ends. (#6580)
- A script node reads another run's returned result with `runResult(id)` from `archon:script`: the run's status, its outcome, and the value its `returns:` node gave, or why it has none (still active, did not complete, no `returns:`). It reads only runs of the script's own project, through the new `archon workflow result <run-id> --project-of <run-id>`, so a pack no longer needs to spawn `archon workflow get` and parse its terminal record. (#6560, #6577)
- A script node asks for its project's forge repository with `repository()` from `archon:script`, and host bash and script nodes get the same fact as `ARCHON_RUN_REPOSITORY`. It reads the pack's `forge.repository` inputs, then the project's registered repository; it never reads checkout remotes. (#6581)
- `archon workflow attention` shows one install-level `no_waker` item when continuations are due and the wakers' records prove that none can pass, naming each due run and the commands that start a waker. (#6594)
- `archon workflow status` shows each active run's owner as reachable, unreachable or unknown, and `--lost` lists only the unreachable runs, with the resume and abandon commands for each. (#6459)
- A workflow pack's manifest may declare `"owner"`. A pack run from its own folder then reads the installed pack's project settings (`.archon/packs/<owner>.<name>.yaml`), and `archon validate workflows` warns when a settings file sits under another key for a pack of the same name. (#6589)
- The Console shows a project's repository on its forge: the repository, open pull requests and issues, and recent activity, read with the viewing user's own forge identity, never a shared server credential. (#6464)
- Packs can show the median of a score as well as the mean, and `archon metrics` prints it. (#6437)

### Changed

- Each run's frozen workflow source is stored once per content key under `workflow-source/store/` and linked from the run, so ten runs of an unchanged pack add one copy instead of ten. Existing per-run copies keep working and go away through retention. (#6535, #6566)
- `archon` in an agent's shell, a bash node, a script node or a loop shell runs the engine that runs the workflow, whatever `archon` is first on `PATH`. (#6532, #6564)
- A script or bash node may write up to 64 MiB to stdout and to stderr; past that it fails with a message naming the limit and how many bytes arrived. The limit was 1 MiB and failed with a bare buffer error. (#6565)
- `archon serve` with no `ARCHON_TRIGGER_HOST` serves this machine's host name, the same host `archon pack bindings` writes by default, so answering an ask in the Web UI starts the next stage with nothing to configure. (#6518)
- Workflow commands that read no workflow definition (`workflow get`, `runs`, `status`, and `answer`, `approve`, `respond`, `reject` with `--json`) no longer load workflow discovery or the executor, and `workflow list` compiles each output schema once. (#6592)
- A `--supersedes` start that names the superseded run's own workflow begins from that run's recorded inputs; each `--input` replaces or adds the one it names. (#6526)
- Native schedules (`archon trigger schedule`, `archon workflow wake schedule` and `archon isolation cleanup schedule`) name one job per install whatever the spelling of `ARCHON_HOME` (a trailing slash, a symlink), so `status` and `remove` find it and an `install` under another spelling is refused instead of adding a second job, naming the spelling the job was installed with and the remove and install commands that replace it once; `archon trigger check` sees the wake watcher under any spelling. The jobs start in the resolved home, and the recovery commands printed on Windows are PowerShell syntax. A job an earlier version installed under a spelling that is not the home's real path is not found by this version under any spelling: remove it with the earlier version before upgrading, or afterwards through the scheduler as the CLI reference's trigger schedules section describes, then install it again. (#6264, #6539, #6557)
- The embedded Pi SDK is 1.7.0, and an OpenAI-compatible endpoint that is not OpenAI's own receives a `system` message instead of `developer`. (#6358)
- Each SQLite connection gets a 64 MB page cache, so repeated run-list reads stay in memory. (#6468)
- The workflow-language reference says that a resumed AI node starts a new provider session. (#6483)

### Fixed

- Release binaries find Claude Code on `PATH` when no path is pinned and nothing is at the native installer path, and `archon doctor` reports it. (#6531)
- A resumed `loop_group` runs again a round that failed or was killed after an answer let it past `max_iterations`, instead of completing with the previous round's output. (#6482)
- Two worktree creates on one clone no longer fail each other: a `git worktree list` that catches another add halfway waits briefly and reads again. (#6584)
- A `checks.settled` wait that cannot settle because the base branch's required checks cannot be read says why, in `workflow wake` and the server log. (#6514, #6571)
- The host refuses a `checks.state` answer for a different commit than the one asked for. (#6513)
- A run can no longer be recorded with both a parent run and its own item. (#6540)
- A Bash tool call in chat and run streams shows `BASH` as its header and the command as written, not an uppercased copy of the command. (#6524)
- Chat no longer shows an empty agent card for a message with no text. (#6485)

## [0.17.2] - 2026-11-30

A release install can be set up by a coding agent end to end: the installer needs no `sudo`, `pack bindings` needs only the repository, and label intake needs no source checkout.

### Added

- A stage can wait for a pull request's checks to settle and is woken once, when every required and visible check on its head has finished. The new `checks.settled` forge event carries the result (`green`, `red`, `gated` or `unknown`), and Archon observes it on every install by default. When the base branch's required checks cannot be read, the commit does not settle and the wait says why, and ordinary `checks.state` reads keep working. (#6445)
- A webhook sources entry can name `"module": "archon:github"` or `"module": "archon:standard-webhooks"`. The binary carries both plugins, so label intake works on a release or Homebrew install without cloning Archon or installing Bun, and the plugin always matches the Archon that loads it. A `module` given as an absolute path loads as before. (#6507)

### Changed

- `archon pack bindings <pack> --repo <repo>` fills in the rest and prints each value it chose: `--host` from `ARCHON_TRIGGER_HOST` or the machine's host name, `--run-as` from the user `archon trigger whoami` reports, `--cwd` from the checkout you run it in when one of its remotes is the repository, and `--out` as `~/.archon/bindings/<owner>/<name>`. A flag you pass always wins. Run outside such a checkout without `--cwd`, it now refuses instead of using the current folder. (#6509)
- The `archon-cli` skill's setup guide works from an agent's shell: it asks which providers to install and passes `--providers`, covers the `sudo` case, installing and logging in to the agent CLIs, the default provider, the forge plugin and installing skills for the user with `archon skill add ~`, and drops wrong flags, dead links and engine internals. (#6508)

### Fixed

- The curl installer no longer stops at a `sudo` prompt it cannot answer. When `/usr/local/bin` would need `sudo`, it installs into `~/.local/bin` or `~/bin` when that folder is on the PATH and says so. When neither works it prints both choices before any password prompt, and with no terminal it stops before downloading. An `archon` already in `/usr/local/bin` is upgraded in place, and an explicit `INSTALL_DIR` is used exactly. (#6506)

## [0.17.1] - 2026-11-28

The Console's project map loads, and `archon trigger check` finishes in about a minute, on a project with a pack's bindings installed.

### Fixed

- A check of many bindings reads each base branch and each project once, not once per binding. On Windows, with the software factory pack's 98 bindings, the Console's project map never loaded and `archon trigger check` did not finish within 15 minutes: every binding fetched its base branch and discovered its workflows again. The graph read now answers in about 13 seconds and `trigger check` in about a minute. Nothing is kept between operations, and a start still reads its base as it is when it starts. (#6461)

## [0.17.0] - 2026-11-28

A project running a pack gets a Factory section in the Console, and every word it shows comes from the pack itself.

### Added

- The Console has a Factory section for a project running a staged pack. Overview shows a map grouped by the pack's own stage groups, with the lines that send work back to an earlier group, a summary and a stage modal. How it works renders the pack's document. Board has one column per group, and each card shows its rounds, how many times it was sent back, its pull request and a Needs you button. Needs you lists the open asks, and Full workflow shows the whole stage graph. A pack with no words of its own still gets the Full workflow graph, labelled by id. (#6438)
- A workflow can carry an optional `display:` block with a label, a short line and a blurb for its stage, and labels for its steps and outcomes. A bad field is dropped with a warning and never refuses the workflow, and an older engine loads a pack that uses it, with warnings. (#6438)
- A declared option in `returns.options` can carry a `label`, which the Console shows in place of the option's id. (#6438)
- A pack's manifest can name its document with `document`, with `how-it-works.md` as the fallback. The document's `groups:` front matter gives the Console its stage groups, each with an optional `blurb` and `kind`. (#6438)
- `archon validate workflows` checks a pack's display words. A group that names a stage the pack lacks, an in-flow stage in no group, an unknown `means`, a `results` pointer the stage's output does not declare and a conflicting `replaces` are errors. A missing label is a warning. (#6438)

### Changed

- A forge subject the Console reads must belong to the requesting project's remote, and the forge caches are keyed by project and bounded in size. (#6438)
- An item whose held start cannot be placed shows as degraded (`held_start_unplaced`) instead of vanishing from the item read. (#6438)
- `/api/codebases` reports a codebase it cannot read instead of failing the whole request, and an unreadable wake pass is reported as unreadable. (#6438)

### Fixed

- `archon pack bindings` and `archon validate workflows` refuse a binding to a workflow the pack's manifest does not list, from the pack root, a subdirectory, `--workflow-source`, and a pack nested under `.archon/workflows`. Both give the same message. Before, a binding generated from the pack's own folder could slip through. (#6444)

## [0.16.1] - 2026-11-27

An item or a work order can be given priority, the forge can assign an issue, and stored engine records can gain a field without breaking an older binary.

### Added

- An item or a work order can be given priority. `archon trigger fire --priority` sets it when the start is accepted, and `archon workflow priority --item <key> [--clear]` sets or clears it later. A work order's members inherit it. Queued starts of a priority item are admitted before ordinary ones, and the flag shows on the item read and in `archon workflow attention`. (#6422)
- The forge can assign one user to an issue and unassign one with `workitem.assignee.add` and `workitem.assignee.remove`, keeping the issue's other assignees. A user GitHub would not assign on that issue is refused with what to check, and a change GitHub answers but leaves undone is refused with what it showed; nothing is written in either case. `actor.self` says which account the forge plugin acts as for a repository, so a caller can assign that account without typing its login. The installed GitHub plugin answers them after `archon plugin update coleam00/Archon/plugins/forge-github` installs a release that includes them. (#6420)

### Changed

- Engine-written stored records can gain a field without breaking an older reader. A reader ignores a key it does not know in the prepared launch, a run's origin, the checkout hand-off records and a receipt's source actor; a record that is wrong, not merely newer, is still refused. Records an operator writes, such as trigger files and binding intents, stay strict so a misspelled key fails. The database reference lists which records are read which way. Binaries up to 0.16.0 may refuse a record that carries a key they do not know, so a new field in one of these records is safe only once every binary that opens the database is 0.16.1 or newer. (#6425)
- The bundled SDLC pack says what its endings mean for the run's item. A merge-queue run that merges or parks and a build-queue run that parks end the item. The pick, drain, split and metrics workflows observe, so their runs never stop an item. The step workflows give a summary, so an item listed as stopped says why. A delivered item is still listed as stopped until its merge is recorded with `archon workflow merged`. (#6434)
- `archon pack bindings --force` prints a warning when a file it replaces ran its starts on a different run config, or on one where the new file has none. Regenerating without `--config` used to move a lane back to the install's config without a word. (#6410)

### Fixed

- A script node's own `with:` key replaces a hyphenated pack setting. With `with: { my_policy: ./fixed.md }` on a pack whose file setting is `my-policy`, a missing file for the setting no longer refuses a start the node never needed. (#6435)
- The CLI, the chat host and the Console read a run's recorded cost through the engine's own parser, and the HTTP API declares the cost field, so a change to how the engine records it cannot leave them showing nothing. (#6387)
- The install and update guides show Docker commands that work with the published image. The one-line `docker run ... version` they showed started the server and printed nothing. (#6432)

## [0.16.0] - 2026-11-26

An item records when it is done, a failure whose outcome is unknown stops its run instead of repeating it, and a stage can wait for a review on a pull request.

### Breaking

- `returns.final` is removed. A workflow that declares it fails to load, with a message naming the two replacements. List the outcomes that finish the run's item (a landed change, a dropped one) under `returns.ends`: a run that completes with one of them ends the item, and it leaves attention. Declare `observes: true` on a workflow whose runs act on an item without being steps of it (an advice stage, a shadow judgment, a check after a merge): such a run never stops, ends or moves its item. Every other quiet ending of a step now stops its item: a step that completes with an outcome not in `returns.ends`, leaves no ask and no wait, and starts no next step is listed as `stopped` in `archon workflow attention`. `archon validate workflows` warns for each outcome that would stop an item this way. (#6347)

### Added

- A failure whose outcome is unknown, where a node's side effects may already have happened, stops the run for the operator. Nothing continues or retries it by itself; the stopped run names the nodes concerned and offers resume or abandon. The stop belongs to the node that owns the unknown outcome, so a failure in an unrelated node does not inherit it, and a continued parent does not rerun an uncertain child. (#6354, #6380)
- A wait can name the issue or pull request it is about with `subject: { kind, number }`, and an event wakes it by that subject. An item keyed by its issue can now wait for a review on its pull request. (#6416)
- A binding with `wake` can carry what the woken stage needs: `{ input: <name> }` reads an input of the run that left the wait, `{ item: answers }` reads the answers on the wait's item, and `wake.checkout: waiting-run` hands on that run's checkout. A binding that maps something it cannot read is refused with the wait left open. (#6417)
- An item that is the parent of a work order reads `open`, `done` or `unknown` from its members, and `archon item show` names the members that are open or could not be read. (#6345)
- `archon item show` lists what an item depends on and each dependency's state. An item that waits on an open item through `depends_on` is waiting, not stopped, and returns to the stopped list when the dependency closes. (#6396)
- A run paused on a provider's usage limit shows in `archon workflow attention`, one entry per provider, with each run's node, retry time and resume command. (#6344)
- `archon trigger fire` takes repeatable `--input name=value`, so starting a stage on one issue needs no inputs file. (#6366)
- A Claude workflow node accepts a plugin that the organization enforces at Managed scope without the node naming it. An unnamed plugin from any other scope still fails the node. (#6237)

### Changed

- Commands no longer print `[archon] stripped N keys from <cwd> …` on every run in a repository with a `.env`. The keys are still stripped. `archon doctor` now names them ("N keys from <repo>/.env are kept out of runs …"), and every command that loads its env logs them as `env.cwd_keys_stripped` at debug, shown with `LOG_LEVEL=debug`. (#6362)
- A start a run's end or settled asks caused follows its trigger file while it waits. Registering the file again with another mapping rebuilds a start not yet prepared with the new inputs, and a queued one leaves its queue and is prepared again; a file that no longer binds the start refuses it on its item. A queued start whose workflow alone changed runs as prepared. Re-registering bindings no longer needs the install hold. (#6225)
- `archon validate workflows` refuses a pack binding to a workflow the pack's manifest does not list as an entrypoint. An installed pack runs only its listed entrypoints, so such a binding started nothing. (#6367)

### Fixed

- A `result_of` input in an installed pack reads that pack's own workflow. It used to look for a project workflow of the same name, so a stage of an installed pack could not read an earlier stage's result. (#6418)
- An item with a recorded merge is no longer listed as stopped when a later run on it fails or stops. (#6343)
- A run started without a reserved id gets a UUID, so a detached start passes resource admission. (#6405)
- Updating a GitHub comment verifies the read-back by its API path, so an answer from another host for the same issue passes and a comment on another issue does not. (#6408)
- An `--input` assignment without `=` is refused by its position, without echoing the malformed value into terminals, logs or run records. (#6388)
- A commit that only moves a submodule pointer counts as one changed file in a run's change size, whatever the repository's `diff.ignoreSubmodules` setting. (#6386)
- `archon forge --help` keeps a space between a 27-character command and its description. (#6385)
- The documentation covers worktree bases in a repository without a remote, workflow types outside a git repository, and updating a from-source checkout that has no local `main`. (#6383, #6384, #6369)

## [0.15.0] - 2026-11-25

Runs belong to items, a stage hands off to the next through a binding instead of pausing, and an install with no server or webhooks can run the whole loop.

### Breaking

- The provider plugin protocol is 4 (was 3). Providers now name their session as soon as they know it, and a protocol-3 host rejects that message, so provider plugins and the engine must be updated together. After upgrading, run `archon provider add <claude|codex|pi>` again for each provider you use; a provider left at protocol 3 is refused with a mismatch notice that names both versions. A community provider plugin must be rebuilt against this release's provider contract. (#6132)
- `POST /api/conversations/{id}/cancel` takes `{ "turnId": "..." }` and stops only the reply that turn names. A stop that arrived after the reply ended, or a second press of Stop, used to stop the next message queued in the same conversation. The send and create-with-message responses and the SSE `conversation_lock` event of a starting reply carry its `turnId`; a cancel without one is refused with 400. The console's Stop sends it. (#6171)
- The forge operation `pr.merge-state` describes a pull request against its own base branch, not the repository's default branch. Its result fields `default_branch` and `default_revision` are now `base_branch` and `base_revision`, and `behind` counts commits of that base. A pull request against the default branch gets the same answers as before. A forge plugin that still returns the old fields fails with an `invalid_response` that names `result.value.base_branch`; rename the two fields and read the base. A caller that needs the default branch reads it with `checks.commit` at `{"kind": "default_branch"}`. An `invalid_response` for a result that fails its schema now names the operation and the failing fields. (#6043)
- An attention item's JSON has its own `ref` and keeps what belongs to its run under `run`, because an item no longer needs a paused run behind it. `runId`, `workflow`, `parentRunId`, `fanOut`, `context`, `node` and `occurrence` are now `run.id`, `run.workflow`, `run.parentRunId`, `run.fanOut`, `run.context`, `run.node` and `run.occurrence`. This changes `archon workflow attention --json`, `archon workflow attention <run> --json`, `GET /api/runs/attention`, `GET /api/runs/{runId}/attention`, the `item` of a watch `attention` line and the chat tool's list. On the watch, `resolved` and `unmatched` lines always carry `ref` and carry `runId` only when a run held the item, `resolved.reason` can also be `no_longer_listed` or `replaced`, and the top-level `workflow` of an `attention` line is null for an item with no run. The list can also hold an `owner_lost` item, so a client that switches on `kind` must accept it. The answer commands and routes that take a run id are unchanged. (#5671, #5801, #5807)
- A fresh worktree run started from the CLI or a trigger binding reads its definitions (workflows, commands, scripts, an in-repository pack and `.archon/config.yaml`) from the base branch as fetched at run start, with the checkout's uncommitted files laid on top. It used to read the checkout as it sat on disk, so a checkout that had not been pulled ran old workflows on new code. Workflow changes committed on a feature branch are no longer picked up: commit them to the base branch, leave them uncommitted, or pass `--workflow-source`. Worktree creation no longer fast-forwards a clean checkout; Archon only fetches, so pull the checkout yourself. A file changed both locally and on the base branch, a checkout with no shared history, or an unreadable base refuses the start and names the files or the ref, and a queued start whose base branch moved while it waited is refused. `workflow get` and `workflow status` print the base commit and every file taken from the checkout, and a dry run previews what the start would read. Chat and Web UI starts are unchanged. (#5999)
- `--workflow-source <dir>` is refused, with exit 1, by every command except `workflow run`, `validate workflows`, `pack bindings` and `pack graph`. Those commands used to accept the flag and ignore it; drop it from any other command you call. `archon validate workflows --workflow-source <dir>` now validates the workflows in that source instead of the current project's, names the source (`source` in `--json`), and exits 1 when one of them has an error, when the source holds no workflows, or when a named workflow exists only in another scope. Without the flag it reads and prints the same as before. (#6262)
- A workflow input that declares `result_of` together with `required` or `default`, or `at` without `result_of`, fails to load, and `archon validate workflows` names the input and both keys. It used to load with the input dropped and a log warning. Remove the contradicting key. `archon workflow run --detach` of a `result_of` workflow with no `--item` and no supplied value exits non-zero with the refusal in its result, instead of acknowledging a run its child then cancelled. (#5862)
- `archon workflow run --branch <b> --from <ref>` is refused before it starts when a worktree for `<b>` already exists and its history does not contain `<ref>`. It used to run in that worktree on its old base with a warning. A `<ref>` at or behind the worktree's HEAD still reuses it. Omit `--from` to continue in the worktree, or remove the worktree and delete the branch to start fresh from `<ref>`. (#5754)
- `outcome_field:` is removed. Declare the outcome in `returns:` instead: `returns: { node: <id>, outcome: <field> }` (the string form `returns: <id>` still works). A workflow that still sets `outcome_field:` fails to load with a message naming the new form. The outcome may now also be a required string with an `enum`, which a run completes with as it is. A run's outcome is written only when it completes: a failed, cancelled or paused run no longer shows one, even when its `returns:` node completed, and what that node said stays in its `node_completed` event. Runs gain a nullable `completed_outcome` column holding the outcome of either form; the older `outcome` column keeps holding `succeeded` or `failed` for the boolean form.
- Archon asks Docker about a run's verification images only when the run recorded a build: a file in `$ARTIFACTS_DIR/verification-images/`, which `docker build --iidfile` writes. A run that built nothing no longer ends with a `cleanup is inconclusive` warning when Docker is stopped, in host and container runs alike. A workflow that labels its builds with `archon.run_id` must now also record them, or the engine leaves its images in place. (#5659)
- `evidence_policy:` is removed from the workflow language. It failed a run that finished without `$ARTIFACTS_DIR/evidence.json` and accepted any file with that name, so it checked nothing. A workflow that still sets it fails to load with a message naming the removal; delete the field and use a `bash:` or `script:` node that exits non-zero when a check must fail the run. Runs already recorded with the `evidence_missing` reason or an `evidence_validation_failed` event still read.
- Four workflow mistakes that used to load and run now fail. A `$LOOP_PREV.<id>` in a loop body whose id is not a node of an enclosing `loop_group` body fails at load, where it used to read as an empty string. An output reference in a command file is checked at load like inline text, so a reference to an unknown node fails and names the file. An `include:` or `workflow:` node's `with:` value shaped like a binding is read as one: `{ from, if_skipped }` resolves the reference, and `{ outputs, if_unreadable }` fails at load; both used to reach the block as plain data. An include whose gate references something that cannot resolve fails its entry node with the include and the reference, where the block used to skip and the run could succeed. Run `archon validate workflows` after upgrading. (#5571, #5700, #5715, #5753, #5863)
- A `runtime: uv` script node no longer joins the checkout's uv project: it writes no `.venv` or `uv.lock` there and ignores the checkout's project dependencies, `[tool.uv]`/`uv.toml`, `.python-version` and existing `.venv`. A node that imported the checkout's own packages or project dependencies must list them in `deps:`. The user's own uv config still applies. (#5746)
- A metric node may return `metric_dimensions` beside `metrics`: one entry per record of up to eight named values, such as `{ "route": "plan" }`. `archon metrics <name> --by-dimension <key>` (`byDimension=` on `GET /api/metrics`) splits each metric by one of them, with each value's value, `n`, interval and cost, alone or with `--compare`. Older binaries still read and count these records, without their dimensions, and a stored record's unknown keys are now ignored rather than refused. The SDLC pack writes each issue record once with its route as the `route` dimension, in place of the `<name>.<route>` copies: read `archon metrics sdlc.issues_merged --by-dimension route` where you read `sdlc.issues_merged.plan`. The split covers only records written after this change: earlier records keep their routes only under the old `<name>.<route>` names, which stay readable, and their totals carry no dimension, so they fall in the `none` group, and a window holding only them fails `--by-dimension route` with `no record carries a dimension "route"`. (#5443)
- A state document claim is recorded as its own operation (`claim`) in the state log. Archon binaries older than this release cannot read a document revision written by `archon state claim` and exit 1; once a store holds a claim, use only this release or later on it. A source checkout and an installed release can share one Archon home, so after the first claim the older of the two fails on that document.
- `archon workflow attention --watch` writes only what needs someone: an item that opens or changes, the close of an item it wrote, a run that failed, completed with a failed outcome or lost its owner, and a coverage warning. It no longer writes `ready`, `bookmark`, `resumed`, or a line for a run that completed with any other outcome or was cancelled. A program that reads those lines or resumes with `--after` must add `--protocol`, which is the previous stream unchanged; `--after` without `--protocol` is refused.
- `GET /api/runs/attention/stream` takes `level=quiet|notices|protocol` in place of `needsSomeone`. `needsSomeone=true` is now `level=quiet`; without `level` the stream is still the full protocol.
- `archon workflow run <name> --resume` is removed; the flag is now an unknown option. It picked the newest failed, paused or day-old `running` run for that workflow and path, which could continue a run the operator did not mean. Resume a run by its id with `archon workflow resume <run-id>`, and find the id with `archon workflow runs` (`--item <key>` for one item). Continuations (`workflow resume`, `approve`, `reject`, `respond`, `answer`) now refuse `--input` and `--base` instead of ignoring them, as they already refused `--model`; `run --resume --base` was the only way to retarget a continuation's PR, and it goes with the flag.
- The SDLC pack's queues are rebuilt on items, and an install must write its binding files again. `archon-build-queue` builds one named issue per run, on the item `issue-<n>`, and a start that names no issue is refused. The new `archon-build-pick` lists the waiting issues and fires one build for each, on a schedule and when a build run ends; start it, not the build queue, with a message that says what to build. `archon-merge-queue` runs once per pull request on the same item, ends `merged`, `merged_retriage`, `returned`, `parked`, `asked` or `waiting`, and holds nothing while it waits; a completed check, an answer or the 30-minute `archon-merge-pick` backstop starts it again. A merge question is an ask left on the item and answered with `archon workflow answer --ref <ref>`, not a paused run answered with `workflow respond`. A red default branch asks nobody: nothing merges, and a notice labelled `kind=base-red` carries the diagnosis. The gate command `gate.ts`, the facts node's `gate` output and the sweep's `gate_error` output are gone; a script node in the stage gates and merges. Before upgrading, answer or abandon every build-queue and merge-queue run paused on a question, because it holds a claim the new scripts do not release. After upgrading, write the bindings again with `archon pack bindings sdlc`, remove the old `build-queue` and merge-queue schedules, and install the new ones; an install that builds only work orders must leave `build-after-intake` unregistered. For a pull request to merge when its checks finish, the webhook must deliver check runs and commit statuses; without them it merges on the backstop. Update the forge plugin too (`archon plugin update coleam00/Archon/plugins/forge-github`): the pack declares the forge operations it calls, and a run is refused at start when the installed plugin lacks one. (#5503, #5530, #5536, #5933, #5954, #5977, #5981, #6145)
- SDLC pack workflows are removed or renamed. `archon-validate`, `archon-upkeep`, `archon-attention`, `archon-forge-check` (use `archon forge check`) and `archon-worktree-cleanup` (remove its `worktree-cleanup` binding and run `archon isolation cleanup schedule install`) are gone, with the merge queue's enrollment of a maintainer's own pull requests. The pack's `maintainers.json` must now be a plain array of logins; the object form (`{ "login": ..., "merge_queue": "own-prs" }`) is refused with a message naming the file. Review, deliver, plan and ship are each one workflow: a project or global workflow that includes `archon-<stage>-block` fails to load until it includes `archon-<stage>` (triage is still `archon-triage-block`). A stage run by hand that ends not ready completes with `ready: false` and its report instead of pausing; continue it with `archon workflow run <stage> --adopt <run-id> "<note>"`. `archon-intake` and `archon-investigate` complete with a named outcome, so anything that read their boolean `outcome` now reads null and finds the value in `completed_outcome`. `archon-triage` is the only label that asks intake for a triage; write the `intake-labels` binding again with `archon pack bindings sdlc --only intake-labels`, or the old file keeps starting an intake run on every route label. (#5391, #5415, #5481, #5487, #5755, #5820, #5933)
- The SDLC queues' `retriage_as` input is replaced by on/off inputs: `retriage_merged` on the merge queue and `revisit_blocked` on the build pick. A binding that still passes `retriage_as` fails to launch; rename it. A re-triage is now recorded as the asking run's own request on the item, and no label is written. (#5432)
- The SDLC pack's attention items carry the labels `stage` (`build`, `merge`, `discoveries`), `kind` (`route`, `stop`, `scope`, `pick`, `approve`, `question`), `item` and `pr` in place of `build: <class>`, `merge: <class>` and `discoveries: question`. A watcher or count that filters on the old keys matches nothing asked after this change: `--label merge=pr` becomes `--label stage=merge`, and `--count-by label:build` becomes `--count-by label:kind`. Answer the pack's open questions before you upgrade: a run paused on the old shape cannot be answered by the new scripts.
- The SDLC pack's deciding agents write a question's text, options and recommendation themselves, and the queue's scripts no longer check or rewrite them. A question the wait refuses (two options with one id, or a recommendation of an option that is not offered) fails its run after the item is recorded as asking; abandon the run and re-triage the item.
- An SDLC build round that needs a maintainer's decision ends its run and leaves the question on the issue's item, answered with `archon workflow answer --ref <ref>`, and a new `build-after-answer` binding starts the next round. Write that binding file, and abandon and re-triage any build run still paused on the old question before upgrading. (#6147)
- The SDLC build pick starts intake through a new fire-only `intake` binding, and the `merge-after-base-checks` binding is gone. Write the `intake`, `build-pick` and `build-pick-after-build` files again with `archon pack bindings sdlc --only intake,build-pick,build-pick-after-build --force`, and remove `merge-after-base-checks` from the GitHub source plugin's config. A pull request held by a red default branch is started again by the 30-minute merge pick. (#6145)

### Added

- A run does not start when a pack setting declared as a file, and read by that workflow, names a file that does not exist. The refusal shows on the item in `archon workflow attention` with the setting, the path and where the value came from (`file_setting_missing`), instead of the run going on without the policy the setting names. (#6290)
- An install with no webhooks can start a workflow on every newly opened issue. An observing GitHub source starts a binding on `issue.lifecycle` with the `opened` action once for each issue opened after the binding was first observed, on its next pass; issues already open at the first pass, and pull requests, start nothing. The forge contract gains the operation `workitem.opened`. (#6163)
- A workflow pack can ship its own agent skill. Its manifest declares `"skill": { "name": "<name>", "path": "<folder>" }`, and `archon skill add --pack <id> [path]` copies that folder from the installed pack into the project's `.claude/skills/<name>/` and `.agents/skills/<name>/`, replacing both whole on a rerun. It refuses a pack that is not installed or ships no skill, the names `archon-cli`, `archon` and `manage-run`, a name another installed pack's skill uses, and a project folder of that name it did not install (each installed folder holds a `.archon-pack` file naming its pack). Installing the pack names the skill and the command but writes nothing into a project. `archon plugin add` and `archon validate workflows` refuse a declared skill folder with no `SKILL.md`. `archon skill add` without `--pack` is unchanged. (#6152)
- An agent node can offer its model named scripts as tools with `tools:`. Each tool declares a `description`, a `script`, an `input_schema` and an `output_schema`, plus optional `timeout` and `deps`. A call runs the way a `script:` node runs, with the arguments as JSON on stdin; Archon validates the arguments before the script starts and the output after it, and a failed call is an error the agent reads, not a failed node. Each call records one `script_tool_call` event. Claude, Codex and Pi; on another provider the run fails before it starts. A tool must be safe to rerun, because a retried attempt starts the node over, and tools that write are not supported yet. Designed and first built by @Jack-mi. (#6187)
- A node's `skills:` entry can be `{ name, optional: true }`. On an agent node, an optional skill the provider cannot load, or that Archon finds in no known skill root, is skipped and the reason recorded; a required one keeps failing as before.
- A run can belong to an item, a key within a project such as an issue reference. `archon workflow run --item <key>` and `archon trigger fire --item <key>` name it. `archon workflow runs --item <key>` reads the item: its runs with workflow, status, authored outcome, start and end, the questions open in them or their sub-runs, and the answers and gate decisions recorded in them, each oldest first; `GET /api/items?project=…&key=…` is the same read. A decision made about an item without a question, a ruling, is recorded on it with `archon workflow rule --item <key> -- <text>` or `POST /api/items/rulings`, with who said it when they say, the surface and the time; it needs no run, and `--withdraw <ruling-id>` (or `POST /api/items/rulings/{rulingId}/withdraw`) marks it withdrawn and keeps the record. The item read lists rulings with the answers, oldest first. A run on the item reads the item, rulings included, as a typed value through `item()` from `archon:script` (`archon workflow runs --item-of <run-id>`); the engine adds rulings to no node by itself. A key no start has named exits 1 (`{ ok: false, error: 'not_found' }` with `--json`), and an item with no run yet reads as empty. A `trigger fire` from inside a run inherits that run's item, and a run started with `--adopt` or `--supersedes` belongs to the item of the run it continues. An item stays in its project: when the new start or continuation runs in another project, inheriting is refused before anything starts, with a message that names both projects; pass `--item` to name the item there.
- Items can be linked. `archon workflow link --item <key> --kind depends_on|part_of|duplicate_of --to <key>` records a directed link between two items of a project, and `--end <link-id>` ends one, keeping the record with who ended it and when. The item read (`archon workflow runs --item`, `GET /api/items`, `item()` in `archon:script`) shows each link from both sides with its direction and the other item. Recording an active link again leaves one link. The engine stores and reports links and acts on none of them. (#5652)
- A project's items and their runs can be read over a window. `archon workflow items [--since] [--until] [--limit] [--after]`, `GET /api/items/window` and `items()` from `archon:script` return the same page: the items with one of their own runs started in the window, each read as `workflow runs --item` reads it with all its runs, ordered by item id, at most 100 a page, with a cursor that returns the rest once. Each run in an item read now carries its recorded `spend`. `archon workflow merged --item <key> --change <ref> --at <ISO> [--commit <sha>]` records that an item's change merged, as the forge reported it, once; every item read carries it as `merged`. A pack declares per-item figures (a share of items, a count per item, a duration between two recorded times, grouped by a declared field) as data in `<pack>/.shared/item-metrics.json`, and `archon metrics --project <project>` reports them over the window under `item_metrics`, with no pack script. (#5749)
- `archon workflow runs --item <key>`, `item()` in `archon:script` and `GET /api/items` show for each run `changeSize: { base, commit, files, added, removed }`, the size of the change from the commit the item's work was cut from to the clean commit the run ended on. A run that ended dirty, on no commit or with no known base shows `null`. (#6261)
- A run can finish and leave its decisions for an operator instead of pausing for them. A workflow declares `returns: { node: <id>, asks: <field> }`; the engine adds its own ask schema to that node, with the descriptions that tell the model when to leave an ask and what each field holds. When the run completes on an item, its asks open on the item in the same write, appear in `archon workflow attention` and the watch with no paused run behind them, and are answered or withdrawn by ref (`archon workflow answer --ref <ref>` or `--withdraw <ref>`, `POST /api/attention/answer`, `POST /api/attention/withdraw`, the chat tool). A newer completed run of the same workflow on the item replaces its open asks, and when every ask of a set is answered or withdrawn the item records `asks_settled`. A workflow that declares asks is refused at start without `--item`; a failed or cancelled run opens none. Adds the `remote_agent_item_asks` table. (#5640)
- `returns.options` declares the one set of options every ask of a workflow offers, each with an `id`, what it `does` and what it `cost`s. The agent writes the question, the context and a recommendation limited to those ids or `null`; every stored ask carries the declared options, and `archon workflow attention` shows what each does and costs. `archon trigger check` reports an asks-settled binding whose `option` is not one of them. A workflow that declares no options behaves as before. (#6107)
- An ask left on an item may carry no recommendation (`recommendation: null`). The attention list, the console and the item's tracker comment say so, and `--recommended` on it is refused. An older binary skips such an ask; answer it with this release. (#6095)
- An ask with no recommendation keeps the stage's reason for recommending none. A stage writes `recommendation: { option: null, why: "<reason>" }`; the ask is stored with `recommendation: null` and the reason as `no_recommendation`, so an older binary still reads it. `archon workflow attention` prints `no recommendation: <reason>` where the recommendation would be, its JSON, the item read and the API carry it as `noRecommendation`, and the console and the item's tracker comment show it. `recommendation: null` still reads as before. (#6224)
- An item whose run ended in an outcome that no binding starts from, and that left no ask or wait, shows in `archon workflow attention` as `stopped`, with the stage, the outcome, the summary the workflow names in `returns.summary`, and the commands that move it on. Outcomes listed in `returns.final` are done and never stop an item. `archon trigger check` lists, under `stops`, each outcome after which an item would stop. Any later run on the item closes the stop, and deleting that later run does not reopen it. Adds nullable `moved_on_at` and `moved_on_tie` columns to `remote_agent_items`. (#6108, #6279)
- A failed top-level run that is the newest run on its item shows in `archon workflow attention` as `stopped` with `failed: { error }`, the error `archon workflow get` reports, and two restarts: `archon workflow run --supersedes <id>`, and `archon workflow run <workflow> --supersedes <id> --input <name>=<value>` to pass other inputs. A failed run with a scheduled resume is not listed, and cancelled runs are not listed.
- A start refused before launch is visible to the operator. When a run's end or its settled asks caused a start that was refused at the hand-off (a checkout that cannot be handed on, a mapped input that names nothing, linked items that cannot be read) or in preparation (no default AI provider, a missing run-as user, an unreadable run configuration or a failed launch preparation), the same write records a stop on that run: `archon workflow attention` and `archon workflow runs --item` list the item as `stopped` with `refused`, one entry per refused binding (`receiptId`, `bindingId`, `workflow`, `reason`, `refusedAt`), and the text says what to do and how many of the starts were refused. The foreground `archon workflow run` that caused it prints the refusal under its result, and so does `archon workflow get`. It is recorded even when the run also left asks or waits, or the start was on a linked item; it is listed while a wait is open and once the asks close. Any later run on the item closes it. A stop on a run that declares no outcome is now listed, with `stoppedIn.outcome: null`. Only the database store records it. (#6165, #6282)
- A start refused at its binding's start limit is visible to the operator. When the refused start was caused by a run's end or by a run's settled asks, `archon workflow attention` lists the item as `stopped`, with a `limit` naming the limit, its `starts`, `granted` and `used`, and the `bindingId` and `workflow` of the refused start; its text says what allows one more start. Each `startLimits` entry of the item read (`workflow runs --item --json`, `item()` in `archon:script`, `GET /api/items`) also lists the trigger files that count under it as `bindings: [{ bindingId, workflow, runEnded }]`, so a stage finds the limit of the binding its outcome would start without knowing how limits are named. An older binary lists the same stop without its limit. (#6223)
- A start that no run caused (a fire, a schedule, a webhook or a label) and that is refused at its start limit, in preparation or by its source shows in `archon workflow attention` as `refused_start` while it is its item's newest step, with the binding, the workflow, the item key, the reason, any limit and what to do. It closes when a run starts on the item or the binding starts there again. A label add whose binding rejects it is recorded once as an unmatched receipt instead of a log line on every pass. For a key no start has created an item for, `archon workflow runs --item <key>` lists the refused starts on it (`refused` in `--json`) and still exits 1 with `not_found`. Adds a nullable `refusal` column to `remote_agent_start_receipt_bindings`. (#6231)
- A binding start whose preparing process died shows in `archon workflow attention` as `preparation_lost`, with `archon trigger recover-preparation <receipt> <binding> --owner <id> --yes` and then `archon trigger drain --host <host>`. It is listed only when the preparer ran on this host and is provably gone. Adds a nullable `preparation_process` column to `remote_agent_start_receipt_bindings`; a claim made by an older binary is never listed.
- A queued start request whose stored launch cannot be read, and that holds every start queued behind it, shows in `archon workflow attention` as `unreadable_start` with how many starts wait behind it and `archon trigger withdraw <request-id>`. The item read of a start behind it names the request that blocks it (`blockedBy` in `--json`), and `archon trigger withdraw` now withdraws such a request, printing `launch: "unreadable"`.
- `archon workflow end --item <key> -- <reason>` and `POST /api/items/ends` end an item that will not move again. Its stop leaves `archon workflow attention`, and `archon workflow runs --item <key>` shows who ended it, when, through which surface and why (`ended` in `--json`). A failed item is ended by key, with no run id. A new start on the item opens it again. Adds the `remote_agent_item_ends` and `remote_agent_item_end_runs` tables. (#6196)
- `archon workflow resume <run-id>` continues a run its killed process left `running`. It resumes when no owner answers for the run on this host, refuses and names the owner when one does (it resumes once that process is gone; cancelling it ends the run instead), and refuses a run whose recorded owner is on another host or user. Chat `/workflow resume`, the chat agent's `manage_run` and the Web UI's resume follow the same rule. How old the run's activity is plays no part.
- `archon workflow run --supersedes <run-id>` with no workflow name starts the run again from its record: workflow, message, inputs, definitions source, item and checkout hand-off. When `archon workflow resume` refuses a run that failed before its checkout was prepared, it prints that one line, which pastes into any shell. `archon workflow abandon`, and a resume refused because the run was cancelled, print the same command, carried as `restartCommand` in `--json`. (#6089, #6161)
- A stage can start when a run ends. A trigger file with `on.runEnded` starts its workflow when a run of the named workflow completes with the named outcome on an item; the new run is on the same item and gets the ended run's result, the value `terminal_record.returns.value` holds, as input. `checkout: "ended-run"` starts it on the ended run's branch at the commit that run ended on, so build, check and fix can be three bindings. `archon trigger add <file>` places a trigger file without a completing run ever reading it half written, and `archon trigger check` reports a duplicate stage, a self-bound stage and a missing `launch.cwd`. A pack declares the hand-off as `run_ended:` in `.pack/pack.yaml`. (#5744, #5811, #5816, #5831, #5865, #5955)
- A stage can start when the asks a run left on an item are settled. A trigger file with `on.asksSettled` starts its binding on the item once every ask of the named workflow is answered or withdrawn, and the started run reads the answers, the asking run's result and its inputs. `option` narrows a binding to answers that chose one option, so different answers start different stages; `checkout: "asking-run"` continues in the checkout the asking run left; an input mapped to `{ item: "answers" }` gets every answered or withdrawn ask on the item. A pack declares it as `asks_settled:`. (#5838, #5894, #5974, #6011)
- A run-ended binding can start a stage on linked items. `on.runEnded.linked: { kind, holder }` starts the stage on every item that holds an active link of that kind to the ended run's item. `linked.items` points at a list in the run's result so that only the items it names start, and `{ entry: <pointer> }` gives each started item a value from its own entry. A pack declares it under `run_ended: { linked: ... }`. (#5830, #5980, #6038)
- A run can end and name what its item now waits for. `returns: { node, waits }` names an event, the exact value the event must carry (such as the head commit) and a time limit; the run completes and holds nothing, and a forge plugin binding with `wake:` starts the next stage when the event arrives. A wait past its limit is listed in `archon workflow attention` as `overdue_wait`, and `review.changed` is a new event a binding can select. No stage has to sleep or sweep for a check or a review. (#5963)
- Checks, reviews and labels reach an install that receives no webhooks. A source in the `ARCHON_WEBHOOK_SOURCES` file can declare `"observe": { "everySeconds": 60 }`; `archon workflow wake` and a running server then read the forge for what each open wait is about. A `label.changed` binding on an observing source starts its workflow once per label add, on issues and on pull requests, with who added the label as `label.actor`. A binding with no `subject.kind` matches both kinds, labels already present when a binding is first seen start nothing, and a pass reads an issue again only when it changed. A GitHub source plugin bundled separately must be rebuilt, and the observing process restarted. `archon trigger check` lists the sources that observe and says when no installed wake job reads them. (#6027, #6098, #6100, #6136, #6141)
- One item is worked by at most one run of a workflow at a time. While a run of a workflow on an item is not terminal, a second start of that workflow on that item waits or is refused by the policy it already has, and resuming a failed run there is refused while another is live. The item read lists each start still waiting for capacity (`queued`), the run it is held behind and the starts that were skipped. When the holding run's owner is gone, `archon workflow attention` lists an `owner_lost` item with the resume and abandon commands. (#5801, #5860)
- An item can record where its change lands. `archon workflow landing --item <key> --branch <name>` records the branch, and every fresh run on that item, or on an item `part_of` it that records none, is cut from that branch with `$BASE_BRANCH` set to it. `--from <start-point>` creates the branch on the remote first, and a start on an item whose branch is missing is refused with that command filled in. (#5969, #6042)
- A workflow input can declare `result_of: <workflow>` to receive the latest completed run's `returns:` value on the same item. With `at: checkout` it reads only a result that holds at the commit this run's checkout started on, as `{ commit, result }` or `null`. Every completed run records that commit, and the item read shows it as `resultCommit`. (#5748, #5769)
- A binding can put its start on the item its event names with `item: { field, prefix? }`, for webhook events and `trigger fire --inputs`. `archon trigger fire` takes `--no-item` to start on no item, and `trigger.fire` in `archon:script` takes the same choice. (#5800, #5813)
- An item's later runs keep the run config the item was started with. A binding start or `workflow run` on an item, given neither `--config` nor `--config-from-run`, runs on the config sealed on the item's most recent run, and a start with `--project` takes the config of the item in that project. (#5949, #5973)
- `archon workflow wait`, `cancel` and `abandon` accept `--item <key>` and refuse when the item is ambiguous. (#5823)
- `archon:script` exports `linkItem`, `recordMerge` and `recordLanding`, each returning what the CLI's `--json` form prints and throwing a typed `ItemWriteError` when the CLI refuses. Each run in an item read carries `pack: { key, workflow } | null`, so a pack script can match its own workflow's runs whether the pack is in the project or installed. `archon script preload --out <file>` writes the preload that makes `archon:script` importable outside a run, for `bun --preload <file>` and `bun test --preload <file>`. (#5514, #6037, #6112)
- A pack declares the trigger bindings it recommends in `.pack/pack.yaml`, and `archon pack bindings <pack> --repo <host>/<owner>/<name> --host <host-id> --run-as <user-id> --out <dir>` writes one ready trigger file per binding. `archon pack graph <pack> [--json]` and `GET /api/packs/{pack}/graph` show how a pack's stages connect: each stage with its outcomes and asks, and every hand-off, marked active when a trigger file launches it. A directory whose root holds a workflow-pack `archon-plugin.json` can be given as the workflow source and runs as that pack. (#5452, #5848, #6044)
- A pack setting in `.pack/pack.yaml` may declare `section: <name>` and `file: true`. `archon validate workflows` fails when a `file` setting's value, or its default when the project sets none, names a path that does not exist or is not a file. (#6197)
- A pack can name the forge operations its workflows call in `.pack/pack.yaml` (`forge: { operations: [...] }`). Every fresh run of the pack's workflows, from the CLI, chat, the Web UI, a trigger binding or a `workflow:` node, then asks `archon forge check` before any worktree, slot or node, and is refused with a typed reason and a remedy when no remote of the checkout names a forge whose plugin supports every operation and has a credential. A pack that declares nothing runs as before. `archon forge check` accepts a `remote` in place of `host`, and `archon validate workflows` warns about a declared operation no installed plugin supports. (#5771)
- A workflow can declare `resource: <name>` (or `{ name, capacity }`), and every top-level run of it takes a slot on that resource however it starts: CLI, chat, Web UI, API or a trigger binding. Capacity is read at each admission, from `concurrency.resources.<name>` in the install config, then the start's declaration, so raising it needs no rename and two starts that declare different capacities no longer conflict (`resource_capacity_conflict` is gone). A binding that sets no capacity uses the workflow's. A hand start waits for a slot in its own process; `archon workflow run --no-wait` refuses instead. Lowering capacity never ends a running run. (#5593, #5596)
- `concurrency.runs: N` in `~/.archon/config.yaml` caps how many run trees (a top-level run with its sub-runs) the install executes at once, across every workflow and pack. A bound start past the limit queues or is skipped by its overlap policy, a hand start waits, and a queued start is admitted when a slot frees, whichever process freed it. A run with a live sub-run cannot be deleted, so its tree stays counted. `store: files` refuses the key. (#6040, #6041, #6081, #6085)
- A binding can cap how often it starts its stage on one item with `limit: { name, starts, resetOn? }`. Admission refuses the start past the limit, and `archon trigger list` and `archon trigger inspect` show why. A run of `resetOn` completing on the item starts the count again, and an asks-settled binding with `grants: <name>` allows one more start on that item each time it starts. The item read reports each limit's `starts`, `granted`, `used`, `left` and `since`, and each run's `startLimit`. A limited start that names no item, and every limited start on the file store, is refused. An older binary on the same database counts and refuses nothing. Adds the `remote_agent_start_limit_resets` table and nullable `start_limit` and `grants_limit` columns. (#6109)
- `archon hold set` stops every new run from being admitted on the install, from any source; `archon hold lift` removes the hold and admits what it kept, once, in arrival order. Running and paused runs are not touched. `trigger list`, `workflow status` and the item read show the hold and the starts it keeps. (#5911)
- `archon workflow pause <run-id>` pauses a running run at its next node boundary, and `archon workflow resume` continues it at the next node. `archon workflow cancel` ends a queued run before it starts. (#5915, #5992)
- `archon trigger schedule` and `archon isolation cleanup schedule` install native timers on Linux (a systemd user timer) and Windows (a Task Scheduler task under `\Archon\`), not only macOS, and `trigger schedule status` says whether a timer is loaded and when it last ran. `archon workflow wake schedule install|status|remove` works on all three. A Windows timer runs on a hidden desktop and finds `gh` and its login; an existing Windows timer keeps its console until it is removed and installed again. `archon isolation cleanup schedule install` runs the merged-worktree sweep every 6 hours on an install with no server. (#5777, #5958, #6077, #6080, #6141)
- `archon project add [path]` registers a checkout before its first run and prints the project's id, kind, key and path. (#6004)
- `archon workflow run <workflow> --input-file <name>=<path>` supplies a declared input with the exact contents of a file. Input values no longer appear on a detached child's command line. (#5937)
- `worktree.linkFiles`, in a repo's `.archon/config.yaml` or in `~/.archon/config.yaml`, lists git-ignored paths that each new worktree links to the canonical repo instead of copying, so every worktree shares one directory. A link never shows in the worktree's `git status`, never replaces a file already there, and removing the worktree never removes the shared content. Runs that share a directory write the same data, and deleting its contents from one worktree deletes them for all. On Windows a worktree with a non-empty `linkFiles` is refused before any git work. (#1281, #6130)
- A local repository with no remote runs workflows in a worktree cut from its current branch, with `$BASE_BRANCH` set to that branch, from the CLI, a trigger and chat. A fire whose worktree is already known to fail, for ambiguous remotes or a missing base, exits nonzero and takes no slot. (#6022)
- Every node invocation gets `$NODE_SCRATCH_DIR` (`NODE_SCRATCH_DIR` in `bash:` and `script:`). The engine creates it before the node runs and removes it, git worktree registrations first, when the invocation ends. (#5759)
- `context: same` on a command or prompt node continues the session that node last had. In a `loop_group` body, each round after the first continues the node's own previous round, so one node can build and then fix what a check returned; parallel layers and `fresh_context` do not reset it. When the run has an item, the node also continues, by forking, the newest session it left on that item in an earlier run, CLI and trigger runs included. A session recorded under another provider or model is not continued: the node starts fresh, and the run records a `node_session_not_continued` event with the reason and posts a notice. Cross-run sessions now record their model in a new nullable `model` column on `remote_agent_workflow_node_sessions`, in PostgreSQL and SQLite.
- `context: { resume: <include id> }` continues the session of the node an included workflow returns, so a node can resume a session that arrives through an `include:`.
- `$LOOP_PREV.<includeId>` reads what an included workflow returned in the previous round of a loop. (#5700)
- A final output that does not meet its schema is a named failure, `schema_unmet`, which a node can retry with `retry: { on_error: schema_unmet }`. A Codex node that misses its schema is first asked to correct it in the same thread, up to three times, as a Pi node is. (#5878, #5879)
- A script node can bind every output of an `output_type` its run produced: `with: { reviews: { outputs: review-report } }` delivers them as one JSON array, across loop iterations and included blocks. The loader refuses a producer the node could race and a type no node declares. A record that cannot be read fails the node, or delivers the binding's `if_unreadable` value (null or an array) when it declares one.
- A named `script:` of a packaged workflow that is not in the workflow's own `scripts/` resolves from the pack's `.shared/scripts/`, so a pack keeps one copy of a script its workflows share.
- A Bun `script:` node imports the host's API by name: `import { input, emit, refuse, forge, state, outcomes, trigger } from 'archon:script'`. Archon provides the module to named scripts, inline bodies and executed dry runs, so a pack carries no client code and needs no `node_modules`. `forge(op, request)` is typed per operation and throws a `ForgeError` with the failure's kind and what is known of a failed write; `state` wraps `archon state` with typed conflicts. The CLI stays the wire underneath for other runtimes. The load-time input check reads `input('<name>')` like `process.env.INPUTS_<NAME>`.
- `archon script types [--out <file>] [--check]` writes the TypeScript declaration of `archon:script`, including every forge operation's request and result type, for an editor or `tsc` over a pack's scripts.
- `archon workflow types <name|folder|path> [--out <file>] [--check]` generates TypeScript types from a workflow's `output_format` declarations, so a script reads a node's output without restating its shape; `--check` fails while the committed file is stale. For a pack it writes `<pack>/.shared/outputs.generated.ts`. (#5451)
- A workflow node can emit a notice with `archon workflow notice "<text>" --label k=v` or `notice(text, labels)` from `archon:script`. It is recorded with the run, never pauses it, reaches the attention stream at the `notices` level with `needs: "nothing"`, and `archon workflow attention --notices --since 24h` lists or counts a window of them by label. (#5527)
- `archon state put|patch|delete --held` writes only if the calling run holds the document's live lease, and otherwise exits 3 with `lease_not_held`.
- `archon state claim` takes the lease on the first claimable document of a candidate list and reports why it skipped each of the others.
- A trigger binding without `schedule` is fire-only: only `archon trigger fire --config <file>` starts it, through the same admission and deduplication as a scheduled start.
- `archon trigger check` reports every binding file and installed timer whose start would be refused for its inputs. A binding refused for its pack's forge needs stores the typed reason and remedy on its receipt, which `trigger inspect`, `trigger fire` and `trigger list` show. An admitted start whose run has not begun reads as `starting`, `unowned` or `unknown`, with the recovery command for an unowned one and `archon trigger inspect` for an unknown one. (#5907, #6005, #6025, #6039)
- Removing a run's scratch directory at run end first removes the git worktrees a node added under it from the run's repository, so no registration outlives its files.
- A `select` wait can declare `other: true`, which adds a free-text option. An answer that chooses it must carry text, and the next node reads `{ decision: "other", text }`.
- `archon workflow respond <run> --recommended --occurrence <id>` and `archon workflow answer --recommended` answer an attention wait with the option it recommends, at the occurrence the answerer read. The answer is refused when the wait has no recommendation or takes none in its form.
- An answer given from inside a workflow node records that run and node on its `wait_answered` event as `fromRun: { runId, nodePath }`; the watch's `resolved` line carries it as `answeredFromRun`, and the text watch prints it. It is read from the node's environment and is attribution, not proof. (#5633)
- `--as <name>` on `answer`, `respond`, `approve` and `reject` records a self-declared answerer on an attention wait's answer. `resolved` stream lines carry it as `answeredBy`, and `--count-by answerer --since` groups by it. The name is a claim that nothing checks; a gate records no answerer and refuses `--as`.
- Every line of `archon workflow attention --watch --json` and of the HTTP stream carries `needs`: `answer`, `look` or `nothing`. The close of an ask needs `nothing` and the watch still shows it. `--watch --notices` (`level=notices`) also writes the `nothing` lines that say what happened to work, such as a run that completed or resumed.
- An attention wait's `wait_started` event records its form, the option ids it offered and the recommended option with its confidence, and `archon workflow attention --count-by ... --since` reports per group how many waits carried a recommendation and how many answers followed it.
- `archon workflow attention --count-by` with `--since` counts the attention waits opened in a window, answered or still open.
- The text form of `archon workflow attention`, with or without `--watch`, prints each ask as a block that can be answered by itself: the question's first line, the recommendation and its reason, what each option does, and the answer commands with `--occurrence`. `archon workflow attention <run-id>` prints the whole message. `--json` is unchanged.
- A run that completes with a failed outcome says why where the look is asked for: its `terminal` attention line carries `reason`, up to two short lines from what the `returns:` node said, and the text watch prints them. `archon workflow get` prints a `Reason:` line for a failed outcome and for a failed run, and carries `reason` in `--json`. `reason` is optional in both: the line and `workflow get --json` omit it when there is no reason text.
- A completed run's outcome, named or boolean, appears in the chat attention notice, the live terminal run event, Slack's status message and the watch's `terminal` line. (#5743)
- The chat agent has an `attention` tool on Claude, Codex and Pi, in every chat. It lists the attention queue (the runs paused for a person) for the chat's project or across every project, with what each item asks, its options and its recommendation, and answers an item. An answer is recorded at once, with no confirm step. It lists only the items the person in the chat may answer. Any number of items can be answered in one reply, and a running server continues each answered run. A Codex chat started before this release asks for a new chat, because its tool catalog is fixed when the thread starts.
- Reading a run shows more. `workflow get --verbose` prints each round of a loop (`loop_rounds` in `--json` and the API) and carries each node's full persisted output; a failed `bash:` or `script:` node carries `exitCode` and its captured stdout in `--json`; `workflow get <run-id> --throughput` and `workflow runs --throughput` show model throughput; a node that came in through an include carries `composed: { nodeId, workflow, includes }` on its events; a fan-out node's run log line carries `fan_out_outcome`. (#5413, #5440, #5526, #5776, #5845, #5993)
- `--since` on `archon workflow attention` and `archon metrics` accepts minutes (`--since 40m`). (#5572)
- Workflow fixtures: a dry run can simulate a `workflow:` fan-out from a stub, resolves and validates every attention ask whether or not an answer stub exists, and prints a per-node trace when a fixture fails its verdict. (#5410, #5543, #5895)
- `archon setup` can use Pi's own login instead of asking for a key, and `archon doctor` accepts a Pi OAuth login. `archon doctor` also reports every workflow file that fails to load and every workflow that needs a default provider when none is set. (#5421, #5423, #5612, #5803)
- `archon validate workflows` reports invalid pack settings in a project and the `signal_completes` without `interactive` warning. A YAML syntax error names the file, line and column and shows the line. (#5611, #5687, #5742)
- Every key under `sandbox.network`, `sandbox.filesystem` and `sandbox.ripgrep` reaches the Claude SDK as written, including keys Archon does not list. (#5752)
- A Pi node's record keeps each model request's token counts, provider, model and response id in `tokens.calls`. (#5877)
- `archon serve` can show what Archon is doing with an item on the issue or pull request it is about: one status comment, edited as stages start and end, and a new comment for an open question, an ask, a ruling and the final result. It is off unless `itemTracker` in `~/.archon/config.yaml` maps the project's item keys to a repository, and the forge plugin needs `workitem.comment.upsert`. See [Show progress on the item's tracker](https://archon.diy/guides/workflow-triggers/#show-progress-on-the-items-tracker). (#5751)
- The item tracker no longer needs a running server. A CLI process that started, paused, resumed or ended a run brings every tracked project's status comment up to date before it exits, and `archon tracker sync [--json]` does one pass on demand, reporting per project what it posted and what it could not. One pass per project runs at a time across processes, so a server and a CLI process never post a comment twice; `archon tracker release <project>` lets go of a pass held by a process on another host. A run that starts and ends after the tracker is first turned on is now posted even when no tracker process saw it. See [Show progress on the item's tracker](https://archon.diy/guides/workflow-triggers/#show-progress-on-the-items-tracker). (#5881)
- A forge merge made by a run on an item records itself on the item. An applied `archon forge pr.merge` (and `forge('pr.merge')` in `archon:script`) from a run on an item records the merge (`via: forge`) and the landing branch, as `workflow merged` and `workflow landing` do, from the forge's merge result, and the response carries `itemRecord`. A pack no longer needs a `recordMerge`/`recordLanding` script after the merge; one that keeps it keeps the first record. The forge plugin contract gains an optional `merged_at` on the applied `pr.merge` result, which the GitHub plugin fills. A plugin that omits it still merges, with no item record, `itemRecord: {recorded: false, reason: "no_merge_time"}` and a stderr line naming the fix. (#6158)
- A run-owned `archon forge pr.merge` that the forge refuses because the pull request is already merged records the merge and landing branch on the run's item from the forge's answer, and the refusal carries `itemRecord`; it still exits 1. The forge plugin contract gains an optional `merge.merged_at` on that refusal's evidence, which the GitHub plugin fills. (#6208)
- `archon forge attachment.put` stores an image (PNG, JPEG, GIF or WebP, at most 5 MiB) with the forge and returns a link that renders it in a comment or review, such as a screenshot a stage took of a UI change. The file is named by the sha256 of its bytes, and the same bytes again answer `changed: false`. The GitHub plugin commits it to the orphan branch `archon-attachments` of the repository, so the image is exactly as visible as the repository, and links pin the commit that holds it. It needs push access to that repository and is refused with `authorization` without it. Nothing prunes the branch. A plugin without the operation fails `archon forge check` for it with `unsupported_op`, and the call is refused before the plugin runs. (#5902)
- `archon forge pr.review.submit` posts a comment-kind pull-request review at one commit: a summary and inline comments, each on its path and line. It is presentation only; nothing gates on it. It is refused when the head is another commit, a finding whose line is outside the diff goes into the summary and the result says which went where, and a repeat with the same key at the same commit posts nothing new, and is refused when its findings differ from the posted review; send one submission at a time per key, because two sent at once can both post. `pr.reviews` marks a review posted this way, and its comments, with `submitKey`, so a reader can leave Archon's own review out. The GitHub plugin implements it; a plugin without it fails `archon forge check` for it with `unsupported_op`. (#5766)
- `archon forge pr.close` (and `forge('pr.close', { ref })` in `archon:script`) closes an open pull request without merging it, deleting its branch or commenting. An already-closed pull request answers `changed: false`, a merged one is refused as `conflict`, and a plugin released before it answers `unsupported_op`. (#6101)
- The forge's `resolve` with `web: true` reads the web URL of an issue or pull request and returns its repository and number. (#5453)
- The forge contract can search a repository's issues and pull requests by text (`workitem.search`) and read the end of a check's log (`checks.logs`). The GitHub plugin implements both, and the SDLC pack's agents use them instead of `gh`.
- `archon forge <operation> --help` prints that operation's request, its required and optional fields, and a minimal `--data` example. (#6275)
- `archon forge check` answers whether a plugin serves a host, supports the named operations and has a credential, without running a forge operation. It exits 1 with a typed reason, so a workflow can refuse before it spends on agents.
- A forge error says when a failure is temporary: `unavailable` when the forge did not answer or answered 5xx, and `rate_limited` when it limits the caller. The GitHub plugin sets them from the status, the `retry-after` and `x-ratelimit-remaining` headers and the GraphQL error type, so a rate limit GitHub answers with such a 403 is no longer reported as `authorization`. The host repeats a read that fails with either kind up to three times and records the count as `retries` in the operation's audit event; it never repeats a write. Every forge failure message names its operation and subject. A host released before this reads the new kinds as `invalid_response`, so update the host before an installed GitHub plugin; see [Temporary failures and read retries](https://archon.diy/reference/forge/#temporary-failures-and-read-retries).
- A forge actor carries `type` (`user`, `bot` or `organization`, or null when the forge does not say), so a script can tell a bot's comment from a person's with `pr.threads`, `pr.reviews` and `workitem.comments` instead of a separate GraphQL query. The GitHub plugin fills it. It is optional: a plugin released before it still answers, and a reader treats its absence as unknown.
- `pr.threads` says when each review thread and comment was created (`createdAt`, ISO-8601) and the commit it was made on (`commit`, null when the forge does not record one), so a script can see a comment that arrived after a reviewed commit. The GitHub plugin fills both. Both are optional: a plugin released before them still answers, and a reader treats their absence as unknown.
- A source checkout and Docker run the GitHub forge plugin from source, as they run the maintained providers, and skip an installed `archon-forge-github`. Release binaries still load the installed plugin.
- The SDLC pack has three new settings in `.archon/packs/sdlc.yaml`. `build_lane: manual` launches no build round until a maintainer answered the queue's question about the item, and `merge_lane: manual` merges nothing a maintainer did not approve at its head. `protected_paths` is a list of globs: a pull request that changes a matching path merges only once approved at its head. Scripts enforce all three.
- The SDLC pack has a `ci` setting. With `ci: none` in `.archon/packs/sdlc.yaml`, delivery runs and records the full validation itself, and a pull request is ready and merges only with a recorded validation that passed at its head. (#5429, #5645, #5821)
- The SDLC pack's queues emit notices: `started`, `ready`, `continued`, `parked`, `merged` (with `lane=auto` or `lane=manual`), `returned`, `closed` and `blocked`. `archon workflow attention --notices --since 24h --label kind=merged` lists what merged.
- The SDLC pack's runs are on their issue's item, so an issue's intake, build rounds and merge read as one item, and the pack declares its per-issue metrics as data. `archon metrics` also reports how many review rounds a pull request takes to reach Ready and the test and production lines each merged pull request added. A build round that continues a reviewed pull request continues that review instead of starting over. (#5395, #5454, #5500, #5892, #5906)
- The SDLC pack's queues find their repository from the checkout's remote when no repository input is given. A message to `archon-build-pick` that names several issues writes a work order, and a merge can start a discoveries drain through the pack's run-ended binding. (#5404, #5405, #5428)
- The web console shows the asks completed runs left on their items, grouped by item, and answers them in place. Run tabs and node filters are part of the URL, list rows and the run page show when a run started and finished, and Settings shows the commit the server runs (`commit` on `/api/health`). (#5435, #5436, #5578, #5850)
- The console's chat composer shows Stop in place of Send while a reply is running. Stop aborts the provider call, keeps the reply text that already arrived, adds a "Response stopped" marker, and the next message continues the same conversation and provider session, also after the first reply of a chat was stopped. A stop with nothing running, or a second stop, does nothing and answers `{"cancelled": false}`. Provider plugins may send a `{ type: 'session', sessionId }` chunk as soon as they know their session; Claude, Codex, Pi and Copilot do, and a provider that sends none still conforms. (#1239, #6118)

### Changed

- `archon workflow resume <run-id>` resumes a failed or killed run in which no node completed, under the same run id and with the inputs, workflow source, run configuration and item it started with, from its first node. It used to refuse and print a `--supersedes` command that started a different run without them. A run with a live owner is still refused. (#5720)
- Bun is 1.4.5 across development, CI and Docker images. (#6006)
- The bundled Codex is 0.171.0, so a Codex node can select `gpt-6.2-sol` on a ChatGPT login. A model Codex reports as not found (`modelNotFound`) now fails as `misconfigured` and is not retried. (#6123)
- Claude nodes run on Claude Agent SDK 0.3.327. A Claude node that starts background work gives its structured result after that work finishes, and `ScheduleWakeup` is no longer offered to a workflow node. (#5956, #5966)
- Each Claude request and credential check logs which credential Archon handed Claude Code as `credentialInput: 'delivered' | 'forwarded' | 'none'`, with env key names and never values, on `provider.plugin.log`. It replaces the `using_global_auth` line, which read the shared login even when a per-user credential was delivered.
- A start without `--branch` names its worktree and branch from its run id (`archon/task-<workflow>-<run id>`, shortened with a digest past 50 characters) in place of the start time. Two starts of one workflow in the same millisecond used to derive one name, and one of them failed at `git worktree add` (#5649).
- When worktree setup fails and the path is not provably this start's own, the error no longer says to remove it. A path that carries another start's setup lock is reported as that start's, with its setup attempt id; before, the message told the operator to remove what could be a running start's checkout (#5649).
- `assistants.pi.maxConcurrent` is enforced only by provider admission, which re-reads it from `~/.archon/config.yaml` at every attempt, so a change takes effect without a restart. The Pi provider's own in-process semaphore, which kept the first value a process saw, is removed (#5726).
- When tool-call attention finds an agent node stalled, the engine first writes one short factual message into the same Claude or Codex session, and the agent continues by itself, up to twice per node attempt by default. `workflow status` and `workflow logs` show each message. `workflows.stallMessageLimit` sets the count, and `0` turns it off for an install or a repository. (#6001)
- Deleting a run, with `archon workflow cleanup [days]` or the single-run DELETE API, also removes its `artifacts/runs/<id>/`, `logs/<id>.jsonl` and `workflow-source/runs/<id>/`. `workflow cleanup` reports how many runs it deleted and how much disk their files took. A run another live run continues from, and a run with a live sub-run, keep their files. `archon workflow cleanup --orphans` lists the files left by runs deleted before this release, and `--yes` removes them. (#6092)
- A run that commits nothing leaves no branch behind: when its worktree is released, the branch Archon generated for it is deleted if it still points at the commit it was cut from. A completed detached run without `--branch` releases its clean, pushed worktree, and a tagged build cache outside the run's scratch is removed with it when the run finishes. (#5557, #5564, #5686)
- The first AI node of an included workflow starts fresh even when the block begins with a `bash:` or `script:` node; `context: shared` on it still continues the caller's session. (#5750)
- A node skipped by an include gate records why (`cause.boundary` with the include and its workflow) instead of `trigger_rule`, in runs and dry runs. A gate that cannot be evaluated warns once per boundary per run. (#5550)
- The HTTP API refuses in the request what it used to accept and report later. A run start the engine refuses is a 400 with the engine's reason, and nothing is written or queued; resuming a run with no checkout is a 400; an invalid answer to a paused wait is a 400, not a 500. A start may carry an empty `message`, as from the CLI. (#5623, #5637, #5639, #5846)
- An answer that needs a message is refused when the message is empty or only whitespace, from the CLI, the API, chat, the console and dry runs, and the ask stays open. (#5903, #6035)
- A foreground CLI run that pauses names what it needs, an answer, interactive input or an approval, and prints the command that continues it. (#6083)
- Chat no longer continues one of several open runs the message did not name. With more than one continuable run of the requested workflow, the reply lists each with its `/workflow resume <id>` command. (#5787)
- The wake watcher (`archon workflow wake --watch`) exits with status 75 once the installed Archon changes, so its supervisor restarts it and resumed runs continue on the new code. (#5997)
- An observing source no longer polls a wait whose deadline has passed and says so once per process (`deadline passed at <deadlineAt>; polling stopped`), remembers a check read whose checks have all completed, and pauses the whole source after a `rate_limited` or `unavailable` forge failure, from 60 seconds doubling up to 15 minutes. (#6061)
- Plugin manifests (`archon-plugin.json`) and install receipts with keys a binary does not know install and load, so a pack that declares a newer field works on older Archon. `archon validate workflows` warns about each unknown manifest key as `manifest_unknown_key`. An unknown `schemaVersion` is still refused. (#6157)
- `archon forge` names the refused fields when it refuses a request as `invalid_request` (for example `units.0.rerun: Invalid input: expected object, received undefined`), so a caller can correct the request. It never includes the supplied values.
- A GitHub forge write whose read-back fails reports `verification_failed` carrying the read-back's own error kind (`rate_limited`, `authorization`, `unavailable`, `not_found`) instead of `invalid_response`.
- A build that runs from inside an Archon home's `workspaces/` directory is refused when it opens that home's database; set `ARCHON_HOME` to a scratch directory to run a checkout there. (#5784)
- Archon sends `archon_started` at most once per surface (CLI, server) per UTC day, and the event carries the store kind (`files`, `sqlite` or `postgresql`). Direct-chat telemetry reports cache read and write tokens. Telemetry schema is 14, and the telemetry notice is shown once more. (#5607, #5414)
- The SDLC pack's scripts call the forge and the state store through `archon:script` instead of the pack's own clients. A failed forge operation is reported in the script API's words: the message no longer carries the credential source or the write's mutation record.
- The SDLC pack lists its forge operations once, in `.pack/pack.yaml`, and the engine checks every pack run when it starts, before a worktree or a slot. The check proves the plugin, its operations and its credential and contacts no forge, and it refuses a credential the forge rejects or a repository the credential cannot see. A workflow that calls only some operations still needs a plugin that advertises all of them. (#5933, #5957)
- The SDLC pack recommends capacity 10 for intake and the build queue. (#5757)
- The SDLC pack's questions offer the wait's own `other` option, and an `other` answer must carry text.
- The SDLC pack's delivery hands a pull request off without waiting for pending CI, review verifies its blockers and reruns only the lenses that found them, and simplify joins the first review. Triage asks whether a run can start instead of requiring six contract elements, and under-shaped work goes to `plan`. A build runs CI's static checks before it pushes. (#5407, #5411, #5481, #5919)
- SDLC delivery declines a review thread that asks for a guard, check or test against a failure the change cannot reach, naming why, and such a thread does not hold the merge. (#5430)
- SDLC run outcomes carry the deciding node's own summary, and the split agent writes its item's comment, instead of pack scripts composing that text. (#5516)
- The SDLC pack's UI lenses look for a browser tool once (`playwright-cli`, otherwise `agent-browser`) and finish at once when there is none. (#5967)
- The SDLC pack's `pushHead` no longer retries a failed `git push` after 20 seconds. (#5896)
- `archon-metrics-prs` reads one window per run (7 days by default, with `until`), and reads a merged pull request from the forge once, keeping its facts in state for later runs. (#5481, #5531)
- The SDLC pack builds from, proposes against and merges into the item's landing branch (`$BASE_BRANCH`) instead of the default branch. On an item with a landing branch the merge stage cannot start yet, because the engine refuses its in-place run there. (#6148)
- The console's dashboard refetches the run list at most once per 2 seconds while visible and not at all while its tab is hidden, catching up once when the tab is shown. (#5836)

### Removed

- The maintainer standup and maintainer PR review workflows in this repository are removed. (#5426)
- The SDLC pack workflows `archon-validate`, `archon-upkeep`, `archon-forge-check` and `archon-worktree-cleanup` are removed; see Breaking for what replaces each. (#5391, #5481, #5820, #5933)
- The SDLC pack's review bench (`archon-review-eval`, `archon-review-eval-judge`) and its case set are removed. (#6146)

### Fixed

- `archon workflow attention` lists every run whose owner it can prove gone as `owner_lost`, on any item or none. It used to list one only while a later start of its workflow on the same item waited behind it, so a dead run holding a resource slot stalled other items with nothing in attention. A pending start that was admitted but that no process runs is listed too, with the `archon trigger execute` command that starts it. Owners are observed at most 8 at a time and 5 seconds each; one that takes longer is not listed. (#6256)
- A pending run whose claim is refused because its worktree was released or its admitted resource slot is gone now fails with that reason, written by the executor that tried to claim it. It used to stay `pending` with no process running it until someone abandoned it. A start whose run ended while still pending, such as one abandoned after its executor died, no longer counts toward its binding's start limit, which used to refuse later starts for a round that never ran. (#6256)
- A run that ends after Archon was updated no longer prepares its next start with the code it started on. That code could reject a stage the updated pack declares with something only the new version loads, leaving the item silently stopped. The ending process now leaves its starts pending and runs the installed Archon's `trigger drain` in the background, and a preparation that fails in a process whose Archon changed stays pending instead of rejected. (#6225)
- Label bindings observed without a webhook no longer lose a start. An issue whose label event the forge could not yet read is read again on the next pass instead of failing from memory until the issue changes. A label added while a binding's first pass kept failing on another issue now starts once the binding is seen; labels already there when the binding was first observed still start nothing. A label start queued at capacity on a host no trigger file names is drained on each `workflow wake --watch` pass while the label is on the item, so it starts when its slot frees, also after the watch restarts. (#6166, #6167, #6168)
- When several `archon trigger fire` processes run at once, a fire whose binding another process is preparing waits for it and prints the real disposition, instead of `preparing` with a null disposition. Past a minute it prints `preparing` with the owner and the `recover-preparation` command. (#5666)
- `archon trigger schedule status`, `remove` and `install` find a binding's timer however `ARCHON_HOME` is spelled, so `install` never adds a second job, and `remove` prints `"removed": false` when no job was installed. (#6057)
- `archon workflow run --detach` is refused with the reason (exit 1, `{ "ok": false, "error" }` under `--json`) when the run's child would refuse it before its first node: a registered `--branch` worktree on another branch or without `--from` in its history, or an `--item` run with a broken run-ended binding. It used to acknowledge a started run that the child then refused, with the reason only in the child's log. (#5783)
- `archon workflow run --detach` of a workflow that declares `returns.asks`, started without `--item`, is refused in the command's result instead of acknowledging a run its child then cancels. (#5844)
- `archon workflow run --supersedes <run-id>` with no workflow name starts the run again in its own project from any directory, on the base branch its definitions were read from (an explicit `--base` wins), and a restarted stage that worked on a copy keeps its checkout hand-off, so a later hand-off selects the original checkout and not the restart's throwaway worktree. It used to start in the invoking directory's project, on that project's default base, and record no hand-off. (#6119, #6120, #6170)
- `archon workflow get`, `logs`, `artifacts` and `wait <run-id>` read a run by its full id from any directory. A short id outside a registered project is refused with a message saying to run from the project or pass the full id, in place of "Register this folder". (#6190)
- `archon workflow wait` announces attachment when its run no longer needs a live owner, instead of reaching its deadline without it. (#5512)
- `archon workflow cleanup --orphans` no longer tells an operator to move another store's history out of `ARCHON_HOME`, which made the next `--yes` delete the files of every run that history holds; the refusal now says removing those paths deletes them. When it opened SQLite or the file store, it also says before removing that it could not check a PostgreSQL database. (#6172)
- Two runs that prepare one project's checkout at the same moment both get their worktree. (#6071)
- A node that runs scrubbed of credentials and fires a binding whose run-as user has a connected GitHub token no longer fails to read a private HTTPS repository: the fire's remote reads, the started run's executor and its nodes all authenticate as the run-as user. (#6075, #6079)
- A resumed `loop_group` continues in the round it stopped in, a resumed run keeps an input that resolved to null, and a resumed run keeps its creation time; runs gain a nullable `active_phase_started_at` column for the current phase. (#5603, #5758, #5948, #5972)
- On PostgreSQL, an answered wait is no longer discarded when a resumed `always_run` dependency returns the same structured value with its keys in another order. (#5489)
- `archon workflow answer` no longer reports a failed resume when another host already continued the run to completion. (#5542)
- A trigger run whose launch preparation fails ends as failed with its diagnostics instead of staying pending, and a dropped or skipped hand-off is reported to the source run. (#5563, #5580, #5613)
- An include gated on one of the block's inputs no longer skips its `loop_group` body on the first iteration. (#5442)
- A child workflow whose result is JSON `null` reaches its parent as `null`, not as the text `"null"`. (#6254)
- `--workflow-source` runs: a dry run finds the pack's command files and scripts as a real run does, a run is refused when the named workflow is not in that source, and a trigger binding with a workflow source starts from there or is refused. (#5774, #5854, #5950)
- A block included from its own pack reads that pack's settings. (#5962)
- A pack named `defaults` or `fixtures` loads from its own folder beside project data of the same name, and a malformed root `archon-plugin.json` no longer makes the console answer 500 for the project's other workflows. (#6054)
- `archon validate workflows` reports an AI node whose provider cannot resolve, naming the node and suggesting a default provider or an explicit one. Such a workflow used to pass validation and fail at start. (#5617)
- A run's workflow-source capture never copies a `.env` or `.env.*` file, from any scope. Captures made before this release are not scrubbed. (#6065)
- `archon workflow test` reports no longer include the rejected JSON text or object keys of an authored stub that fails to parse or fails its schema. (#5551)
- Cleanup keeps a worktree a waiting start has been handed, reclaims a merged worktree whose pull request was published under another branch name, and reports a project whose checkout is gone, or a commit no pull request covers, instead of failing. (#5381, #5482, #5864, #5913)
- `archon isolation cleanup --merged` and the scheduled cleanup keep the worktrees of a repository with no `origin` remote and no `worktree.remote`, and report each as skipped with that reason, instead of failing a merge check for each. (#6024)
- Chat `/worktree cleanup merged` on a project whose checkout is gone answers once with the gone checkout and its environments, as the CLI does, instead of a failed merge check per environment. (#5918)
- An item read and the attention watch no longer report asks as settled or resolved when a row could not be read, overlapping completions of one workflow on one item leave one open set of asks, and the watch reports an owner killed before its run's first event. (#5847, #5852, #5888)
- Item reads find start requests through an index instead of a table scan, on SQLite and PostgreSQL. (#5990)
- On the file store, a top-level `null` in a run-metadata patch removes the key, as on SQLite and PostgreSQL. (#5953)
- A settings write refuses a zero, negative, fractional or unknown-provider concurrency cap with an error naming the key and leaves the file untouched. It used to save a cap that then refused every provider attempt.
- On a fresh `ARCHON_HOME`, `archon trigger check`, `tracker sync`, `tracker release` and `workflow types --check` no longer create a `config.yaml`.
- Codex nodes no longer fail when the app server omits nullable MCP status fields, start their threads at the node's resolved effort, and count subagent usage from both spawn tools once. (#5434, #5483, #5873)
- A Claude plugin listing that is killed or times out fails as transient, so the retry policy applies. (#5945)
- `checks.state` counts only the newest run of each check, so a cancelled older run no longer turns a commit red. `checks.rerun` reports a rerun GitHub accepted as applied instead of failing its read-back. `pr.threads` gives organization and mannequin authors the numeric id REST and webhooks give. (#5622, #5644, #5932)
- The GitHub forge plugin delivers large responses whole, and `workitem.create` no longer lists every issue of the repository. Plugin discovery skips a `PATH` entry that is not a directory instead of failing. (#5450, #6066)
- When a plugin lacks an operation and states no remedy, the message names what runs it (its file path, its config entry or this source checkout) and a step that works, instead of a bare `archon plugin update`. `archon plugin list` prints `executable archon-forge-<name>` on forge receipt rows. (#6207)
- A schedule installed with `archon trigger schedule install` on macOS records the installing shell's `PATH`, so scheduled runs find `bun`, `gh` and provider CLIs. Reinstalling the same binding from a shell with a different `PATH` refuses; remove it, then install. (#5412)
- On Windows, a detached run's leftover processes end when its owner exits, and a review's app cleanup no longer ends every Archon run on the machine. (#5585, #5994)
- `archon version` shows the commit Archon was built or started from, not the current directory's. (#5695)
- The workflow examples in `archon --help` name workflows that ship. (#6291)
- The Docker image ships the `archon-cli` skill, so `archon doctor` and `archon skill add` work in it. (#5723)
- `archon workflow test` skips bundled fixtures when bundled workflows are off, and opening a malformed packaged workflow by name reports its load error. (#5406, #5725)
- The first run in an unregistered checkout no longer hangs on an install with many projects, and a source checkout no longer prints a warning per installed provider on every command. (#5491, #5495)
- SDLC pack: a pick reads each item again before it fires its build, an intake run triages the issue its own event names, a choice that waits on something from outside parks the item instead of asking again, a blocked item is re-triaged only when something it waits on changed, and the split comment no longer shows `undefined`, a duplicate or a filing that did not happen. (#5396, #5506, #5538, #5539, #5976)
- The SDLC pack pushes a round's commits and opens or continues its pull request before it checks the prepared description, so a defect in that text can no longer leave the commits unpushed.
- A standalone `archon-review` of a pull request URL from a checkout not at that pull request's head refuses at its first node, before any agent runs. (#5494)
- A PR metrics forge failure names the pull request it was reading. (#5579)
- In the console, a saved chat reply appears when the conversation unlocks, SQLite chat messages written in the same second keep their order, failed runs say why and paused runs are answered on their own page, and the provider model editor has full width on phones. (#5490, #5519, #5549, #5639)
- The console's workflow builder parses previous-loop output references in `when:` as the engine does. (#5437)
- Re-running a run from the Web UI fills in the inputs it was started with. Runs started before this release restore no inputs. (#5624)
- A run start the console refuses no longer leaves an empty conversation behind. (#5641)
- Saving a setting to `~/.archon/config.yaml` (`archon ai default --scope install`, `archon ai tier`, `archon ai alias`, `archon setup` and the Web UI settings) changes only the saved keys and keeps the file's comments, key order, layout and line endings. It used to rewrite the whole file as one flow-style line. A save that the file's YAML cannot take in place without changing another setting, such as unsetting a key that comes through a `<<` merge key, is refused with a message naming the file, and nothing is written; the Web UI shows it as a 400. (#5438)

## [0.14.0] - 2026-11-07

The SDLC pack reaches GitHub only through the forge plugin, packs can declare settings, and `archon metrics` measures the factory.

### Breaking

- The bundled SDLC pack reaches the forge only through `archon forge` and an installed forge plugin; the pack's `gh` path is gone and nothing falls back to `gh`. Install the plugin with `archon plugin add coleam00/Archon/plugins/forge-github`. Delivery and the merge queue need plugin v0.13.0 or later, and their forge checks refuse a plugin missing an operation they need; the metrics workflows and the build queue's lookup of a dead round's pull request need this release's plugin, for `pr.view` timestamps, `pr.view` of a head in any state, `pr.files` and `repo.file`. Your existing `gh auth login`, `GH_TOKEN` or `GITHUB_TOKEN` is still the credential, and a leftover `ARCHON_SDLC_FORGE` is ignored. A pack run in a container refuses at its forge check, since a container has no host command. The merge queue's own-PR enrollment notes that the forge cannot list a maintainer's pull requests and continues with the queue's other work. A red default branch is now always raised to a maintainer instead of rerun, because the forge reruns checks only on a pull request. (#5222, #5365)

### Added

- A pack can declare settings once in `<pack>/.pack/pack.yaml`, and a project sets them in `.archon/packs/<pack>.yaml`. Every workflow of the pack reads them as inputs; an unknown key or a wrong-typed value refuses the run, naming the file and the key. (#5342)
- `archon project config <id|name>` and `GET /api/codebases/{id}/config` show a project's merged config with secrets and env values removed. (#5334)
- `archon metrics` and `/api/metrics` aggregate metrics that nodes return across runs, compare runs before and after a change with intervals and cost, compare the models that ran one step, report factory PR counts and merge rate attributed to the runs that built each PR, and count factory tests that protect no behavior, with the judge's agreement against hand labels. The test-value judge judges each test on its own merits and also reads tests defined outside test files. (#5314, #5319, #5323, #5324, #5329, #5346)
- The console metrics page shows trends, judge calibration, and the overview cards a pack declares, with a Details screen. (#5339, #5354)
- A run can hold a lease on a state document (`archon state put|patch --lease`, `--release-lease`). Reads report whether the lease is live from the holder run's status, and the engine never ends a lease on age. The SDLC pack's claims use it. (#5366)
- Attention waits carry a recommendation, what each option does, and a value returned with the answer. (#5367)
- The attention queue streams over SSE for HTTP clients. (#5387)
- A run started by a trigger binding is recorded as the start's requester. (#5368)
- A node can read which nodes in its run failed, were skipped or completed. (#5361)
- A node can read its own pack's directory as `$PACK_DIR`. (#5363)
- A loop that runs out of iterations can complete with its last output instead of failing the run. (#5362)
- The forge contract can read pull request timestamps, a pull request's files, and a file at a commit. (#5379)
- SDLC pack: the build queue can build only the work items an operator put in a work order (`orders_only`). (#5390)
- SDLC pack: a large item is split into issues only when it can't be built as one; a PRD splits into phases that each prove an outcome. (#5322)
- SDLC pack: review's code lens uses a user-facing change in a browser, and a new ux lens judges a UI change as its operator would. (#5389, #5392)

### Changed

- Built-in Codex defaults use the GPT-6.1 models. (#5378)
- SDLC pack: queue follow-up runs start through the operator's trigger bindings, so binding capacity and deduplication apply to them. (#5369)
- SDLC pack: the build queue stops relaunching a pull request that changed nothing since its last review. (#5303)
- SDLC pack: transient GitHub read failures are retried, a dated scope ruling can settle a review thread, and the merge sweep decides a pull request with no Ready verdict at its head before reading any diff. (#5393)
- SDLC pack: prompts point at the policy documents instead of restating them, and the pack keeps only the tests that guard a write or a gate. (#5364, #5382, #5385)
- Metrics reports return in seconds and no longer block the server. (#5384)
- Container image cleanup goes through the selected isolation backend, and Docker verification images are removed when runs finish. (#5311, #5338)
- Worktree reuse on the wrong branch is refused. (#5292)
- A Codex output schema that Codex cannot honor is refused before the agent runs. (#5291)
- Partial workflow run reads reject unsupported statuses. (#5294)
- Windows taskkill failures and Codex shutdown phases report diagnostics. (#5288, #5302)

### Fixed

- HTTP workflow launches resolve continuation targets the same way the CLI does, and reject unknown, ambiguous or still-running targets with a 400 before any work starts. (#5305)
- Fan-out results are consistent across workflow types. (#5386)
- Host workflow results survive a Docker image inventory failure. (#5333)
- Multiline inline Bun scripts survive a Windows cmd shim. (#5308)
- Plain loops survive an unreadable parent status. (#5284)
- SSE heartbeat loops end after the client disconnects. (#5295)
- Reconnects survive an OAuth refresh. (#5297)
- The attention queue reports paused runs it cannot read, `/status` says when it cannot read the worktree inventory, and draft run launch refusals are shown in full. (#5280, #5296, #5298)
- macOS cleans up exited plugin process groups. (#5310)
- OpenCode retries server startup only on a structured port conflict. (#5304)
- SDLC pack: a cancelled build round's pull request is recorded when its claim is released, and the build queue's answer no longer stalls on Codex when it has no ask class to declare. (#5313, #5326)

## [0.13.2] - 2026-10-29

Upgrading from 0.13.0 with providers installed works in one command again.

### Fixed

- `archon provider add` and `archon plugin update` now replace a maintained provider installed by 0.13.0, whose receipt declares the older plugin protocol, including several providers in one command. On 0.13.1 they refused, saying the executable "may belong to a plugin whose receipt cannot be read", so the documented upgrade step failed and workflows that used that provider stopped loading. A file with an unreadable receipt or a different plugin ID is still refused, and the existing repair for a provider's own malformed receipt is unchanged. (#5287)
- `archon isolation cleanup` help and the CLI reference describe the container threshold as age since the environment was created, which is what cleanup uses. (#5283)
- The source-install guide points to the Bun version the repository pins instead of `>= 1.0.0`. (#5275)

## [0.13.1] - 2026-10-29

Workflow names must match exactly, provider plugins move to protocol 3, and a batch of fixes for Postgres boots, Codex runs, cleanup and cost accounting.

### Breaking

- The provider plugin protocol is now 3. After upgrading, run `archon provider add` again for each provider you use. Third-party provider plugins must rebuild against protocol 3. A provider installed by 0.13.0 is reported as unavailable, naming its protocol, this Archon's protocol and the command that fixes it, instead of failing workflow discovery with `Invalid input`. (#5252, #5270)
- Workflow names resolve by exact name everywhere: `archon workflow run`, the chat `/workflow` command, the run API, `workflow:` children, `include:`, composed fan-outs and resume. `archon workflow run review` no longer selects `archon-review`; the error suggests the closest names instead. A `workflow:` or `include:` target that is not an exact name fails to load, so adding a workflow can no longer change which child runs. Project-name matching is unchanged. (#5259)
- Output field references accept properties declared through `allOf`, `anyOf` and `oneOf`, including nested compositions and schemas without root properties. A reference to a field that a composition-only schema declares nowhere now fails at load instead of being read schemaless. (#5255)

### Changed

- SDLC build queue: before it continues an item, the answer checks the whole change against the issue's contract and asks when a correction would add machinery the contract does not name, naming the subtractive option. Review proposes removing machinery a change added before extending it. A Ready, green pull request whose only remaining check no round can run is asked about once instead of relaunched. The answer declares its question's class (`stop` or `scope`), and the queue records that class instead of deriving it from the round count. (#5266)

### Fixed

- PostgreSQL: a boot that finds the schema current skips convergence, and so takes no lock and runs no DDL. Deadlock and serialization victims (40P01, 40001) retry, and concurrent boots on a fresh database recover from schema deadlocks, so a status query or timer tick no longer kills a live run with "deadlock detected". (#4543, #5249)
- A provider turn that stays silent after its result now fails at the node's `idle_timeout` instead of hanging the run indefinitely. (#5252)
- A usage-limit wait across a fan-out or loop group no longer resumes before the reset a provider reported. (#5250)
- Codex: a "no usable login" credential check is rechecked once in a fresh process, so concurrent runs sharing one refreshing login are not refused. Schema conversion keeps conditional `oneOf`/`anyOf`/`allOf` output schemas satisfiable, and a shape it cannot express is refused before the run with the keyword and path. (#5245, #5253)
- Abandoning a run keeps the checkout of a sub-run whose owner may still be live instead of deleting it. A crash before a container write-back apply no longer resumes as applied and discards the overlay. (#5251, #5243)
- Cleanup of an unregistered checkout, and terminal writes in the file store, no longer hold a lock while they delete files or walk artifacts. (#5238, #5242)
- A refreshed OAuth credential keeps its label, and a lost token rotation is reported as needing a reconnect instead of healthy. (#5240)
- When the newest of several servers on one Archon home stops, `server.json` is handed to a server still listening instead of being removed. (#5237)
- On Windows, a registered repository is no longer refused as "a different clone" when its path differs only in slash direction or drive-letter case. (#5244)
- A run blocked because another worktree holds its branch names that worktree. (#5258)
- Resume keeps the setup error when the run cannot be marked failed. Workflow run reads reject an unsupported stored status instead of acting on it. (#5241, #5265)
- A dropped SSE reconnect during replay keeps its buffered events. (#5239)
- Loop and fan-out cost totals keep a partial cost marked partial across iterations, resume and retries. (#5262)
- `/status` keeps its worktree totals when the base branch cannot be resolved. (#5263)
- A forge plugin file that cannot be inspected is reported instead of aborting discovery or silently disappearing. (#5264)
- Dry runs keep an explicit `null` stub, and `workflow run --resume` help says it also selects stale running runs. (#5261, #5260)

## [0.13.0] - 2026-10-28

Slack runs only as a plugin. Declared MCP servers and misplaced node keys fail before any tokens are spent. Completed runs clean up their own worktrees and scratch space. The SDLC merge queue merges clean PRs at once, and queue answers continue without waiting for the next pass.

### Breaking

- The server no longer contains a Slack adapter; Slack runs only as the `chat-slack` plugin. Docker images ship a verified release and install it offline on startup when `SLACK_BOT_TOKEN` is set, including on existing volumes, and boot logs explain what was installed; valid installed versions are kept. Removing the plugin while tokens are still set reinstalls it on restart, so remove the tokens from every env source too to keep Slack off. Outside Docker, run `archon plugin add coleam00/Archon/plugins/chat-slack` and restart. A token without an installed plugin logs `chat.bundled_adapter_retired` with the Docker guidance and the manual command. The Slack app, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_ALLOWED_USER_IDS`, `SLACK_STREAMING_MODE`, and existing Slack conversations, linked identities and workspaces are unchanged. In Slack, `/archon connect github` now points to the Web UI or `archon auth github` instead of running the device flow. Remove the plugin before downgrading to a release without chat plugin support, which rejects its receipt. (#4659, #4792)
- Public `GET /api/health` no longer lists conversation IDs: `concurrency.activeConversationIds` and `queuedByConversation` are gone, replaced by `oldestActiveAgeMs` and `oldestQueuedAgeMs`. A monitor that read the removed fields should use the new authenticated `GET /api/dashboard/conversations`, which shows when each conversation took its slot and how long its messages have waited. (#4654)
- SDLC pack inputs are removed: `order` from `archon-intake`, `archon-build-queue` and `archon-merge-queue` (queues always claim in the old default order), `trust` from `archon-intake` (trust comes only from `maintainers.json`), and the eval/replay `mode` input from every queue and `archon-discoveries`. A launch, trigger binding or timer that still passes one of them fails to start because the workflow no longer declares it; drop the input. (#4574, #5015, #5018)
- SDLC policy files in `.archon/sdlc/policy/` now add to the pack default and win where the two conflict, instead of replacing the default whole. A project file that copied the whole default still works; a file that left default rules out to disable them now gets those rules back, so state the override explicitly. (#4794)
- The SDLC pack calls a stop that needs a decision `ask` instead of `needs_human`: the review action, the delivery round ending, the settle-threads output (`settle_ask`, `INPUTS_SETTLE_ASK`) and the `archon-ship` stop reason. A custom workflow or script that matched `needs_human` or bound the old settle-threads output must use the new names. (#4621)
- A Claude or Codex node now fails as `misconfigured` before its first model turn when a declared `mcp:` server fails to connect, needs auth, is disabled or is missing, instead of warning and running without its tools. `optional: true` still covers a missing file or a provider without MCP support, but not a loaded server that fails. Copilot is unchanged. (#4782)

### Security

- Logs no longer record text that could come from users or models: Codex's unparseable app-server lines log only their byte length, workflow YAML parse failures log no source excerpt or parser message (authors still see the full error), and title generation logs only the conversation ID and event. (#4506, #4926, #4946)
- Container runs can no longer redirect host writes. Engine writes under `$ARTIFACTS_DIR` refuse a symlinked parent directory and replace a symlinked file, and the artifact collision check no longer follows a symlink or blocks on a FIFO the container placed at an artifact's metadata path. (#4731, #4824)

### Added

- `archon workflow artifacts <run-id> [path]` lists a run's artifact files or prints one, and `archon project list` lists registered projects with the key `--project` accepts. Both take `--json` and need no running server. (#4653)
- `archon workflow end-turn <run-id>` ends a stalled tool call or background-work turn without cancelling the run. The turn fails as `timeout` and the node's retry policy applies. (#4620)
- `archon workflow run --project owner/repo --cwd <other clone>` runs a workflow from another clone under a registered project without registering the clone, and `--config-from-run <run-id>` starts a fresh run with the `--config` layer another run started with. (#4652, #4843)
- Foreground run completion and `archon workflow get` show the run's recorded cost and input and output tokens, or `unknown`. (#4854)
- Each run gets a scratch directory, `$ARTIFACTS_DIR/.archon/scratch/`, deleted once the run is completed, failed or cancelled and its owner process is gone. The SDLC pack puts throwaway checkouts and `node_modules` there. (#4888)
- A `workflow:` fan-out records each child's outcome (completed, failed, not started, or cancelled with its cause) and a tally as `fan_out_outcome`, shown by `archon workflow get`, the run API and the console. `max_parallel: all` starts every child at once, so each can raise its attention item in one pass and be answered on its own. (#4791, #4962)
- A command or prompt node in a `loop_group` body can fork the session of an earlier node in the same iteration with `context: { resume: <node> }`. (#4738)
- `model:` accepts a preference list of `@aliases` ending in a tier or model id, such as `['@review-seams', '@reviewer', medium]`. The first alias the run's config defines wins, otherwise the last entry; `--model @alias=<model>` can bind an alias no config defines. (#4624)
- `assistants.codex.toolFreeStructuredOutputModels` lists Codex models whose route rejects tools together with a strict schema. Those models run their tool turns without the schema and then one tool-free final turn with `output_format`. (#4657, #4906)
- Chat assistants with native tools can start workflows that declare required inputs: `invoke_workflow` takes `inputs`, and a missing input goes back to the assistant so it can ask. (#4651)
- GitHub Enterprise Server works through `GITHUB_URL`: the GitHub adapter's PAT, App and per-user clients call `<GITHUB_URL>/api/v3`, HTTPS clones on that host get the token, and forge calls keep a configured HTTP scheme and port. App-mode git operations after the first clone and `*.ghe.com` are not covered yet. (#4658, #4873, #4958)
- Local clients can find a running server in `$ARCHON_HOME/server.json` and confirm it serves that home by comparing `storeId` from `GET /api/health` with the home's `store-id` file. (#5068)
- `archon workflow attention --watch` lines carry each run's `workflow` and `parentRunId`, and a failed run's `terminal` line carries `cause: { node, errorClass }`. (#5065)
- Workflow fixtures can assert an authored verdict with `fixture.authored: succeeded|failed`, and dry runs report the verdict a return node produced. (#5062)
- The forge contract gains `pr.threads`, `pr.thread.reply`, `pr.thread.resolve`, `workitem.edit-body`, and reads for comments with authors, checks at a revision or on the default branch, and a pull request's behind count and mergeability. The GitHub forge plugin implements them. (#4585, #5016)
- SDLC pack additions:
  - `archon-build-queue --input number=<issue>` claims and builds that issue, and each pack stage names a model alias (`@triage`, `@planner`, `@investigator`, `@implementer`, `@reviewer`, `@review-<lens>`) that falls back to its old tier, so one stage can move to another model. (#4611, #4627)
  - A maintainer who opts in through `maintainers.json` gets their own open PRs merged through the merge queue, and an answer that continues an item launches the follow-up run at once on the answered run's config. (#4663, #4728)
  - Every build and merge queue question offers `other`; its text is written into the issue body as a dated ruling and the item continues from it. A maintainer can also hand a build item's PR to the merge queue with a `ready` answer. (#4561, #5178)
  - With `retriage_as` set, the build queue revisits blocked items and the merge queue re-triages an issue still open after its PR merged. (#4618, #4991)
  - On the `forge` source, delivery answers and resolves review threads, rulings reach the issue body, labels change one at a time, and the merge queue runs. The preflight now requires these operations: update the GitHub forge plugin to v0.13.0 with `archon plugin update coleam00/Archon/plugins/forge-github`, since v0.12.1 is refused. (#4625, #5016, #5232)
  - Triage reports related items from every comment, and plan reads them as a new `related` input. `archon-pr` takes a `publish_description` input that delivery uses to publish the PR description before review reads it. (#4673, #4879)

### Changed

- A workflow node that carries a key belonging to another node type, or a loop setting outside `loop:` or `loop_group:`, now fails the workflow load instead of being ignored or only warned about. For example, `runtime: bun` on a `prompt:` node or a top-level `interactive: true` on a `command:` node is a load error naming the node, the key and the node types that support it. Move the key to a node that honours it, or delete it. Wrong-key and legacy `steps:` errors are shorter and point to the authoring guide. (#4655, #4840)
- A completed run removes the worktree it created on its own run-named branch when the checkout is clean and every commit is on a remote, published or not. Branches are kept, `--branch` worktrees are never removed, and a kept worktree prints a warning naming its path. The read-only SDLC workflows (intake, triage, discoveries, merge queue) no longer create a worktree. (#4915)
- A credential preflight refuses a run only for a definite bad credential (`unusable`, `not_connected`). An inconclusive check starts the run and records a `credential_check_inconclusive` event; the probe now has 60 s instead of 20 s, and a timeout says so. (#4963, #5189)
- Runs in an unregistered working directory store their output under `@cwd/<basename>-<digest>`, where the digest comes from the directory's full path, so two directories with the same folder name no longer share `$STATE_DIR`. Moving a directory gives it a new root. Existing `_cwd/<basename>` trees are left in place and no longer read; when one exists, a run logs its location and the new root so you can move state that belongs to that directory. Resumed runs keep their recorded root. (#4637)
- Chat no longer treats `/invoke-workflow` or `/register-project` lines in an assistant reply as commands. OpenCode and Copilot launch through the detached CLI after project selection, and registering a project on them needs an explicit user `/register-project`. (#4849)
- Answering a wait no longer re-runs nodes that failed before the pause; their failures are replayed and their dependents keep cached results. `archon workflow resume` of a failed run still retries them. An answered attention wait whose question changed on resume, including inside a loop group, discards the old answer and asks again, recording `reaskedFrom`. (#4677, #4682, #4903)
- GitHub webhooks for an existing registration no longer sync (`git reset --hard`) the checkout, matching GitLab and Gitea, and a project registered at a subdirectory of a checkout uses its saved path instead of trying to clone. (#4507)
- Pi nodes with `output_format` answer through a terminating `structured_output` tool call validated in the session, instead of having the transcript scraped, so thinking-only models such as Bedrock GLM work. (#4899)
- A provider plugin protocol failure names what was wrong (malformed JSON, or the schema path and issue code), the message name when the host handles it, the line length and the plugin version, in both the node error and the `provider.plugin.protocol_failed` log, without recording any text from the message. Codex shutdown events reach the host log as `provider.plugin.log`. (#4930, #4943)
- `archon doctor` no longer checks SDLC forge access, and its exit code no longer depends on it. Run `archon workflow run archon-forge-check` from a checkout instead: the new bundled workflow runs the same check the pack's delivery workflows run first and names the credential source it used or why it refused. (#4441)
- Server telemetry reports how many chat plugins it hosts (`chat_plugins`), and `adapter_slack` now means the Slack plugin is installed rather than that Slack tokens are set. Plugin IDs are not sent. Telemetry `schema_version` is 11. (#4659)
- The console no longer shows a run as live when its owner process is gone: it reads "owner not answering" or "owner unknown", stops the live animations and offers Abandon. The run detail API gains the owner observation. (#4660)
- `archon workflow get` shows engine artifact files as a count and at most 20 other artifact paths; `--json` stays complete. (#5040)
- The chat router no longer names bundled SDLC workflows in its examples, shows a deprecated workflow's message, and does not recommend a deprecated workflow when a current one fits. (#4527)
- A loop added in the console builder starts with a shell completion check instead of the deprecated `until: COMPLETE`. (#5069)
- The bundled `archon-cli` skill teaches launching the SDLC queues with inputs, watching every run on one `workflow attention --watch` stream, `workflow end-turn`, `--project` launches, and authoring through validate, dry run and fixtures. (#4626, #4832, #4858)
- SDLC merge queue: it merges a Ready, CI-green PR that the forge reports as cleanly mergeable in the same sweep, without syncing, pushing, re-reviewing or waiting for CI; conflicts go back to the build queue. It refuses a Ready verdict given at another commit and a red default branch. Unresolved review threads hold a merge only when one raises a defect in what the PR changes. Changes under `.archon/` always ask, and a dated Current scope ruling that authorizes merge counts as approval. (#4500, #4551, #4642, #4686, #4785, #4908, #5091)
- SDLC review and delivery: review blocks on a test gap only when the behavior matters and the test is worth keeping, sends scope questions to an `ask` instead of `replan`, and asks for a `correct` round when it raises the same finding twice. Plan maps every acceptance item, invariant and constraint to steps. The CI node no longer suggests a polling loop and tells the agent not to wait with a bare `sleep`. Discoveries files small findings in one area together as one `Cleanup: <area>` issue. (#4517, #4612, #4649, #5029, #5172, #5184)
- SDLC queue mechanics: a continued build round starts from the PR's head, and route can mark an already finished PR `ready` without a paid round. Queue pickup reads all work items in one `archon state` call, and an idle pass names stored items it could not act on. Build and merge queue follow-up runs keep the launching run's inputs. The PR-body and merge steps follow the issue's ruling on whether a PR closes its issue. (#4573, #4646, #4647, #4721, #4878, #5173)

### Deprecated

- The Copilot and OpenCode providers and the Telegram adapter are deprecated: no Archon maintainer owns them. They stay bundled and keep working, with no removal scheduled. Each warns once per command or process and points to the plugin guide; Telegram logs `telegram.deprecated`. (#4650, #5232)

### Removed

- The one-time warnings for repo-local `.archon/state/`, `.archon/artifacts/`, `.archon/logs/` and the old home workflow directory are gone. These locations are neither read nor migrated automatically. To move old state, set `STATE_DIR` in your shell to the destination your workflow uses, then run `mkdir -p "$STATE_DIR"` and `mv .archon/state/* "$STATE_DIR"/` from the repository, and update workflows to use `$STATE_DIR`. The glob moves non-hidden entries; check hidden entries and destination conflicts before moving them. For home workflows, with `ARCHON_HOME` set to your Archon home (default `~/.archon`), run `mv "$ARCHON_HOME/.archon/workflows" "$ARCHON_HOME/workflows"` if the destination does not exist; otherwise merge the files by hand. Old artifacts and logs stay where they were; inspect them by hand, since run-scoped destinations make a bulk move unsafe. The separate notice for legacy `_cwd/<basename>` storage remains. (#4877)
- The `script:` node no longer warns when a body still uses a literal `$ARGUMENTS`, `$USER_MESSAGE` or `$CONTEXT`; the one-release migration warning is gone. These variables are not substituted in a `script:` body, so the literal text stays in the source. Read them from the environment instead: `process.env.ARGUMENTS` (bun) or `os.environ['ARGUMENTS']` (uv/python). (#4793)
- The SDLC pack drops the `assert-changed` guard after each implement turn, which only produced false failures, the unused `comparison` path of `archon-validate` (with its `interaction` cause and `evidence` pointer), and the intake backlog bench. (#4532, #4537, #4574)

### Fixed

- A Codex node no longer fails with `Provider plugin codex protocol failed ... (invalid_message): provider stream ended before settled` after its turn finished. With many Codex nodes ending together, Codex often took more than three seconds to exit after stdin closed, and the SIGTERM Archon then sent made it wait about 40 seconds and exit 1. After a turn, Archon now waits for Codex to exit without sending SIGTERM, logging `codex.app_server_still_exiting` every 30 seconds while it waits. Cancelling the run still interrupts Codex and sends SIGTERM if it does not exit. A non-object JSON line from Codex is ignored and logged instead of crashing the reader. (#4936, #4944, #4949, #4994)
- Claude subscription logins pass credential preflight again, and CLI runs under `store: files` with a user identity use the provider's own login. A Claude resume rejected because the transcript is gone retries once on a fresh session when no output was produced yet. (#4631, #4734, #4967)
- A run stopped by a provider usage limit with a known reset now pauses and resumes at the reset even when a downstream `all_done` node also failed, at top level, in loop groups and in composed fan-outs. (#4954)
- Loops and loop groups behave as an uninterrupted run would: `until_bash` sees the current iteration's typed artifacts and, after a resume, both the current and previous outputs; large `$work.output` and `$LOOP_PREV` values no longer overwrite each other; a failed loop group body fails the run instead of leaving it paused; an `include:` gated on `$LOOP_PREV` runs or skips as one block; a nested terminal wait resumes in the outer iteration that paused; and dry runs of a body ending in a gate take the work node's output. (#4614, #4636, #4709, #4749, #4762, #4920, #5089)
- Resume restores the oversized `bash:`/`script:` output that belongs to the resumed event, and a paused run's wait stays answerable when a newer Archon added a field to it. (#4781, #4821)
- Bash nodes, loop completion checks and dry runs pass the resolved script on stdin, so several large inline references no longer hit the OS argument-length limit. (#4716)
- Run cost and token totals are complete: a loop that throws after a paid iteration keeps its spend, an approval `on_reject` rework turn counts, OpenCode counts every assistant message and every sub-agent's cost, a failed direct-chat turn reports what it spent, malformed counters make a total unknown instead of partial, resumed runs leave an unreported cost absent instead of `$0`, and the console shows a reported `$0.0000`. (#4615, #4630, #4635, #4662, #4718, #4950, #4951, #4976, #5067)
- Runs no longer stay `running` with no owner after a store failure during source setup, a refused adoption, or a detached launch whose workflow source disappeared; they end `failed` or `launch_failed`. (#4613, #4845, #4911)
- SQLite holds its write lock for less time: startup on a current database takes no writer lock and a needed upgrade waits for a busy writer instead of failing, finishing a run walks its artifacts outside the transaction with a bounded manifest, and removing a worktree runs outside the transaction. (#5190, #5191, #5192)
- Worktree safety: `archon complete` and other cleanup refuse to remove a worktree whose registration was replaced after it was selected, a repository cloned under a git `insteadOf` rewrite can be reused, a repository owned by another user (such as a root-owned Docker bind mount) registers instead of returning HTTP 500, a managed checkout saved with a trailing slash or dot segment is re-verified or recloned instead of refused, and `/status` shows a failed merge inspection separately. (#4633, #4661, #4712, #4822, #5088)
- Container runs stop their container before an approval or write-back pause becomes resumable, restart it on resume only after the store admits the resume, stop it while waiting to retry an unreadable source, and report a failed container cleanup after a gate rejection. (#4844, #4934, #4941, #5053)
- An isolated `workflow:` child's `$BASE_BRANCH` names the branch its worktree was cut from, and a composed fan-out that cannot read its parent's status stops with an interruption instead of a false node failure. (#4643, #4932)
- `mutates_checkout: false` catches writes to an already-dirty file or new files in an untracked directory. (#4616)
- Process control: a timed-out `bash:`/`script:` node in a detached POSIX run confirms its process group is gone before reporting the timeout, cancelling a run warns that background jobs from completed nodes may still run, and on Windows `workflow cancel` and `abandon` stop every process in the run owner's job without targeting an exited root whose PID could be reused. (#4656, #4848, #4939, #5064)
- `workflow abandon` on a parent with more than 500 leaf children no longer reports false cancellation failures. (#4638)
- Attention: a project-bound chat sees only its own project's paused gates, `--watch` reports an owner loss once per claim and fails at startup when the listener rejects the first delivery, a lost label race always reports `StaleGateAnswerError`, and the stream skips a run it cannot read with a `degraded` line instead of stalling. (#4511, #4634, #4711, #4901, #4955)
- Triggers: a guarded start whose checkout is held by another run queues and names the blocker instead of being cancelled, a damaged start receipt no longer blocks other queued starts, and an unsupported stored run status is reported instead of treated as missing. (#4846, #4931, #4975)
- Stored workflow statuses Archon does not know raise `WorkflowStatusReadError` naming the run and value, in the store, isolation cleanup and the container list. (#4853, #4927)
- A chat dispatch that names a run to supersede is refused when it would continue an existing run, and a batch-mode turn made only of tool indicators replies with its messages instead of `---`. (#4542, #4710)
- HTTP API: the workflow launch and conversation-message routes publish their request bodies in OpenAPI and the generated types, a multipart `files` part that is not a file returns 400 instead of being dropped, and a launch body that is not a JSON object returns 400 instead of 500. (#4894, #5050, #5051, #5052)
- `GET /api/codebases` lists a repository once across trailing-slash, `.git`, SSH/HTTPS and case variants, renaming a project to a name another one uses in any case is refused, and one legacy relative-path registration no longer breaks commands in a healthy project. (#4508, #4789, #4827)
- CLI: `--config` and `--config-from-run` are refused before `forge`, `workflow wake` and `workflow signal` start instead of being ignored, and a rejected `--config` emits the JSON envelope under `--json`. Help shows `setup --scope`, `workflow reset-sessions`, `workflow event emit` and `workflow attention label`'s own flags. (#4869, #4905, #4960, #5055)
- `archon setup` writes the docs path into the project the skill went to and into a freshly bootstrapped config, and `--spawn` works in macOS Terminal, the xterm fallback and `x-terminal-emulator`, falling back to the next terminal or manual steps when one is missing. (#4632, #4714, #4829, #4923, #5054)
- `archon serve` extracts the web UI in-process instead of spawning `tar`, which stalled on Windows. (#5086)
- File store: Windows renames retry busy handles for up to 2 s, and locking removes empty or torn scratch files once their owner is gone. (#4513, #4952)
- `workflow wake --watch` reports a resumed run's outcome before scratch cleanup, concurrent starts print the legacy cwd storage notice once per directory, and failed `bash:`/`script:` nodes in dry runs and fixture reports show bounded, redacted output tails. (#4925, #4995, #5049)
- Two run-state store failures that used to vanish now log a warning with the run, the operation and a recovery step. (#4771)
- SDLC pack fixes: the merge queue records what the forge reports, survives a locked tracking ref, a dev CI it could not check, an unreadable default branch and a failed `gh pr list`, parks a PR after two failed reads, takes answers on own PRs, rejoins a parked own PR after a push, no longer enrolls build-queue PRs as own PRs, refuses an ask that offers `return` where it cannot, and keeps `Refs` on a refused merge. The build queue starts a fresh round when a ruling supersedes the open PR, re-drafts a PR that changed while being marked ready, and implements on its own earlier PR and on a queue branch matching the PR head. Delivered PRs close their issues, review creates `review/` before it runs, review no longer blocks on a stale PR description, the CI node waits in the foreground, a transient forge error on a comment write is retried, and a build-owned PR without a brief pauses for an answer. (#4488, #4518, #4526, #4531, #4644, #4690, #4691, #4715, #4725, #4733, #4823, #4825, #4826, #4841, #4874, #4916, #4918, #4921, #4945, #4964, #5017, #5177)

## [0.12.1] - 2026-10-17

Release binaries no longer hand a target repository's `.env` to providers.

### Security

- Release binaries, including the Claude, Codex and Pi provider plugins and the forge-github and chat-slack plugins, no longer load `.env` or `bunfig.toml` from their working directory. In v0.12.0 a provider started in a target repository loaded that repository's `.env` and undid Archon's strip of it, so a project's `ANTHROPIC_API_KEY` could reach Claude and override your subscription. Source installs were not affected. If you ran v0.12.0 in a repository whose `.env` holds provider keys, upgrade, then run `archon provider add` again for each provider you use. (#4426, #4427)

## [0.12.0] - 2026-10-17

Providers become separate installs for release binaries. The SDLC pack gains intake, build and merge queues, a discoveries drain and attention pauses. Runs wait out usage and rate limits. Workflows can run without a database, keep durable state, and answer through one attention queue.

**Upgrading a release binary (quick installer, Homebrew, GitHub asset): add your providers.** Release binaries no longer include Claude, Codex or Pi. After upgrading, run:

```bash
archon provider add claude codex pi   # only the ones you use
```

or `archon setup`, which asks. Until you do, a workflow or chat message that needs a provider fails before it starts and prints this command, and `archon doctor` fails with the same command. Your config, credentials, database and native provider logins are unchanged. Docker images and source checkouts run all three from source and need no step. (#3645)

**SDLC forge access remains on `gh` by default.** Set `ARCHON_SDLC_FORGE=forge` to opt in after installing a plugin that supports every pack operation. Released GitHub plugin v0.11.1 is insufficient; preflight names missing operations before any AI node runs, after worktree setup. On the forge path the host tries `GH_TOKEN`, `GITHUB_TOKEN`, then `gh auth token`; in Docker that login must be inside the container. GitHub App runs refresh through the run's gh shim. Per-user runs without credentials refuse rather than borrowing the host login. (#3433)

### Breaking

- Release binaries ship without the Claude, Codex and Pi providers and run only the ones installed with `archon provider add`. An installed provider whose version differs from the CLI is refused with the reinstall command, so rerun `archon provider add <ids>` after every upgrade. The binary no longer contains the Claude Agent SDK, Codex or Pi. OpenCode and GitHub Copilot stay bundled. (#3645)
- Archon no longer falls back to `claude` when no default provider is configured. A default is chosen only when you set one, or when exactly one provider is installed. This affects binary installs where `archon setup` never ran and Docker deployments whose `.env` has no `DEFAULT_AI_ASSISTANT` line, unless a project sets `assistant:` in its `.archon/config.yaml`. Workflows fail before they start and chat messages fail with `No default provider: set 'defaultAssistant' in ~/.archon/config.yaml or run archon setup`. To fix it, add `defaultAssistant: claude` (or your provider) to `~/.archon/config.yaml`, or `DEFAULT_AI_ASSISTANT=claude` to the Docker `.env`. (#3645)
- An invalid `tiers`, `aliases`, `workflows`, `streaming`, `attentionNotices` or `concurrency` block in `.archon/config.yaml` (global or repository), invalid YAML, a top level that is not a map of settings, or a config file Archon cannot read now fails to load with a message naming the file and the key, instead of being logged while every setting in the file was replaced by defaults. Startup, `archon doctor`, run starts, chat messages and workflow listings such as `archon workflow list` report the failure. A missing file behaves as before. Fix the named value to recover. (#4363)
- Pi no longer runs Anthropic models on a Claude Pro/Max subscription connected in Archon. Archon stopped delivering the subscription to Pi, in workflows and in chat, and removed the system prompt that hid Pi's identity from Anthropic: a Claude subscription runs only on the Claude provider. A Pi node or chat turn on an `anthropic/*` model that relied on the connected subscription now fails before it starts, and the error names `provider: claude`. Switch those nodes, tiers, aliases or the chat default to `provider: claude`; you do not need to log in again, because the Claude provider already receives the same stored subscription. Or give Pi an `ANTHROPIC_API_KEY`. `archon doctor` reports the same. Pi-native Claude Pro/Max OAuth (`pi /login`) is also unsupported: Anthropic can reject Pi's default system prompt with a subscription token. Pi's native credential files remain intact; use `provider: claude` or give Pi an `ANTHROPIC_API_KEY` for Anthropic models. ([#4175](https://github.com/coleam00/Archon/issues/4175))
- A workflow whose `when:` could never be evaluated now fails to load with an error naming the node, instead of loading and skipping that node on every run. This covers grouping parentheses, malformed comparisons, a trailing invalid clause such as `A || <garbage>`, `when: 'false'` used to disable a node, and a numeric operator against a non-numeric literal such as `$score.output > 'high'`. (#3911)
- The legacy bundled workflows are removed. A fresh install ships only the `sdlc` pack, so `run pr` and `run review` each resolve to one workflow again. The legacy `archon-*` workflows deprecated since v0.10.0 and `archon-assist` no longer ship, and neither do the commands under `.archon/commands/defaults/` or the legacy `archon-review-block` include block. A run paused before the upgrade still resumes from the source it captured. To keep one, copy its YAML from [`.archon/workflows/defaults/legacy/` at v0.11.1](https://github.com/coleam00/Archon/tree/v0.11.1/.archon/workflows/defaults/legacy) into your project or global `.archon/workflows/`, and copy every command it names from [`.archon/commands/defaults/` at v0.11.1](https://github.com/coleam00/Archon/tree/v0.11.1/.archon/commands/defaults) into the matching `.archon/commands/`. `archon-idea-to-pr`, `archon-plan-to-pr` and `archon-issue-review-full` also need `archon-review-block.yaml` from the same folder, which they include. Save that copy under another name, such as `legacy-review-block` (its file name and its `name:`), and point the three workflows' `include:` at it: the `sdlc` pack ships its own `archon-review-block`, and a project or global copy with that name would replace it. A copied workflow whose commands are missing fails with a command-not-found error. (#3526)

  | Removed workflow                 | Use instead                                                                                                                                                                                                                        |
  | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `archon-adversarial-dev`         | None                                                                                                                                                                                                                               |
  | `archon-architect`               | None                                                                                                                                                                                                                               |
  | `archon-assist`                  | None. Ask in chat: the router answers questions directly. At v0.11.1 its YAML is [`.archon/workflows/defaults/archon-assist.yaml`](https://github.com/coleam00/Archon/blob/v0.11.1/.archon/workflows/defaults/archon-assist.yaml). |
  | `archon-comprehensive-pr-review` | `archon-review`                                                                                                                                                                                                                    |
  | `archon-create-issue`            | None                                                                                                                                                                                                                               |
  | `archon-feature-development`     | `archon-deliver`, with the plan as its input                                                                                                                                                                                       |
  | `archon-fix-github-issue`        | `archon-ship`                                                                                                                                                                                                                      |
  | `archon-idea-to-pr`              | `archon-ship`                                                                                                                                                                                                                      |
  | `archon-interactive-prd`         | None                                                                                                                                                                                                                               |
  | `archon-issue-review-full`       | `archon-ship`                                                                                                                                                                                                                      |
  | `archon-piv-loop`                | None with human checkpoints. `archon-plan` then `archon-deliver` covers the same phases without them.                                                                                                                              |
  | `archon-plan-to-pr`              | `archon-deliver`, with the plan as its input                                                                                                                                                                                       |
  | `archon-ralph-dag`               | `archon-implement`                                                                                                                                                                                                                 |
  | `archon-refactor-safely`         | None                                                                                                                                                                                                                               |
  | `archon-remotion-generate`       | None                                                                                                                                                                                                                               |
  | `archon-resolve-conflicts`       | None                                                                                                                                                                                                                               |
  | `archon-smart-pr-review`         | `archon-review`                                                                                                                                                                                                                    |
  | `archon-test-loop-dag`           | None                                                                                                                                                                                                                               |
  | `archon-validate-pr`             | `archon-validate` runs the project's checks. Nothing replaces the base-versus-branch end-to-end comparison.                                                                                                                        |
  | `archon-workflow-builder`        | None                                                                                                                                                                                                                               |

- An attention wait's output is now its answer instead of `{ status, waited_ms }`, so a workflow that reads `status` or `waited_ms` from an attention wait fails to load; read `text` instead. A run paused at such a wait usually resumes from the workflow source it captured, which still reads the old fields, so it cannot resume: abandon it and start a fresh run of the edited workflow. An attention wait paused before the upgrade that nothing reads continues with `archon workflow resume`, and the web console may send one repeat push notification for it. (#4038)
- An authored gate now offers and accepts only its declared decisions. The console, chat, Slack and the CLI show each declared decision with its label, and every response path refuses an undeclared decision ID with an error listing the allowed ones. A stale gate action fails without changing a later gate. (#3831, #4048)
- The old workflow marketplace is retired. `archon workflow search` and `archon workflow install` are removed, archon.diy no longer serves the registry or `workflows.json` (older binaries report `Marketplace fetch failed: HTTP 404`), and `archon.diy/workflows/` redirects to the installed workflow packs guide. Install someone else's workflows with `archon plugin add owner/repo[/path][@tag]`; a workflow pack is published by adding `archon-plugin.json` to its own repository. Workflows the old installer copied into `.archon/workflows/` are ordinary project files and keep loading. The CI job that auto-reviewed, merged or closed registry pull requests is gone with it. (#2376)
- Codex workflow nodes no longer load the user's Codex plugins, ChatGPT apps, or the MCP servers in the user's or project's Codex config. A node gets exactly the MCP servers its `mcp:` file declares; Archon checks the servers Codex loaded before the turn starts and fails the node as `misconfigured` if an undeclared one is live. A node that needs a plugin names it with `plugins: [name@marketplace]` and gets that plugin's skills and hooks; its MCP servers come only through `mcp:`, under the plugin's own server name. A named plugin that is not installed fails the node before its turn, and so does an `mcp:` server whose name your Codex `config.toml` already uses: rename it in the `mcp:` file. Your `config.toml` settings, hooks and `AGENTS.md` keep loading, and Archon never writes to your Codex home. A workflow that relied on an ambient Codex plugin or server adds it to `plugins:` or `mcp:`. (#1118, #2843)
- Claude workflow nodes no longer load the Claude Code plugins installed on the machine. A node that needs a plugin names it with `plugins: [name@marketplace]` and gets that plugin's agents, hooks, LSP servers and commands; its skills and MCP servers still come through the node's own `skills:` and `mcp:` lists. A node fails before its first model turn when a named plugin is not installed, or when Claude Code loads a plugin the node did not name. Your own settings, hooks, permissions and CLAUDE.md keep loading. Naming plugins on a provider that cannot scope them (every provider except Claude and Codex) fails the run before any node starts, and so does naming MCP servers or skills a provider cannot load; `archon validate workflows` reports the same mismatch. (#3574, #3578)
- A GitHub trigger binding whose `inputMapping` copies an event `field` into a workflow that has no `inputs:` block is now rejected at preparation: the receipt's binding is recorded as `rejected` (`launch_preparation_failed`), and the drain reports `Workflow '<name>' declares no inputs; a trigger cannot pass event-mapped input '<input>'`. Event content is untrusted, so it reaches only inputs a workflow declares. To fix it, declare each mapped input under the workflow's `inputs:`. `literal` mappings and the literal `launch.inputs` of a binding or timer still pass through to a workflow without `inputs:`. (#3980)
- When web auth is on or `ARCHON_WEB_AUTH_HEADER` is set, a `web` or `cli` conversation is reachable only by the user who started it. A non-owner gets 404 `Conversation not found`. Chats that have no recorded owner become unreachable; start a fresh chat. Solo installs behave as before. (#4224)
- Stored project paths that are not absolute now fail with the project name and a `/register-project` command to recover. Re-registering a legacy project repairs its path and keeps its identity and history. (#3747)

### Security

- The Discord adapter no longer installs vulnerable `undici` and `lodash` versions: `discord.js` resolves to 14.27.0, `undici` to 6.29.1 and `lodash` to 4.18.1. (#4389)
- A forge token is sent only to its well-known public host (`github.com`, `gitlab.com`, `gitea.com`) or to the exact authority of the matching `GITLAB_URL`, `GITEA_URL` or `FORGEJO_URL`. A host that merely looks like a forge gets no credentials. (#4154)
- Runs and chat turns authenticate only as the identity they were given, or fail naming the credential. Tokens are no longer sent in cleartext or kept in run evidence. (#4282)
- The Gitea webhook signature is checked over the exact received bytes before the body is parsed, and the Gitea route gets the same 32 MiB body limit as GitHub. Oversized GitHub and source webhook deliveries are refused before authentication and create no receipt. (#4031, #4075)
- Diagnostic and failure logs no longer record platform identities, webhook token fragments, SQL bound values or message contents. Chat SSE no longer carries provider session IDs. (#3628, #3888, #3991)

### Added

- `archon provider add <claude|codex|pi...>` installs or replaces a maintained provider from the Archon release matching the CLI version, verified against the release's `checksums.txt`. `archon setup` asks which providers to install and installs them; `archon setup --providers codex` (or `ARCHON_PROVIDERS`) skips the question. The quick installers ask the same question after installing the CLI, or take `--providers` (shell), `-Providers` (PowerShell) or `ARCHON_PROVIDERS`; without a selection or a terminal to ask on, they install none and print the command. The Homebrew formula names `archon setup` and `archon provider add` in its caveats. Providers also run as plugins over the `archon-provider/1` protocol, so a third party can publish one. See [Installation → Providers](https://archon.diy/getting-started/installation/#providers). (#3645, #3895, #3903, #3935, #4004, #4078, #4118)
- Every release publishes a standalone server executable, `archon-server-<os>-<arch>`, beside the CLI. (#3908)
- Workflows can run without a database: set `store: files` in `~/.archon/config.yaml` to run, pause, approve, resume, inspect and list workflows, admit triggers and keep state documents on the file system. The database stays the default. (#3947, #4007, #4089)
- `archon state` keeps small, durable JSON documents across runs, with revisioned history. Operators and `bash:`/`script:` nodes can read, replace, patch (`--if-revision` for a conditional patch), list (`--values` returns every document in one call), audit and delete them, at project or install scope (`--install`). Each revision records the surface or the run and node that wrote it. (#3981, #4066, #4128, #4376)
- `archon workflow attention --watch` streams the attention queue as JSON lines across every run in scope, including runs started after the stream by triggers, schedules, the server or another session: the open items first, then `ready`, then a line whenever an item opens or is relabelled (`attention`), stops needing an answer (`resolved`), leaves a `--label` filter (`unmatched`), a run ends (`terminal`), is resumed (`resumed`), or loses its owner (`owner_lost`). Every line carries its project; `--project` and `--all` scope it as they scope the list. `--after <cursor>` resumes a stream without missing a change; a cursor the store cannot read ends the stream with an `error` line and exit 4. Idle `bookmark` lines arrive only while the stream can read the store. Every write that changes the queue now commits an event, including a resume of a paused run (`workflow_unpaused`) and a wait a resume reached again (`wait_continued`). See [Stream the queue](https://archon.diy/guides/attention-queue/#stream-the-queue). (#3050, #4309)
- Outside answerers can work the attention queue as JSON. `archon workflow attention --json` lists every paused run that needs someone in the current project, another one (`--project`) or the whole install (`--all`), filtered by exact `--label k=v` matches and sorted by age or a label; `--count-by project|label:<key>` counts them, and `archon workflow attention <run> --json` reads one item, following a blocked parent to its child's. Each item carries its run, occurrence, node, workflow, message, form and options, labels and `revision`, `pausedAt`, a typed `project` whose `key` is the one `archon state` uses, a `fanOut` position for fan-out children, and pointers to its artifacts, transcript, checkout and branch. `wait: attention` takes `labels:`, and `archon workflow attention label <run> --occurrence <id> --set k=v --unset k` lets a handler classify an item; each write bumps `revision` and records an `attention_labeled` event. `GET /api/runs/attention` takes the same parameters, `GET /api/runs/<run-id>/attention` reads one item, `POST /api/runs/<run-id>/attention/labels` writes labels, and `manage_run` gains a `label` action. See [The Attention Queue](https://archon.diy/guides/attention-queue/). (#4039)
- `wait: attention` takes an answer in a declared `form`: `message` (free text), `approval`, `select` or `multi_select` with `options`, which may be a literal list or one whole `$node.output.<field>` reference resolved when the wait pauses. Answer it with `archon workflow answer <run> --occurrence <id> [--choose <id>]… [--text <t>]`, `POST /api/workflows/runs/<run-id>/answer`, or the console; `approve`, `reject` and `respond` work as shorthand, and `reject` never cancels the run there. The next node reads the answer as `{ text }`, `{ decision, text }` or `{ decisions, text }`, and run-attention reports the wait as one `attention` kind with its form and options. Every answer records the surface it came through, and every surface can refuse a stale answer. See [Attention waits](https://archon.diy/guides/authoring-workflows/#attention-waits). (#4038, #4063)
- `archon workflow wake` continues due durable waits from the CLI, with `--watch` and an optional macOS timer, and `archon workflow signal` wakes one exact event occurrence. An answered gate is continued by whichever host is running (`archon serve`, `workflow wake`, or the native schedule), and the answer response says the run continues on its own. (#3660, #4050, #4188)
- A run whose failed nodes all hit a provider usage limit with a known reset now pauses until the reset and resumes by itself, holding no resource slot while it waits; the wait shows in the attention queue, `workflow status`, `workflow get` and the console. `autoResumeOnQuotaReset` now defaults to `true`; set it to `false` to fail instead. `quotaFallbackDelayMs`, `quotaMaxAttempts` and `quotaDeadlineMs` are ignored with a deprecation warning. A node whose provider rate limit outlasts its five retries pauses on the same wait. Pi still fails on usage limits, because it reports no structured limit. (#4225, #4338)
- A provider overload (Codex `serverOverloaded`, Claude `overloaded`) is its own failure class with five retries and capped exponential backoff, and each provider retry of a model call shows as a warning in the transcript and CLI. (#3610, #3849)
- A repository can list `worktree.postCreate` commands that run in order in each new worktree before it is handed out, each with `worktree.postCreateTimeout` (default 300000 ms). Each command's start, completion and failure are recorded on the run. (#3973)
- Children of one `fan_out` node can share the parent's checkout and run up to `max_parallel` at once. A fan-out child that pauses now waits as its own run, and the parent pauses on a `fan_out` gate listing its unfinished children, instead of the child being cancelled. (#3965, #4125)
- Output references can reach nested fields: `$node.output.a.b` and `$LOOP_PREV.node.output.a.b` work in templates, bindings and scalar `when:` conditions. (#3616, #3675)
- A command or prompt in a `loop_group` can continue a named pre-loop session with `context: { resume: <node> }`, forked once and continued across iterations. (#3961)
- `archon workflow logs <run-id> --format text` prints a run's transcript as readable progress lines, and `archon workflow runs --json --verbose` reports each run's nodes and what it waits on. Each AI node records the provider session ID it ran, shown by `workflow get --verbose`. (#3542, #3543, #3595)
- Runs record every provider event unchanged. `GET /api/workflows/runs/{runId}/provider-events` serves them, and the console shows tool calls paired with their results under the node that made them, plus native hook events in time order. An overdue tool call or background subtask raises advisory attention. (#3576, #3902, #4137)
- The console can alert when a run waits for you or finishes, with a chime and browser notifications that also reach opted-in browsers when the console is closed. It lists every run that needs input, shows token usage per node, shows the workflow's explanation beside the outcome, and can rename a project (`PATCH /api/codebases/{id}`) without moving its storage. (#3704, #3711, #3830, #3949, #3978, #4015)
- `archon doctor` tells a working connected credential from a dead one (`usable`, `not_connected`, `unusable`, `check_failed`), checks each assistant's native login, reports each registered provider's diagnostics and plugin status, and fails with install guidance when the OpenCode executable is missing. Runs check the credentials their AI nodes need before launch. (#3603, #3635, #3695, #3708, #4004)
- `archon user link <user-id> <platform>:<platform-user-id> [--move]` binds a platform identity to an existing Archon user. (#3977)
- `/detach-project "<name>"` detaches the current conversation from a project without unregistering it, and a git root can be registered as a folder project that runs in place with no worktree, branch or PR. (#3741, #4027)
- Poll scripts can send a stable delivery key with JSON event inputs; a retried delivery with the same key and content reuses the accepted one instead of starting another run. (#4009)
- Any service that signs webhooks with the [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) `v1` HMAC scheme can now start a workflow run, through a bundled source plugin you configure with a signing-secret environment variable and trigger bindings. Archon checks the signature over the exact received bytes and a timestamp within 300 seconds before it records anything; an unsigned, tampered or stale delivery gets HTTP 401 and leaves no record. A retried delivery with the same `webhook-id` and body starts nothing new, and reusing a `webhook-id` with different content gets HTTP 409. The delivery body can only fill the inputs a binding maps from it with JSON Pointers, and only inputs the workflow declares; the binding alone chooses the workflow, checkout, isolation, host, resource and run-as user. See [Start workflows from any signed webhook](https://archon.diy/guides/workflow-triggers/#start-workflows-from-any-signed-webhook). (#3975, #3980)
- A workflow node can name its MCP servers as optional with `mcp: { path: <file>, optional: true }`. When the provider cannot load MCP servers (Pi, OpenCode) or the config file does not exist, the node runs without them instead of failing validation or the run, and its lifecycle rows record `mcp_unavailable` with the path and reason. A plain `mcp: <file>` stays required. Codex and Copilot now also report each MCP server's status, so a declared server that fails to start is recorded and warned about as it already was on Claude. See [Optional servers](https://archon.diy/guides/mcp-servers/#optional-servers). (#3994)
- Chat plugins: the server installs and supervises chat plugins over the `archon-chat/1` contract, and the Slack chat plugin posts attention notices to a channel configured as an `attentionNotices` route: a gate with its decisions, or a `wait: attention` with its form as buttons, a multi-select menu, or an answer modal for free text and interactive-loop replies. Answers go through the same authorization as every surface and record `slack` as their surface; a stale answer is refused in the notice's thread. A run's completion follows up in that thread. See [Chat plugins](https://archon.diy/guides/publishing-plugins/#chat-plugins). (#2907, #3910, #3922, #3940)
- Forge plugins can merge pinned to a head, rerun failed checks, convert a pull request back to draft, create marked work items, manage and read labels, list items by label, comment on and close issues, and deliver comment and label-actor events. (#3887, #3893, #3894, #4108, #4117)
- `archon validate workflows` warns about loose output schemas, unsafe bare output references, and a join whose only dependency is conditional. (#3702, #3722, #3847)
- A pack can ship `.md` documents in its `.shared/` directory. They are bundled with the pack's modules, so a binary install has them too, and a script finds them relative to its own location. See [Share code within a pack](https://archon.diy/guides/script-nodes/#share-code-within-a-pack). (#4100)
- `POST /api/workflows/runs/<run-id>/approve` and `/reject` accept an optional `expectedGate`, as `/respond` does: a node name or `{ nodeId, pauseId }`. When the run is no longer paused at that gate, the request gets HTTP 409 and the later gate stays open; an empty node name, `nodeId` or `pauseId` gets HTTP 400. Omitting it behaves as before. (#4162)
- The SDLC pack gains `archon-intake`, which triages a maintainer's issue, holds an outside author's issue for promotion, and closes a duplicate or already delivered issue with a link to what resolved it. Triage now searches for open duplicates and records type, size, complexity, importance and urgency as separate fields. (#4116, #4127, #4207, #4302)
- The SDLC pack gains `archon-build-queue`, which takes a triaged work item to a reviewed pull request and asks a person only what a person must decide, and `archon-merge-queue`, which merges a clear bug fix or small feature pinned to its head and holds everything else as one attention item. An approval survives a clean merge of the default branch. Both are opt-in: bind a trigger to run them. (#4304, #4319, #4348)
- The SDLC pack gains `archon-discoveries`, which drains finished runs' discoveries into a new issue, evidence on the issue that already covers it, a recorded drop, or a question for a maintainer. (#4283)
- The SDLC pack gains an opt-in `archon-worktree-cleanup` workflow that releases merged worktrees on CLI-only installs. (#4328)
- SDLC delivery now reads a pull request's unresolved review threads from any reviewer, judges each like a blocking finding, replies, and resolves it, and the CI agent re-runs a flake outside the change once before judging. (#4082, #4358)

### Changed

- A `bash:` or `script:` node, and an `until_bash` check, now runs until it exits unless the workflow declares `timeout:`. The implicit 120 s limit is gone. A declared timeout ends the node's whole process tree, on Windows and on POSIX. (#4307, #4355)
- A public SDLC stage pauses where nothing would take it forward, instead of ending. When `archon-deliver` ends not ready, `archon-plan` or `archon-triage` stops on a question for a person, `archon-ship` stops for either reason, or `archon-review` ends Ready on a draft pull request, the run pauses as one attention item labelled `stage: <workflow>`, with the agent's recommendation, confidence and evidence and the choices it declared. It continues on the answer: `rerun` runs the stage again with your note, `ready` takes the pull request out of draft, and `finish` keeps the outcome as it stands. Each stage's graph is its own `-block` workflow (`archon-deliver-block`, `archon-plan-block`, `archon-triage-block`, `archon-review-block`, `archon-ship-block`), which the queues, intake and upkeep include, so a run a queue started never raises a second item for a decision the queue owns. A project or global copy of the legacy `archon-review-block.yaml` now replaces the pack's own review block; rename it as the legacy entry under Breaking describes. (#4311)
- SDLC delivery is one round loop of implement, review and CI with a round limit, review depth scales with the change's risk, and `archon-deliver` and `archon-ship` always end with a report, including after a failed node. A delivery's pull request closes its issue only when the review finds every required item met; otherwise the body says `Refs #N` and lists what is left. `archon-ship` takes a `part` input to deliver one part of a plan. The pack's prompts now treat a risk no supported path reaches as no reason for a guard or a test. (#3533, #3804, #3869, #4107, #4158, #4180, #4220, #4398)
- The bundled SDLC workflows use the GitHub CLI by default; `ARCHON_SDLC_FORGE=forge` selects a compatible forge plugin. Standalone `archon-review` given a pull-request number, URL or branch, or run on a branch with an open pull request, still reads that pull request with `gh pr view` and `gh pr diff`; inside delivery it reviews the recorded pull request and reads nothing from the forge. `archon-ship`, `archon-deliver`, `archon-upkeep` and `archon-pr` check that the selected source can act before any agent runs, and the CI agent acts on the pull request the run recorded rather than one found from the checkout's remote. They no longer declare `requires: [github]`, so per-user GitHub mode no longer refuses a user without a connected GitHub identity before the run starts; a missing credential refuses at that first check instead, naming the connect step. `archon doctor` checks the selected source and credential. See [Use the forge path in the SDLC pack](https://archon.diy/reference/forge/#use-the-forge-path-in-the-sdlc-pack). (#3433)
- SDLC triage reads the project's `.archon/sdlc/policy/triage.md` and falls back to a default the pack ships. Under the default, triage closes an item without a person only when it duplicates an open item or a merged change already delivered it; any other item that looks closable, such as an obsolete or out-of-scope one, is `BLOCKED` for a maintainer. Copy the default from the pack's `.shared/policy/triage.md` to change it. (#4100)
- Branches that change different bundled pack files no longer conflict on a committed generated bundle. A source checkout reads the bundled packs from disk; only the binary build embeds them. The `generate:bundled` and `check:bundled` scripts are gone. (#4395)
- A paused run gives back its resource slot while it waits and reacquires one ahead of new starts when it continues. A same-run gate that pauses while another is open is presented when the run resumes. (#3751, #4135)
- A new run resolves its AI configuration (assistant, provider defaults, tiers, aliases, model bindings) from the checkout it was launched from, including uncommitted content, and keeps that configuration for its whole life, including resume and child runs. (#3827, #3899)
- A run on an existing branch continues the branch at its own head instead of resetting it to the base; a branch that has diverged from its remote fails before any work starts. New projects follow the remote's default branch unless you choose a base. Run commits are authored by the initiating user when per-user GitHub is connected. (#3742, #3746, #4123)
- `workflow abandon` and `/reset` remove the worktree the abandoned run created, keeping the branch. A completed run releases its own clean, fully pushed worktree, a failed run unlocks its worktree once its outcome is settled, and the age sweep never deletes work that exists nowhere else. `archon complete` refuses an environment a run can still resume. (#3856, #4152, #4189, #4328)
- GitHub operations prefer `GH_TOKEN`, then `GITHUB_TOKEN`, across adapter API calls, clones and forge operations. Inside a workflow, a GitHub token the forge command inherits wins over both `.env` files. GitHub App credentials now reach CLI workflows, URL registration, clones and worktree Git on any server port. (#3795, #3806, #4111, #4146, #4324)
- `archon setup` can configure a GitHub App as well as a personal token, and switching to App mode removes stale PAT credentials. (#4149, #4155)
- New projects get separate storage folders, including `$STATE_DIR`, when their derived names collide. Registering a second clone of an already-registered remote is refused with the registered project's path; use worktrees for parallel checkouts. A new project whose name or storage folder another path already holds registers under the first free suffixed name, such as `_local/api-2` for a second no-remote repo called `api` or `my-app-2` for a folder project. `archon workflow run` no longer continues unregistered under the shared `_cwd/<folder name>` storage when registration fails, even with `--no-worktree`; it fails with the registration error. Existing projects keep their names and storage. (#1192)
- A relative `mcp:` path in a home workflow (`~/.archon/workflows/`) now also resolves next to that workflow's YAML file when the run's checkout has no such file, so a personal workflow can keep its MCP config beside it. The checkout is still checked first, and project, bundled and installed workflows use only the checkout. An optional declaration (`optional: true`) that used to run without servers because the checkout had no file now loads the servers from the file next to the workflow if one is there. A missing-file error lists every location tried. See [MCP servers](https://archon.diy/guides/mcp-servers/#optional-servers). (#1604)
- Chat on Claude, Codex and Pi launches workflows and registers projects through typed `invoke_workflow` and `register_project` tools instead of writing `/invoke-workflow` and `/register-project` lines into the reply. A launch runs after the reply ends, through the same dispatch as before, so the console and forges behave as they did. `manage_run` no longer has a `start` action; `invoke_workflow` replaces it and applies the dispatch checks `start` skipped. OpenCode and Copilot still use the command lines. (#1886, #4202, #4236)
- A workflow that can pause now starts with `archon workflow run --detach`, from the web console's background dispatch, from `manage_run`, and from a trigger. Before, a workflow with an approval gate, an interactive loop gate, or a gate composed through `include:` was refused at all four. Its pause waits durably in the attention queue until someone answers, then the run continues. Workflow-level `interactive:` is deprecated and has no effect: a workflow that declares it loads with a warning, and the web console no longer runs it in the foreground. (#4041)
- Providers, plugins and skills now use `archon provider add`, `archon plugin add` and `archon skill add`. Adding a provider connects Archon to your agent CLI or SDK; it does not install that CLI. The unshipped provider `install` verb is refused; the shipped plugin and skill `install` verbs remain deprecated aliases that print a warning. (#4133)
- Slack is available as an optional Socket Mode chat plugin: `archon plugin add coleam00/Archon/plugins/chat-slack`. Restart the server after installing. In the plugin, `/archon connect github` now points to the Web UI or `archon auth github`; the bundled Slack adapter remains available during the transition. (#3646, #4006)
- The CLI no longer bundles the server or chat adapters. `archon serve` downloads the version-matched server and web UI on first use, verifies embedded checksums, and runs the server as a child. `--download-only` caches both. (#3644)
- New Archon users are explicitly created as `member`. Operators can list users with `archon user list` and designate or demote admins with `archon user role <id> admin|member`. Existing users keep their roles, and the database default remains `admin` for older writers. This is role policy only; run-action enforcement ships separately. Existing multi-user installs remain unprotected until enforcement ships and the operator deliberately demotes users who should not be admins. (#3651, #3829)
- The repo-local `repo-triage` and `repo-triage-minimax` maintainer workflows are removed; they were no longer used. `scripts/migrate-state-dir.ts` still moves a legacy `.archon/state/` into `$STATE_DIR`, but no longer writes the `.initialized` marker, which only those workflows read. (#4000)
- The chat router no longer uses `archon-assist` as its example or describes it as the fallback: its examples now name `archon-ship`, `archon-plan` and `archon-investigate`, and questions still get a direct answer. (#3525)
- Provider SDKs updated to latest: Claude Agent SDK 0.3.302, Codex 0.163.0 and Pi 1.3.0, with Copilot SDK 1.0.16 and OpenCode SDK 1.18.34. When Claude Code refuses to start, its stated reason now decides the failure class: a sign-in the organization rejects is an auth failure and is not retried, and a configuration problem such as an invalid proxy URL is no longer retried as a crashed process. A Pi node that resumes or forks a session from a node with restricted tools gets a fresh session's tools again. (#3565, #3726, #3798, #4408)
- A provider setup error is now reported as a `misconfigured` failure and is never retried, even with `on_error: all`; chat and the run's failure message say to fix the configuration. Claude reports it for a configuration reason it refuses to start with, a missing or unlaunchable executable, and an unknown model. Claude, Codex and Copilot report it for an unreadable MCP config file, Claude and Codex for a binary that cannot be found, and Pi for a missing or malformed model. Claude's `provider_not_allowed` refusal moves from an auth failure to `misconfigured`, and Pi with no credentials for its provider is now an auth failure. (#3566)
- `persist_session` nodes on OpenCode and Copilot no longer continue the session an earlier run saved, because those providers cannot fork a session and two runs would write into one conversation. Each such run starts fresh, says so in chat, and records a `node_session_not_continued` event; `archon validate workflows` warns when the provider is written in the workflow file. Claude, Codex and Pi still continue it. (#2667)
- A `persist_session` node on Codex continues the session an earlier run saved by forking the saved Codex thread into a new one, so two runs never write into one conversation, and the fork keeps the node's scoped MCP servers and plugins. If the saved thread can no longer be forked, for example because its rollout file was deleted, the node fails as `unknown` with Codex's error on every run until `archon workflow reset-sessions` clears the saved session. (#3612)
- Codex now runs each turn on `codex app-server` instead of `codex exec`, so a failed turn reports a typed failure class from Codex's own error code instead of `unknown`: missing or rejected credentials are `auth`, a used-up usage limit is `quota_exhausted` (with the reset time when Codex reports a full window, so the run can wait for the reset), and rate limits, overload and a crashed Codex process are retried as `rate_limited` or `transient`. A Codex that exits before answering (a binary without `app-server`, or one that rejects a flag) is `misconfigured`, with its stderr as evidence. A Codex thread that can no longer be resumed fails the node as `unknown` with Codex's error; the documented fallback to a fresh thread never ran for Codex. Cancelling a Codex node interrupts the turn before stopping the process, and stops the process anyway if Codex does not answer. `CODEX_API_KEY` still switches Codex to an API key; the key is held in memory and never written into your Codex home. A changed `codexBinaryPath` now applies to the next turn, and a broken one fails it as `misconfigured`. Source installs depend on `@openai/codex` instead of `@openai/codex-sdk`. (#3564, #3573)
- Whether a failed node is retried now depends only on the kind of failure Archon recorded, never on the error message. A `bash:` or `script:` node's output no longer decides retry: a script whose stderr says "timeout" or "503" is no longer retried under the default `on_error: transient`, and one that prints "unauthorized" is retried under `on_error: all`. To retry a failing script, set `on_error: all`. Every timeout is now transient: a script's `timeout` is retried when `retry:` is set, and an AI node that idles out after output, or before its structured output, is retried by default; each of those retries can wait another full `idle_timeout`, so a hung AI node with the defaults can take three `idle_timeout` windows to fail. Config errors (a missing command file, a bad input reference, an `output_format` that cannot compile) and cancelled nodes are never retried, even with `on_error: all`. A provider error without a typed failure class is `unknown`, whatever its message says; every built-in provider reports typed classes, so this affects only third-party providers. A loop's retry settings now apply to its failed iteration. (#3522, #3528, #3608, #3620, #4023)
- An AI node or loop iteration finishes when its provider settles, after any background work it reported, not at its first result. (#3530, #3740, #3821)
- A chat message that the platform rejects no longer aborts the run, whatever the error says. Before, a send error that read like an auth failure (for example from a revoked Slack token) stopped the run. Now a failed send is logged and the run continues. A pause whose notice cannot be delivered (an approval gate, an interactive `loop` or `loop_group` gate, or an attention wait) stays paused and is answered from the attention queue; the failed delivery is recorded on the run as a `pause_notice_undelivered` event, which the console's run view and the CLI's progress output show. Failure and completion messages are retried on every send failure instead of stopping at an auth-looking one. (#3608, #4041)
- Feedback on an interactive loop's final gate now runs one more iteration with the feedback as `$LOOP_USER_INPUT`. (#4325)

### Deprecated

- Archon's Codex setup variables are renamed to `ARCHON_CODEX_ID_TOKEN`, `ARCHON_CODEX_ACCESS_TOKEN`, `ARCHON_CODEX_REFRESH_TOKEN` and `ARCHON_CODEX_ACCOUNT_ID`. Archon passes its environment to Codex, and Codex reads `CODEX_ACCESS_TOKEN` as an auth input, so the old name could override your own Codex login. `archon setup` now writes the new names, and re-running it moves an old Codex setup in your `.env` to the new names and removes the old lines. Until the next release, the old `CODEX_*` names are still read, but only when `CODEX_ID_TOKEN` is set and no `ARCHON_CODEX_*` variable is; the server then logs a warning naming each replacement. Old lines left beside new ones are ignored by Archon but still reach Codex, so they are warned about too. A `CODEX_ACCESS_TOKEN` without `CODEX_ID_TOKEN` is treated as your own Codex auth and passed to Codex untouched. (#3562)
- `approval:` gates, `approval.decisions`, `approval.capture_response`, `approval.on_reject` with `$REJECTION_REASON`, and interactive loop gates (`interactive: true` with `gate_message`, and `$LOOP_USER_INPUT`) are deprecated in favor of `wait: attention` forms. They still load and run unchanged, and paused runs of these shapes stay answerable with `approve`, `reject` and `respond`. Each workflow file that uses one gets one load warning per shape, naming its nodes and the replacement. One rewrite changes behavior and is not done for you: a legacy reject cancels the run, while `form: approval` continues with decision `reject`, so add a `cancel:` node on reject where rejecting should end the run. The bundled example workflows and the docs use attention forms only, and `--dry-run` stubs can now answer an attention wait. See [Migrating from approval gates](https://archon.diy/guides/approval-nodes/#migrating-from-approval-gates). (#4042)
- The OpenCode and Copilot providers are deprecated. No Archon maintainer owns them; they keep working unchanged and stay bundled, with no removal date, until a community owner publishes each as a plugin. `archon doctor` warns when one is your default assistant, `archon ai default` prints the notice when you select one, and the first run in a process that uses one prints it once on stderr (the server logs it instead). An install that uses neither never sees the notice: doctor checks their runtimes only when one is your default assistant or has settings under `assistants`, and does not list them as installed providers. To take one on, see [Deprecated providers](https://archon.diy/getting-started/ai-assistants/#deprecated-providers). (#3684, #4132)
- `quotaFallbackDelayMs`, `quotaMaxAttempts` and `quotaDeadlineMs` are ignored and warn on load; a usage-limit wait now ends at the provider's reported reset. (#4225)

### Removed

- Configuration fields that had no effect, unused SQL files and stale docs are removed. Older config files that still set the removed keys keep loading. (#4196)

### Fixed

- Cancelling a run under `archon serve` now ends its running `bash:` and `script:` node process trees within about a second. Pressing Ctrl-C on a foreground `archon workflow run`, `workflow resume` or `trigger execute` also ends the process tree of the node that was running, so a later `workflow resume` no longer runs that node while the interrupted attempt is still alive. The run is still recorded `failed` with its `stop_reason` and stays resumable. On macOS and Linux, a terminal hangup or a killed owner also ends that tree. A descendant that starts its own session or process group (`setsid`, a daemon) escapes this and can still overlap a resume. Worktree setup commands end their process trees too. (#3552, #4014, #4375)
- A run no longer fails when the host running it cannot read its frozen source for a named `script:` node, a command node, or a composed block (an unreadable scripts directory, a permissions change, a capture missing from that host, exhausted file descriptors). The run pauses with a `source_released` event, keeps its completed nodes and its resource slot, and is continued about a minute later by `workflow wake`, the server, or `archon workflow resume` on any host that can read the source. This includes a quota-resumed run. A container-isolated run is not continued automatically: it appears in the attention queue until you resume it by hand. A script that is missing or changed in the frozen source still fails the run. (#4209, #4227)
- Two worktree setups at the same moment no longer fail one of them on git's global config lock on macOS and Linux, and repeated setup no longer adds duplicate `safe.directory` entries. (#4184, #4390)
- The Slack card for a parent run waiting on a child workflow shows the command Slack accepts, and its buttons point to the child instead of failing. The web console shows the same guidance without offering parent approval controls. (#3615, #4391)
- A run started from a source checkout whose built-in provider code changed under it now fails with the `archon workflow resume <run id>` command instead of telling you to update a plugin that isn't installed. (#4422)
- A ChatGPT subscription connected in Archon no longer replaces `CODEX_HOME` for Codex nodes, so your Codex config, global `AGENTS.md`, hooks, plugins and MCP servers load as they do for `codex` itself. Codex now logs in with the subscription in memory, which also makes it work in direct chat. A connected OpenAI API key now reaches Codex as `CODEX_API_KEY` (it was ignored before), so Codex bills that key instead of your native login. A run started under an older build with a connected ChatGPT subscription cannot continue its earlier Codex threads after upgrading; restart it. (#2841)
- Pi subscription OAuth works in the compiled binary, Pi nodes with extensions run in parallel again, and a timed-out or aborted Pi node no longer wedges the process or blocks its retry. Pi extension errors, including on Windows, fail the node that loaded the extension. (#3537, #3592, #3627, #3634, #3677, #4076, #4122)
- Token and cost totals are now complete: a Codex node counts every request in its turn, a Claude node counts delegated models and resumed sessions in source installs, loop groups keep usage on early exits, and deferred gate spend counts once after resume. (#3618, #3624, #3896, #4020, #4028, #4053)
- The idle watchdog no longer fails nodes when the machine wakes from sleep. (#3589)
- `persist_session` continues across runs started from the web UI, the node after a structured-output re-ask continues the real session, and a `loop_group` resumed at its body gate continues the paused iteration's session. (#3534, #3586, #3587)
- Long-lived `workflow wake --watch` and server processes stop retrying missing, unreadable, or unverifiable frozen workflow source on this host after three attempts per continuation occurrence and warn once per run per process with the run, path when available, and resume or abandon actions. Other hosts can still resume the run; transient failures keep retrying. Installed wake schedules keep one watch process alive to accumulate the bound. Later waits after manual recovery can wake in the same process. The bound resets on process restart; one-shot wakes do not accumulate it. (#3404)
- On a database shared by several machines, `archon workflow wait` no longer reports `owner_lost` for a run that another machine, or another user on this machine, is executing. It reports on its `waiting` line that the owner's liveness is unknown and keeps waiting on the run's stored state. Slow owner handshakes are retried before a run is reported `owner_lost`, and a slow Windows stop no longer refuses a live owner. (#3531, #3750, #4079)
- A busy SQLite lock now waits instead of failing the run, a run's events commit and read back in order on PostgreSQL and the file store, runs are found by ID prefix on PostgreSQL, and concurrent state-document patches no longer fail under contention. (#3730, #3796, #3993, #3997, #4092, #4121)
- A late failure write after a cancel no longer reports a false storage error, and an all-refused fan-out fails instead of looking finished. (#3803, #4322)
- Template values from users and runs reach a node exactly as written, and a workflow started over HTTP receives the caller's message byte for byte. Loop-body command files get `$LOOP_USER_INPUT` and `$LOOP_PREV`, command files resolve include outputs and their own bindings, `until_bash` checks receive named inputs, and a dry run resolves `$LOOP_PREV` and stubs a 1:1 child workflow node like a real run. (#3951, #4022, #4029, #4062, #4087, #4179, #4187)
- A `when:` with a numeric comparison against non-numeric output is false, so a later `||` clause can still decide whether the node runs. CRLF and LF workflow files load identically. (#3811, #4321)
- A loop group's output is the iteration's work, whether or not it paused to ask. (#4129)
- A chat-launched workflow no longer starts with a truncated task when the agent's `--prompt` contains an escaped quote. `--prompt "Fix the \"login\" bug"` used to launch with the task `Fix the \`. (#1886)
- In GitHub App mode, `gh` in a long workflow run no longer fails with 401 once the token resolved at run start expires. Runs whose process has `ARCHON_PORT` (all server-dispatched runs, except on Windows) put a `gh` shim first on `PATH` that fetches a current installation token from the server's loopback endpoint on each call. A CLI run without `ARCHON_PORT`, a run on Windows, and `gh` called by a Codex agent keep the start-time token; the first two log `workflow.gh_token_refresh_unavailable` each time the run's GitHub environment is resolved. First GitHub clones succeed and a failed clone can be retried. See [Long-running workflow `gh`](https://archon.diy/adapters/github-app-setup/#long-running-workflow-gh). (#3439, #4097)
- Worktree and project cleanup no longer removes the wrong thing: a failed add rolls back only the checkout it created, a failed conversation link no longer marks a live worktree destroyed, cleanup retires only the registration it observed and keeps replacement directories, container environments stay visible for cleanup, and deleting a codebase with missing worktree ancestors works. Reusing an existing worktree warns and is recorded. (#3828, #3919, #4049, #4211, #4228, #4232, #4281)
- Nested repositories resolve as their own projects, a missing registered project directory gets guidance naming the project and path, `/workflow run` asks which project to use instead of picking the only one, new unpinned projects follow the configured assistant, and chat stops registering a project when Git detection fails. (#3631, #3656, #3698, #3707, #3721, #4139)
- Container runs start Claude without a host binary, and source installs honor `CLAUDE_BIN_PATH` and `assistants.claude.claudeBinaryPath`. (#3735, #3813)
- The source CLI starts from any working directory, so trigger-started runs run. (#3950)
- A corrupt process-owner record can no longer release a lock or slot its owner still holds, a stale wait release can no longer free a later pause's slot, and terminating a Windows process tree no longer fails when the root exits mid-kill. (#4051, #4065, #4222)
- Plugin commands: one unreadable plugin receipt no longer blocks every plugin command, a failed update leaves no backup executable behind, and an install no longer fails when Windows briefly locks the new executable. (#3971, #4008, #4094)
- The console builder edits and saves workflows as authored, keeping comments, anchors and formatting, and validates loop completion fields inline. The console shows the engine's node state and cost scope, keeps chat pinned as content grows, keeps dashboards live across tabs and other processes' runs, and shows when personal settings fail to load. (#3378, #3379, #3668, #3674, #3712, #3716, #3844, #3846, #3966, #4054, #4073, #4221)
- Workflow run titles use the small tier's model and effort, and a user without a usable credential keeps the existing title instead of borrowing another user's. (#3877, #4289)
- The console's per-node cost no longer counts a composed fan-out, a loop group or a retried node twice. A node whose cost restates spend other nodes already show now reads `total $X` instead of looking like its own spend, so the per-node costs that are not marked as totals add up to the run total. (#3657)
- Codex title generation now starts with no ambient skills catalog, plugins, apps or MCP servers and a read-only sandbox. Native guidance and provider settings still load; failures still fall back to a truncated message title. (#3626)
- Workflow nodes whose output only mentions a credit balance or session limit no longer fail as out of credit. Quota failures now come only from the provider's typed failure, and the node error includes the reset time when reported and tells the operator to resume once the limit reopens. (#3619)
- Parallel nodes that all declare `mutates_checkout: false` now run in parallel instead of one at a time. When one of them changes the checkout, every guarded node running at that moment fails, and the error names the other guarded nodes that ran in the layer, since the change may not be the failing node's alone. A layer that mixes guarded nodes with any node that isn't checkout-guarded still runs one node at a time. (#3606)
- Two overlapping runs of one workflow in one conversation no longer share a persisted session. Each run's `persist_session` nodes continue from the session saved when that run started, never from one a sibling run saved later, and a node that finishes without a session id no longer erases the saved one. (#2667)
- A `script:`/`bash:` node that reads a variable from `.archon/.env`, `~/.archon/.env`, or `config.yaml`'s `env:` section no longer warns as if it were a typo, on a fresh listing or a real run. The bundled `sdlc` pack no longer trips this warning for its own `ARCHON_SDLC_FORGE` operator switch. A name no configured source supplies still warns. (#3509, #3514)
- Invalid `STALE_THRESHOLD_DAYS`, `SESSION_RETENTION_DAYS` and `CLEANUP_INTERVAL_HOURS` values are rejected at startup with the variable and value, the global conversation limit controls server admission, and `workflow answer` rejects flags it would ignore. (#4183, #4185, #4195)
- Answer commands report an answer that waits for capacity as success, and `workflow status`/`get --verbose` show a node reset on resume as pending. (#3611, #4214)
- GitHub webhook deliveries without a repository owner are acknowledged and ignored instead of erroring. (#3802)

## [0.11.1] - 2026-09-25

A patch release: copied workflow packs load cleanly, and release notes now come from this changelog.

### Fixed

- A workflow pack copied into a project with `archon plugin copy` no longer reports a load error for a YAML file at the pack's root, such as an example config. A directory that holds `archon-plugin.json` is read only by the pack loader, so installed and copied packs load the same tree the same way. (#3505, #3512)
- Release notes on GitHub are built from this changelog's section for the version, with breaking changes first, instead of being replaced by generated notes. (#3518)
- The schema-upgrade check reads the v0.11.0 SQLite schema, so pull-request CI passes again. (#3517)

## [0.11.0] - 2026-09-25

Workflow packs install straight from GitHub, workflows can start from schedules and GitHub events, forge plugins carry the delivery pack's pull-request work, and all three provider SDKs move to their latest releases.

### Breaking

- A repository's `.archon/.env` can no longer set `ARCHON_HOME`, `HOME`, `USERPROFILE`, `ARCHON_DOCKER`, `WORKSPACE_PATH` or `PATH`. Archon refuses to start and names the file and the key. Move the key to your shell environment or to `~/.archon/.env`. This keeps one Archon home per process tree, so detached runs, `trigger execute`, detached `approve`/`resume` and CLI calls from workflow scripts read plugins from the same home as their parent. (#3501, #3506)
- `assistants.<provider>` in `.archon/config.yaml` (global and repo) is now validated when the config loads, by the provider's own parser. A value the provider would have silently dropped, such as `modelReasoningEffort: extreme`, a misspelled key, or a `settingSources` entry other than `project` or `user`, stops the load with a message naming the file, provider, key and accepted values. `archon doctor` reports it as a failed **Config files** check, and the settings API answers `400` naming the refused key. A settings change that fixes an invalid value already in `~/.archon/config.yaml` is still saved. Two OpenCode keys are now refused: `assistants.opencode.agent`, which nothing read, and `assistants.opencode.baseUrl`, which every OpenCode run already rejected. (#2582, #3461)
- `none_failed_min_one_success` now blocks a dependency that was skipped because something upstream failed, even when another dependency succeeded, including across chains, includes and resumed runs. A join that used to run after a failure now skips and keeps the original failed node as its skip cause. Condition skips and `on_timeout: skip` skips still count as admissible. (#3156, #3249)
- `thinking:` is removed. `effort:` is the only reasoning-depth setting in workflows, tiers, aliases and config, and any `thinking:` fails validation with a message pointing to `effort:`. The effort ladder gains a `persistent` rung. (#3094)
- Abandon and cancel now mean different things. A `failed` run is stopped and can be resumed; a `cancelled` run is discarded. `archon workflow abandon`, chat `/workflow abandon`, the Slack cancel button, the `manage_run` cancel action and `POST /api/workflows/runs/{id}/abandon` now stop a reachable detached owner before recording the run `cancelled`, so its worktree and resource slot are no longer released while the old process is still writing. If no owner answers, abandon still cancels and shows the recorded host, pid and last activity. If an owner answers but cannot be stopped, abandon fails and leaves the run unchanged (HTTP `409`). A run executing inside a live Archon server is refused; cancel it from that server. (#2325, #3446)
- A `when:` condition that compares an object or array, from `$node.output.field` or `$INPUTS.<name>`, now fails the node with an actionable error instead of comparing JSON text and quietly skipping. (#2995, #3037)
- A plain `loop.until` or `loop_group.until` signal must now sit alone on the final line of the output. A mention inside prose, such as "not COMPLETE yet", no longer ends the loop. XML-wrapped signals work as before. (#2994)
- A `workflow:` node can no longer declare its own `output_format`. The child's `returns:` node owns the result contract, and a caller-side schema is a load error naming that node. (#3148)

### Added

- The plugin command installs a workflow pack from GitHub as one complete tree at one commit. `archon plugin update`, `remove` and `list` manage installed packs, and `archon plugin copy <id>` makes an editable copy under `.archon/workflows/`. (#2767, #3485)
- Installed packs run from the workflow catalog as `owner/pack:entrypoint` from the CLI, chat, the router, run management and the API. Only a pack's declared entrypoints can be dispatched. A run freezes the pack at the commit it started with, so `update` or `remove` affects only later runs. (#2835, #3486)
- Forge plugins: Archon can talk to a code forge through an installable executable plugin. Each release publishes the GitHub plugin, available through the plugin command, including inside Docker. The delivery pack reads pull-request checks, including external commit statuses, through it, and with `ARCHON_SDLC_FORGE=forge` also creates, edits, comments on and flips pull requests through it, verifying each write by reading it back. (#3417, #3447, #3457)
- Event-triggered workflows: trigger bindings start ordinary governed runs from native macOS schedules and verified GitHub issue, pull-request, label, check and status webhooks. A binding names a shared resource and chooses `skip` or FIFO `queue` when a run already holds it, and queued work survives restarts. The server hosts triggers when `ARCHON_TRIGGER_HOST` is set; the CLI adds `archon trigger fire`, `drain` and `whoami`. See the workflow triggers guide. (#3415)
- Provider SDKs updated to latest: Claude Agent SDK 0.3.282, Codex SDK 0.157.0, Pi 0.87.1. Claude cost stays per query after a resume or fork, and Pi usage now includes cache-warming and compaction calls. (#3076, #3504)
- `concurrency.providers.<provider-id>: N` in `~/.archon/config.yaml` caps simultaneous attempts per provider across every process sharing the database. There are no default caps; `archon ai capacity release` frees a slot held by an owner on another host. (#3460)
- `archon workflow logs <run-id> [--follow]` prints or follows a run's transcript, and `workflow get` shows its path. The transcript now marks resumes with a `workflow_resume` row and records every gate approve, reject or response as a `gate_decision` row. (#3096, #3482)
- An interrupted run records why it stopped. After Ctrl-C, `workflow get` shows `Stopped: interrupted by the operator (SIGINT)` and the console labels the run `Interrupted`; it stays resumable. (#3502)
- Runs record the checkout they started from (`checkout_baseline` in `workflow get` and the API), and every node attempt records its starting checkout. (#3443, #3463)
- A workflow's authored outcome is shown beside its execution status in the CLI, console, chat, Slack and dry runs. Every terminal run keeps a structured record (status, outcome, node states, skip causes, artifact inventory) that `workflow get` and the API can read even when reporting nodes never ran. (#3082, #3110, #3254)
- A `bash:` or `script:` node can declare `output_format` and certify its own JSON result, and a result may point at an artifact file with `{ "type": "archon_artifact", "run_id", "path" }`. An `output_format` schema that does not compile is a load error. (#3148, #3158)
- `bash:` and `script:` nodes accept `on_timeout: skip`, so optional work can time out without failing the run. (#3174)
- Workflows can declare an action-required durable wait. Delivery runs pause on inherited or environment CI failures and resume after an operator acts, and a concluded GitHub check wakes the waiting run right away. Waits report `owner_lost` when a run's owning process disappears. (#3115, #3172, #3175)
- Packaged Bun and Python scripts can import pack-local `.shared` modules, in source checkouts, global workflows and binary installs. (#3252)
- Script and bash nodes receive `$TYPED_ARTIFACTS_FILE`, a listing of typed artifacts grouped by `output_type` with read errors reported, and `ADOPTED_RUN_DIR` for adopted runs. (#3085, #3418)
- More workflow problems are caught before a run spends money: `output_format` schemas Codex would reject for missing `required` keys, unbound `INPUTS_*` reads in script and bash nodes, and single-quoted `$node.output` references in shell. (#2970, #3084, #3310)
- Provider capabilities declare cost reporting separately from spend-limit support, plus which token, stop-reason, turn-count and model metrics each provider reports. (#3398, #3412)
- `archon <command> --help` and `archon help <command>` print help for that command only. (#3118)
- Run lists in the CLI, API, console and `manage_run` show the nodes currently running. (#3116)
- Delivery pack: `archon-validate` can compare a change, its base and the composed tree, and report a blocking `interaction` when only the combination fails. Triage judges whether an item is a usable contract and applies area labels when launched with `publish`. Deliver repairs an existing pull request when launched on its branch. Implement reads the repository's `engineering.md` when one exists. A late red CI result routes back into one correction round instead of failing the run. (#3059, #3071, #3220, #3224, #3413)

### Changed

- CLI commands write logs to stderr, so stdout carries only the command's output: `archon workflow list --full > out.txt` captures the listing and nothing else. Every command except `archon serve` logs at `warn` by default; pass `--verbose` or set `LOG_LEVEL=debug` for more. `archon serve` still logs at `info` on stdout. (#3444, #3445)
- Workflow definition problems (deprecated or unknown keys, ignored fields, files that fail to load) are no longer logged at `warn` on every discovery. They appear in `archon validate workflows`, `archon workflow list`, the `workflow run` preamble and `/api/workflows`, and are still logged at `debug`. (#3406, #3444)
- `archon workflow status` shows active runs for the current project; pass `--all` for the whole install. `archon workflow list` shows compact descriptions; `workflow list <name> --full` shows the whole one. (#3114, #3121)
- Command suggestions are spelled for the surface showing them: `/archon-workflow …` in Slack, `archon workflow …` in the CLI, `/workflow …` elsewhere. (#3489, #3503)
- `archon doctor` fails on retired or stale Archon skill folders, reports an expired or unreadable Pi credential instead of passing, and labels stored provider credentials `connected (not validated)`. (#3182, #3426, #3500)
- `archon setup` recommends a classic GitHub token, because fine-grained tokens cannot read check runs. (#3425)
- A run's frozen workflow source now lives outside its artifacts directory and is re-verified before every read, and container runs mount the run's artifacts directory read-write. Source and binary builds ship the same bundled packs. (#3131, #3132, #3134, #3301)
- `workflow get --json` lists only a run's reports in `artifactFiles`, with engine bookkeeping counted in `artifactFilesOmitted`. (#3454)
- Run transcripts record idle-watchdog renewals once per burst instead of once per streamed chunk, cutting large transcripts by up to 95%. (#3088, #3456)
- Telemetry sends one startup event per process, one start and one final outcome per run whatever path ends it, the install channel, and the shape of custom workflows (never their names). Crashed chat turns are counted. Telemetry no longer delays CLI exit. (#3256, #3483, #3491, #3497)
- Delivery pack: validation runs the project's gate in a script for up to two hours and reports an interrupted gate as "didn't finish" rather than unexplained red. The review checks the change against the contract's acceptance list. Every reasoning node receives the operator's request. The pack's deterministic scripts are TypeScript. (#3030, #3090, #3296, #3465, #3470, #3511)
- Bun is 1.4.2 across development, CI and Docker images. (#3078, #3210)

### Fixed

- On Windows, detached runs no longer flash a console window for every git and subprocess call. (12875f1d2)
- On Windows, stopping a run's owner waits until its whole process tree has exited, and `archon serve` extracts the web UI from any shell. (#3280, #3487)
- The Docker container no longer crash-loops on start when `~/.gitconfig` holds several `credential.https://github.com.helper` values, as `gh auth login` inside the container leaves behind. With `GH_TOKEN` set, the entrypoint replaces them all with its own helper. (#3401)
- Registering a local checkout, including automatic registration on `archon workflow run`, no longer repoints a same-named project that Archon cloned into its managed workspace, which silently broke other hosts sharing the database. Registration fails with a conflict naming both paths and the `/update-project` fix, and a refused registration leaves nothing behind on disk. (#3403, #3405, #3440, #3442)
- Archon decides whether a path is in its managed workspace by comparing it with the configured workspaces root. On Windows no path was recognized, and lookalike paths such as `~/.archon/workspaces-old/...` were treated as managed and could be hard-reset. (#3441, #3442)
- A worktree whose setup fails (git identity, submodule init or configured file copies) is removed instead of being adopted as ready by a later run. Worktrees are created locked until setup finishes, and a run that finds a locked one refuses it and names the command that clears it. (#3448, #3453)
- Worktree cleanup recognizes squash-merged branches through PR state, judges merges against the remote base branch, and still judges a worktree whose local branch ref is gone. (#3002, #3038, #3476)
- Parallel launches no longer fail on git ref-lock races during workspace sync, repository sync and PR or fork-PR fetches, and concurrent fork-PR launches share one review worktree. (#3087, #3112, #3144, #3159, #3164)
- Resumed runs keep writing to their original conversation, keep the base branch and workflow source they started with across a gate, and show already-completed nodes as completed in Slack and the Web UI. (#3308, #3337, #3458)
- `--supersedes` accepts short run-id prefixes and works on runs that failed before creating an output root. `--adopt` keeps an explicitly chosen workflow source and accepts runs whose isolation environment was created mid-run. Persisted output roots are always resolved inside `ARCHON_HOME`. (#3047, #3070, #3113, #3122, #3221)
- A detached or foreground CLI run resumes its own timed or event wait when the deadline passes, without `archon serve`. A resume that cannot continue suggests the same-branch relaunch command. (#3165, #3316)
- Loop nodes honor their provider, model, tool and timeout settings, and a `loop_group` forwards its model to body nodes. Loop groups in two-level includes run correctly, and sink warnings see include-composed sinks. (#3248, #3284, #3406, #3459)
- Workflows in a symlinked scope root such as `~/.archon/workflows` run instead of reporting "not found", and fixtures in a top-level workflow folder no longer load as broken workflows. (#3233, #3408)
- The console builder flags `$node.output` references inside Markdown code spans, matching the loader. (#3345)
- Providers: OpenCode nodes fail on an unresolved permission request instead of hanging; Pi records usage and cost for every model call, lets its own retries finish inside the node, and works with `manage_run` on Vertex; Pi's model-not-found error names `pi update --models`; Copilot tool failures show their error message; Codex and Claude binary pins give actionable errors, and source installs honor Codex pins. (#3045, #3200, #3299, #3344, #3409, #3414, #3455)
- Node durations in `workflow get --verbose` are correct across daylight-saving changes. (#3343)
- GitHub App auth keeps working through a transient outage of GitHub's installation-lookup endpoints. (#3435)
- Clone credentials for GitHub, GitLab, Gitea and Forgejo stay out of git arguments, persisted remotes, errors and logs. Credentials written to stderr by a successful node are redacted in chat as they are in the transcript. (#3067, #3120)
- The artifact preview API refuses symlinks that escape a run's artifacts directory. (#3163)
- Hashed web assets are served with an immutable cache policy, so a deploy is no longer hidden behind a stale page. (#3424)
- A worktree whose hashed server port is taken starts on the next free port instead of failing to bind. (#3177)
- A bare `reset` in Slack works as `/reset`, and an empty rejection reason over REST records the default "Rejected". (#3181, #3300)
- Delivery pack: a PR merged while its run is still delivering counts as delivered; a delivery that dies after opening its PR is never reported delivered; a failed gate or unreadable check state blocks the ready flip; resuming at the validation gate re-runs validation; `archon-ship` ends cleanly when the work was already delivered. (#3000, #3095, #3100, #3145, #3368, #3473)

### Removed

- The legacy Web UI. The console is the only Web UI, and old URLs and run bookmarks redirect into it. (#3402)
- The experimental `archon-stabilize` workflow. (#3066)

## [0.10.1] - 2026-08-30

**This patch release contains a breaking change.** Built-in model tiers now ship for `claude` and `codex` only. If your install runs `pi`, `copilot`, or `opencode` and you have never configured `tiers:`, bundled workflows will refuse to load until you set them — read the Breaking section before upgrading. Everyone else gets a smaller review bill and four fixes.

### Breaking

- **Built-in model tiers ship for `claude` and `codex` only, at the provider's default reasoning effort.** Tier defaults previously existed for five providers, and the entries for providers Archon does not actively curate pinned third-party model IDs that rot invisibly — a `pi` or `opencode` install silently resolved `small`/`medium`/`large` to models nobody chose. Those entries are gone.

  **What breaks:** an install whose provider is `pi`, `copilot`, or `opencode` and which has no configured tiers now fails at workflow load with an error naming every fix surface. Nothing is silently downgraded and no run starts, so no provider is called and no money is spent — but the workflow does not run.

  **The fix, once:** `archon ai tier set <small|medium|large> <provider> <model>` for each tier, or set them in console AI Settings, or add a `tiers:` block to `config.yaml`. See the configuration reference for the full shape.

  **Codex tiers also changed.** They now resolve to `gpt-5.6-luna` (small), `gpt-5.6-terra` (medium), and `gpt-5.6-sol` (large), replacing the old `gpt-5.5` plus `minimal`/`medium`/`high` effort ladder. That ladder was removed rather than ported: a configured tier replaces the built-in wholesale, so the effort settings only ever survived on installs that never touched a tier. Effort is now an explicit per-tier choice — add `effort` to a tier if codex `large` reasons less than you want.

  `archon setup` now shows what the three tiers resolve to on claude and codex and asks you to confirm, and warns when the selected provider ships no built-ins. Accepting the defaults writes nothing, so future default bumps still reach existing installs on upgrade. Installs with configured tiers are unaffected. (#3007)

### Changed

- The bundled `sdlc` review workflow runs its agent nodes on the `medium` tier instead of `large`. Review is the pack's widest fan-out, so it is where tier spend concentrates. Installs that want deeper review reasoning rebind `medium` or give it an `effort`, rather than the pack hardcoding the top tier. (#3005)

- The seams review lens reports a hand-synced pair — two declarations kept in agreement by nothing but a comment — as an Important finding the moment it exists, instead of waiting for the copies to drift apart. It also traces a discriminant dispatch back to the table that defines it. (#3003)

### Fixed

- The tier-resolution error reached chat users as a generic "Try /reset" because the error formatter length-gated messages over 100 characters. The guidance now survives to the user verbatim. (#3007)

- `archon ai tier unset` claimed the tier would fall back to a built-in default even for providers that ship none. It now names the actual fallback, or says none exists and how to set one. (#3007)

- The console Model Tiers panel hinted "built-in default" for unset rows on providers without built-ins. (#3007)

- SQLite vintage fixtures were stale after the v0.10.0 tag, failing the `schema-upgrade` check on every dev-based pull request. (#3008)

## [0.10.0] - 2026-08-30

This is the largest release since Archon became a workflow engine, and it changes three things you will notice on day one.

**The bundled coding workflows have a successor.** A new `sdlc` pack takes a work item from an open question to a reviewed, CI-green, ready-to-merge pull request, composed from eight reusable primitives instead of one monolithic prompt. The twenty pre-rewrite `archon-*` workflows still run exactly as before, but they have moved to `.archon/workflows/defaults/legacy/`, they now announce their deprecation on every run, and they will be deleted in an upcoming release. Copy the YAML into your own `.archon/workflows/` if you want to keep one.

**Talking to a paused run now means what you said.** Any plain message at an approval gate used to be recorded as an approval — including an objection. The open gate is now handed to the chat agent, which resolves it through confirm-gated `approve`/`reject` verbs: a clear approval approves, a clear objection rejects with your own words as the reason, and an ambiguous message resolves nothing and asks you a question back. The slash commands remain the deterministic path.

**Values stop degrading as they move.** A structured node result now keeps its type through persistence, resume, `with:` bindings, child runs, and fan-out aggregates, and `command:`/`script:` nodes bind upstream values by name instead of passing them through artifact files. Alongside that: workflows can pause durably for a duration, a clock time, or an external event; a run reads its workflow source from a copy it owns rather than from the target repository; a single run can rebind model tiers or load a sparse config layer without touching shared configuration; and `archon workflow wait <run-id>` replaces polling loops.

The CLI also got stricter and smaller. Unknown flags are now a hard error instead of a silent drop, `archon continue` is gone in favour of `--adopt <run-id>`, and the `archon` and `manage-run` skills are replaced by one `archon-cli` skill. Read the Breaking section before upgrading — several previously silent shapes are now load-time errors.

### Breaking

- **A plain message at an approval gate no longer approves it.** While a run was paused at a human gate, any message that did not start with `/` was recorded as an approval — so "no, stop, why is it editing the schema?" resolved the gate as approved, stored the objection itself as the approval comment (and as `$gate.output` under `capture_response: true`), and continued doing the thing the user objected to. There was no interpretation step and no natural-language way to reject. The open gate is now given to the chat agent as context for the turn, and the agent resolves it through the same confirm-gated `approve`/`reject` verbs the slash commands drive: a clear approval approves, a clear objection rejects with the user's own words as the reason, and an ambiguous message resolves nothing and gets a question back. Providers without native tools reach the same verbs over the `archon workflow approve|reject` CLI. Resolving a gate now also continues the run on every chat surface — including `/workflow approve` and `/workflow reject`, which previously told you to "type your response in this conversation to resume" and left the run parked. Deterministic behaviour is still available: use the slash commands. (#2565, #2577)

- **`archon continue <branch>` is removed.** It selected a run by inferring it from a branch name and then injected a hand-assembled prose preamble of git history, PR text, and prior artifacts into the message — a second, hidden continuation route that serialized engine-owned context as a wire format for the agent. Continuation is now identified by exact run id through the central adoption resolver: `archon workflow run <name> --adopt <run-id>`, with prior artifacts reaching the new run as `$ADOPTED_RUN_DIR`. Stale invocations fail from any directory with that pointer, and the continue-only flags are gone. `workflow resume`, `workflow runs --open`, and explicit branch execution are untouched. (#2873)

- **Unknown CLI flags are a hard error.** `archon workflow run` ran with `strict: false` and silently discarded any argument it did not recognize, so a mistyped `--dry-run` still launched a full real run — providers called, worktree created, run row written. Any `-`-prefixed argument the CLI does not recognize now fails naming the offending flag, before anything is created or contacted. Valid invocations, string-option values, and free-text positionals parse exactly as before. (#2778)

- **`interactive:` is now a load-bearing class declaration.** It used to be checked in exactly one place, so `workflow run --detach` and the `manage_run` tool would happily background an interactive workflow that later paused with nobody watching. Now an unattended workflow cannot load with a pause node anywhere in its own DAG, and an interactive workflow is refused by every background-dispatch surface. A workflow that declared the wrong class and got away with it will now fail to load or fail to dispatch. Paused gates gained one drive verb across every surface: `archon workflow respond <run-id> <decision> [text]`. (#2730)

- **A `when:` that compares a whole free-form AI reply to a literal now fails at load.** `when: "$analyze.output == 'BUG'"` invited the model to write `This is a BUG.`, making the byte-for-byte comparison false — the node was skipped with no event and no warning, and the run reached a terminal state looking successful while having quietly done less than the author asked for. Compare a declared field of a structured output instead. The same change teaches `when:` a `$INPUTS.<name>` branch, so a `workflow:` sub-run child can finally branch on an input it could already read. (#2579)

- **A composed workflow runs with the configuration its own file declares.** `include:` used to discard every workflow-level field of the included file with only a warning, so a block declaring `provider: codex` / `model: large` / `effort: high` silently ran on the _parent's_ provider and model, and a block declaring nothing inherited the parent's values instead of resolving from config as it would standalone. `include:` now means "run this workflow here", not "borrow this file's nodes" — so a composed block whose declarations differ from its parent's will now run on its own settings. (#2604)

- **`context: shared` on nodes in the same parallel layer is now a load error.** The executor clears the ambient session cursor before dispatching a parallel layer, so those nodes silently started fresh sessions instead of sharing one. Scalar `context: shared` remains the sequential contract; parallel nodes must name an upstream session with `context: { resume: <upstream-node-id> }` or be serialized with dependencies. The rule is structural and applies even when sibling `when:` conditions are mutually exclusive. Workflows that previously got a silent fresh session now fail to load with migration guidance. (#2785)

- **Reading a failed producer's output now throws, everywhere.** A consumer joined past a failed producer through `trigger_rule: all_done` could read that producer's stale last-completed text as if it had succeeded — one observed run flipped a PR to ready on an unreviewed commit while the workflow itself reported `failed`. All four readers — `when:` conditions, inline `$node.output` substitution in `prompt:`/`bash:`/`command:` bodies, plain `with:` values, and the `{ from, if_skipped }` binding directive — now throw uniformly when the referenced producer's state is `failed`, fielded or not. A workflow that was quietly depending on that stale value will now fail loudly at the consumer. (#2710, #2719)

- **Fan-out aggregates are single-encoded.** A fan-out node's `$<id>.output` array used to hold each structured child's result as a JSON _string_ — `["{\"v\":1}"]` — forcing collectors to parse twice. A completed child's element is now its logical result value (`[{"v":1}]`); children whose output is plain text still contribute the exact raw string they always did. Because a structured child's slot is now an object, the `join: all_done` failure marker gained a reserved discriminator: a failed/cancelled child's slot is `{ archon_failed: true, error, status }`, and collectors should check `archon_failed === true` rather than the presence of `error`/`status` — a child whose own schema declares those two fields is a result, not a failure. A collector that parsed elements a second time should now parse the aggregate once. (#2637)

- **`effort:` is the one way to ask for more reasoning, on every provider that has one.** Reasoning depth had two workflow-level spellings — cross-provider `effort:` and Codex-only `modelReasoningEffort:` — and an author had to know which one their node's provider wanted, even though the provider can be decided by a tier or an `@alias` rather than written in the YAML. Codex now reads the node-level `effort:` field and translates it internally, the way Claude, Pi and Copilot already did, so `effort:` applies everywhere and can be set per node. Its vocabulary widened to `minimal | low | medium | high | xhigh | max` — the union of what the providers accept — and a provider clamps a rung its model does not offer to the nearest one it does (`max` → `xhigh` on Codex and Copilot, `minimal` → `low` on Claude and Copilot; Pi accepts all six unclamped), so `effort: max` means "as deep as this model goes" whichever provider a node resolves to. Two side effects worth knowing: a Claude node can now ask for `xhigh`, which its SDK has supported for a while and Archon never exposed; and a tier or `@alias` carrying `effort` now reaches Pi and Copilot, where it was previously dropped. Workflow-level `modelReasoningEffort:` is deprecated and is now translated into `effort:` when a workflow is loaded, with a warning naming what it became. Two consequences the warning also states: because `effort:` is cross-provider and the old field was Codex-only, a workflow declaring it now applies that depth to its **non-Codex nodes too**, where it previously applied to none; and declaring both keeps `effort:` and drops the old field. `assistants.<provider>.modelReasoningEffort` in `.archon/config.yaml` is a different setting and is unaffected. (#2556, #2581)

- **A run no longer copies `.archon` into the target checkout.** Archon used to copy the whole `.archon` tree into the worktree so a run could find its commands and scripts, which carried `.archon/.env` and cross-run `state/` along with it and overwrote the target's own tracked files, dirtying `git status`. A run now freezes its own `.archon/{workflows,commands,scripts}` into its artifacts at start and resolves from there; the target receives nothing. Anything that relied on those files appearing in the target checkout must read them from the run's own source instead. A run's executable source cannot change once the run has started — resume executes what the run began with, and the next fresh run picks up authoring edits. (#2660)

- **The bundled `archon` and `manage-run` skills are removed.** They taught the pre-campaign authoring model, hardcoded a workflow-name-to-intent table that the sdlc pack invalidates, and duplicated run-control content across two install targets. One `archon-cli` skill replaces both — a router plus five capability folders (running-workflows, manage-run, setup-and-config, authoring-workflows, prompting-mistakes) — installed to `.claude/skills/archon-cli/` and `.agents/skills/archon-cli/`. It also covers the surfaces the old skills never mentioned: `--model`, `--config`, `workflow respond`, `workflow test`, `doctor`, and the `ai auth`/tier commands. (#2812)

### Added

- **An `sdlc` workflow pack: from an open question to a reviewed, ready-to-merge PR.** Eleven workflows — eight reusable primitives compose into `fix` (check the current truth, optionally plan or investigate, then deliver through implementation, draft PR, bounded review/correction convergence, project validation, CI wait, and ready-for-review handoff), plus two problem-class compositions, `upkeep` for dependency and advisory currency and `stabilize` for flaky-test elimination, reusing the same assess → gate → deliver template. This pack is the reference implementation the legacy `archon-*` workflows no longer are. (#2627)

- **Between-run continuation: adoption, `$ADOPTED_RUN_DIR`, and an open-work inbox.** An unattended run that ended mid-goal used to leave its branch, worktree and artifacts unreachable by any follow-up — no queryable record of what a terminal run left behind, no way for a new run to continue from it, no way to list runs whose work is still unclaimed. `workflow run <name> --adopt <run-id>` now continues from a prior terminal run's branch and worktree, the prior run's artifacts reach the new run as `$ADOPTED_RUN_DIR`, and unclaimed work is listable. (#2792, #2747)

- **`archon workflow test` runs a package's declared dry-run fixtures.** Every bundled package ships fixture files that nothing executed, so running a fixture matrix meant hand-rolling a shell loop that reconstructed each invocation from prose header comments — one such loop silently dropped its `--dry-run` flags and launched sixteen unintended real runs. `workflow test [<pack-or-workflow>] [--json]` discovers declared fixtures, runs each as a genuine dry run, and reports per-fixture pass or fail. (#2793, #2772)

- **Workflows can pause durably for time and events.** A workflow can wait on a duration, an absolute time, or a bounded external event without holding a provider or subprocess slot open. The database owns suspension and resume claims, so process restarts and competing scanners cannot reset a wait, duplicate a continuation, or falsely complete a run; the server resumes runs that come due. Quota-window failures can opt into the same bounded continuation path (off by default). This does not add start triggers or a generic webhook bus. (#2779)

- **A composed block can fan out inside the parent run.** An `include:` node now accepts `fan_out:` (#2512, #2795). Where a `workflow:` node with `fan_out:` gives every item its own governed child run — its own row, artifacts, cost line and gates — an `include:` node with `fan_out:` repeats the statically named block once per item _inside this run_: one `workflow_runs` row, instance-qualified parent events, bounded parallelism, and input-ordered aggregation into `$<id>.output`. Load time resolves and validates the full static block and its packaged resources; runtime decides only its width. The required `as:` binding delivers each item through the block's declared `$INPUTS`, and `returns:` selects each instance's value. The first content-addressed instance snapshot is durably persisted before scheduling and stays authoritative on resume; completed inner nodes are reused, ambiguous started-without-terminal work blocks automatic replay, and aggregate rows cannot double-count cost. Gates and isolation remain invalid inside this in-parent shape, checkout mutation is rejected before spend when concurrency would be unsafe, cancellation stops new items from starting, and loop iteration identity keeps engine-managed artifacts distinct. Existing `workflow:` fan-out behavior is unchanged.

- **Workflow values keep their type across every boundary, and command/script nodes bind them by name.** A structured node result used to be faithfully typed only inside the run that produced it: persistence kept the text, a cold resume re-parsed it, every `with:` value was a string, and a command file or named script could only receive an upstream VALUE through an artifact file the producer wrote and the consumer re-read. Now the logical value rides along everywhere. `node_completed` events persist it beside the text and resume rehydrates it, so a resumed run's `$node.output.field` reads are identical to a fresh run's. `with:` maps and `inputs:` defaults accept any JSON value — `flag: true` reaches the child as a boolean, not `"true"`. A child run's terminal structured value threads back typed to its parent. And `command:`/`script:` nodes accept their own `with:` map, binding upstream values by name through the surfaces those bodies already read (`$INPUTS.<name>` in a command file, `INPUTS_<UPPER_SNAKE>` env vars in a script) — with an explicit `{ from, if_skipped }` form for reading across a skipped branch at an `all_done` join, so a mutually-exclusive-branches join no longer needs a touch-file latch. Bindings fail loudly: an unknown or non-upstream producer is a load error, and a skipped producer without `if_skipped` fails the node naming the fix — never a silent empty string. (#2637, #2692)

- **A loop can terminate on a validated field instead of a string match.** A `loop:` node now accepts `output_format`, and `loop.until_field` names a declared boolean in that schema whose `true` ends the loop. Completion that is genuinely the model's judgment — "is the backlog empty?" — becomes a schema-validated value rather than a sentinel the model could emit by accident while reasoning about its own criteria. The name must be declared, listed in `required`, and typed `boolean`, all checked when the workflow loads, so a typo fails immediately instead of looping to `max_iterations` and reporting the wrong cause. Termination is strict: `true`, never `"true"` or `1`. A loop's structured output also becomes readable downstream — `$loopId.output.field` gets the same strict access every other producer enforces. Per-provider behavior matches every other node: enforced decoding on Claude/Codex/OpenCode, and on Pi/Copilot an invalid payload is re-asked up to three times _within the same iteration_ before the node fails rather than degrading into another iteration. `until_field` is deliberately not offered on `loop_group`, where a body node's `output_format` plus `until_bash` already expresses it. (#2563, #2588)

- **Gate nodes produce structured decision output.** A gate that declares `approval.decisions:` resolves with ordinary `{decision, text}` output the moment a human responds, readable via `$<gateId>.output.decision` / `.text` through the same `when:`/substitution wiring every other node uses. Authors wire a rejection's rework path as an explicit `when:` edge instead of relying on the engine's private `on_reject` template. Opt-in: a gate that does not declare decisions behaves exactly as before. (#2721, #2707)

- **A gate can terminate a `loop_group` body.** Load-time guidance and runtime pause/resume make a gate inside a group body work end to end, including restoring `$LOOP_PREV` body outputs on interactive resume. (#2749, #2750)

- **`archon workflow wait <run-id>` blocks instead of polling.** A run started outside a chat thread — `--detach`, the HTTP API — reaches a state it will not leave on its own and nothing told the launcher. `wait` blocks until the run finishes or parks on an unresolved human gate, then prints what it needs. Paired with the `--detach --json` acknowledgement now carrying `runId`, launch-then-wait is expressible end to end, and polling becomes a diagnostic rather than the orchestration contract. (#2872, #2914, #2923)

- **A run can rebind model tiers and aliases without editing shared config.** `--model large=openai/gpt-5.6` changes only `large`; `medium`, `small`, aliases and literal model pins keep their existing resolution. Available on the CLI, the HTTP JSON and multipart APIs, and the workflow console. (#2784)

- **A run can load a sparse config layer.** `archon workflow run x --config ./config.minimax.yaml` applies a file as a run-scoped layer for one fresh run and its descendants — it survives continuation without re-reading caller input, never leaks plaintext config secrets, and rejects a key that cannot affect that run. HTTP callers can supply the same validated layer as inline content. (#2790)

- **A node can resume a named upstream AI session.** Session continuity used to be a single mutable cursor, so a fresh or parallel AI step erased the ability to return to an earlier conversation lineage. Command and prompt nodes can now declare `context: { resume: <upstream-node-id> }` to fork that exact completed upstream session, including after a process restart. Named resume never mutates the source session and never degrades to a fresh, missing, or different-provider one. (#2643)

- **A workflow can declare its own success verdict.** `outcome_field`, declared relative to `returns`, exposes `outcome: succeeded | failed | null` durably beside lifecycle status — so a valid `{ "green": false }` no longer has to appear as `status: completed`. Status remains the sole owner of terminality, resumability, cancellation, filters, telemetry, and CLI exit behavior. (#2652)

- **A run reads its workflow source from a copy it owns, and `--workflow-source <path>` runs an uncommitted workflow against another checkout.** A workflow authored in checkout A and run against worktree B used to look for `B/.archon/...` and find nothing, so running an uncommitted workflow against a separate target meant committing and merging it first. (#2660)

- **The run transcript records what each node and the run cost.** `node_complete` rows carry `cost_usd`, and the `workflow_complete` row carries run totals as `cost_usd` and `tokens`, so reconstructing spend from `~/.archon/workspaces/<project>/logs/<runId>.jsonl` no longer means pricing four token axes by hand — `tokens.input` is gross prompt input, with cache reads and writes as components of it, which is the part that was easiest to get wrong. (#2676)

- **The engine retains what every exec node printed.** Every deterministic subprocess the engine runs — `bash:` nodes, `script:` nodes, and `until_bash` probes in both loop variants — writes one `exec_output` row into the run's transcript, on success and failure alike, so evidence of what an irreversible action actually did survives the run. (#2983)

- **`--detach` works on the control verbs.** `approve`, `reject`, and `resume` used to host the executor in the calling shell, so a reaped shell left the run wedged mid-resume — decision recorded, workflow never continued. The parent now validates read-only and spawns a detached child that owns every state mutation in its own process group. (#2204)

- **Reusable blocks can repeat inside loop groups.** The loader rejected `include:` inside a `loop_group` body, so authors duplicated the block or manually unrolled a fixed number of rounds. A block included in a group body now expands during discovery and its namespaced nodes execute on every iteration; the executor still receives a fully resolved static graph. (#2641)

- **Sparse dry-run fixtures.** `--stubs-init <path>` writes a complete schema-aware fixture, and `--default-stubs` lets a dry run supply only the load-bearing overrides instead of an explicit stub for every reachable flattened node. Explicit stubs always win, generated structured values validate against `output_format`, and strict missing-stub coverage stays the default. (#2639)

- **`mutates_checkout: false` is enforced.** A node could declare itself read-only and still dirty the working tree, silently corrupting later nodes' assumptions. A node that declares it and then modifies the tree is now rewritten to a `failed` result naming the node and the paths it touched, surfaced through the standard `node_failed` event. Nodes without the declaration behave bit-identically. (#2789)

- **A workflow that declares required inputs can be run directly.** Declaring an input a workflow actually needs used to make it uninvokable — `assertWorkflowInputsSatisfiable` refused every top-level run, calling it "a reusable block" only `include:`/`workflow:` could call, so a workflow became callable-only at exactly the moment it became worth composing. (#2560)

- **A dry run resolves declared inputs like a real run.** A workflow declaring `inputs:` could not be simulated at all — the simulator resolved no `$INPUTS.<name>` on any surface and the CLI rejected `--dry-run` with `--input` outright, so every signature-carrying workflow failed its dry run while the identical real run worked. A workflow with defaulted inputs now dry-runs green with no flags, and `--dry-run --input name=value` binds values visibly in the trace. (#2615)

- **Every compiled Archon invocation records its own path and version** in `<ARCHON_HOME>/install.json`, so GUI and service consumers can find the executable without inheriting a login shell or guessing an install path. Explicit consumer configuration stays authoritative, and source/Bun runs never claim the record. (#2409)

- **Pi falls back to the operator's own default model** when neither the workflow node nor `assistants.pi.model` names one, mirroring how the standalone `pi` CLI behaves and keeping Archon free of any hardcoded vendor model. (#2383)

- **`workflow test` can target a whole pack**, by name (`sdlc`) or directory path (`.archon/workflows/sdlc`), matching what `--help` already documented. (#2864)

- **Failed `script:`/`bash:` diagnostics include stdout.** Node errors carried only stderr, so a well-behaved script that printed its failure context to stdout reported "no diagnostic output" and the operator had to re-run it by hand. Both stream tails are now included. (#2865)

- **SDLC delivery gained CI-aware correction rounds, five attributable review lenses, and run-owned PR identity.** Each correction round now opens by reading the concluded check state for the run's own PR, so a failure CI can prove in minutes feeds the fixer instead of surfacing an hour later as a dead run (#2985). Full reviews always run code, seams and tests, with errors conditional and docs automatic for shipped-documentation changes, every finding carrying its contributing lenses (#2904) — and the simplify lens returned with a values frame, a stronger tier, and the ability to block a merge on a proved simplification (#2917). Public PR actions proceed only when the checked-out branch and GitHub PR head match the PR record the run created, rather than rediscovering a PR from ambient branch state (#2950). Terminal reports now surface validated out-of-scope discoveries (#2887), reviews continue from prior findings (#2863), and delivery stays inside its accepted work order (#2855).

### Changed

- **A loop no longer has to invent a completion signal it doesn't use.** `until:` and `until_bash:` are now _at least one of_ rather than `until:` unconditionally, so a loop whose completion is deterministic declares only the check — and then has no prose-matching path at all, which is the point: a sentinel the model happens to emit while reasoning about its own exit criteria can no longer end the loop early. Every existing workflow still loads, and no loop's completion verdict changes. What does change: a `loop:` node now skips `until_bash` on an iteration another channel already completed, matching what `loop_group:` has always done — so a side-effecting check runs one time fewer. (#2563, #2583)
- Provider SDKs moved forward: Claude Agent SDK 0.3.247 (#2831), Codex SDK 0.150.1 (#2834), Pi SDK 0.84.2 (#2762). (#2642) also brings Codex configuration handling up to date.
- `Node` is now a discriminated union by body kind, and the failed-producer guard holds by construction rather than by check. (#2716, #2728)
- All five gate pauses share one persist helper, and template traversal is centralized. (#2711, #2936)
- Pi SDK also moved to 0.84.3 (#2832), and dead validation-result parsing was removed after losing its only production caller (#2569).
- Renovate replaces the Dependabot updater, which cannot read `bun.lock`. (#2681)
- Generated web API types are verified in CI. (#2931)
- Project guidance is durable and lives at canonical paths: `.archon/direction.md` is the direction doc (#2773), `.archon/engineering.md` is the engineering-craft sidecar (#2900), and `AGENTS.md` is the agent-guidance channel (#2838). Recorded decisions cover runtime repetition of static bodies (#2636), governed child workflows owning their AI policy (#2638), where Archon stands on isolation (#2661), keeping bash and script execution separate (#2727), destructive verification against scratch databases (#2894), and correcting proved simplifications on the change rather than deferring them (#2913).
- Docs: the schema parity guard's precedence pinning is now stated honestly (#2592), plus recipes for Pi web search and MCP through your own extensions (#2776), previous-loop output conditions (#2951), a warning that hard-deleting a conversation cascades away its runs (#2956), a version disambiguation page (#2023), an explicit AI-bot allowlist in `robots.txt` (#2065), and JSON-LD structured data (#2068).

### Deprecated

- **The twenty pre-rewrite bundled workflows are deprecated and will be removed.** All `archon-*` defaults moved to `.archon/workflows/defaults/legacy/` and carry a new declared `deprecated:` field. Every run announces at the invocation surface — CLI stderr, chat and web message, durable trace event — that the workflow will be removed in an upcoming release, and names both exits: switch to the `sdlc` pack, or copy the YAML into your project or global `.archon/workflows/` to keep using it. Behaviour is otherwise identical: same filenames, same routing, same execution, same output, and the notice never blocks a run. Nothing is deleted in this release. (#2833, #2781)
- **An undeclared native pause node infers `interactive: true` for one release.** The load-time class check (#2730) would otherwise have made every workflow written before the class declaration existed a hard load error, including ones that only ever ran in the foreground and were never unsafe. `parseWorkflow` now infers the class for the rest of that parse and warns once per file in the log plus on every load through `parseWarnings`. Declare `interactive:` explicitly — the grace period ends in an upcoming release. (#2736)
- Workflow-level `modelReasoningEffort:` is deprecated in favour of `effort:` and is translated at load time with a warning. See Breaking. (#2556)

### Removed

- `archon continue` — replaced by `workflow run <name> --adopt <run-id>`. See Breaking. (#2873)
- The bundled `archon` and `manage-run` skills — replaced by `archon-cli`. See Breaking. (#2812)
- The SDLC review-target preflight, in favour of a written guard rule (#2969), and the delivery tail's leftover machinery, with the checks-gate recovery named explicitly (#2988).

### Fixed

- **A run records what it spent even when it fails or is cancelled.** Cost and token totals were previously written only on the success path. (#2608, #2694)
- **A failed terminal status write now fails the run.** Terminal status writes were best-effort, so a failed `completeWorkflowRun`/`failWorkflowRun` could let a finished execution return normally while its row stayed `running` — the run looked live, held its worktree lock, and hid the failed write. (#2921, #2837)
- **Rejecting an approval gate to termination now writes a `workflow_cancelled` event.** The reject path that ends a run flipped the run row to `cancelled` while recording only the `approval_received` audit row, so the durable event log had no terminal transition for a whole class of cancellation — anything reading events rather than the run row silently missed it. The cancellation event is now written in the same transaction as the status flip, matching every other terminal writer, and carries the gate's step name with `reason: approval_rejected`. The rejection text itself stays on the `approval_received` row where it always was. (#2906, #2912)
- **A terminal workflow run can be adopted on SQLite again.** `workflow run <name> --adopt <run-id>` crashed with `createdBefore.toISOString is not a function` on the default SQLite database before creating the continuation run. SQLite stores every workflow-run timestamp as TEXT (UTC "YYYY-MM-DD HH:MM:SS") while the `WorkflowRun` type declares them `Date` — normalization parsed only metadata, so `resolveWorkflowAdoption` handed that raw string to the estate-ownership lookup's cutoff comparison, which calls `.toISOString()`. The row normalizer now hydrates `started_at`, `completed_at`, and `last_activity_at` into real UTC dates for both dialects, preserving the rule that an adopted environment must satisfy `environment.created_at <= run.started_at`. (#2845, #2847)
- **A chat command with leading whitespace is now recognized as a command.** `handleMessage`'s slash-command checks tested the raw inbound message. Slack and Discord already hand it pre-trimmed as a side effect of their bot-mention-stripping regexes, but Telegram, the CLI, and direct API callers pass the message through untouched, so a leading space (e.g. `"   /workflow list"`) silently fell through to the AI instead of running deterministically. Command detection is now anchored to the trimmed message start; the raw message is unchanged everywhere else. (#2547)
- **An explicit `effort:` on a Codex node no longer cancels its tier's reasoning depth.** A node combining a model tier that carries `effort` with its own `effort:` ran with no reasoning effort at all — the explicit value suppressed the tier's, then went to a field Codex did not read. Such a node ran shallower than the same node with the `effort:` line deleted. (#2556)
- **`/reset` is now a real escape hatch.** It used to deactivate the AI session and leave the conversation's execution binding (`cwd` + `isolation_env_id`) and every resumable run untouched, so the next message still resolved to the prior worktree and could silently continue a stale `paused`/`failed` run with its old arguments and completed nodes. `/reset` now nulls the binding and abandons each resumable run tree through the shared abandonment pipeline, preserving `codebase_id` (detaching the project is `/setproject none`'s job) and atomically limiting every reset cancellation to `paused`/`failed` rows. `pending`/`running` work is never touched — those rows may belong to another process entirely. Session, run, and binding cleanup failures are isolated and reported; an incomplete reset asks the user to retry instead of promising that the next message starts fresh. (#2291, #2731)
- **Rate-limited and silently-dead provider streams retry patiently.** A node's own short `maxRetries` exhausted within seconds while the provider's load-shedding window is minutes-scale, and loop iterations had no transient retry at all — one 429 killed the whole loop node. Rate-limited failures now retry up to five times with a flat ~45s ±50% jitter backoff, and loop-node AI iterations survive transient errors, including silent stream death, under the same policy. FATAL failures still fail immediately. (#2798, #2706)
- **`output_format` declared on a `workflow:` node is validated against what the child actually returned**, before any `node_completed` row is written — a schema-mismatched child used to pass silently, with downstream `.field` reads failing late or resolving a declared-but-absent field to `''`. (#2788)
- **A dry run no longer writes inside the simulated repository.** `ARTIFACTS_DIR`/`STATE_DIR` pointed at `<cwd>/.archon/dry-run/`, so every simulation left untracked residue in the user's repo — and nothing created those directories, so a bash node's redirect into `$ARTIFACTS_DIR` failed while the node still reported success, surfacing as a confusing failure two nodes downstream. Simulations are now hermetic. (#2620, #2619, #2617)
- **A transient project-identity lookup failure no longer permanently pins a run's `output_root`** to the `_cwd/<basename>` fallback; a faulted resolution is stamped `metadata.identity_unresolved` so it is distinguishable from a genuinely unregistered project. (#2304)
- **`workflow status` rejects a run ID** instead of misreading it, and `workflow events` accepts run-ID prefixes. (#2625, #2626)
- **A cached prior-success node is invalidated when a dependency re-ran**, so a resumed run cannot reuse a result computed from stale inputs. (#2705)
- **A resumed run's completed nodes no longer report as skipped.** (#2975)
- **A failed `loop_group`'s binding now fails its consumer** instead of handing over the last completed iteration's text. (#2710)
- **Loop artifacts and raw output are preserved per iteration and across resume**, and interactive `loop_group` resume restores `$LOOP_PREV` body outputs. (#2647, #2649, #2750)
- **Loop-group checks can read body outputs**, bash `loop_group` body nodes receive `$LOOP_USER_INPUT`, loop gates name the actual completion channel, `until_bash` fails on unavailable output refs, quoted loop-group output refs warn, and a `loop_group` warns when its pause escalation cannot reach a nested interactive loop. (#2630, #2733, #2635, #2808, #2811, #2754)
- **Silent loop watchdog retries are gone.** (#2902)
- **A wait-terminated `loop_group` no longer completes on a still-pending probe.** Node-output values in `bash:` and `until_bash` are already shell-quoted, so a hand-quoted comparison compared the wrong thing; the quoted-ref warning above (#2811) now catches the authoring shape that caused it. (#2799, #2794)
- **A staged source capture is adopted at the rename site**, so a failed rename inside `executeWorkflow` no longer orphans the staged directory under `~/.archon/staged-source/` until the hourly sweep reaps it — now portable to Windows. (#2758, #2755, #2690)
- **Composition fixes:** skipped composed blocks stay airtight (#2628), nested `include:` input bindings are preserved (#2634), and a composed `command:` node keeps its own `with:` binding (#2981).
- **Dry-run tolerates a missing stub on an `all_done` join and on an `all_done` loop node.** (#2958, #2979)
- **A faulted codebase lookup no longer pins a run to an empty fallback location.** (#2720)
- **Oversized output spills are isolated per run**, and `script:` node output is capped and resume-safe on both runtimes. (#2640, #2732)
- **Adopted runs stay on their original branch.** When an adopted run's worktree had been cleaned up, Archon treated its branch as ancestry for a new generated branch, splitting continuation from the existing pull-request branch. Explicit adoption now reuses the prior worktree or rematerializes the exact historical local branch, and one persisted `working_path` is the mutable checkout for every agent, bash, script, source-capture, resume, and audit path. (#2809)
- **`--adopt` accepts run-id prefixes.** (#2948)
- **A detached run that fails fast is not reported as a launch failure.** (#2925)
- **Detached workflow runs can actually be stopped.** (#2766)
- **A Windows cancel no longer fails for a run whose process tree already stopped.** (#2953)
- **`archon serve` can no longer hang extracting the web UI on Windows.** (#2928)
- **A folder project registered by the CLI is found again by every other command.** On Windows, a project registered by `workflow run --folder` was stored under a different string than the lookup asked for, so `workflow get`, `wait`, `cancel`, `runs`, `resume`, `approve` and `reject` all refused with `Error: Not in a git repository` — which was never true. (#2929)
- **Linked worktrees keep their registered project identity.** (#2633)
- **Explicit worktree branch names are preserved.** (#2930)
- **`/worktree remove` refuses to destroy a worktree owned by a live run**, `--force` included, matching isolation cleanup. (#2919)
- **Isolation cleanup is pinned by live runs, not conversation history.** (#2879)
- **`archon complete` works after a squash merge and for never-pushed branches with no unique commits.** A GitHub-deleted branch ref was treated as unpushed work, and a branch byte-identical to its base was treated as a blocker; both forced `--force` on an operator just cleaning up. Cleanup still only proceeds when the content is proven to be on the default branch, and an unverifiable case still fails closed. (#2949, #2433, #2703)
- **HTTP approve/reject/resume now advance CLI-launched runs.** (#2712)
- **The web adapter persists message category, matching the CLI.** (#2701)
- **Streaming run logs stay pinned to the tail**, unrecognised workflow sources are surfaced verbatim, and builder node reference validation matches the engine. (#2655, #2717, #2631) The builder also stopped rejecting `when:` conditions the engine accepts (#2591), settled on one definition of a node id — its previous four copies used `\w`, which excludes the hyphen and so validated none of the hyphenated node ids the bundled workflows actually use (#2570) — and the chat UI now reads the server's message category instead of guessing from a leading emoji, which had made the live view and the reloaded conversation disagree (#2571).
- **`manage_run`'s reject action, `workflow reject`, and the Slack reject button all default empty text to `Rejected`** instead of recording an empty reason. (#2739, #2741)
- **A chat turn is refused when its worktree or project directory is gone**, rather than silently resolving somewhere else. (#2551, #2665)
- **`/reset`, cancellation, and adoption no longer inherit the previous gate's cache tokens**, and a partial cache total is reported as a floor instead of withheld. (#2675, #2671, #2654)
- **Pi loads native project guidance**, and invalid Pi model references are reported clearly. (#2839, #2918)
- **Codex OAuth refresh errors route to Codex auth guidance** rather than a generic failure (#2702), bare `401`/`403` no longer match Claude's auth patterns (#2743), malformed stored OpenAI OAuth expiry is rejected (#2775), and GitHub Copilot subscription login no longer hangs on the enterprise-domain prompt (#2770).
- **Claude tool-scoped hook activity appears in the audit stream.** `buildBaseClaudeOptions` omitted `includeHookEvents`, so the SDK suppressed `hook_started`/`hook_response` frames for every hook type except SessionStart and Setup — a node-level PreToolUse hook that denied Bash was invisible to the audit stream. (#2723, #2324)
- **`console.log` is piped through `writeStdout`**, so a slow reader gets the whole payload. (#2704)
- **`workflow test` reports load errors, resolves paths from the caller's cwd, and suggests only workflows that carry fixtures.** (#2920, #2952, #2862)
- **Exec-code fixtures execute in a scratch worktree, not the caller's tree**, and keep `PWD` there. (#2861, #2932)
- **`SqliteAdapter` finalizes prepared statements so `close()` releases the database file.** (#2878)
- **The nothing-to-resume fallback captures fresh source.** (#2700)
- **Running `validate` with a nested worktree no longer fails**, and cold lint stays within Node's default heap. (#2658, #2858)
- **The reported workflow path is derived once, with forward slashes.** (#2957)
- **SDLC pack corrections:** red-cause gating, failed-run discoveries and lens-gate re-evaluation (#2942); a `red_cause` schema Codex rejected, which killed every deliver run at the first turn (#2944); a correction round with nothing left to change no longer kills the delivery (#2977); the delivery tails report the PR from the run's record rather than the checkout (#2980); optional reviews follow the classified scope (#2840); the delivered-fixture bar is restored after the review-complete join (#2867); and `archon-fix-issue` stops asking questions nobody can answer (#2257).
- **Test-suite and CI stabilization.** Roughly two dozen changes removed wall-clock dependence, accidental subprocesses, real database opens, and temp-directory cleanup races from the suites, and added SQLite upgrade verification against every released schema vintage. (#2823, #2824, #2826, #2852, #2853, #2854, #2866, #2874, #2876, #2877, #2881, #2883, #2886, #2911, #2915, #2916, #2922, #2943, #2984, #2685, #2829, #2903, #2880, #2987, #2402, #2603, #2605, #2780)

### Security

- **Credentials are redacted from container exec failures.** Container-isolated deterministic nodes pass environment variables through `docker exec -e NAME=value`, and on failure Bun includes the command and subprocess output in the rejected error — so a credential echoed in argv, stdout, or stderr could reach workflow events, platform messages, and detached-run logs. Deterministic subprocess failures now redact every exact Archon-delivered credential value from `message`, `stack`, and `cmd`. (#2431)
- **`ws` pinned past two advisories** covering the hoisted `8.19.0` that `discord.js` uses for its live gateway socket, including a high-severity memory-exhaustion DoS reachable from remote frame traffic on any install running the Discord adapter. (#2659)
- **Better Auth upgraded to 1.6.30** from a `~1.6.22` floor, clearing the full listed advisory set; PostgreSQL users and sessions survive the upgrade and unauthenticated protected `/api/*` requests still return 401. (#2765)
- **Pi SDK 0.84.2** clears the vulnerable `undici@8.5.0` (six advisories, one high) that the old pin held under `pi-coding-agent`. (#2762)
- **`sharp` bumped to the patched 0.35.0 line**, clearing the libvips advisories the docs build's image pipeline inherited. (#2752)
- **Custom Pi providers resolve their configured keys and headers from project/request env** through Pi's own provider contract, instead of being handed the full merged env — which would have let a custom provider select credentials Archon injected for another provider or for GitHub. (#2656)

## [0.9.0] - 2026-08-17

Workflows become properly composable: a workflow can now declare the arguments it takes and the result it returns, ship as one self-contained folder, and be simulated end to end without contacting a provider. Alongside that, a workflow node's capabilities become what its YAML declares rather than whatever happens to be configured on the operator's machine — see Breaking before upgrading.

### Breaking

- **Claude workflow nodes no longer inherit ambient skills and MCP servers.** A Claude node now sees exactly the skills and MCP servers its YAML declares, plus the native tools Archon injects for the run. User, project, and plugin MCP configuration on the operator's machine no longer reaches workflow nodes: a node that relied on an ambiently configured server must declare it with `mcp:`, and one that relied on an ambient skill must list it under `skills:`. Declared skills are now also checked before spend — a skill that is installed but unreachable from the node's enabled `settingSources` fails up front instead of silently going missing, while built-in and plugin-qualified (`plugin:skill`) names warn and are left for the SDK to resolve. Direct Claude chat, `CLAUDE.md`, and built-in, filesystem, and inline agents are unchanged. (#2535)
- **An included command body must resolve, and may only reference its own workflow.** `command:` and `loop.command` files inside an `include:` block are now resolved, validated, namespaced, and input-bound during load-time composition, recursing through nested `loop_group` bodies. Two previously tolerated shapes now fail: a body that references a node id outside the included workflow (it could bind whatever the caller happened to have) is rejected, and a body that cannot be resolved or read fails a fresh execution instead of warning and being skipped. Declare an input and pass it with `with:` instead of reaching outward. A paused loop still resumes from its persisted prompt snapshot even if its command file is later deleted. Included command bodies gained the other half of this trade: they can now use `$INPUTS.<name>`, which Phase 1 rejected outright. (#2534, #2532)

### Added

- **Workflow signatures — `inputs:`, `returns:`, and `with:` on sub-runs.** A workflow can declare the named arguments it accepts and which node's output is its result, and a `workflow:` sub-run node can bind those arguments by name with `with:` instead of passing a single opaque `input:` string. Values arrive as `$INPUTS.<name>` in prompts and command bodies, and as `INPUTS_<UPPER_SNAKE>` in `bash:`/`script:` node environments. Missing required inputs and undeclared arguments are rejected before any worktree, clone, or provider cost, and `returns:` gives a stable author-chosen result channel in place of guessing the terminal sink. Workflows without `inputs:` keep their existing passthrough behavior byte for byte. (#2523)
- **`archon workflow run <name> --dry-run` simulates a workflow without spending anything.** An in-memory simulator walks the DAG — routing, `when:` conditions, strict `$node.output` references, gates, and loops — and prints a deterministic human or `--json` trace. No provider is contacted and nothing is persisted: no run row, events, sessions, or worktrees. Node outputs can be stubbed, approval behavior chosen, and code nodes actually executed with `--exec-code` (they are stubbed by default). (#2530)
- **Packaged workflows — one folder holds a workflow and everything it uses.** `.archon/workflows/<pack>/<workflow>/` is discovered as a package in both repo and home scope, and bare `command:` / `script:` references in that workflow's YAML bind to its own `commands/` and `scripts/` directories instead of the shared trees. Copying a workflow to another repo is now copying one folder rather than a scavenger hunt across three. Packaged resources are embedded in binary builds, and the Web API's workflow GET/PUT/DELETE lifecycle preserves the layout. Flat and one-level grouped YAML layouts are unaffected. (#2528)

### Changed

- **Codex workflow nodes no longer advertise ambient skills automatically.** Workflow commands and prompts now invoke installed Codex skills explicitly with `$skill-name`, an empty `skills: []` declaration is valid, and unsupported YAML fields warn honestly instead of implying support. Direct Codex chat is unchanged. This is a behavioral guard rather than filesystem isolation, and Codex MCP configuration remains additive to ambient servers. (#2498, #2533)
- **A malformed `settingSources` entry can only narrow Claude's scope, never widen it.** An unrecognized entry previously left the key unset, falling through to the permissive `['project', 'user']` default — so `settingSources: [projct]`, written to lock a node to project scope, silently granted full user-scope ambient access. Unrecognized entries are now dropped and logged, and workflow validation shares one parser with execution so the two can no longer disagree about a node's effective sources. (#2535)
- **Agent instructions live in one file.** `AGENTS.md` — which Codex, Pi, and OpenCode read natively — had drifted about six months behind `CLAUDE.md`. It is now the canonical instruction file, with `CLAUDE.md` reduced to a one-line pointer that Claude Code resolves as an import. No rule changed in the move. (#2497)

### Fixed

- **A schema upgrade can no longer crash-loop on an index that predates its column.** An index or `COMMENT ON COLUMN` placed beside its table body names a column that does not exist yet on an upgrade, because `CREATE TABLE IF NOT EXISTS` is a no-op there and the column only arrives in the later additive `ALTER TABLE` block. Since the schema applies in one transaction and re-throws, a single such statement aborted the whole apply and crash-looped every boot — on Postgres this broke startup and every CLI invocation for installs upgrading past #2414, and on SQLite it meant `new SqliteAdapter(...)` simply could not open a database created before `parent_conversation_id` existed. Every index and column comment now sits below the additive block. A new `check:schema-upgrades` CI job proves the current schema applies cleanly on top of every schema vintage ever released, re-applies idempotently, and lands on exactly the fresh-install shape. (#2513, #2552)
- **Workflow-level `modelReasoningEffort:` and `webSearchMode:` reach Codex.** Both had been schema-declared, loader-validated, and documented as working workflow-level options since March, but the executor never read them off the workflow definition — a workflow declaring either parsed cleanly, warned about nothing, and ran at the `config.yaml` or SDK default. Declaring either on a non-Codex node now produces the same loud capability-mismatch warning every other unsupported field produces. (#2559)
- **The container write-back no longer mis-decodes hostile or merely unusual filenames.** The two overlay walk scripts — the one place a container run writes the live root — decoded each entry by forking `basename`, `dirname`, and `sed`, which produced three reachable defects: a whiteout marker under a `-`-prefixed directory was planted as a literal `.wh.*` file instead of deleting its target (no adversary required, just a leading dash); a whiteout whose name ended in a newline deleted a different, innocent file and could write outside the live root while reporting success; and a TAB inside a filename or symlink target forged the positionally-decoded fields after it, presenting an escaping symlink to the approval gate as safe. Shell parameter expansion replaces the forks, closing all three and cutting forks per entry from 8 to 4 for a regular file and 6 to 1 for a whiteout. (#2561)
- **Archon no longer guesses the default branch.** `getDefaultBranch` ended its fallback chain by checking whether `<remote>/main` merely existed and returning it if so. On a repository shaped like this one — `dev` is the default and `main` is the release branch — a run silently cut its worktree from `main` and targeted its pull request at `main`, with nothing erroring at the moment it happened. When `<remote>/HEAD` is not a symbolic ref it now throws, naming `--base`, `worktree.baseBranch`, and the codebase `default_branch` field. (#2503)
- **`WORKFLOW_ID` is delivered to `bash:` and `script:` node subprocesses.** It substituted into the node body but was missing from the environment bag, unlike `ARTIFACTS_DIR`, `STATE_DIR`, and `LOG_DIR` sitting beside it — so a heredoc'd `python3` or `node` block reading `os.environ` failed inside the nested interpreter with a bare `KeyError` and no hint that its siblings worked fine. The `e2e-deterministic` fixture that demonstrated the wrong way to consume an output reference was corrected too. (#2511)
- **A dry run of the state migration no longer creates a database.** `scripts/migrate-state-dir.ts` consulted the codebase registry unconditionally, and the SQLite adapter connects lazily and applies the full schema on first use — so a read-only run wrote a 704 KB database while printing `Dry run — nothing was moved`. (#2557)

## [0.8.0] - 2026-08-06

Run output moves out of the repository for good — see Breaking below before upgrading. Alongside it, workflow composition grows up: sub-run nodes can now fan out over a runtime list and take their own worktree, and include blocks accept parameters. Plus a batch of fixes for failures that were previously silent.

### Breaking

- **Repo-local `.archon/state/` is no longer read, and is never migrated automatically.** Cross-run state now lives at `$STATE_DIR` (`~/.archon/workspaces/<project>/state/`). A run that finds a legacy directory emits exactly one warning containing the literal `mv` command and then proceeds with an empty state directory — so a workflow depending on prior state will not error, it will behave as though it is running for the first time. **Move it before upgrading, or on the first warning.** From a source checkout, `bun run scripts/migrate-state-dir.ts` reports what would move (dry run by default) and `--apply` performs it; binary installs should use the `mv` printed in the warning. (#2299)
- **Runs in an unregistered directory no longer write artifacts and logs into `<cwd>/.archon/`.** The engine's fallback previously placed its own output inside the working directory — inside a user's repository, where it was stageable. Output now resolves under `~/.archon/workspaces/` for every run. Anything reading run artifacts from a repo-relative path must be repointed at `$ARTIFACTS_DIR`. (#2299)
- **`GET /api/runs/:runId/artifacts` returns 404 instead of an empty list** when a run's project storage cannot be resolved. It previously answered HTTP 200 with `{ files: [] }` for folder projects and local repos without a remote, which was indistinguishable from a run that wrote nothing. Consumers treating an empty list as "no artifacts" must now also handle 404. (#2299)

### Added

- **Dynamic fan-out for `workflow:` sub-run nodes.** `fan_out: { items, max_parallel, join }` expands one governed child run per item of a runtime list, bounded by a sliding concurrency window and joined by `all_done` (default) or `all_success`. Results aggregate as a JSON array in item order and thread back as `$nodeId.output`. Previously a sub-run node was strictly 1:1 with its width fixed in YAML, so the orchestrator-worker pattern had no encoding short of a `bash:` dispatcher spawning detached children with hand-rolled polling — out of process, with no native await, cost roll-up, or run tree. (#2224)
- **Per-child worktree isolation for `workflow:` sub-run nodes.** A sub-run node may declare `isolation: worktree` to get its own checkout and branch instead of sharing the parent's. Isolation is explicit-only and never inferred from `fan_out` — concurrent children on a shared checkout are refused by a spawn-time preflight rather than silently given a worktree. (#2223)
- **Parameterised include blocks.** `with:` on an `include:` node plus the `$INPUTS.<name>` macro let one shared sub-DAG be reused with different values instead of forked. Substitution resolves entirely at load time, so the executor still sees a flat static DAG and load-time validation, resume, and the audit trail are unaffected. An unsupplied input fails the load rather than substituting silently. (#2467)
- **`$STATE_DIR` for cross-run state.** A per-project directory alongside `$ARTIFACTS_DIR`, pre-created by the executor and living outside the repository. It replaces the `.archon/state/` convention, which had no engine support at all — prompts did `mkdir -p .archon/state` relative to cwd, so inside an isolated run the "cross-run memory" wrote to the worktree and died at cleanup, and in a user's repo it was stageable. A legacy directory produces one warning with the exact `mv` and is never moved. (#2299)

### Changed

- **One resolver now backs every run-output path.** The identity-to-storage-path rule had been implemented three times at three levels of correctness — the executor, the CLI's `continue`, and the two HTTP artifact routes — which is what allowed the artifact routes to silently fail for two of the three project kinds Archon can register. A single `resolveProjectStorageKey` in `@archon/paths` now backs all four call sites. (#2299)
- **Run artifacts stay addressable across a project rename.** A durable `output_root` pointer is recorded once at run start and never rewritten on resume, so historical runs keep resolving to the tree they actually wrote to even if the codebase is later renamed. (#2299)
- **Unknown YAML keys are reported instead of silently stripped.** Unrecognised keys now surface as non-blocking warnings across every surface an author looks at — `archon validate workflows` (human and `--json`), chat, the console workflow picker, and the API — each naming the node and the key, and persisted to the audit trail as a `workflow_parse_warnings` event. Warn rather than reject, so workflows that load today keep loading. (#2455)

### Fixed

- **A declared `output_format` no longer silences an unparseable output.** "No parseable object at all" was treated as a declared-optional field and resolved to empty on the declared-schema path while the schemaless path threw — so declaring `output_format` made a broken producer quieter than declaring nothing. It bit hardest on `workflow:` sub-run nodes, where a child returning prose instead of JSON turned every declared field into an empty string with no error or warning. Both paths now fail. Genuine leniency is untouched: a field missing from a payload that actually parsed still resolves to empty. (#2460)
- **The issue-fix workflow stops when its specification is missing.** A run that had already lost its specification would spend a large-model implement node plus four review-tail nodes and then post a public comment on the issue announcing it was blocked — an AI node that _declines_ still exits 0, and the one cheap deterministic precondition check only warned. The check now fails, and the investigate step runs its command directly instead of delegating to an ambient skill that routed on the leading verb of the input. Applied to both the experimental and bundled default workflows. (#2499, #2500)
- **Archon telemetry stays out of target-repo pull requests.** Repo-local `.archon/artifacts/`, `.archon/logs/`, and `.archon/state/` are documented as never belonging in git, but no bundled default told the agent to ignore them or refuse to stage them. Every "never stage" blocklist in the bundled defaults now lists them, and runs that create or modify a `.gitignore` must include them. (#2199)
- **Truncation is named correctly in clipped-output errors.** The truncation marker was matched against the exact tail, so a single trailing newline was enough to report the generic "not a JSON object" error instead of naming the truncation. (#2493)
- **Include-expander warnings are visible to tests again.** The expander cached its logger at module scope behind a comment stating the deferral existed so test mocks could intercept it — the cache defeated exactly that, and three loader tests failed whenever they shared a process with the expander's own tests. CI had been protected only by the accident of running them in different batches. (#2461)
- **Installer environment-variable documentation corrected**, along with the release tooling's changelog commit boundary. (#2437)

## [0.7.1] - 2026-08-04

Workflow runs now record what they actually resolved to — assistant, model, effort, isolation, base branch — so two runs can be told apart after the fact. Plus retry classification for transient Codex failures, and a batch of installer and CLI repairs.

### Added

- **Per-dispatch `--base` override** — `archon workflow run --base <branch>` sets the branch the worktree is cut from and the PR targets, for that run only. Base resolution was static per codebase (`worktree.baseBranch` → `default_branch` → git auto-detect), all of which describe the repo rather than the run, so fanning out parallel dispatches against one repo with different bases had no encoding short of editing repo config. (#2203)
- **`archon-parse-user-request`** replaces `extract-issue-number`, parsing the operator's message into structured fields — the verbatim request, issue number, repo shorthand, and repo URL — instead of a number alone. (#2420)
- **Compact node summaries in verbose JSON** — `--verbose --json` returns ordered node summaries including `startedAt` by default, with stable ordering for tied timestamps, so machine consumers no longer have to recreate the CLI's node-state fold or filter tool-event noise. (#2414)

### Changed

- **Run start events snapshot the resolved configuration.** `workflow_started` previously carried only the workflow name, forcing consumers to reconstruct run context from other records. It now records the resolved assistant/provider/model, isolation mode, base branch, and persisted user/input context, so a run is classifiable from a single durable event. (#2428)
- **Tool lifecycle events can be correlated.** `tool_called` and `tool_completed` now carry the resolved `tool_call_id`, a structured `tool_outcome`, and an optional `exit_code` through persistence, SSE, and CLI — so repeated or interleaved tool calls can be paired, and per-invocation latency and failures are traceable. (#2421)
- **Resolved effort is recorded on node start.** Effort was applied to node execution but discarded before `node_started` was persisted, leaving two runs indistinguishable when effort was their only material difference. (#2415)
- **`archon complete` counts only commits reachable solely from the refs being deleted.** Dev-based worktree branches holding no unique work are no longer blocked behind `--force`, which would also have bypassed unrelated safety checks. (#2416)
- **Bash node stdout previews are retained** after a successful run, so gate verdicts stay auditable. (#2388)
- **Planning treats issue comments as authoritative** — comments outrank the issue body, and linked issues count as part of the input. (#2404, #2411)
- Documentation points GUI callers at the native CLI. (#2387)

### Fixed

- **Transient Codex availability failures retry again.** `classifyError` tested `FATAL_PATTERNS` first, and that list held the bare substring `auth error` — so Codex's circuit-breaker text `auth error: 503` classified FATAL and never reached the transient check two lines below. Because FATAL is an absolute veto, `on_error: all` did not rescue it either; there was no author-side escape hatch. Classification is now three-tier: decisive fatal evidence (explicit credentials, authorization, quota and limit windows) first, transient second, and the ambiguous `auth error` wrapper last. Separately, `Selected model is at capacity` matched neither list and fell through to `UNKNOWN`; it is now transient. (#2434, closes #2386 and #2425)
- **SQLite upgrades no longer break on `event_order`** — the index and trigger ran before the `ALTER` that adds the column. (#2418)
- **Issue URLs keep their repository identity.** A bare issue number no longer resolves against whatever checkout the run happens to be in; this also unblocks fixes that target `.archon/` itself. (#2417)
- **Piped `--json` output no longer truncates** mid-stream. (#2389)
- **`workflow resume` guidance in the CLI is correct.** (#2422)
- **Detached workflow startup acknowledgement.** (#2390)
- **Codex tool duration reporting.** (#2378)
- **Git repositories without remotes no longer error.** (#2380)
- **The PowerShell installer fails when its version check exits non-zero**, instead of reporting a successful install. (#2391)
- **Incompatible x64 quick installs are rejected** rather than installing a binary that cannot run. (#2379)
- **`archon doctor` honors the `claudeBinaryPath` config fallback.** (#2275, #2263)
### Added

- **Pi model-default fallback** — when no model is set on a workflow node or in `.archon/config.yaml`, the Pi provider now falls back to the operator's own Pi default (`defaultProvider`/`defaultModel` in `~/.pi/agent/settings.json`, as written by the `pi` CLI). This keeps Pi workflows model-agnostic — no vendor model hardcoded — so setups whose catalog drifts (e.g. a LiteLLM proxy) work without pinning a specific model, mirroring how the standalone `pi` CLI boots. Falls through to the existing explicit "requires a model" error when no default is configured.

## [0.7.0] - 2026-08-01

Runtime sub-runs (`workflow:`), the connected Studio builder, usage accounting you can trust, a repaired `curl | bash` install path, and a security batch across cloning, transport, and path resolution.

### Added

- **`workflow:` runtime sub-run node** — run another workflow as a governed **child** run with its own `workflow_runs` row, artifacts, approval gates, cost line, and audit trail. The child's terminal output threads back as `$<nodeId>.output`, and a child gate pauses the whole tree (approve the child by run id; the parent auto-resumes on completion). Slice 1 is sequential composition in a shared checkout — dynamic fan-out, per-child worktrees, `first_success` racing, and `with:` parameter mapping are reserved in the schema and rejected fail-fast. (#2121, #2169)
- **Archon Studio connected mode** — `/console/builder[/:name]` loads, saves, creates, renames, and deletes real workflows through the existing CRUD endpoints, with a project picker, explicit Save behind a dirty + navigation guard, server-tier validation surfaced in the issue panel, and bundled → Save-as. (#2051)
- **Evidence gate** — optional workflow-level `evidence_policy: { required: true }` refuses terminal `completed` unless `$ARTIFACTS_DIR/evidence.json` exists; the run is marked `failed` with a structured note, an `evidence_validation_failed` event, and the expected path named. The engine gates on file **presence** only — what counts as valid evidence is produced by the workflow's own bash/script nodes. (#2230, #2235)
- **Configurable git remote** — `worktree.remote` in `.archon/config.yaml` plus auto-detection (`origin` if present → sole remote → actionable error on ambiguity), threaded through worktrees, workspace sync, PR-state lookup, forge detection, and cleanup. A repo whose only remote isn't named `origin` previously could not use isolation at all. (#2234)
- **Database schema vintage** — installs record the schema version they were created at, and the additive-only migration rule is stated in the codebase and checkable. (#2317)
- **Forge detection** — `detectForge()` in `@archon/git` resolves a remote to GitHub / GitLab / Gitea, including self-hosted instances via `GITHUB_URL` / `GITEA_URL` / `GITLAB_URL`. Lands as the reviewed foundation for forge-agnostic adapters; no consumers wired yet, by design. (#2210)
- Per-node `settingSources` override for Claude nodes. (#2216)
- `DISCORD_REQUIRE_MENTION` lets the Discord adapter respond without an @mention. (#2209)
- Opt-in Docker root fallback (`ARCHON_ALLOW_ROOT_FALLBACK`) for macOS bind mounts. (#2228)
- Published container images carry provenance and SBOM attestations. (#2297)
- Marketplace: `archon-resolve-mr-conflicts`. (#1687)

### Security

- **Clone hardening.** Both clone paths now pass `GIT_TERMINAL_PROMPT=0`, so a clone with missing or invalid credentials fails fast instead of hanging indefinitely on an interactive prompt. The credential sanitizer gains `GITLAB_TOKEN` / `GITEA_TOKEN`, and URL redaction is generalized from `@github.com`-only to the userinfo of any `scheme://user[:pass]@host` form — closing a path where a failed GitLab/Gitea clone could surface an embedded token to chat platforms and logs. (#2221)
- Codebase names shaped like SSH URLs are rejected during worktree path resolution. (#1583)
- The bundled-defaults generator refuses to embed untracked files from `defaults/`, so an uncommitted local file cannot silently ship inside a binary. (#2237)

### Changed

- **Per-node token usage is persisted, and cumulative totals survive a resume.** Token counts are recorded per node as they are produced, and a resumed run no longer under-reports its totals by roughly the work completed before the resume. (#2347, #2353)
- **Resolved model metadata is recorded per node** — what actually ran, not only what was requested. (#2337)
- Tool timing is completed at the result boundary rather than left open. (#2336)
- `tool_result` payloads are bounded at 16 KiB at the SSE emit and message-hydration boundaries, so a multi-megabyte tool output no longer costs every viewer a full parse and full cache residency. Database writes keep the **full** output — the DB and logs remain the authoritative record. (#2244)
- Message queries carry an id tie-breaker so `LIMIT` windows are deterministic. (#2220)
- Owner/repo identity resolution is unified on `@archon/paths`. (#2231)
- The generated provider capability matrix surfaces per-cell caveats. (#2222)

### Fixed

- **`curl -fsSL https://archon.diy/install | bash` was broken for every user and is repaired**, along with the PowerShell mirror, which had drifted from it. Installer tests now run in CI to keep the two in sync, and Rosetta architecture detection on macOS no longer selects the wrong binary. (#2340, #2335, #2330)
- **Chat resume prefers a paused run over a newer failed one**, so approving from chat resumes the run actually waiting on you. (#2292)
- **Stale errors are cleared on resume**, so a run that succeeds after resuming no longer carries the previous failure's error text. (#2348)
- A node whose AI prompt substitution fails emits `node_failed` instead of failing quietly. (#2205)
- New conversations resolve the configured default assistant. (#2245)
- Pi sessions authenticated with an Anthropic subscription receive a default system prompt. (#2243)
- SQLite/Postgres schema parity checks compare columns, not only table names. (#2346)
- "Open in IDE" resolves correctly for workflow runs and under WSL2. (#2003, #1504)
- Workflow invocations split across message chunks parse correctly. (#1542)
- Detached re-invoke drops Bun's single-file-executable virtual `argv[1]`. (#2273)
- Bundled defaults pin `gh pr create` to the origin repo. (#2229)
- The console composer and approval input guard IME composition, so committing a candidate no longer submits the message. (#2217)
- `archon-fix-issue` no longer stops on the dirty run worktree it is expected to be working in: the clean-tree requirement is scoped to the base-branch case, and the checkout is classified with `git-dir` vs `git-common-dir` rather than `git worktree list`, which cannot distinguish them. (#2358)
- Docs: the docs build is repaired and guarded against silent rot, cloud Docker auth setup is clarified, `llms.txt` coverage is improved, and the workflow constitution is clarified as governing the YAML surface rather than prompt content. (#2301, #2259, #2066, #2067, #2300)
- Test hygiene: unit tests no longer reach the live network or a real database, and adapter tests no longer write to a real `ARCHON_HOME`. (#2303, #2307, #2310)

## [0.6.0] - 2026-07-20

Folder projects, opt-in Docker container isolation, three new workflow-composition primitives (`include:`, `loop_group`, `loop.command`), the Archon Studio builder preview, and a large security + reliability batch spanning gates, providers, Windows, Docker, and the console.

### Added

- **Folder projects** — register non-git workspaces and multi-repo roots as projects; they run in place with named `_folder/<slug>/` storage. Non-git local paths auto-register instead of erroring. (#2055)
- **Container isolation for folder projects (opt-in, Docker)** — kind-routed backend seam, per-run overlay containers, pause/resume, and approval-gated write-back to the live root; bundled e2e smoke workflow + CI job. Zero impact unless enabled. (#2145, #2153, #2160, #2158, #2161)
- **`include:` workflow primitive** — load-time inlining of another workflow's nodes as a flattened, namespaced sub-DAG. (#2129)
- **`loop_group:` node** — repeat a multi-node sub-DAG until a signal, `until_bash`, or `max_iterations`. (#2032)
- **`loop.command:`** — loop nodes can load their per-iteration prompt from a command file (exactly-one-of with inline `prompt:`), with the body snapshotted per run so pause-time file edits can't change a running loop. (#1759, #1789)
- **Archon Studio visual workflow builder (preview, PR-2)** on the console. (#2015)
- **Per-user default chat model** — `default_model` per user, written atomically with the provider; `archon ai default <provider> [<model>]` CLI + console support, plus a default-chat-model step in `archon setup`. (#2082, #2087)
- **Cross-invocation artifact scope + cold-resume pointer recovery** — resumed runs can locate prior-invocation artifacts by reference. (#2081)
- Portable per-node Pi extension posture in workflow YAML, and planning-mode extensions no longer leak into non-planner nodes. (#2144, #2124)
- `archon doctor` now checks the Codex binary and the OpenCode embedded runtime. (#2151)
- Base branch falls back to the codebase default branch when auto-detection fails; CLI run-addressing commands accept short run-id prefixes. (#2092, #2109)
- Workflow language constitution (design charter for the YAML surface) and a provider capability matrix generated from the runtime capability constants. (#2128, #2171)

### Security

- **Script nodes receive user-controlled variables via the subprocess environment instead of source splicing.** `$ARGUMENTS`, `$USER_MESSAGE`, `$CONTEXT`, `$LOOP_*`, and `$REJECTION_REASON` are no longer interpolated into executable script source — read them via `process.env.X` (bun) / `os.environ['X']` (python). Custom workflows referencing them in script bodies get an empty value plus a one-release migration warning. `$nodeId.output` refs are unchanged. (#2168)
- **Compiled binaries embed the web-dist tarball hash at build time**, so `archon serve` verifies downloads against a hash a compromised release cannot alter; dev installs keep the remote-checksum path. (#1246, #1251)
- Duplicate GitHub webhook deliveries are dropped at ingest (bounded dedup keyed on delivery identity), preventing double workflow runs from redeliveries and dual subscriptions. (#1951, #1987)
- Artifact API routes validate project names through the shared `parseOwnerRepo` helper (defense-in-depth against traversal shapes). (#1243)

### Changed

- **Session/usage-limit errors are FATAL — never retried.** A run hitting "Claude session limit reached" fails on the first occurrence with the reset time in the error instead of burning its retry budget inside the same quota window; chat surfaces an actionable "AI usage limit reached (resets …)" message instead of suggesting `/reset`. (#2181, #1761)
- **`CLAUDE_API_KEY` is mirrored to `ANTHROPIC_API_KEY`** for the Claude subprocess. Note: a host using subscription login that also carries a stray `CLAUDE_API_KEY` in `.env` now bills to that key — explicit `ANTHROPIC_API_KEY`, OAuth tokens, and per-user credentials still win. (#1941)
- Interactive-loop gates: `signal_completes`, finalize-on-bare-approve, honest agent-steerable gate semantics, and cross-gate session continuity restored. (#2126, #2046, #2074)
- Strict structured-output refs: `$node.output.field` on unknown nodes or undeclared fields fails loudly (including `$LOOP_PREV` refs and after resume). (#2143, #2165, #2093)
- Codex SDK 0.144.5 with GPT-5.6 support; Claude Agent SDK 0.3.209; Pi 0.80.6; stale GPT model references swept to the 5.6 lineup. (#2162, #2105, #2149)

### Fixed

- **Windows reliability:** mid-run deaths stopped (system keep-awake + a real detaching `--detach`), and `bash`/`until_bash` resolve the Git-Bash binary correctly instead of the WSL launcher (with `ARCHON_BASH_PATH` override). (#2063, #1326, #1808, #1779)
- **Docker:** image builds and container starts no longer spend 20–50 minutes in recursive `chown`; ownership is fixed only where wrong. (#1943, #1970, #1981)
- **Console:** run detail now shows chat-dispatched runs' messages (previously "0 messages" for every chat-started run); timestamps render in the viewer's local timezone; model picker no longer truncates model names; abandoned in-flight loads resubscribe correctly; store cache released on last unsubscribe. (#2048, #2188, #1990, #2189, #2031, #2187, #2101, #2148, #1933, #1938)
- **Approval-gate integrity:** approve/reject double-resolution closed with a compare-and-swap; gate rejection keeps runs paused instead of staging a fake `failed`; CLI `workflow approve` no longer marks paused runs failed on process exit; WebUI-dispatched runs honor `worktree.enabled: false`. (#2113, #2146, #2112, #1123, #2191, #1368, #2192)
- Claude API errors surfaced as text now fail the node instead of completing it; transient "tool use concurrency" 400s retry as rate limits (narrowly scoped, policy documented in `UNTYPED_TRANSIENT_PATTERNS`). (#2125, #1341, #2175)
- Pi provider: `text_delta` chunks coalesce (no more fragmented output), the Bedrock backend loads in compiled binaries, and extension-registered models resolve on later DAG nodes. (#2173, #2174, #2111)
- Conversation titles generate with the `small` tier instead of a hardcoded Codex model that 400s on ChatGPT-plan accounts. (#1855, #2190)
- Workflows stored as `.yml` resolve on the by-name GET/DELETE routes (deleting removes both extension twins); namespaced workflow names (`dir/name`) work over the HTTP launch/read routes; conversation IDs containing `/`/`#` URL-encode in PATCH/DELETE. (#1711, #2007, #2047, #1657)
- `retry:` is honored on bash/script nodes; loop nodes wait for live background Agent tasks, keep a full audit trail, and check cancellation mid-stream; `loop_group` body lifecycle events are namespaced. (#2088, #2096, #2134, #2136, #2090, #2098)
- Skill validation uses the same search roots as the execution resolver (no more false "skill not found" warnings); the bundled workflow-builder saves generated YAML into the live checkout instead of a throwaway worktree. (#2178, #2179, #1220, #2183)
- Marketplace auto-review no longer crashes on submissions missing `sourceUrl`/`sha`. (#1691)
- Assorted: `/setproject` binds by conversation DB id; project-scoped conversation cwd resolution; `manage_run` get on SQLite timestamps; failed runs abandonable via HTTP; resume resolves the covering codebase instead of re-registering the worktree; folder projects skip base-branch auto-detection; no-remote repos' logs/artifacts route under `_local/<basename>`; session ids no longer thread across provider boundaries; Codex receives `systemPrompt` by prompt-prepending; `requires: [github]` enforced on the CLI run path; unknown `allowed_tools`/`denied_tools` names warn at validation. (#1937, #1994, #2106, #2140, #2141, #2164, #2150, #2120, #2118, #2095, #2108)

## [0.5.0] - 2026-06-26

Per-user AI credentials (API keys + subscription OAuth) with a zero-config
encryption vault, the run-centric Console as the default UI, opt-in web login,
model tiers/aliases with per-user overrides, and broad workflow reliability work.

### Added

- **Per-user AI-provider credentials.** Connect API keys and subscriptions (Claude
  Pro/Max, ChatGPT/Codex, GitHub Copilot) per user; credentials are encrypted at
  rest and injected into the acting user's runs/chat at execution time. Vendor-
  canonical credential catalog derived from provider registrations, per-agent
  credential cards in the console, and an Archon-owned PKCE flow for ChatGPT/Codex
  subscription login (#1899, #1911, #1921, #1958, #1962, #1973).
- **Zero-config credential vault.** The credential vault now works out of the box —
  an encryption key is auto-provisioned at `~/.archon/credential-key` (0600) when
  `TOKEN_ENCRYPTION_KEY` isn't set, so `archon ai login`/`ai key set` work on a
  plain CLI/SQLite install. Additive: an unconnected user's ambient API keys are
  untouched (#2040).
- **Console is the default UI.** The run-centric console replaces the classic UI
  (re-rooted under `/legacy`): chat restyle, run provenance, workflow-completion
  cards, per-node cost/turns, agent-aware model pickers, settings panels, GitHub
  identity panel, and chat file uploads (#1915, #1819, #1881, #1885, #1890, #1896,
  #1903, #1907, #1916, #1964).
- **Opt-in web login** via Better Auth (PostgreSQL) with a user-identity seam, a
  server-side API gate, and safe-by-default signup posture; per-user GitHub
  identity via device flow (#1841, #1823).
- **Model tiers, aliases, and per-user AI preferences.** `small`/`medium`/`large`
  tiers and `@custom` aliases resolve provider+model+options across providers;
  per-user tiers/aliases/default-assistant overrides; an AI Settings UI and full
  `archon ai tier|alias|default` CLI parity (#1867, #1873, #1926, #1948).
- **CLI tier transparency.** Workflow run output now shows each AI node's resolved
  `provider/model (← tier)`, plus a one-time notice when a run uses tiers you
  haven't configured (#2038).
- **Cross-provider run management** from the CLI — `workflow get/runs --json`,
  `--detach`, a `manage-run` skill, and a native `manage_run` tool for Claude/Pi;
  live console updates for out-of-process (CLI) runs via a DB-tail poller +
  Postgres LISTEN/NOTIFY (#1853, #1861).
- **Workflow engine:** typed artifacts (`output_type` sidecars), reliable
  cross-provider structured output (validate + repair + reask + fail-fast),
  per-node provider session persistence (`persist_session`), recommended workflows
  pinned per project, and a model-alias resolver wired into execution (#1851,
  #1883, #1889, #1790, #1929).
- **`/setproject`** command to bind a conversation to a registered codebase (#1917).
- **Session-resume outcome** (`resumed`) surfaced with a warning on cold resume
  (#1842); **unpushed work** in `source/` surfaced after chat turns (#1978); SDK
  lifecycle events (tasks + hooks) forwarded to the Web UI (#975).
- **Anonymous telemetry** schema v3/v4: server heartbeat, chat turns, failure
  taxonomy, activation funnel, and usage totals (tokens/cost) (#1944, #1949).
- **Archon Studio** builder data model + node variants (PR-1) and a marketing
  landing page above the docs site (#1870, #1829).

### Changed

- **Bumped `@anthropic-ai/claude-agent-sdk` to 0.3.193** (#2037) and migrated the
  Pi SDK to `@earendil-works` (#1800); standardized on zod v4 (#1813).
- PostgreSQL schema is auto-applied on startup; workspace sync is now
  non-destructive by default (#1810, #1864).
- `DEFAULT_AI_ASSISTANT` is treated as a fallback default, not a hard override
  (#1919).

### Fixed

- DAG nodes no longer silently complete when `idle_timeout` fires before any
  output — they fail with a clear, actionable error (#1807, #1812).
- Direct chat now resolves credentials from the message sender and delivers Claude
  subscriptions to Pi in chat; clarified Claude auth posture on per-user installs
  (#1982, #1984, #2002).
- Concurrency-safe workflow resume/cancel (CAS guards); Codex session resume
  captures the thread id; the loader stops dropping workflow-level
  effort/thinking/fallbackModel/betas/sandbox (#1830, #1840, #1799).
- SQLite parity for `remote_agent_user_ai_prefs`; the Pi extension loader is
  reused per process to stop 2nd-session hangs (#2033, #1877).

### Removed

- The stale `CLAUDECODE=1` nested-session warning and the
  `ARCHON_SUPPRESS_NESTED_CLAUDE_WARNING` env var — running the CLI inside a
  coding agent is a supported, normal path now (#2039).

## [0.4.1] - 2026-05-28

Hotfix for the v0.4.0 upgrade path.

### Fixed

- **Upgrading from v0.3.x to v0.4.0 left every operation broken with `Error: no such column: user_id`.** The v0.4.0 SQLite schema initializer (`createSchema()`) added two `CREATE INDEX` statements referencing `user_id` on `conversations` and `workflow_runs`, but the columns themselves are added by `migrateColumns()` — which runs after `createSchema()`. On any database created before v0.4.0, `CREATE INDEX` aborted the entire init block, the `SqliteAdapter` constructor threw, and every subsequent DB call failed. New users with a fresh `~/.archon/archon.db` were unaffected because the columns are present from table creation. The fix moves both index creations into `migrateColumns()` so they run after the matching `ALTER TABLE`. A regression test seeds a pre-v0.4.0 schema and asserts the upgrade path now completes cleanly (#1792).

## [0.4.0] - 2026-05-28

GitHub App auth for the bot, multi-user attribution, Slack UX overhaul, experimental `/console`, two new community providers (OpenCode and GitHub Copilot), Codex MCP support, and broad workflow/provider hardening.

### Added

- **GitHub App authentication for the bot**: replaces the shared `GITHUB_TOKEN` PAT with a GitHub App + multi-installation routing. Each repo resolves to the installation that owns it; tokens are minted on demand, cached per installation, refreshed before expiry, and never persisted. Includes a loopback-only `/internal/git-credential` endpoint (with a hard `127.0.0.1` bind check, opt-out via `ARCHON_ALLOW_INTERNAL_ON_PUBLIC_BIND=1`) so long-running workflow `git` operations can transparently refresh installation tokens via a `git-credential-archon` helper installed into the worktree's `.git/config` (#1788).
- **Per-user attribution**: `user_id` is now plumbed from chat and forge adapters through the orchestrator into `conversations`, `messages`, `workflow_runs`, and `isolation_environments`. New `users` and `user_identities` tables map platform identities (Slack U-id, Telegram chat id, Discord snowflake, GitHub login) to an Archon-internal user, created lazily on first sight (#1783).
- **Slack UX upgrade**: interactive buttons, status reactions, and native slash commands replace the previous text-only flow. Approval gates, run status, and errors are now surfaced through Slack's UI primitives (#1757).
- **Experimental run-centric console UI** at `/console`, mounted as an isolated in-repo spike under `packages/web/src/experiments/console/`. Lint-guarded against importing production web modules so it can be dropped in or deleted cleanly (#1747).
- **`assistants.opencode` provider**: community provider that runs OpenCode as an embedded runtime, with per-node agent materialization, multi-agent sessions, structured output, token usage, and multi-agent MCP tool execution (#1384).
- **GitHub Copilot community provider**: registered as a `builtIn: false` provider in the registry (#1505).
- **Codex MCP nodes**: MCP server support for Codex workflow nodes via the shared `loadMcpConfig` module — pass `mcp: <path>` on a Codex node and the config is translated to Codex's `mcp_servers` overrides at runtime. MCP client errors are surfaced to the workflow author as `system` chunks when MCP is explicitly configured for the node (#1459).
- **`always_run` node opt-out for resume caching**: opt-out for nodes that must re-execute on every resume rather than being skipped as "already completed" (closes #1391, #1730).
- **Pi deferred extension model resolution** so Pi workflows can reference models that are only available after extension loading (#1509).
- **Brand foundation page** at https://archon.diy/brand/, sourced from `packages/docs-web/src/content/docs/brand/` (#1745).
- **New marketplace workflows**: `piv-system-evolution` and `archon-comprehensive-mr-review`.

### Changed

- **Streaming chat continuity**: typing indicators and message boundaries are more readable; rapid successive chunks no longer fragment visually (#1617).
- **Web chat bubbles** wrap long unbreakable strings instead of overflowing (fixes #1738, #1742).
- **Web DAG builder** recognizes `loop` and `approval` node types and renders them correctly (#1744).
- **Web execution graph** surfaces workflow-definition fetch errors instead of silently rendering an empty graph (#1683, #1698).
- **Web copy-message button** handles clipboard failures gracefully (#1564).
- **Telegramify-markdown** bumped to 1.3.3 for correct blockquote escaping (#1340).
- **Webhook clones** are placed in the workspace `source/` subdirectory to match the standard workspace layout (#1554).
- **Global workflows** are now editable through the Web UI builder (#1557).
- **`safeSendMessage`** consolidated into `executor-shared` to remove duplication across executor variants (#1496).
- **Direction docs**: community-providers policy section added (#1736).

### Fixed

- **`workflow approve/resume/reject` no longer fail with "Workflow not found" when the run's working path is a worktree or workspace clone.** Resume, approve, and reject now use `codebase.default_cwd` for workflow YAML discovery, falling back to `working_path` when no codebase record is found. Fixes #1663 (#1743).
- **Resume interactive workflows on chat platforms**: previously failed because the resume code path assumed web; now works for Slack and Telegram (#1756).
- **Web approve/reject responses** surface the CLI resume command so users can copy it directly instead of having to look it up (#1523).
- **`DEFAULT_AI_ASSISTANT`** is now read in `createCodebase` so the env var actually controls the default assistant for newly registered codebases (fixes #1703, #1746).
- **Marketplace `decide` node** hardened against non-JSON ai-review output so a prose-prefixed verdict doesn't crash the workflow.
- **MCP config env vars** now expand `${VAR_NAME}` brace syntax in addition to `$VAR_NAME` (#1728).
- **`archon-refactor-safely`** persists read-only node outputs via bash bridges so downstream nodes can reference them (#1734).
- **Workflow builder** injects `$ARGUMENTS` into generated YAMLs so user arguments reach the first node (#1733).
- **Codex provider**: removed stale `attemptController.abort()` that crashed after SDK cleanup (#1735, #1739); fresh `AbortController` per retry attempt so a previously-aborted controller can't kill the new attempt (#1266, #1371).
- **Claude provider** rejects directory paths in `claudeBinaryPath` and expands npm platform-package directories (e.g. `@anthropic-ai/claude-code-darwin-arm64`) to the bundled binary (#1723, #1737).
- **Default assistant resolution**: now consults config + per-folder detection on every codebase registration, not just the first (#1729).
- **Large node outputs** are written to a temp file and referenced rather than inlined into bash substitution, preventing argument-list corruption on big payloads (fixes #1717, #1718).
- **Forge clone auth** resolves credentials via configured `*_URL` env vars rather than assuming `github.com` (fixes #1704, #1706); non-GitHub forge URLs authenticate via `GITLAB_TOKEN` / `GITEA_TOKEN` (fixes #1655, #1658).
- **DAG multi-resume**: completed node state is now preserved across multiple resume cycles instead of being recomputed (#1530).
- **Bash node variables**: user-controlled variables are passed via env vars, not shell substitution, to avoid quoting bugs and injection edge cases (#1651).
- **Scripts**: `ARCHON_STATE_JSON` marker extraction uses line-anchored regex so embedded marker-like strings in script output don't confuse the parser (#1695).
- **Workflows**: `condition_json_parse_failed` is now surfaced as a workflow error instead of silently skipping the conditional branch (#1673, #1694).

## [0.3.12] - 2026-05-14

Orchestrator prompt-cache fix, SDK termination edge cases, marketplace expansion, and broad workflow fixes.

### Added

- **New marketplace workflow `archon-idea-to-wo`**: interactive 8-node workflow that turns a raw idea into BKM-format Work Orders through four AI phases with approval gates between each. Authored by @lamachine, published via the community marketplace registry (closes #1647).

### Changed

- `maintainer-review-pr`: dropped the direction/scope gate node. The gate used Pi/Minimax to return a structured JSON verdict that the DAG branched on, but Pi intermittently wrapped the JSON in markdown fences or preamble prose, silently skipping every downstream review. In practice the gate returned "review" on every hand-picked PR (13/13 runs over two days), adding no signal. Workflow now reviews all PRs directly (#1675).

### Fixed

- **Claude `stop_sequence` terminations no longer fail as "SDK returned success"**: the Claude Agent SDK's `SDKResultSuccess` declares `is_error: boolean` (not literal `false`), and stop-sequence terminations carry `is_error: true` alongside `subtype: 'success'` — its encoding of "non-default termination, not a failure". The Claude provider now normalises this pair to a clean success at the provider boundary, with defense-in-depth guards in `dag-executor` (main + loop branches) and `orchestrator-agent` (direct chat) so a third-party `IAgentProvider` forwarding the raw SDK pair can't reintroduce the bug. Workflows using `output_format` (which implies a stop sequence) — including the `archon-fix-github-issue` `classify` → `synthesize` pipeline — now complete cleanly instead of throwing `Node 'X' failed: SDK returned success`. Closes #1425 (#1662).
- **Orchestrator prompt caching restored**: static system context (projects, workflows, routing rules) was embedded in the per-turn `prompt`, forcing the Anthropic API to rebuild the cache prefix on every request (high `cache_creation_input_tokens`, zero `cache_read_input_tokens`). Moved into `systemPrompt.append`, which extends the Claude Code preset and is part of the cacheable system prefix. Fixes #1591 (#1634).
- **Native Claude tools no longer stripped when `skills:` is set without `allowed_tools:`**: the AgentDefinition wrapper previously defaulted `tools` to `['Skill']` only, removing Read/Bash/Write/etc. Now omits `tools` when not explicitly set, letting the SDK provide its full default tool set; `Skill` is still appended when `allowed_tools` is explicit (#1605, #1661).
- **SSH repo URLs from non-GitHub hosts**: the SSH-to-HTTPS converter only matched `git@github.com:` literally, so custom SSH host aliases, GitHub Enterprise, Gitea, GitLab, and Bitbucket SSH URLs produced workspace paths containing literal `git@<host>:` segments — `ENOTDIR` on Windows, malformed owner extraction on Unix. Now uses a generic `git@([^:]+):(.+)` regex at both call sites. Closes #1614 (#1656).
- **`$node.output.field` for Pi/Minimax structured output**: provider-parsed fence-wrapped or preamble-prefixed JSON was captured locally but never persisted onto `NodeOutput`. Downstream `substituteNodeOutputRefs` and `condition-evaluator` consumers then `JSON.parse`d the original prose-prefixed text, threw, and resolved `$node.output.field` to empty. `structuredOutput` is now persisted on `NodeOutput` (single-shot + loop-terminal-iteration success paths) and both consumers prefer the parsed object. Closes #1571 (#1654).
- **Marketplace auto-review CI**: workflow now triggers on `ready_for_review` (was missed by default `pull_request_target` event list); `gh pr review --approve` falls back to `gh pr comment` when GitHub Actions lacks approve permission, so PR authors still receive the review even without "Allow GitHub Actions to create and approve pull requests" enabled.

## [0.3.11] - 2026-05-12

Workflow marketplace, expanded setup wizard, and broad Pi/workflow engine fixes.

### Added

- **Workflow marketplace v0**: browse and install community workflows via `archon workflow search [query]` and `archon workflow install <slug>` (#1624). Includes an automated marketplace PR review-and-merge workflow that runs schema validation, security scanning, and AI review on submissions (#1638), plus a `video-generic` entry as the first published workflow.
- **`archon setup` overhaul**: full interactive credential and config wizard, plus `archon doctor` to verify Claude binary, gh auth, DB, and adapters end-to-end (#1566). Pi is now a first-class provider option in the wizard (#1609).
- **Bundled skill command**: install the bundled Archon skill into `.claude/skills/archon` from the CLI without needing the source tree (#1445).
- **Pi/Minimax variants** of the maintainer workflows: `repo-triage-minimax` (#1562) joins `maintainer-standup-minimax` for daily triage when nested-Claude-Code sessions block the Claude variants.
- **Public roadmap page** at `/roadmap` on the docs site (#1570).
- Docker: `/home/appuser` is now persisted by default via the `archon_user_home` named volume, so user-installed Claude Code skills/commands/agents/hooks, Codex/Pi auth, `~/.gitconfig`, and shell history survive container rebuilds. Set `ARCHON_USER_HOME=/host/path` in `.env` to bind-mount a host path instead (#1517, #1518).

### Changed

- Claude provider default `settingSources` changed from `['project']` to `['project', 'user']`, so skills, commands, agents, and `CLAUDE.md` from `~/.claude/` are now loaded by default in all environments — not just Docker. Without this, the new `/home/appuser` persistence would not actually surface user-installed Claude resources. Set `assistants.claude.settingSources: ['project']` in `.archon/config.yaml` to restore the previous project-only behavior (#1518).
- `.env.example`, `docker-compose.yml`, `deploy/docker-compose.yml`, and `reference/configuration.md` now document that `ARCHON_HOME` is silently overridden inside Docker and `ARCHON_DATA` is a Compose-only host token never read by source. The Docker entrypoint emits a one-line stderr warning when either is set in the container env (#1517).
- Bump `hono` to ^4.12.16 and `@hono/node-server` to ^1.19.13 (closes #1484, #1499).
- Pi provider now loads user settings files (`~/.pi/agent/auth.json` etc.) as the session baseline (#1559).

### Fixed

- **Resume is now explicit**: `archon workflow run` no longer silently auto-resumes the previous failed run for the same `(workflow_name, cwd)` pair. The implicit `findResumableRun` call inside `executeWorkflow` was the cause of cross-invocation state leaks — completed-node outputs from a prior failed run would bleed into the next invocation of the same workflow at the same path. Use `archon workflow run --resume`, `archon workflow resume <id>`, or the web UI resume button to opt in. `executeWorkflow`'s trailing positional args are consolidated into an options bag and a new `prepareResumedRun` / `hydrateResumableRun` pair handles resume preparation at call sites. Closes #1392 (#1646).
- **Pi multi-chunk slash commands**: Pi agent can now successfully use `/invoke-workflow` and `/register-project` when the assistant streams the command across multiple chunks. The orchestrator continues accumulating assistant text past prefix detection until the full command is parsed (#1581).
- **Pi concurrency + error surfacing**: SDK error messages now surface to the user instead of being masked, and Pi concurrency is capped to prevent cascade failures (#1572).
- Chat hydration shows newest messages instead of oldest (#1532).
- `GET /api/workflows/:name` now resolves home-scoped (`~/.archon/workflows/`) workflows that were previously invisible to the Web UI builder (#1405).
- `GET /api/workflows` no longer returns an empty array when no `cwd` query param is provided and no codebases are registered — bundled and home-scoped workflows now surface correctly on first run, making the workflow picker functional on first launch before any project is registered (#1173).
- `archon workflow run` propagates `$ARTIFACTS_DIR`, `$LOG_DIR`, `$BASE_BRANCH` to script-node subprocesses (#1640).
- `archon-assist` now runs in the live checkout (`worktree.enabled: false`) — closes #1546 (#1555).
- Bundled `opus[1m]` implement nodes now set `provider: claude` explicitly (#1622).
- DAG executor no longer leaves zombie workflow runs behind when Pi cleanup hangs (#1563).
- Workflow runs no longer sweep scratch artifacts from `git add -A` sites in the live checkout (#1506).
- `$nodeId.output` substitution stringifies array/object fields as JSON (#1482).
- `archon doctor` and `archon setup` no longer interleave `[archon] loaded N keys` boot lines and Pino info JSON with their checklist output. Set `ARCHON_VERBOSE_BOOT=1` or `LOG_LEVEL=debug` to restore the boot lines; pass `--verbose` to re-enable structured Pino logs for those commands (#1608).
- `archon --version`, `-V`, `-version`, and lone `-v` are now all treated as version requests (#1444).
- Docker: resolve Claude binary to the glibc variant on Debian images (#1521).
- Docker: `git config --global --add safe.directory` in the entrypoint now de-duplicates entries before adding, preventing unbounded growth of `~/.gitconfig` now that `/home/appuser` is persisted (#1518).
- Docker: `setup-auth` now warns at startup when `CODEX_*` env vars are absent but a persisted `~/.codex/auth.json` from a previous run still exists, so operators don't accidentally use stale or revoked credentials (#1518).
- Orchestrator creates `~/.archon/workspaces` before spawning an AI provider (#1529).
- Marketplace auto-review pipeline hardening: pin glibc Claude binary in CI and handle multi-line diff values (#1641), import `@archon/workflows/loader` by relative path (#1642), validate-schema exits 0 so decide can route invalid submissions (#1643), silence loader Pino logs (#1644), and only validate workflow-shaped YAMLs while registering providers (#1645).

## [0.3.10] - 2026-04-29

Maintainer workflow suite, loop output variables, and broad workflow engine fixes

### Added

- Bundled maintainer workflow suite: `maintainer-standup` for daily PR/issue triage (#1428), contributor-reply surfacing (#1457), `maintainer-review-pr` for automated code review (#1430), cross-workflow review memory (#1458), and a Pi/Minimax variant of standup (#1480).
- `$LOOP_PREV_OUTPUT` substitution variable in loop node prompts, giving each iteration access to the cleaned output of the previous pass (#1367).
- `mutates_checkout` flag on workflow nodes to permit concurrent runs against a live checkout without requiring worktree isolation (#1438).
- Explicit `tags` field in workflow YAML for categorization and filtering (#1190).
- Pi provider `ModelRegistry` support for custom model slugs and automatic auth bypass for unmapped providers (#1284).
- Autodetection of canonical Claude and Codex binary install paths so explicit config is not required on standard installations (#1361).

### Changed

- Model validation delegated entirely to provider SDKs; Archon no longer rejects unknown model strings at workflow load time, so new vendor models work immediately without an Archon update (#1463).
- Claude Agent SDK updated to 0.2.121 and Codex SDK to 0.125.0 (#1460).
- Default Opus model pin switched to the `opus[1m]` alias (#1395).

### Fixed

- PR-creating workflows now correctly target `$BASE_BRANCH` instead of a hardcoded branch name (#1479).
- Markdown code blocks inside `$nodeId.output` values no longer trigger false DAG validation errors (#1478).
- `CLAUDE_BIN_PATH` environment variable now honoured in dev mode on hosts with libc mismatches (#1481).
- Orchestrator clears stale session IDs on `error_during_execution` to prevent infinite failure loops (#1294).
- Bash and script node failure messages shortened and made more actionable (#1393).
- Pi provider structured-output parser now tolerates prose preamble before the JSON payload (#1440).
- Docker bind-mount restarts now register `safe.directory` for all repos, not only the primary one (#1307).
- CLI commands such as `--version` and `--help` no longer crash when bundled skill source files are absent (#1394).
- `--no-env-file` flag no longer incorrectly passed to the native Claude binary in dev mode (#1461).
- `$nodeId.output` references now substituted correctly inside approval gate messages (#1426).
- `ARTIFACTS_DIR`, `LOG_DIR`, and `BASE_BRANCH` now exported into bash node subprocess environments (#1387).
- Approval gate no longer bypassed after a reject-with-redraft on workflow resume (#1435).
- Discord login failure now contained so it does not crash the server process (#1365).
- Pi provider package-directory shim installed in compiled binary so Pi workflows run correctly outside a source checkout (#1360).

### Added

- **`$LOOP_PREV_OUTPUT` workflow variable (loop nodes only)** — exposes the previous iteration's cleaned output (after `<promise>` tag stripping) to the current iteration's prompt. Empty on the first iteration and on the first iteration after resuming from an interactive approval gate. Enables `fresh_context: true` loops to reference what the prior pass said or did without carrying full session history. (#1367)

### Changed

- **Provider/model resolution: trust the SDK, drop allow-lists.** Removed `inferProviderFromModel` and `isModelCompatible` entirely. Provider is now resolved via a flat explicit chain — `node.provider ?? workflow.provider ?? config.assistant` — and never inferred from the model string. Model strings pass through to the SDK unchanged; the SDK validates them at request time. Codex's stream loop now matches Claude's contract (every terminal close emits exactly one `result` chunk; `error` events without a recovering `turn.completed` synthesize `result.isError` with subtype `codex_stream_incomplete`; `turn.failed` becomes `codex_turn_failed`). AI nodes that exit the streaming loop with empty assistant text and no structured output now fail loudly with `dag.node_empty_output` instead of completing as silent zero-output successes. Provider-id typos (workflow-level and per-node) are caught at YAML load time. **Migration**: workflows that previously relied on cross-provider model inference (e.g. `model: gpt-5.2-codex` with no `provider:`, expecting Archon to pick `codex` because Claude's allow-list rejected the string) must now set `provider:` explicitly. Workflows that already set both `provider:` and `model:` — and workflows that set only `model:` matching `config.assistant` — keep working unchanged. (#1463)

### Fixed

- **Bash and script node failures no longer leak the inline script body into user-visible errors and logs.** When a `bash:` or `script:` DAG node failed, the error string interpolated `err.message` from Node's `ExecFileException`, which begins with `Command failed: bash -c <body>` (or `bun -e <body>`) — embedding the entire substituted script body. Pino's default error serializer compounded this by writing `err.message`, `err.stack`, and `err.cmd` separately, producing three copies of the body per failure across the CLI, Web UI, and `node_failed` event payload. Diagnostic output (e.g. `Expected ")" but found "x" at [eval]:4:241`) was buried at the end. A new `formatSubprocessFailure()` helper now strips the `Command failed:` prefix line, prefers `stderr` over the message body, tail-caps at 2 KB, and exposes a controlled `{exitCode, killed, stderrTail}` log subset — never the raw error. Timeout / ENOENT / EACCES branches now also log through the sanitized helper, so the body cannot leak via the timeout path either. (#1389)
- **Claude provider crashed in dev mode with `error: unknown option '--no-env-file'`.** The Claude Agent SDK switched from shipping `cli.js` to per-platform native binaries (via optional deps) in the 0.2.x series. Archon's `shouldPassNoEnvFile` predicate kept emitting the Bun-only `--no-env-file` flag in dev mode (when the SDK resolves its bundled binary), which the native binary rejects. Tightened the predicate to only emit the flag for explicitly-configured Bun-runnable JS entry points (`.js`/`.mjs`/`.cjs`). Target-repo `.env` isolation is unchanged — `stripCwdEnv()` at process boot remains the primary guard, and the native Claude binary does not auto-load `.env` from its cwd. (#1461)
- **Pi structured-output now tolerates reasoning-model prose preamble.** `tryParseStructuredOutput` previously returned `undefined` whenever the assistant text wasn't pure JSON, even when the JSON object was clearly emitted at the end of a "Let me evaluate..." preamble. Reasoning models — observed on Minimax M2.7 — routinely "think out loud" before emitting structured output despite explicit JSON-only prompts. The parser now falls back to a forward-scan from the first `{` when the clean parse fails, recovering the structured output without changing the success path for fully compliant models. (#1440)
- **`CLAUDE_BIN_PATH` is now honored in dev mode.** Previously the env var was silently ignored when running from source (`BUNDLED_IS_BINARY=false`) — `resolveClaudeBinaryPath()` early-returned `undefined` before reading it, leaving glibc Linux contributors with no working escape hatch when the Claude SDK's bundled-binary auto-resolution picked the musl variant first. The env-var check now runs in both modes; config-file path (`assistants.claude.claudeBinaryPath`) remains binary-mode-only since it's a per-repo, not per-machine setting. Env-loading and target-repo `.env` isolation are unchanged — same `stripCwdEnv()` boot-time guard and same `shouldPassNoEnvFile()` predicate run downstream. (#1481)

## [0.3.9] - 2026-04-22

First release with working compiled binaries since v0.3.6. Both v0.3.7 and v0.3.8 were tagged but neither shipped release assets — v0.3.7 was blocked by two genuine binary-runtime bugs (Pi SDK's module-init crash + Bun `--bytecode` producing broken output), and v0.3.8 was blocked by an unrelated CI smoke-test regression where `release.yml`'s Claude resolver test required an `origin` remote that the fresh `git init` test repo didn't have. Both superseded tags remain for history; their GitHub Releases were deleted at the time of tagging so `releases/latest` fell back to v0.3.6 throughout, keeping `install.sh` and Homebrew safe. v0.3.9 is what users actually install.

### Fixed

- **Release binary smoke test no longer fails on the fresh `git init` test repo.** The Claude resolver smoke in `release.yml` ran `archon workflow run archon-assist` against a tempdir with no `origin` remote; as of #1310's worktree auto-sync logic this fails with "neither origin/HEAD nor origin/main exist" before the resolver is reached, so the CI assertion (`"Claude Code not found"` in output) never matched and the linux-x64 build aborted — taking the entire release matrix down via fail-fast. Adding `--no-worktree` to both the negative and positive resolver tests skips isolation, which is what the tests actually want: they exercise the Claude resolver path, not worktree setup. (#1357)

## [0.3.8] - 2026-04-22

Tagged but never released. Intended as the hotfix for v0.3.7's binary-runtime crashes; the code fixes shipped in v0.3.9 actually originated here (Pi SDK module-init lazy-load, Bun `--bytecode` removal). v0.3.8's own release CI aborted on an unrelated smoke-test assertion in `release.yml` and no binaries were uploaded. The GitHub Release was deleted; the tag remains for history. See v0.3.9 for the release users actually install.

### Fixed

- **Compiled archon binaries no longer crash at startup when the Pi provider is bundled.** `@mariozechner/pi-coding-agent/dist/config.js` runs `readFileSync(getPackageJsonPath(), 'utf-8')` at module top-level, which inside a compiled binary resolves to `dirname(process.execPath) + '/package.json'` — a path that doesn't exist next to `/usr/local/bin/archon`, making every archon command (including `archon version`) crash with ENOENT before it ran. The Pi SDK and all Pi-dependent helper modules are now dynamically imported inside `PiProvider.sendQuery()`; registering Pi and instantiating the provider no longer touches Pi's module-init side effects. A regression test (`provider-lazy-load.test.ts`) walks the same `registerCommunityProviders()` + `getAgentProvider('pi')` path the CLI and server take and asserts neither SDK package was resolved. Claude and Codex providers keep their static import style — their SDKs have no equivalent module-init side effect. Unblocks the v0.3.7 release binaries that could not ship because of this bug. (#1355)
- **Release binary compile no longer silently produces broken bytecode.** `scripts/build-binaries.sh` dropped the `--bytecode` flag: Bun 1.3.11's bytecode step failed with `Failed to generate bytecode for ./cli.js` against the 0.3.7 module graph and fell through to producing a binary that crashed at module instantiation with "Expected CommonJS module to have a function wrapper". Windows was already excluded; this removes the flag everywhere. Release parity preserved via `--minify`. (#1354)

## [0.3.7] - 2026-04-22

Pi community provider, home-scoped workflows/commands/scripts, worktree policy, Web UI approval-gate auto-resume, three-path env model, and a breaking change to Claude Code binary resolution for compiled binary users.

### Added

- **Pi community provider (`@mariozechner/pi-coding-agent`).** First community provider under the Phase 2 registry (`builtIn: false`). One adapter exposes ~20 LLM backends (Anthropic, OpenAI, Google, Groq, Mistral, Cerebras, xAI, OpenRouter, Hugging Face, and more) via a `<pi-provider-id>/<model-id>` model format. Reads credentials from `~/.pi/agent/auth.json` (populated by running `pi /login` for OAuth subscriptions like Claude Pro/Max, ChatGPT Plus, GitHub Copilot) AND from env vars (env vars take priority per-request). Per-node workflow options supported: `effort`/`thinking` → Pi `thinkingLevel`; `allowed_tools`/`denied_tools` → filter Pi's 7 built-in coding tools; `skills` → resolved against `.agents/skills`, `.claude/skills` (project + user-global); `systemPrompt`; codebase env vars; session resume via `sessionId` round-trip. Unsupported fields (MCP, hooks, structured output, cost limits, fallback model, sandbox) trigger an explicit dag-executor warning rather than silently dropping. Use in workflow YAML: `provider: pi` + `model: anthropic/claude-haiku-4-5`. (#1270)
- **Inline sub-agent definitions on DAG nodes (`agents:`).** Define Claude Agent SDK `AgentDefinition`s directly in workflow YAML, keyed by kebab-case agent ID. The main agent can spawn them in parallel via the `Task` tool — useful for map-reduce patterns where a cheap model (e.g. Haiku) briefs items and a stronger model reduces. Removes the need to author `.claude/agents/*.md` files for workflow-scoped helpers. Claude only; Codex and community providers that don't support inline agents emit a capability warning and ignore the field. Merges with the internal `dag-node-skills` wrapper set by `skills:` on the same node — user-defined agents win on ID collision (a warning is logged). (#1276)
- **Home-scoped commands at `~/.archon/commands/`** — personal command helpers now reusable across every repo. Resolution precedence: `<repoRoot>/.archon/commands/` > `~/.archon/commands/` > bundled defaults. Surfaced in the Web UI workflow-builder node palette under a dedicated "Global (~/.archon/commands/)" section.
- **Home-scoped scripts at `~/.archon/scripts/`** — personal Bun/uv scripts now reusable across every repo. Script nodes (`script: my-helper`) resolve via `<repoRoot>/.archon/scripts/` first, then `~/.archon/scripts/`. Repo-scoped scripts with the same name override home-scoped ones silently; within a single scope, duplicate basenames across extensions still throw (unchanged from prior behavior).
- **1-level subfolder support for workflows, commands, and scripts.** Files can live one folder deep under their respective `.archon/` root (e.g. `.archon/workflows/triage/foo.yaml`) and resolve by name or filename regardless of subfolder. Matches the existing `defaults/` convention. Deeper nesting is ignored silently — see docs for the full convention.
- **`'global'` variant on `WorkflowSource`** — workflows at `~/.archon/workflows/` and commands at `~/.archon/commands/` now render with a distinct source label (no longer coerced to `'project'`). Web UI badges updated.
- **`getHomeWorkflowsPath()`, `getHomeCommandsPath()`, `getHomeScriptsPath()`, `getLegacyHomeWorkflowsPath()`** helpers in `@archon/paths`, exported for both internal discovery and external callers that want to target the home scope directly.
- **`discoverScriptsForCwd(cwd)`** in `@archon/workflows/script-discovery` — merges home-scoped + repo-scoped scripts with repo winning on name collisions. Used by the DAG executor and validator; callers no longer need to know about the two-scope shape.
- **Workflow-level worktree policy (`worktree.enabled` in workflow YAML).** A workflow can now pin whether its runs use isolation regardless of how they were invoked: `worktree.enabled: false` always runs in the live checkout (CLI `--branch` / `--from` hard-error; web/chat/orchestrator short-circuits `validateAndResolveIsolation`), `worktree.enabled: true` requires isolation (CLI `--no-worktree` hard-errors). Omit the block to let the caller decide (current default). First consumer: `.archon/workflows/repo-triage.yaml` pinned to `enabled: false` since it's read-only.
- **Per-project worktree path (`worktree.path` in `.archon/config.yaml`).** Opt-in repo-relative directory (e.g. `.worktrees`) where Archon places worktrees for that repo, instead of the default `~/.archon/workspaces/<owner>/<repo>/worktrees/`. Co-locates worktrees with the project so they appear in the IDE file tree. Validated as a safe relative path (no absolute, no `..`); malformed values fail loudly at worktree creation. Users opting in are responsible for `.gitignore`ing the directory themselves — no automatic file mutation. Credits @joelsb for surfacing the need in #1117.
- **Three-path env model with operator-visible log lines.** The CLI and server now load env vars from `~/.archon/.env` (user scope) and `<cwd>/.archon/.env` (repo scope, overrides user) at boot, both with `override: true`. A new `[archon] loaded N keys from <path>` line is emitted per source (only when N > 0). `[archon] stripped N keys from <cwd> (...)` now also prints when stripCwdEnv removes target-repo env keys, replacing the misleading `[dotenv@17.3.1] injecting env (0) from .env` preamble that always reported 0. The `quiet: true` flag suppresses dotenv's own output. (#1302)
- **`archon setup --scope home|project` and `--force` flags.** Default is `--scope home` (writes `~/.archon/.env`). `--scope project` targets `<cwd>/.archon/.env` instead. `--force` overwrites the target wholesale rather than merging; a timestamped backup is still written. (#1303)
- **Merge-only setup writes with timestamped backups.** `archon setup` now reads the existing target file, preserves non-empty values, carries user-added custom keys forward, and writes a `<target>.archon-backup-<ISO-ts>` before every rewrite. Fixes silent PostgreSQL→SQLite downgrade and silent token loss on re-run. (#1303)
- **`getArchonEnvPath()` and `getRepoArchonEnvPath(cwd)`** helpers in `@archon/paths`, plus a new `@archon/paths/env-loader` subpath exporting `loadArchonEnv(cwd)` shared by the CLI and server entry points.
- **`registerCommunityProviders()` aggregator** in `@archon/providers`. Process entrypoints (CLI, server, config-loader) now call one function to register every bundled community provider. Adding a new community provider is a single-line edit to this aggregator rather than touching each entrypoint — makes the Phase 2 "community providers are a localized addition" promise real.
- **`contributing/adding-a-community-provider.md` guide** — contributor-facing walkthrough of the Phase 2 registry pattern using Pi as the reference implementation.
- **`CLAUDE_BIN_PATH` environment variable** — highest-precedence override for the Claude Code SDK `cli.js` path (#1176)
- **`assistants.claude.claudeBinaryPath` config option** — durable config-file alternative to the env var (#1176)
- **Release-workflow Claude subprocess smoke test** — the release CI now installs Claude Code on the Linux runner and exercises the resolver + subprocess spawn, catching binary-resolution regressions before they ship

### Changed

- **Claude Code binary resolution** (breaking for compiled binary users): Archon no longer embeds the Claude Code SDK into compiled binaries. In compiled builds, you must install Claude Code separately (`curl -fsSL https://claude.ai/install.sh | bash` on macOS/Linux, `irm https://claude.ai/install.ps1 | iex` on Windows, or `npm install -g @anthropic-ai/claude-code`) and point Archon at the executable via `CLAUDE_BIN_PATH` env var or `assistants.claude.claudeBinaryPath` in `.archon/config.yaml`. The Claude Agent SDK accepts either the native compiled binary (from the curl/PowerShell installer at `~/.local/bin/claude`) or a JS `cli.js` (from the npm install). Dev mode (`bun run`) is unaffected — the SDK resolves via `node_modules` as before. The Docker image ships Claude Code pre-installed with `CLAUDE_BIN_PATH` pre-set, so `docker run` still works out of the box. Resolves silent "Module not found /Users/runner/..." failures on macOS (#1210) and Windows (#1087).
- **Home-scoped workflow location moved to `~/.archon/workflows/`** (was `~/.archon/.archon/workflows/` — a double-nested path left over from reusing the repo-relative discovery helper for home scope). The new path sits next to `~/.archon/workspaces/`, `archon.db`, and `config.yaml`, matching the rest of the `~/.archon/` convention. If Archon detects workflows at the old location, it emits a one-time WARN per process with the exact migration command: `mv ~/.archon/.archon/workflows ~/.archon/workflows && rmdir ~/.archon/.archon`. The old path is no longer read — users must migrate manually (clean cut, no deprecation window). Rollback caveat: if you downgrade after migrating, move the directory back to the old location.
- **Workflow discovery no longer takes a `globalSearchPath` option.** `discoverWorkflows()` and `discoverWorkflowsWithConfig()` now consult `~/.archon/workflows/` automatically — every caller gets home-scoped discovery for free. Previously-missed call sites in the chat command handler (`command-handler.ts`), the Web UI workflow picker (`api.ts GET /api/workflows`), and the orchestrator's single-codebase resolve path now see home-scoped workflows without needing a maintainer patch at every new call site. Closes #1136; supersedes that PR (credits @jonasvanderhaegen for surfacing the bug class).
- **Dashboard nav tab** now shows a numeric count of running workflows instead of a binary pulse dot. Reads from the existing `/api/dashboard/runs` `counts.running` field; same 10s polling interval.
- **Workflow run destructive actions** (Abandon, Cancel, Delete, Reject) now use a proper confirmation dialog matching the codebase-delete UX, replacing the browser's native `window.confirm()` popups. Each dialog includes context-appropriate copy describing what the action does to the run record.

### Fixed

- **Web UI approval gates now auto-resume.** Previously, clicking Approve or Reject on a paused workflow from the Web UI only recorded the decision — the workflow never continued, and the user had to send a follow-up chat message (or use the CLI) to resume. Three fixes: (1) orchestrator-agent now threads `parentConversationId` through `executeWorkflow` for every web dispatch, (2) the `POST /approve` and `POST /reject` API handlers dispatch `/workflow run <name> <userMessage>` back through the orchestrator when `parent_conversation_id` is set and points at a web-platform parent (mirrors `workflowApproveCommand`/`workflowRejectCommand` on the CLI; non-web parents skip the auto-resume to prevent cross-adapter misrouting), and (3) the during-streaming status check in the DAG executor tolerates the `paused` state so a concurrent AI node in the same topological layer finishes its own stream rather than being aborted when a sibling approval node pauses the run. The Web UI reject button uses the proper `ConfirmRunActionDialog` with an optional reason textarea (was `window.confirm` in the chat card, and lacked a reason input on the dashboard) — the trimmed reason propagates to `$REJECTION_REASON` in the workflow's `on_reject` prompt. Credits @jonasvanderhaegen for surfacing and diagnosing the bug in #1147 (that PR was 87 commits stale on a dev that had since refactored the reject UX; this is a fresh re-do on current `dev`). Closes #1131.
- **Server startup no longer marks actively-running workflows as failed.** The `failOrphanedRuns()` call has been removed from `packages/server/src/index.ts` to match the CLI precedent (`packages/cli/src/cli.ts:256-258`). Per the new CLAUDE.md principle "No Autonomous Lifecycle Mutation Across Process Boundaries", a stuck `running` row is now transitioned explicitly by the user: via the per-row Cancel/Abandon buttons on the dashboard workflow card, or `archon workflow abandon <run-id>` from the CLI. (`archon workflow cleanup` is a separate command that deletes OLD terminal runs for disk hygiene — it does not handle stuck `running` rows.) Closes #1216.
- **`MCP server connection failed: <plugin>` noise no longer surfaces in workflow runs.** The dag-executor now loads the workflow node's `mcp:` config file once and filters the SDK's failure message to only the servers the workflow actually configured. User-level Claude plugin MCPs (e.g. `telegram` inherited from `~/.claude/`) that fail to connect in the headless subprocess are debug-logged as `dag.mcp_plugin_connection_suppressed` instead of being forwarded to the conversation. Other provider warnings (⚠️) surface unchanged. Credits @MrFadiAi for reporting the issue in #1134 (that PR was 9 days stale and conflicting; this is a fresh re-do on current `dev`).
- **`archon setup` no longer writes to `<repo>/.env`.** Prior versions unconditionally wrote the generated config to both `~/.archon/.env` and `<repo>/.env`, destroying user-added secrets and silently downgrading PostgreSQL configs to SQLite when re-run in "Add" mode. The write side now targets exactly one archon-owned file (home or project scope via `--scope`), merges into existing content by default, and writes a timestamped backup. `<repo>/.env` is never touched — it belongs to the user's target project. (#1303)
- **CLI and server no longer silently lose repo-local env vars.** Previously, env vars in `<repo>/.env` were parsed, deleted from `process.env` by `stripCwdEnv()`, and the only output operators saw was `[dotenv@17.3.1] injecting env (0) from .env` — which read as "file was empty." Workflows that needed `SLACK_WEBHOOK` or similar had no way to recover without knowing to use `~/.archon/.env`. The new `<cwd>/.archon/.env` path + archon-owned log lines make the load state observable and recoverable. (#1302)
- **Bumped transitive `axios` to `^1.15.0` via root `overrides` to clear CVE-2025-62718** (NO_PROXY bypass via hostname normalization → potential SSRF). Archon pulls `axios` transitively through `@slack/bolt` and `@slack/web-api`; both semver ranges (`^1.12.0` and `^1.13.5`) accept the override cleanly, so no API surface changes. Credits @stefans71 for identifying and reporting the vulnerability in #1153. Closes #1053.
- **Stale workspace symlink no longer reported as "not in a git repository" by the CLI.** When `archon workflow run` (or `--resume`) is invoked from a valid git repo whose `~/.archon/workspaces/<owner>/<repo>/source` symlink points somewhere else (common after moving/renaming the checkout), auto-registration fails but the repo is fine. Previously both the worktree-creation and resume paths fell through to the generic `Cannot create worktree: not in a git repository` / `Cannot resume: Not in a git repository` errors — a lie that sent users down the wrong diagnostic path. Both sites now preserve the registration error and throw `Cannot {create worktree,resume}: repository registration failed.` with the original cause and a concrete cleanup hint (`Remove the stale workspace entry at <path> and retry`) when the failure matches the `createProjectSourceSymlink()` shape. Credits @Bortlesboat for identifying the root cause and the parser approach in #1157. Closes #1146.
- **Cross-clone worktree isolation**: prevent workflows in one local clone from silently adopting worktrees or DB state owned by another local clone of the same remote. Two clones sharing a remote previously resolved to the same `codebase_id`, causing the isolation resolver's DB-driven paths (`findReusable`, `findLinkedIssueEnv`, `tryBranchAdoption`) to return the other clone's environment. All adoption paths now verify the worktree's `.git` pointer matches the requesting clone and throw a classified error on mismatch. `archon-implement` prompt was also tightened to stop AI agents from adopting unrelated branches they see via `git branch`. Thanks to @halindrome for the three-issue root-cause mapping. (#1193, #1188, #1183, #1198, #1206)

### Removed

- **`globalSearchPath` option** from `discoverWorkflows()` and `discoverWorkflowsWithConfig()`. Callers that previously passed `{ globalSearchPath: getArchonHome() }` should drop the argument; home-scoped discovery is now automatic.
- **`@anthropic-ai/claude-agent-sdk/embed` import** — the Bun `with { type: 'file' }` asset-embedding path and its `$bunfs` extraction logic. The embed was a bundler-dependent optimization that failed silently when Bun couldn't produce a usable virtual FS path (#1210, #1087); it is replaced by explicit binary-path resolution.

## [0.3.6] - 2026-04-12

Web UI workflow experience improvements, CWD environment leak protection, and bug fixes.

### Added

- Workflow result card now shows status, duration, node count, and artifact links in chat (#1015)
- Loop iteration progress display in the workflow execution view (#1014)
- Artifact file paths in chat messages are now clickable (#1023)

### Changed

- CWD `.env` variables are now stripped from AI subprocess environments at the `@archon/paths` layer, replacing the old `SUBPROCESS_ENV_ALLOWLIST` approach. Prevents accidental credential leaks from target repo `.env` files (#1067, #1030, #1098, #1070)
- Update check cache TTL reduced from 24 hours to 1 hour

### Fixed

- Duplicate text and tool calls appearing in workflow execution view
- `workflow_step` SSE events not handled correctly, causing missing progress updates
- Nested interactive elements in workflow UI causing React warnings
- Workflow status messages not splitting correctly in WorkflowLogs
- Incorrect `remainingMessage` suppression in stream mode causing lost output
- Binary builds now use `BUNDLED_VERSION` for the app version instead of reading `package.json`

## [0.3.5] - 2026-04-10

Fixes for `archon serve` process lifecycle and static file serving.

### Fixed

- **`archon serve` process exits immediately**: the CLI called `process.exit(0)` after `startServer()` returned, killing the server. Now blocks on SIGINT/SIGTERM so the server stays running (#1047)
- **Web dist path existence check**: server logs a warning at startup if the web dist directory is missing, instead of silently serving 404s
- **Favicon route**: added explicit `/favicon.png` route for the web UI

## [0.3.4] - 2026-04-10

Binary env loading fix and release infrastructure improvements.

### Added

- **Docs site redesign**: logo, dark theme, feature cards, and enhanced CSS (#1022)

### Changed

- **Server env loading for binary support**: removed redundant CWD `.env` stripping — `SUBPROCESS_ENV_ALLOWLIST` and the env-leak gate already prevent target repo credentials from reaching AI subprocesses. Server now loads `~/.archon/.env` with `override: true` for all keys (not just `DATABASE_URL`), skips the `import.meta.dir` `.env` path in binary mode, and defaults `CLAUDE_USE_GLOBAL_AUTH=true` when no explicit credentials are set (#1045)
- **Workspace version sync**: all `packages/*/package.json` versions now sync from the root `package.json` during releases via `scripts/sync-versions.sh`

### Fixed

- **`archon serve` crash in compiled binaries**: the CWD env stripping + baked `import.meta.dir` path caused all credentials to be lost, triggering `no_ai_credentials` exit on every startup
- **CLI `version` command reading stale version**: dev mode now reads from the monorepo root `package.json` instead of the CLI package's own version field
- **Release CI web build**: fixed `bun --filter` syntax and added missing `remark-gfm` transitive dependencies for Bun hoisting

## [0.3.3] - 2026-04-10

Binary distribution improvements, new workflow node type, and a batch of bug fixes.

### Added

- **`archon serve` command**: one-command way for compiled binary users to start the web UI server. Downloads a pre-built web UI tarball from GitHub releases on first run, verifies SHA-256 checksum, caches locally, then starts the full server (#1011)
- **Automatic update check**: binary users see a notification when a newer version is available on GitHub. Non-blocking, cached for 24 hours (#1039)
- **Script node type for DAG workflows**: `script:` nodes run inline TypeScript/Python or named scripts from `.archon/scripts/` via `bun` or `uv` runtimes. Supports `deps:` for dependency installation and `timeout:` in milliseconds (#999)
- **Codex native binary auto-resolution**: compiled builds now locate the Codex CLI binary automatically instead of requiring a manual `CODEX_CLI_PATH` override (#995, #1012)

### Fixed

- **Workflow reject ignores positional reason**: `archon workflow reject <id> <reason>` now correctly passes the reason argument to the rejection handler
- **Windows script path separators**: normalize backslashes to forward slashes in script node paths for cross-platform compatibility
- **PowerShell `Add-ToUserPath` corruption**: installer no longer corrupts `PATH` when only a single entry exists (#1000)
- **Validator `Promise.any` race condition**: script runtime checks no longer fail intermittently due to a `Promise.any` edge case (#1007, #1010)
- **Interactive-prd workflow bugs**: fixes to loop gate handling, variable substitution, and node ordering (#1001, #1002, #1003, #1005)
- **Community forge adapter exports**: added explicit export entries for Gitea and GitLab adapters so they resolve correctly in compiled builds (#1041)
- **Workflow graph view without codebase**: the web UI workflow graph now loads correctly even when no codebase is selected (#958)

## [0.3.2] - 2026-04-08

Critical hotfix: compiled binaries could not spawn Claude. Also fixes an env-leak gate false-positive for unregistered working directories.

### Fixed

- **Claude SDK spawn in compiled binaries**: the Claude Agent SDK was resolving its `cli.js` via `import.meta.url` of the bundled module, which `bun build --compile` freezes at build time to the build host's absolute `node_modules` path. Every binary shipped from CI carried a `/Users/runner/work/Archon/...` path that existed only on the GitHub Actions runner, and every `workflow run` hit `Module not found` after three retries. Now imports `@anthropic-ai/claude-agent-sdk/embed` so `cli.js` is embedded into the binary's `$bunfs` and extracted to a real temp path at runtime (#990).
- **Env-leak gate false-positive for unregistered cwd**: pre-spawn scan now skips cwd paths that aren't registered as codebases instead of blocking the workflow (#991, #992).

## [0.3.1] - 2026-04-08

Patch release: SQLite migration fix for existing databases and release build pipeline fix.

### Fixed

- **SQLite migration for `allow_env_keys`**: add the missing `allow_env_keys` column to the `codebases` schema and a migration so databases created before v0.3.0 upgrade cleanly instead of erroring on first query (#988).
- **Release workflow binary builds**: wire `.github/workflows/release.yml` back to `scripts/build-binaries.sh` so tagged releases actually produce platform binaries and `checksums.txt` (#986, #987).

## [0.3.0] - 2026-04-08

Env-leak gate hardening, SSE reliability fixes, isolation cleanup smarter merge detection, build/version improvements, and deploy hardening.

### Added

- **Env-leak gate (target repo `.env` keys)**: scan auto-loaded `.env` filenames for 7 sensitive keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) and refuse to register or spawn into a codebase whose `.env` would silently re-inject keys into Claude/Codex subprocesses. Default is fail-closed (`allow_env_keys = false`). Includes a per-codebase consent column, registration gate, pre-spawn check in both Claude and Codex clients, and a 422 API error with web UI checkbox (#1036).
- **CLI `--allow-env-keys` flag** for `archon workflow run` — grant env-leak-gate consent during auto-registration without needing the Web UI. Audit-logged as `env_leak_consent_granted` with `actor: 'user-cli'` (#973, #983).
- **Global `allow_target_repo_keys` flag** in `~/.archon/config.yaml` — bypass the env-leak gate for all codebases on this machine. Per-repo `.archon/config.yaml` `allow_target_repo_keys: false` re-enables the gate for that repo. The server emits `env_leak_gate_disabled` once per process per source the first time `loadConfig` resolves the bypass as active (#973, #983).
- **`PATCH /api/codebases/:id`** endpoint to flip `allow_env_keys` on existing codebases without delete/re-add. Audit-logged at `warn` level on every grant and revoke, including a `scanStatus` field that distinguishes "scanned" from "scan failed" so audit reviewers can tell empty key lists apart (#973, #983).
- **Settings → Projects per-row toggle** to grant or revoke env-key consent retroactively, with an "env keys allowed" badge and inline error feedback if the PATCH fails (#973, #983).
- **Startup env-leak scan**: when `allow_target_repo_keys` is not set, the server emits one `startup_env_leak_gate_will_block` warn per registered codebase whose `.env` would block the next spawn. Skipped entirely when the global bypass is active (#973, #983).
- **Squash-merge and PR-merge detection** for `isolation cleanup --merged`. Unions three signals (ancestry via `git branch --merged`, patch equivalence via `git cherry`, and PR state via `gh`) to safely clean up worktrees whose branches were squash-merged. Adds `--include-closed` flag to also remove worktrees whose PRs were closed without merging (#1027).
- **Git commit hash in `archon version`** output. Read at runtime via `git rev-parse` in dev or from a build-time constant in compiled binaries; falls back to `unknown` (#1035).

### Changed

- **Env-leak gate error messages** are now context-aware: separate remediation copy for Web Add-Project, CLI auto-register, and pre-spawn-of-existing-codebase paths. Previously every error pointed at the Web UI checkbox even from the CLI (#973, #983).
- **SSE event buffer TTL** raised from 3s to 60s and capacity from 50 to 500 events, fixing dropped `tool_result` events during the 5s reconnect grace window that left tool cards perpetually spinning. Cleanup timer now resets on each new event so the buffer is held for TTL past the most recent event, not the first one. Buffer overflow and TTL expiration now log at `warn` level for observability (#1037).
- **Binary build detection** moved from runtime env sniffing (`import.meta.dir` / `process.execPath`) to a build-time `BUNDLED_IS_BINARY` constant in `@archon/paths`. Logger uses `pino-pretty` as a destination stream on the main thread instead of a worker-thread transport, eliminating the `require.resolve('pino-pretty')` lookup that crashed inside Bun's `$bunfs` virtual filesystem in compiled binaries. Same code path runs in dev and binaries — no environment detection (#982).
- **Cloud-init deployment script** hardened: dedicated `archon` user (docker group, no sudo) with SSH keys copied from the default cloud user, 2GB swapfile to prevent OOM during docker build on small VPSes, `ufw allow 443/tcp` and `443/udp` for HTTP/3 QUIC, fail-fast on network errors, and clearer setup-complete messaging (#981).

### Fixed

- **Env-leak gate worktree path lookup**: pre-spawn consent check now falls back to `findCodebaseByPathPrefix()` when the exact path lookup misses, so workflow runs in `.../worktrees/feature-branch` correctly inherit consent from the source codebase (#1036).
- **`EnvLeakError` FATAL classification** in the workflow executor now checks `error.name === 'EnvLeakError'` directly instead of pattern-matching the message, immune to message rewording (#1036).
- **Scanner unreadable-file handling**: distinguishes `ENOENT` (skip) from `EACCES` and other errors so unreadable `.env` files surface as findings instead of silently bypassing the gate (#1036).

### Security

- The default `allow_env_keys` per codebase is `false` (fail-closed). Codebases with sensitive keys in their auto-loaded `.env` files (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) are blocked at the next workflow run. **Remediation paths** (any one): (1) remove the key from `.env`, (2) rename to `.env.secrets`, (3) toggle "Allow env keys" in Settings → Projects, (4) `archon workflow run --allow-env-keys ...`, (5) set `allow_target_repo_keys: true` in `~/.archon/config.yaml`. See `docs/reference/security.md` for full details (#1036, #973, #983).

## [0.2.12] - 2026-03-20

Chat-first navigation redesign, DAG graph viewer, per-node MCP and skills, and extensive bug fixes across the web UI and workflow engine.

### Added

- **Chat-first layout redesign** with top-level tab navigation replacing sidebar nav (#666, #673)
- **DAG workflow graph viewer** with split-panel layout for visual workflow inspection (#712)
- **Per-node MCP servers** for DAG workflows — configure MCP server files per node with env var expansion (#688)
- **Per-node skills** for DAG workflows — preload skills via AgentDefinition wrapping (#689)
- **Default worktree isolation** for CLI workflows with auto-detected base branch (#692)
- **Mission Control cards** with richer grouping by parent chat (#673)
- **Tool result capture** via PostToolUse hook streamed live to Web UI
- **Zustand state management** for workflow store, replacing manual state (#693)
- **Welcoming empty chat state** with suppressed disconnected/no-project noise (#670)
- Issue context details in workflow startup log events (#737)
- Running workflow count in health endpoint (#718, #719)
- Prerequisites section added to README quickstart

### Changed

- README restructured with content extracted to `/docs` directory
- Shared executor infrastructure extracted from monolithic executor (#685)
- Workflow discovery split into its own module for cleaner loading
- Duplicated helpers extracted across executor, command-handler, and cleanup-service (#633)
- Worktree-per-codebase limit removed
- Deduplicated `setConversationDbId` pattern across adapters (#651)

### Fixed

- SSE race condition causing loading indicators to break after first workflow invocation
- Tool call cards not rendering during live SSE streaming in chat (#754)
- Standalone active workflows not grouped into shared grid (#755)
- Conversation list not scrollable in sidebar (#747, #750)
- Duplicate tool calls in WorkflowLogs from SSE+DB merge conflicts (#705, #720, #721)
- Ghost DB entries in CLI isolation commands
- Tool output lost across periodic flush in workflow logs
- `conversationId` not URL-encoded in SSE EventSource for forge adapters (#658)
- Claude SDK crash when invoked as root (#733)
- Worktree sharing across conversations and web workers (#716)
- Orphan conversation cleanup and rename error surfacing (#726)
- Query error states missing from sidebar and context components (#727)
- localStorage guard and background polling issues (#725)
- Workflow builder black screen and DAG log filtering (#675)
- Idle timeout not detecting stuck tool calls during execution (#649)
- `commitAllChanges` failing on empty commits (#745)
- Explicit base branch config now required for worktree creation (#686)
- Subprocess-level retry added to CodexProvider (#641)
- Validate `cwd` query param against registered codebases (#630)
- Server-internal paths redacted from `/api/config` response (#632)
- SQLite conversations index missing `WHERE deleted_at IS NULL` (#629)

## [0.2.11] - 2026-03-16

Git workflow and release automation.

### Added

- **Dev branch workflow** — `dev` is now the working branch; `main` is the release branch. All feature work branches off `dev` (#684)
- **`/release` skill** — stack-agnostic release automation that generates changelog entries, bumps version, and creates a PR to main

### Changed

- GitHub default branch changed from `main` to `dev`

## [0.2.10] - 2026-03-16

CLI-Web observability overhaul, comprehensive test coverage, and per-node hooks.

### Added

- **CLI-Web observability overhaul** — DAG visualization, cancel support, metadata display, and progress tracking across CLI and Web UI
- **Per-node SDK hooks** for DAG workflows — attach static hook callbacks to individual Claude nodes for tool control and context injection (#634)
- **Multi-layer transient error retry** for SDK subprocess crashes with exponential backoff (#639)
- **Comprehensive test coverage** across all packages — postgres adapter, clone handler, orchestrator agent, error formatter, API routes (#645)
- **Windows test compatibility** — resolved 33 Windows-specific test failures (#644)

### Changed

- Tool call persistence decoupled from web adapter for cleaner architecture (#642, #652)
- Loop and DAG executors now emit structured SSE events for live tool cards (#656)

### Fixed

- Loading indicator race condition and workflow tool call duration display (#654, #655, #657)
- DAG node cancel detection during streaming and UTC timestamp elapsed time
- Idle timeout excluded from post-loop cancel classification
- Flaky message-cache test caused by `Date.now()` drift

## [0.2.9] - 2026-03-13

DAG hardening, security fixes, validate-pr workflow, and worktree lifecycle management.

### Added

- **`archon complete <branch>` command** for worktree lifecycle cleanup — removes worktree + local/remote branches (#601)
- **`--json` flag for `workflow list`** — machine-readable workflow output (#594)
- **`archon-validate-pr` workflow** with per-node idle timeout support (#635)
- **Typed SessionMetadata** with Zod validation for safer metadata handling (#600)
- **`persistSession: false`** in ClaudeProvider to avoid disk pollution from session transcripts (#626)
- **DAG workflow for GitHub issue resolution** with structured node pipeline

### Changed

- Claude Agent SDK updated to v0.2.74 (#625)

### Fixed

- **Shell injection via `$nodeId.output` in bash nodes** — output is now properly escaped (#591)
- DAG `when:` parse errors now fail-closed (skip node) instead of fail-open (#590)
- Unknown `$nodeId.output` refs warn instead of silently returning empty string (#593)
- Isolation resolver no longer swallows errors or leaks partial state (#597)
- `extractOwnerRepo` no longer silently produces `undefined` path segments (#592)
- Chat stuck states after failed message send (#578, #589)
- DAG node events properly wired to frontend (#577, #602)
- Worktree creation no longer moves canonical repo HEAD (#572)
- Conversation DELETE/PATCH now use platform ID instead of internal DB ID (#575)
- DAG workflow duration computed once for consistency (#570, #573)
- SSE gaps from ordered lock events and retract preserving tool calls (#581)
- Sidebar delete now clears selection and guards localStorage (#582)
- Git fetch errors classified in syncRepository (#574)
- `DATABASE_URL` loaded from `~/.archon/.env` for CLI/server parity
- API returns 400 when `conversationId` is provided in POST `/api/conversations` (#595)

## [0.2.8] - 2026-03-06

Skills system overhaul and workshop documentation.

### Added

- **Archon-dev skill** with routing to 10 specialized cookbooks (research, plan, implement, review, debug, commit, PR, issue)
- **Rulecheck skill** — autonomous agent that scans for CLAUDE.md rule violations, creates PRs with fixes, and notifies via Slack
- **Triage skill** — upgraded from command to skill with custom agent for GitHub issue labeling
- **Save-task-list skill** — upgraded from command to skill with SessionStart hook for task restoration
- **Replicate-issue skill** for systematic GitHub issue reproduction
- **Workshop documentation** — part 1 and part 2 guides, combined rundown, and feature coverage matrix

### Changed

- Default AI assistant switched from Codex to Claude
- Skills upgraded from `.claude/commands` to `.claude/skills` with dedicated directories

## [0.2.7] - 2026-02-26

Monorepo deep extraction and visual workflow builder.

### Added

- **Visual workflow builder** with React Flow for drag-and-drop workflow creation (#471)
- **AI-generated conversation titles** + CLI-to-Web UI integration (#515)
- **Workflow Command Center** — unified dashboard for cross-project workflow observability with pagination and filtering
- **`@archon/paths` package** extracted from `@archon/core` — path resolution and logger with zero internal deps (#483)
- **`@archon/git` package** extracted from `@archon/core` — git operations with branded types (#492)
- **`@archon/isolation` package** extracted from `@archon/core` — worktree isolation with provider abstraction (#492)
- **`@archon/adapters` package** extracted from `@archon/server` — platform adapters for Slack, Telegram, GitHub, Discord (#499)
- **`@archon/workflows` package** extracted from `@archon/core` — workflow engine with loader, router, executor, DAG (#507)

### Changed

- Backward-compat re-exports removed from `@archon/core` — use direct package imports (#512)

### Fixed

- Workflow dispatch history loss, cancel, and streaming UX (#475, #480)
- Workflow summary duplicate on chat navigation (#490)
- Text buffer flushed before workflow_dispatch SSE events (#491, #498)
- SQLite adapter RETURNING test fixture (#508)
- Mock restoration in 3 test files to prevent cross-file pollution (#509, #510)
- Windows path fixes for Archon directories

## [0.2.6] - 2026-02-21

DAG workflow engine, orchestrator agent, and per-node tool restrictions.

### Added

- **DAG workflow engine** with parallel execution, conditional branching, and `$nodeId.output` substitution (#450)
- **Orchestrator agent** that routes natural language to workflows and passes prompts through (#452)
- **Per-node and per-step tool restrictions** — `allowed_tools` and `denied_tools` for Claude nodes (#454)
- **Workflow builder backend APIs** (Phase A) — validate, fetch, save, and delete workflows (#471)
- **Session retention policy** for automatic cleanup of old sessions (#306)
- **Failed workflow resume** from prior artifacts on same branch (#440)

### Changed

- Claude Agent SDK upgraded to 0.2.45 and Codex SDK to 0.104.0 (#448)
- Workflow step lifecycle logs promoted from debug to info (#469)

### Fixed

- Router bypass when AI uses tools instead of `/invoke-workflow` (#449)
- Cancelled workflow status handled in frontend (#458)
- Workflows always run in isolated worktree regardless of registration method (#457)
- `--branch` and `--no-worktree` conflict in CLI (#545)
- `/invoke-workflow` chunk suppressed before streaming to frontend (#486)
- Idle timeout added to streaming loops to prevent executor hang (#552)
- Codex model access errors surfaced with actionable guidance (#438)

## [0.2.5] - 2026-02-17

Web UI launch, structured logging, and major stabilization.

### Added

- **Archon Web UI** — React frontend with SSE streaming, workflow events, and conversation management
- **Pino structured logging** replacing console.log across all packages (#388)
- **Project-centric `~/.archon/` layout** — workspaces organized by `owner/repo` (#382)
- **Session deactivation reasons** stored in database for audit trail (#303, #385)
- **Remote branch cleanup** when PR is merged
- **Workflow log duration, tokens, and validation events** (#417)
- **Save-task-list command** for persisting task lists across sessions

### Changed

- `~/.archon/` restructured to project-centric layout (#382)
- Database command templates deprecated in favor of filesystem commands (#425)
- SQLite-first documentation with Postgres as optional (#418)
- `transitionSession` wrapped in database transaction for atomicity (#408)
- Codex SDK bumped to 0.101.0

### Fixed

- `.env` resolution in worktrees with credential error guidance (#404)
- CLI picking up `DATABASE_URL` from target repo `.env` (#389)
- PRs targeting wrong base branch instead of configured one (#387)
- Client error handling and GitHub self-triggering (#223, #240, #407)
- Handler bugs: JSON parsing, dotenv worktree, error messages (#392-#395, #406)
- Model selection and Codex options wiring (#428)
- SQLite busy timeout to prevent database locks (#418, #420)
- Workflow load errors and router failures surfaced to users (#410)
- WorkflowInvoker crash from workflows API type mismatch (#436)
- `getCodebaseCommands()` returning mutable reference (#379, #384)

## [0.2.4] - 2026-02-05

SQLite as default database and simplified CLI setup.

### Added

- **SQLite as default database** — zero-config setup with `~/.archon/archon.db`, no PostgreSQL required
- **Simplified CLI setup** — streamlined first-run experience on macOS/Linux

### Fixed

- Combined SQL schema syntax error (extra comma)
- Post-install configuration for Ubuntu VPS deployments

## [0.2.3] - 2026-01-31

Archon CLI skill, workflow routing improvements, and configuration fixes.

### Added

- **Archon CLI skill** for Claude Code — run workflows from within Claude Code sessions (#331, #332, #333)
- **Interactive setup wizard** and config editor for the Archon skill
- **`/workflow run` command** for direct workflow invocation from CLI
- **`archon-plan-to-merge` workflow** for end-to-end plan execution (#346)
- **Workflow error visibility** — `/workflow list` and `/workflow reload` show per-file load errors (#260, #263, #264)
- **Case-insensitive workflow routing** — router falls back to case-insensitive match (#263)

### Changed

- Workflow artifacts standardized with workflow-scoped paths (#352)
- Resilient workflow loading — one broken YAML no longer aborts loading all workflows (#260)
- `baseBranch` config option wired up for worktree creation (#330, #334)

### Fixed

- Config parse errors surfaced to users instead of silently failing (#284, #286)
- Workflow router prioritizes user intent over context (#365)
- Issue context passed to workflows for non-slash commands (#215)
- Cross-platform path splitting for worktree isolation (#245)
- WorktreeProvider error handling and silent failures (#276)
- Router error feedback with available workflow names (#263)
- Metadata serialization failure when `github_context` present (#262)
- Consecutive unknown errors tracked in workflow executor (#259)
- Thread inheritance error handling with logging and tests (#269)
- Isolation environments partial index replaces full unique constraint (#239)

## [0.2.2] - 2026-01-22

Documentation improvements and bug fixes.

### Added

- **CLI documentation** - User guide and developer guide with architecture diagrams (#326)
- **Private repo installation guide** using `gh` CLI for authenticated cloning
- **Manual release process** documentation for when GitHub Actions unavailable

### Changed

- **Repository ownership** migrated from `raswonders` to `dynamous-community`

### Fixed

- Dockerfile monorepo workspace structure for proper package resolution

## [0.2.1] - 2026-01-21

Server migration to Hono and CLI binary distribution infrastructure.

### Added

- **CLI binary distribution** - Standalone binaries for macOS/Linux with curl install and Homebrew formula (#325)
- **Bundled defaults** - Commands and workflows embedded at compile time for binary builds (#325)
- **Runtime default loading** - Load default commands/workflows at runtime instead of copying on clone (#324)
- **Default opt-out** - Config options `loadDefaultCommands` and `loadDefaultWorkflows` (#324)
- **Version command enhancements** - Shows platform, build type (binary/source), and database type (#325)

### Changed

- **Express to Hono migration** - Replaced Express with Hono for improved performance and Bun integration (#318)
- **Default port** changed from 3000 to 3090
- **ESLint zero-warnings policy** enforced in CI (#316)
- **CLAUDE.md consolidation** - Removed duplications and streamlined documentation (#317)

## [0.2.0] - 2026-01-21

Monorepo restructure introducing the CLI package for local workflow execution.

### Added

- **Monorepo structure** with `@archon/core`, `@archon/server`, and `@archon/cli` packages (#311)
- **CLI entry point** with `workflow list`, `workflow run`, and `version` commands (#313)
- **Database abstraction layer** supporting both PostgreSQL and SQLite (#314)
- **SQLite auto-detection** - uses `~/.archon/archon.db` when `DATABASE_URL` not set (#314)
- **Isolation commands** - `isolation list` and `isolation cleanup` for worktree management (#313)

### Fixed

- Surface git utility errors instead of swallowing silently (#292)

## [0.1.6] - 2026-01-19

Provider selection and session audit trail.

### Added

- **Config-based provider selection** for workflows - choose Claude or Codex per workflow (#283)
- **Session state machine** with immutable sessions for full audit trail (#302)
- **Workflow status visibility** - track running workflows per conversation (#256)
- Codex sandbox/network settings and progress logging (#290)

### Changed

- Comprehensive isolation module code review (#274)

### Fixed

- Stale workspace: sync before worktree creation (#287)
- Add defaults subdirectory to command search paths (#289)

## [0.1.5] - 2026-01-18

Major stability release with comprehensive bug fixes and test coverage.

### Added

- **Worktree-aware automatic port allocation** for parallel development (#178)
- **GitHub thread history** - fetch previous PR/issue comments as context (#185)
- **Cloud deployment support** for `with-db` profile (#134)
- Integration tests for orchestrator workflow routing (#181)
- Concurrent workflow detection tests (#179)
- Comprehensive AI error handling tests for workflow executor (#176)

### Changed

- Deep orchestrator code review refactor (#265)
- Improve error handling and code clarity in server entry point (#257)

### Fixed

- Workflows should only load from `.archon/workflows/` (#200)
- PR worktrees use actual branch for same-repo PRs (#238)
- GitHub adapter parameter bug causes clone failures (#209)
- Auto-detect Claude auth when `CLAUDE_USE_GLOBAL_AUTH` not set (#236)
- Worktree provider cleans up branches when worktrees are deleted (#222)
- Extract port utilities to prevent test conflicts with running server (#251)
- Workflows ensure artifacts committed before completing (#203)
- Worktree creation fails when orphan directory exists (#208)
- Add logging to detect silent updateConversation failures (#235)
- Auto-sync `.archon` folder to worktrees before workflow discovery (#219)
- Consolidate startup messages into single workflow start comment (#177)
- Show repo identifier instead of server filesystem path (#175)
- Check for existing PR before creating new one (#195)
- Use empty Slack token placeholders in .env.example (#249)

## [0.1.4] - 2026-01-15

Developer experience improvements and worktree stability.

### Added

- **Auto-copy default commands/workflows** on `/clone` (#243)
- **Pre-commit hook** to prevent formatting drift (#229)
- **Claude global auth** - `CLAUDE_USE_GLOBAL_AUTH` for SDK built-in authentication (#228)

### Changed

- Update README with accurate command reference and new features (#242)

### Fixed

- Copy `.archon` directory to worktrees by default (#210)
- Stale workflow cleanup and defense-in-depth error handling (#237)
- Cleanup service handles missing worktree directories gracefully (#207)
- Worktree limit blocks workflow execution instead of falling back to main (#197)
- Bot self-triggering on own comments (#202)
- Remove unnecessary String() calls in workflow db operations (#182)

## [0.1.3] - 2026-01-13

Workflow engine improvements with autonomous execution and parallel steps.

### Added

- **Ralph-style autonomous iteration loops** for plan-until-done execution (#168)
- **Parallel block execution** for workflows - run multiple steps concurrently (#217)
- **Workflow router** with platform context for intelligent intent detection (#170)
- **Emoji status indicators** for workflow messages (#160)
- Tests for logger filesystem error handling (#133)

### Changed

- Make `WorkflowDefinition.steps` readonly for immutability (#136)

### Fixed

- Detect and block concurrent workflow execution (#196)
- RouterContext not populated for non-slash commands on GitHub (#173)
- Workflow executor missing GitHub issue context (#212)
- Skip step notification for single-step workflows (#159)
- Remove redundant workflow completion message on GitHub (#162)
- Add message length handling for GitHub adapter (#163)
- Use code formatting for workflow/command names (#161)

## [0.1.2] - 2026-01-07

Introduction of the YAML-based workflow engine.

### Added

- **Workflow engine** for multi-step AI orchestration with YAML definitions (#108)
- Improve workflow router to always invoke a workflow (#135)

### Changed

- Improve error handling in workflow engine (#150)

### Fixed

- Add ConversationLock to GitHub webhook handler (#142)
- Bot no longer responds to @mentions in issue/PR descriptions (#143)
- Copy git-ignored files to worktrees (#145)
- `/repo <name>` fails due to owner/repo folder structure mismatch (#148)
- Load workflows from conversation.cwd instead of server cwd (#149)
- Revert to Bun native YAML parser and add Windows CI (#141)
- Wrap platform.sendMessage calls in try-catch in executor (#132)
- Cloud database pooler idle disconnects gracefully (#118)

## [0.1.1] - 2025-12-17

Isolation architecture overhaul and Bun runtime migration.

### Added

- **Bun runtime migration** - replaced Node.js/npm/Jest with Bun (#85)
- **Unified isolation environment architecture** with provider abstraction (#87, #92)
- **Scheduled cleanup service** for stale worktree environments (#94)
- **Worktree limits** with user feedback (#98)
- **Force-thread response model** for Discord (#93)
- **Archon distribution config** and `~/.archon/` directory structure (#101)
- User feedback messages for GitHub worktree operations (#90)
- Required SDK options for permissions and system prompt (#91)
- Test coverage for PR worktree creation (#77)

### Changed

- Drop legacy isolation columns in favor of new architecture (#99)
- Use `isolation_env_id` with fallback to `worktree_path` (#88)

### Fixed

- Fork PR support in worktree creation (#76)
- Multi-repository path collision bug (#78)
- Status command displays `isolation_env_id` (#89)
- Worktree path collision for repos with same name (#106)

## [0.1.0] - 2025-12-08

Initial release of the Remote Agentic Coding Platform.

### Added

- **Platform Adapters**
  - Telegram adapter with streaming support and markdown formatting
  - Slack adapter with Socket Mode for real-time messaging (#73)
  - Discord adapter with thread support
  - GitHub adapter with webhook integration for issues and PRs (#43)
  - Test adapter for HTTP-based integration testing

- **AI Assistant Clients**
  - Claude Code SDK integration with session persistence
  - Codex SDK integration as alternative AI assistant

- **Core Features**
  - PostgreSQL persistence for conversations, codebases, and sessions
  - Generic command system with user-defined markdown commands
  - Variable substitution ($1, $2, $ARGUMENTS, $PLAN)
  - Worktree isolation per conversation for parallel development (#43)
  - Session resume capability across restarts

- **Workflow Commands** (exp-piv-loop)
  - `/plan` - Deep implementation planning with codebase analysis
  - `/implement` - Execute implementation plans
  - `/commit` - Quick commits with natural language targeting
  - `/create-pr` - Create PRs from current branch
  - `/merge-pr` - Merge PRs with rebase handling
  - `/review-pr` - Comprehensive PR code review
  - `/rca` - Root cause analysis for issues
  - `/fix-rca` - Implement fixes from RCA reports
  - `/prd` - Product requirements documents
  - `/worktree` - Parallel branch development
  - `/worktree-cleanup` - Clean up merged worktrees
  - `/router` - Natural language intent detection (#59)

- **Platform Features**
  - Configurable streaming modes (stream/batch) per platform
  - Platform-specific authorization (whitelist users)
  - Configurable GitHub bot mention via environment variable (#66)

- **Developer Experience**
  - ESLint 9 with flat config and Prettier integration
  - Jest test framework with mocks
  - Docker Compose for local development
  - Builtin command templates (configurable via LOAD_BUILTIN_COMMANDS)

### Fixed

- Shared worktree cleanup preventing duplicate removal errors (#72)
- Case-sensitive bot mention detection in GitHub adapter
- PR review to checkout actual PR branch instead of creating new branch (#48)
- Template commands treated as documentation (#35, #63)
- Auto-load commands in /clone like /repo does (#55)
- /status and /repos codebase active state inconsistency (#60)
- WORKSPACE_PATH configuration to avoid nested repos (#37, #54)
- Shorten displayed paths in worktree and status messages (#33, #45)
- Create worktrees retroactively for legacy conversations (#56)

### Security

- Use commit SHA for reproducible PR reviews (#52, #75)
- Add retry logic to GitHub API calls for transient network failures (#64)
