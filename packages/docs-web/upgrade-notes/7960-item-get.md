## One item is read with `archon item get` (issue 7960)

**What breaks.** Scripts that read one item. The two flags and the route below are gone. The new
operation `itemGet` replaces them on the command line, over HTTP and MCP, and in chat.

| Before | Now |
|---|---|
| `archon workflow runs --item <key>`, in the project's folder | `archon item get --project <project> --item <key>`, from any folder |
| `archon workflow runs --item-of <run-id>` | `archon item get --run <run-id>` |
| `GET /api/items?project=<project>&key=<key>` | `POST /api/item/get` with the JSON body `{ "project": "<project>", "item": "<key>" }`, or `{ "run": "<run-id>" }` |

The old flags exit 1 and name the new command.

**What changes in the answer**

- The item has the same fields. `--json` adds `ok: true`.
- An unknown key is still refused with `unknown_item`. The refused starts for it are now in
  `refusal.refused`, not in `refused`, and `item` is gone.
- A run on no item is still refused with `no_item`. `run` is gone.
- Over HTTP a refusal carries `refusal` with its `code`. An operator token can use the new route.

In a script node, `item()` returns the same as before.

**How to see it.** Search your scripts and workflows, and name the folders where they are:

```bash
grep -rnE -e "--item-of|workflow['\", ]+runs.*--item|/api/items\?" .archon scripts ~/.archon/workflows
```

**What to do.**

- Replace each call as the table says.
- Write files made with `archon script preload` again: their `item()` calls the old command.
- If you update by hand and not with `archon update`, wait until no run is live. A script node of a
  run that started before the update can fail in `item()`.
