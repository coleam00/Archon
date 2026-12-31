## Chat has no `/workflow`, `/commands` or `/init` command (issue 8933)

**What breaks.** Chat commands are only about the conversation now: `/setproject`,
`/detach-project`, `/status`, `/reset` and `/help`. The ones below do nothing. Each
answers as an unknown command and names what to use instead.

| Gone | Ask the assistant | In the CLI |
|---|---|---|
| `/workflow run` | to run the workflow | `archon workflow run --workflow <name> --project <id\|name\|key> --message "<message>"` |
| `/workflow list`, `/workflow ls` | which workflows there are | `archon workflow list`, in the project's folder |
| `/workflow reload` | nothing: workflow files are read on every use | |
| `/commands` | which command files the project has | `archon validate commands`, in the project's folder |
| `/init` | to create the `.archon` folder | |

`--force` and the menu after a failed run are gone too. The assistant always starts a
new run. It goes on with a paused or failed one only when you ask it to resume that run.

**What to do.**

- **You own a Slack app for Archon:** `/archon-workflow` now answers only the person who
  typed it, and starts nothing. At [api.slack.com/apps](https://api.slack.com/apps), open
  your app, delete the command under **Slash Commands**, and install the app again.
- **You use a provider plugin without native tools as the chat assistant:** it starts runs
  through the CLI, so those runs do not report into the chat. Follow one with
  `archon workflow logs <run-id> --follow`. Claude, Codex and Pi report into the chat.
- **You wrote a chat plugin:** delete `workflowCommand` from its descriptor when you build
  against the new contract. A plugin that still has it keeps working.
- **You go back to an older Archon:** a chat plugin that declares `workflowCommand`, and
  that the new Archon installed or updated, does not connect there. The server log shows
  only `chat.plugin.failed`. Run `archon plugin update <id>` with the older Archon, with
  the plugin's tag as `<id>@<tag>` if you pin one, and restart the server. Other plugins
  need nothing.
  The new Slack plugin connects to an older Archon, but its `/archon-workflow` starts
  nothing. To get the old one back, run
  `archon plugin update coleam00/Archon/plugins/chat-slack@<older tag>` there.

See [Chat commands](/reference/commands/).
