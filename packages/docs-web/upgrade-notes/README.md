# Upgrade notes for the next release

A change that an operator must act on when they update gets one file here, in the pull request
that makes the change. One file per change, so two pull requests never conflict over a note.
The release puts all of them on the release's page in `../src/content/docs/upgrading/` and
deletes them here (`.claude/skills/release/SKILL.md`, step 6).

- **Name:** `<issue or pull request number>-<few-words>.md`, such as `8836-run-list-dates.md`.
- **Content:** one section, with nothing above its heading:

  ```markdown
  ## Scripts that filter the run list over HTTP (issue 8836)

  **What breaks.** ...

  **What to do.** ...
  ```

- **Links** are written as on the page: `/guides/workflow-packs/#settings`. They are checked
  when the release puts the notes on the page.
- **A change that amends a note** which is still here edits that file.
