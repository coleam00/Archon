# Console

The console is Archon's only shipped Web application. Its historical directory
name remains in place to avoid a mechanical move.

## Routes

- `/console` → all runs
- `/console/chat` → operator chat that belongs to no project
- `/console/metrics` → overview cards declared by packs, over `?window=7d|30d|90d`
- `/console/metrics/details` → one row per metric, with calibration boxes
- `/console/plugins` → installed plugins with their updates, and the marketplace; an
  admin installs, updates and removes plugins here
- `/console/settings` → assistant, provider, system, and identity settings
- `/console/r/:runId` → run detail without requiring a project URL
- `/console/p/:projectId` → project runs
- `/console/p/:projectId/chat` → project operator chat
- `/console/p/:projectId/metrics` → the project's overview cards
- `/console/p/:projectId/metrics/details` → the project's metric details
- `/console/p/:projectId/forge` → the project's repository on its forge; the tab exists only
  when the forge plugin that claims the project's remote declares `repo.overview`
- `/console/p/:projectId/r/:runId` → project-scoped run detail

The run detail keeps its selection in the URL: `view`, `node` (empty for all nodes) and the
chosen round of a loop, as one `loop` and one `round` parameter per loop, outermost first
(`loop=outer&round=2&loop=inner&round=1`). The graph and the log both show that round; without
it each loop shows its current round and the log shows the whole run.

## Ownership

- Console API calls live in `skills/`.
- Reactive data lives in `store/cache.ts`.
- Generated API shapes come from `@/lib/api.generated`.
- Shared application code is limited to authentication, generated API types,
  node-reference parsing, IDE links, and global styling.

## Chat behavior

Attach files with the paperclip, by dropping them on the composer or by pasting
them into it. All three apply the same limits: up to five files of 10 MB each.
A sent message shows the name and size of each of its files. A new conversation
must be created with a text-only first message because conversation creation uses
JSON; the UI asks the operator to attach files on the next turn.

Each chat keeps its own unsent message while its page is open. A send that fails puts
the text and files back in the chat it was sent from, above anything typed since, with
the reason. Nothing is sent again by itself.

The chat at `/console/chat` belongs to no project: it answers across projects, and
starting a run from it leaves it there, while the run belongs to the project it names.
Only `/setproject` moves it into a project, whose chat then lists it.

When the project of the open chat changes, the page follows the chat to its new address once
the turn ends, and keeps unsent text. `/setproject` and `/detach-project` change it, and so
does a run started on another project from a project's chat.

On authenticated installations, the console requests only the signed-in user's
conversations and sends the active identity with each turn. Solo
installations operate without an identity.

## Persisted view preferences

| Key                              | Default | Purpose                                |
| -------------------------------- | ------- | -------------------------------------- |
| `archon.console.detailView`      | `log`   | Run-detail tab                         |
| `archon.console.logFilter`       | `all`   | Log filter: `all`, `said` or `tools`   |
| `archon.console.showFullPaths`   | `0`     | Show commands without path tokens      |
| `archon.console.showSystem`      | `0`     | Show system events                     |
| `archon.console.runNodeSelection` | empty   | Filter the run stream by node ID       |
| `archon.console.railWidth`       | unset   | Project rail width                     |
| `archon.console.lastWorkflow`    | unset   | Last selected workflow                 |
| `archon.console.attentionAlerts` | `0`     | Alert when a run needs you or finishes |

`lib/browser-preference.ts` is the only code that touches local storage. Where the browser
blocks it, a choice starts from these defaults and lasts until the page closes. The node
selection uses an empty value for all nodes.

### Closed-console notifications

Settings → Alerts has a separate opt-in for Web Push. It requires an authenticated web identity, HTTPS or localhost, notification permission, and a browser with Push API support. Every opted-in browser receives run attention notices for this install. Notification clicks open `/runs/<id>`. On iOS, install the site as a home-screen web app first.

The first subscription quietly baselines existing pauses. Delivery is recorded per destination, after sending. A crash or a partial delivery failure can re-send to browsers that already received the notice; notifications use `tag: runId` so duplicates replace each other. Turning the toggle off deletes the subscription and unsubscribes the browser. The in-tab alert toggle stays independent.

## Design tokens

Use the [console scale in the brand guide](https://archon.diy/brand/#console-design-tokens)
and Tailwind's default spacing scale, including decimal multipliers.
`src/index.css` owns the scale; console font tokens inherit line height.
`bun run lint` checks arbitrary lengths and the generated guide. After editing
the theme, run `bun run scripts/check-console-tokens.ts --write-docs` from the
repository root. The guide documents the narrow adjacent-comment syntax for
one-off layout exceptions.
