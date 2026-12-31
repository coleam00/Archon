## Slack on a machine with `HTTPS_PROXY` set (PR 8949)

**What breaks.** The Slack plugin now sends its Web API calls through the proxy in
`HTTPS_PROXY`. Before, it ignored the variable. If the proxy does not let requests to
`slack.com` through, Slack stops working after the update. The Socket Mode
connection, over which Slack sends messages to Archon, still does not use the proxy.

**What to do.** Allow `slack.com` in the proxy, or keep the direct connection by adding
`slack.com` to `NO_PROXY` where Archon's server runs. Without `HTTPS_PROXY`, do nothing.
