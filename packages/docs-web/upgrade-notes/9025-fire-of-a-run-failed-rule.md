## Firing a run-failed rule that takes the failed run's checkout (issue 9025)

**What breaks.** `archon trigger fire` on a rule with `on.runFailed.checkout` is now
refused: it exits 2 with the code `fire_refused` and starts nothing. Before, it started
the work on a fresh checkout, without the changes to repair. A failed run still starts
the rule on its checkout.

**What to do.** Start the work on the failed run's checkout by hand, with the inputs
that the rule maps:

```bash
archon workflow run --workflow <name> --project <project> --item <key> --adopt <run-id> --input <name>=<value>
```

The refusal says which run to name.
