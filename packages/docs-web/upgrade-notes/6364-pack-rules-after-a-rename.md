## Pack rules after a repository was renamed (issue 6364)

**What breaks.** If you renamed a repository and then ran `archon pack bindings --apply` with the new name, the rules of the old name stayed active beside the new ones. Each end of a stage then starts the next stage twice.

**What to do.** Run `archon pack bindings <pack> --repo <host>/<new-owner>/<name> --run-as <user-id> <your other flags> --apply --dry-run` in the checkout. When the plan lists rules of the old name, run it again without `--dry-run`, which removes them. Then run `archon trigger check`. See [a repository was renamed or transferred](/reference/troubleshooting/#a-repository-was-renamed-or-transferred).
