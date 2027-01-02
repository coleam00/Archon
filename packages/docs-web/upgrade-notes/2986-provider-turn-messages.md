## Providers report what became of each message to a running agent (issue 2986)

**What breaks.** Provider plugins that declare the `turnMessages` capability, when you rebuild
them against the new `@archon/provider-contract`. `turnMessages` now yields messages
(`{ text, delivered(), refused(error) }`) instead of strings, and the warning code
`TURN_MESSAGE_REFUSED_WARNING_CODE` is gone. A plugin that is already built keeps loading and
still receives the messages, but Archon records each one as not handed over, because the plugin
does not say that it was. The providers Archon ships are already changed.

**What to do.** Read `message.text`, call `message.delivered()` once your runtime has the text,
and call `message.refused(error)` instead of emitting the warning. See
[adding a provider](/contributing/adding-a-community-provider/).
