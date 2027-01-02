## An exported Claude cloud selector now takes effect (issue 8269)

**What changes.** Archon used to drop `CLAUDE_CODE_USE_FOUNDRY`, `CLAUDE_CODE_USE_MANTLE`,
`CLAUDE_CODE_USE_ANTHROPIC_AWS` and `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD` when they were
exported where it starts, and Claude used its other login. It now keeps every exported
`CLAUDE_CODE_USE_*` variable, so Claude uses, and bills, the cloud you selected. An Anthropic
credential stored in Archon and chosen as the project's or the install's default still wins,
for every run that uses that default, whoever starts it. See
[Credentials and models](/getting-started/credentials/).

**What to do.** Nothing, if you want that cloud. If not, unset the variable in the shell,
service or container that starts Archon. A selector in `~/.archon/.env` already worked and
needs no change.
