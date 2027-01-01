Hold the code of a change to this project's own documents: `.archon/direction.md` for where the product is going, and `.archon/engineering.md` and `.archon/architecture.md` for how it is built. When doing what the item asks would go against `.archon/direction.md`, stop and say so in your result instead of building around it.

Anything that runs Archon itself (the CLI, a server, a test that opens a database) uses a scratch home: set `ARCHON_HOME` to a new empty directory first, and remove it afterwards. Archon migrates a database when it opens one, so running this checkout against the real home changes the operator's live database.

- A new test file must be listed in its package's `testGroups` in `package.json`, or the package runner refuses it and CI's test inventory fails. After adding a test file, run it through the package's own test script and run `bun test scripts/test-inventory.test.ts`.

- A new or changed API route needs its row in the API reference page; `packages/docs-web` has tests that compare the generated API with the reference. Run the docs-web test script when you touch a route.

- A generated file is changed through its generator, never by hand: the API types, the node-execution reference, the capability matrix and the other pages a `generate:*` script in the root `package.json` writes. CI refuses a stale generated file. The static checks below cover the ones `scripts/validate.ts` lists under `generated-files`; after touching a generator it does not list, or its source, also run that generator's own `check:*` script.

- Before every push, commit, then run the fast static checks and fix what they report. Together they take about 45 seconds; none is a type-check or a test suite:
  - `bun x biome check --write <the files you changed>`, then commit what it rewrote: the pre-commit hook and CI refuse a file Biome would format.
  - `bun run validate --only cli-import-boundary,package-edges,generated-files`: the CLI import-boundary list, declared package dependencies, and every generated file `validate.ts` lists (the API types among them).
  - `bun run test scripts/schema-table-comments.test.ts` from the root, and `bun run test src/help.test.ts` from `packages/cli`: a new table without a comment in the schema, and a help text out of step with the CLI's flags.
  - `git fetch origin dev && bun run check:changed --static`: `bun run lint` for the packages your change reaches, with the repository checks Biome cannot express, and the ratchet. Do not run the whole `bun run lint` here; CI does. The ratchet fails when a function or file you touched grew past its ceiling. Bring it back by making the code simpler; do not split a function only to pass. It also fails on docs over their word limit and on a broken docs link.

  Each of these is part of the whole `check:changed` or of CI, which you do not run here, so nothing else tells you before the host does. Ruled 2026-12-17, after 14 host returns in one week came from these checks never run in the build.

- The `## Proof` section names, for a line a type enforces, the type and where it is declared: `bun run type-check` on CI refuses the break. For a docs or help line, it names the page or the help text that now says it. For a line only a live hosted client can show (ChatGPT, claude.ai, a Slack, Discord or Telegram workspace, a GitHub webhook delivery), it says `not provable here`, and what a maintainer would do to see it.

- Run focused tests while you build: the test files for what you changed, through `bun run test <path>` from the package. Do not run a whole package's suite, several packages' suites, or `bun run check:changed` without `--static` on the machine the factory runs on, even where the project's documents suggest it: other runs share it, and CI on the pull request is the full check. Say in your report which tests you ran and that CI is the full check. Ruled 2026-11-25, after builders running whole suites of four packages at once took the machine past its memory.
