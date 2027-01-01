## An SSH remote with a port on a forge's host is an error (issue 8925)

**What breaks.** A remote such as `ssh://git@git.example.com:2222/acme/app.git`, on a host that a
forge plugin serves, used to count as a project without a forge. `archon forge resolve` now fails
with `no_plugin_for_host` where it answered `none`, and `repository()` in a script fails where it
returned `null`. Cleanup keeps the worktrees of such a project. Port 22 is now the same as no port
and needs nothing. A port that a plugin or a `forge.hosts` key names, such as `ssh.github.com:443`,
works as before.

**What to do.**

1. Put the port in `~/.ssh/config` of the user that Archon runs as: `Host git.example.com` and,
   under it, `Port 2222`.
2. Change the Git remote to the same address without the port, with `git remote set-url`.
3. Run `archon project move --project <id|name|key> --path <its checkout>`, which records the new
   address. The project keeps its runs, worktrees and variables.

See [an SSH remote with a port](/reference/forge/#an-ssh-remote-with-a-port).
