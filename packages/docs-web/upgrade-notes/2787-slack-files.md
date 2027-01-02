## Files sent in Slack (issue 2787)

**What breaks.** Archon now reads the files people send it in Slack, and a run started from
the message gets its own copies. That needs the scope `files:read`. Until the Slack app has
it, a message with a file gets an answer that says so, and nothing else happens with it.
Before, Archon answered the text and ignored the file without a word.

**What to do.**

1. Add `files:read` to the bot scopes of [your Slack app](/adapters/slack/#1-create-the-slack-app)
   and install the app again.
2. After you update Archon, run `archon plugin update coleam00/Archon/plugins/chat-slack` and
   restart the server. In Docker, the new image brings the plugin. An older Slack plugin keeps ignoring files.
3. If the server uses a proxy (`HTTPS_PROXY`), allow `files.slack.com`.
