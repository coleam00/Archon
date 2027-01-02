---
name: release
description: |
  Create a release from dev branch. Generates changelog entries from commits,
  bumps version, and creates a PR to main.

  TRIGGERS - Use this skill when user says:
  - "/release" - create a patch release (default)
  - "/release minor" - create a minor release
  - "/release major" - create a major release
  - "make a release", "cut a release", "ship it", "release to main"
---

# Release Skill

Creates a release by comparing dev to main, generating changelog entries from commits, bumping the version, and creating a PR. After the tag is pushed, waits for the release workflow to succeed, checks the Homebrew formula that CI wrote against the published `checksums.txt`, syncs the `coleam00/homebrew-archon` tap, and verifies the end-to-end install path via `/test-release`.

> **⚠️ CRITICAL: CI writes the version and digests in `homebrew/archon.rb`. Never write them by hand.**
>
> The digests exist only once the release workflow has built the binaries. The sequence is:
> 1. The tag is pushed, and the workflow's `release` job uploads the binaries and `checksums.txt`.
> 2. Its `update-homebrew` job runs `scripts/update-homebrew.sh`, which writes the new version and the new digests together, and commits them to dev.
> 3. This skill checks that formula against `checksums.txt` (Step 10).
> 4. This skill copies it to `Formula/archon.rb` in the `coleam00/homebrew-archon` tap (Step 11).
>
> A new version with old digests looks valid but fails the checksum on install. This happened in v0.3.0, whose formula still had the digests of v0.2.13.

## Process

### Step 1: Validate State

```bash
# Must be on dev branch with clean working tree
git checkout dev
git pull origin dev --no-rebase
git status --porcelain  # must be empty
git fetch origin main
```

If not on dev or working tree is dirty, abort with a clear message.

**Then check that dev actually contains main.** Anything committed directly to
main, such as a docs typo fix or a hotfix, stays
stranded there until someone merges it back. The release PR would then propose
*reverting* it, and the next release inherits the drift.

```bash
if git merge-base --is-ancestor origin/main origin/dev; then
  echo "dev contains main — OK"
else
  echo "DRIFT: commits exist on main that dev does not have:"
  git log origin/dev..origin/main --oneline
  echo ""
  echo "Resync before releasing:"
  echo "  git checkout dev && git pull origin main --no-rebase && git push origin dev"
  exit 1
fi
```

Observed on the 0.7.1 release: `ae704a73 Update docs.mdx (#2155)` had been
committed straight to main after 0.7.0 and never merged back. Someone had
noticed the *content* gap and hand-forward-ported it via a separate PR (#2403),
so dev had the change but not the commit — and `main` was still not an ancestor
of `dev`. Resolve this before Step 2; do not carry it into the release PR.

### Step 1.5: Pre-flight compiled-binary smoke test (MANDATORY before any other step)

> **Why this is first**: releases have ended up with zero working binaries because a module-init crash or bundler bug only surfaces in `bun build --compile` output, not in `bun run`. CI catches it — but only AFTER the tag is pushed and a GitHub Release is created. By then the damage (empty release, broken `releases/latest`, broken `install.sh`) is already live. Failing here, before any user-visible change, keeps the blast radius at "no release was cut."

Run locally on the native target. This takes ~15-30s and is cheaper than discovering the problem after tag+release.

```bash
# Guard: only run this for Node/Bun projects with a CLI entry point + build-binaries script.
if [ -f scripts/build-binaries.sh ] && [ -f packages/cli/src/entry.ts ]; then
  TMP_BINARY=$(mktemp)
  trap "rm -f $TMP_BINARY" EXIT

  # Compile for the native target only (the other platforms are CI's job).
  # Match the real release flags so any bundler quirk reproduces locally.
  bun build \
    --compile \
    --minify \
    --target=bun \
    --outfile="$TMP_BINARY" \
    packages/cli/src/entry.ts

  # Smoke test: the binary must start and exit 0 on a safe, non-interactive command.
  # Use `--help` (NOT `version`). The `version` command's compiled-binary code
  # path depends on BUNDLED_IS_BINARY=true, which is set by scripts/build-binaries.sh
  # — but we're doing a bare `bun build --compile` here to keep the smoke fast,
  # so BUNDLED_IS_BINARY is still `false`. That sends `version` down the dev
  # branch of version.ts which tries to read package.json from a path that only
  # exists in node_modules, producing a false-positive ENOENT. `--help` has no
  # such dev/binary branch and exercises the same module-init graph we're
  # actually testing. Must NOT touch network, database, or require env vars.
  if ! "$TMP_BINARY" --help > /tmp/archon-preflight.log 2>&1; then
    echo "ERROR: compiled binary crashed at startup"
    cat /tmp/archon-preflight.log
    echo ""
    echo "This usually means a dependency has a module-init-time side effect that"
    echo "fails in a compiled binary context (readFileSync of a path that only"
    echo "exists in node_modules, etc.). Fix before cutting the release — do NOT"
    echo "proceed to version bump."
    exit 1
  fi

  # Also grep for known crash markers that exit 0 but print a fatal error
  # (some module-init errors are caught by top-level try/catch but still log).
  if grep -qE "Expected CommonJS module|TypeError:|ReferenceError:|SyntaxError:" /tmp/archon-preflight.log; then
    echo "ERROR: compiled binary emitted a runtime error despite exit 0"
    cat /tmp/archon-preflight.log
    exit 1
  fi

  echo "Pre-flight binary smoke: PASSED"
fi
```

If this fails, **abort the release entirely** — do not bump version, do not modify CHANGELOG, do not create a PR. Surface the error to the user, point at the failing output, and stop. Recovery is: fix the bundler / dependency issue on a feature branch, merge to dev, re-run `/release`.

**Common failure modes this catches:**
- Bun `--bytecode` flag producing broken bytecode for the current module graph
- A dependency (e.g. an SDK) reading `package.json` or other files at module top level via paths that resolve fine in `node_modules/` but not next to a compiled binary
- Circular imports that break under minification but work under plain `bun run`
- A newly added package that ships CJS with an unusual wrapper shape

### Step 2: Detect Stack and Current Version

Detect the project's package manager and version file:

1. **Check for `pyproject.toml`** — Python project, version in `version = "x.y.z"`
2. **Check for `package.json`** — Node/Bun project, version in `"version": "x.y.z"`
3. **Check for `Cargo.toml`** — Rust project, version in `version = "x.y.z"`
4. **Check for `go.mod`** — Go project (version from git tags only, no file to bump)

If none found, abort: "Could not detect project stack — no version file found."

Read the current version from the detected file.

### Step 3: Determine Version Bump

**Bump rules based on argument:**
- No argument or `patch` (default): `0.1.0 -> 0.1.1`
- `minor`: `0.1.3 -> 0.2.0`
- `major`: `0.3.5 -> 1.0.0`

### Step 4: Collect Commits

> **Do NOT use `git log main..dev`.** This repo **squash**-merges the release PR
> into main, so main receives one new commit per release and never contains dev's
> individual commits. `main..dev` therefore accumulates *every commit ever
> squashed* and grows release over release. On 0.7.1 it returned **61** commits
> when only **25** were new — the other 36 were already shipped in 0.7.0 and
> already written into its changelog. Followed literally, it re-logs most of the
> previous release.

The real boundary is dev's own last `Release x.y.z` commit:

```bash
# The previous release commit ON DEV (not the squashed one on main).
#
# The `$` anchor is load-bearing. Both commits exist on dev after Step 9's sync:
#   6c6945ce  Release 0.7.1           <- dev's own version-bump commit  (WANT)
#   c71f7f52  Release 0.7.1 (#2435)   <- main's squash, pulled back     (WRONG)
# Picking the squash commit is catastrophic: its ancestry does not include dev's
# individual history, so the range balloons to the whole repo (383 commits when
# tested). Match the bare subject only.
LAST_RELEASE=$(git log origin/dev \
  --grep='^Release [0-9]+\.[0-9]+\.[0-9]+$' --extended-regexp \
  --format='%H' -n 1)

# First-ever release: fall back to the root commit. Without this the range
# becomes `..origin/dev`, which git resolves against HEAD and which returns
# ZERO commits — the skill would report "nothing to release" and stop.
if [ -z "$LAST_RELEASE" ]; then
  LAST_RELEASE=$(git rev-list --max-parents=0 origin/dev | tail -n 1)
fi
echo "Previous release commit: $(git log -1 --oneline "$LAST_RELEASE")"

# Everything after it is genuinely new, minus the release-plumbing commits
# described below.
git log "$LAST_RELEASE"..origin/dev --oneline --no-merges \
  --grep='^Release [0-9]+\.[0-9]+\.[0-9]+' \
  --grep='^chore: update Homebrew formula for v' \
  --grep='^chore\(homebrew\):' \
  --extended-regexp --invert-grep
```

> The backslashes in `^chore\(homebrew\):` are required. Under `--extended-regexp`
> bare `(` and `)` are grouping operators, so the unescaped form matches the
> literal text `chorehomebrew:` and silently fails to filter anything.

Two commit kinds in that range are **release plumbing, not changelog material**,
and the `--invert-grep` above drops them:

- `Release x.y.z (#NNNN)` — main's squash commit, pulled back by Step 9's sync
- `chore: update Homebrew formula for vx.y.z`: the CI job's commit. Releases up to
  0.21.2 also have a `chore(homebrew): …` commit, from when this skill wrote the
  formula too

> The `Release` pattern is anchored to a full `x.y.z` version deliberately. A bare
> `^Release ` would also swallow a legitimate feature commit whose subject starts
> with that word. If a real commit is ever dropped, widen the range by hand rather
> than loosening the pattern.

**Sanity-check the boundary before drafting.** Cross-reference against what the
previous version already documented — any overlap means the range is wrong.
Derive both headings from the current version so this does not rot:

```bash
# CURRENT_VERSION is the value read in Step 2, before the bump (e.g. 0.7.1)
PREV_MAJOR_MINOR_PATCH="$CURRENT_VERSION"
# The heading immediately above the one we are about to write:
awk -v prev="## [$PREV_MAJOR_MINOR_PATCH]" '
  index($0, prev) == 1 { on = 1; next }
  on && /^## \[/       { exit }
  on                   { print }
' CHANGELOG.md | grep -oE '#[0-9]{3,5}' | sort -u
```

If a PR number in your commit range appears in that list, stop and re-derive the
boundary — do not write it twice.

**Also read the `[Unreleased]` section.** Contributors may write entries there by
hand. They are input to this release, not a boundary error:

```bash
awk '
  /^## \[Unreleased\]/ { on = 1; next }
  on && /^## \[/      { exit }
  on                  { print }
' CHANGELOG.md
```

If no new commits, abort: "Nothing to release — dev is up to date with main."

### Step 5: Draft Changelog Entries

Read the commit messages and the actual diffs (`git diff "$LAST_RELEASE"..origin/dev`) to understand what changed.

Prefer the PR title and its `## Problem and outcome` section, plus `## Behavior change`
when the PR has one, over the raw commit subject — they state the user-visible
problem and what changed for users, which is what a changelog entry needs:

```bash
gh pr view <N> --repo coleam00/Archon --json number,title,body,closingIssuesReferences
```

Draft entries only for changes the `[Unreleased]` entries from Step 4 do not
already describe, so each change appears once. Hand-written entries often cite
the issue a PR closes (`closingIssuesReferences`) rather than the PR, or cite
nothing; judge by what the entry says, not by its number. Keep the substance of
hand-written entries (migration tables, exact details) and tidy only their wording
and placement. If you can't tell whether an entry covers a PR, ask in Step 7.

**Categorize into Keep a Changelog sections, in this order (omit empty ones):**
1. **Breaking** — changes that break existing behavior users may rely on
2. **Security** — vulnerability fixes and security-relevant hardening
3. **Added** — new features, new files, new capabilities
4. **Changed** — modifications to existing behavior
5. **Deprecated** — features still available but discouraged or planned for removal
6. **Removed** — deleted features or code
7. **Fixed** — bug fixes

**Writing rules:**
- Write entries as a human would — clear, concise, user-facing language
- Do NOT just copy commit messages verbatim — rewrite them into proper changelog entries
- Group related commits into single entries where it makes sense
- Include PR numbers in parentheses when available: `(#12)`
- Each entry should start with a noun or gerund describing WHAT changed
- Skip internal-only changes (CI tweaks, typo fixes) unless they affect behavior
- One blank line between sections

### Step 6: Update Files

1. **Version file** — update version to new value:
   - `package.json`: update `"version": "x.y.z"`
   - `pyproject.toml`: update `version = "x.y.z"`
   - `Cargo.toml`: update `version = "x.y.z"`

2. **Workspace version sync** (monorepo only):
   - If `scripts/sync-versions.sh` exists, run `bash scripts/sync-versions.sh` to sync all `packages/*/package.json` versions to match the root version. The script also refreshes `bun.lock` itself, so the workspace versions land in the lockfile too.

3. **Lockfile refresh** (stack-dependent) — skip the matching line if step 2's script already refreshed the lockfile:
   - `package.json` + `bun.lock`: run `bun install`
   - `package.json` + `package-lock.json`: run `npm install --package-lock-only`
   - `pyproject.toml` + `uv.lock`: run `uv lock --quiet`
   - `Cargo.toml`: run `cargo update --workspace`

4. **`CHANGELOG.md`** — write one new version section below `[Unreleased]` from
   the `[Unreleased]` entries and the Step 5 drafts, one `### <Category>` heading
   per non-empty category in the Step 5 order:

```markdown
## [x.y.z] - YYYY-MM-DD

One-line summary of the release.

### Breaking

- Entry one (#PR)

### Added

- Entry one (#PR)
- Entry two (#PR)

### Fixed

- Entry one (#PR)
```

**`### Breaking` must come first**, immediately after the one-line summary. Step 9's
release workflow reads this section verbatim into the GitHub release body, so this
file's own section order is what makes breaking changes appear first on the release page.

Leave the `[Unreleased]` header with nothing under it.

5. **Upgrade notes** (`packages/docs-web/upgrade-notes/`), put on the page of the release they
   ship in: `<major>-<minor>.md`, or `<major>-<minor>-<patch>.md` for a patch release, because
   `archon update` shows a page by the version in its name. A patch release with no notes needs
   no page. When the page does not exist, create it first from the newest page: its frontmatter
   and opening, with the new versions in the title, the `description` and the opening, and a
   `sidebar.order` that sorts it above that page:

   ```bash
   PAGE=packages/docs-web/src/content/docs/upgrading/<page>.md
   test -f "$PAGE" && for note in $(ls packages/docs-web/upgrade-notes | grep -v '^README.md$' | sort -n); do
     { printf '\n'; cat "packages/docs-web/upgrade-notes/$note"; } >> "$PAGE" &&
       git rm -q "packages/docs-web/upgrade-notes/$note" || break
   done
   bun run check:ratchet   # checks every internal link on the page
   ```

   Read the page once as an operator would: put notes about the same command or client
   together, and correct a note that a later change made untrue.

6. **Test timing table** — only when `scripts/update-test-weights.ts` exists. At every release,
   refresh `scripts/test-weights.json`, which splits the test jobs into even parts, from the
   newest scheduled `dev` run the script accepts:

```bash
for RUN in $(gh run list --repo coleam00/Archon --workflow test.yml --branch dev --event schedule --status success --limit 7 --json databaseId --jq '.[].databaseId'); do
  bun scripts/update-test-weights.ts "$RUN" && break
done
```

Some scheduled runs skip the Windows test jobs, and the script refuses those. If it accepts
none, release with the table as it is: a weight only balances the parts, and an old or missing
one never leaves a test out.

### Step 7: Present for Review

Show the user:
1. The detected stack and version file
2. The version bump (old -> new)
3. The full changelog section that will be added
4. The list of commits being included
5. Any `[Unreleased]` entry you were unsure covers a PR, next to that PR

Ask: "Does this look good? I'll commit and create the PR."

### Step 8: Commit and PR

Only after user approval:

```bash
# Stage version file, workspace packages, lockfile, and changelog
git add <version-file> packages/*/package.json <lockfile> CHANGELOG.md packages/docs-web
git add scripts/test-weights.json   # only when Step 6 refreshed it
git commit -m "Release x.y.z"

# Push dev
git push origin dev

# Create PR: dev -> main
gh pr create --base main --head dev \
  --title "Release x.y.z" \
  --body "$(cat <<'EOF'
## Release x.y.z

{changelog section content}

---

Merging this PR releases x.y.z to main.
EOF
)"
```

Return the PR URL to the user.

### Step 8.5: Dry-run the release workflow before merging (MANDATORY)

> **Why**: the release workflow's smoke tests (missing provider, bundled defaults,
> provider plugins, forge and chat plugins, `archon serve`) live in
> `scripts/smoke-release-binaries.ts`. Test Suite's `serve-binary` job runs that same script
> on every push to dev, and on pull requests that change the build or smoke scripts, but
> against binaries built at the package version, not the release version. Only this dry run
> runs it on the release build, and only it builds and smokes every platform's binaries, each
> on a runner of that platform. On 0.20.0 the smokes ran only on the tag, so the release
> shipped no binaries, its GitHub release had to be deleted, and the fix went out as 0.20.1.
> Step 1.5's `--help` smoke does not reach them.

With the release commit pushed to dev (Step 8), run the same workflow on it, without
publishing, and wait for it:

```bash
gh workflow run release.yml --repo coleam00/Archon --ref dev -f version=vx.y.z -f dry-run=true
sleep 10
RUN_ID=$(gh run list --repo coleam00/Archon --workflow release.yml --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId')
gh run watch "$RUN_ID" --repo coleam00/Archon --exit-status --interval 30
```

`dry-run=true` builds every platform's binaries, runs the smokes on each build, and skips the
`release`, `publish-image` and `update-homebrew` jobs, so nothing is published. One smoke does not run on
Windows: the Claude plugin with Claude Code installed, because the script installs Claude Code
with a bash installer. Check the run's head commit is the release commit
(`gh run view "$RUN_ID" --json headSha`).

**If it fails, do not merge the release PR.** Nothing is public yet: fix the cause on a
branch off dev, merge it, and re-run this step (the release PR picks the fix up). Re-run a
failed job once before calling it a flake. Only a green dry run lets Step 9 tag.

### Step 9: Tag, Release, and Sync After Merge

After the PR is merged (either by the user or via `gh pr merge`):

```bash
# Fetch the merge commit on main
git fetch origin main

# Tag the merge commit
git tag vx.y.z origin/main
git push origin vx.y.z

# Create a GitHub Release from the tag. --generate-notes is a placeholder: the
# push above already triggered .github/workflows/release.yml, and once its
# `release` job finishes building binaries (5-10 min), its "Build release
# notes" step overwrites this release's body with CHANGELOG.md's own
# `## [x.y.z]` section (Breaking first, per Step 6) plus install instructions.
# That job is the single source of truth for the body, so it does not matter
# that this step's placeholder is throwaway, or which of the two finishes
# first — do NOT hand-craft curated notes here, they would just be discarded.
gh release create vx.y.z --title "vx.y.z" --generate-notes

# Sync dev with main so both branches are identical
git checkout dev
git pull origin main --no-rebase
git push origin dev

# Verify the sync actually converged — do not assume it did. FAIL CLOSED:
# a failed sync leaves main's release commit off dev, and the next release
# inherits the drift.
git fetch origin
if git merge-base --is-ancestor origin/main origin/dev; then
  echo "dev contains main — OK"
else
  echo "STILL DIVERGED — stranded on main:"
  git log origin/dev..origin/main --oneline
  exit 1
fi
```

> **`--no-rebase` is required, not optional.** Without it, git aborts with
> `fatal: Need to specify how to reconcile divergent branches` on any machine
> that has not set `pull.rebase`. It also pins the behaviour to the merge this
> step actually wants — a `pull.rebase=true` config would otherwise rewrite dev's
> history, which is exactly what the warning below forbids.

> **Expect to run this twice.** The CI `update-homebrew` job pushes its own
> formula commit to dev while you are working, so the `git push origin dev` here
> can be rejected with `Updates were rejected`. That is normal:
> `git pull origin dev --no-rebase`, then push again.

> **Important**: This sync ensures dev has the merge commit from main. Without it,
> dev and main diverge. The CI `update-homebrew` job only pushes the formula
> commit to dev — it does not bring the PR merge commit onto dev. This manual
> `git pull origin main --no-rebase` is what ensures dev has the merge commit.

> **Do NOT** use `git pull origin main --ff-only` or `git reset --hard origin/main`
> for this sync. Fast-forward is impossible across a squash merge — main's squash
> commit has a different SHA than dev's release commit, so dev is never
> fast-forwardable to main. And resetting dev to main rewrites dev's history,
> which severs every open PR's merge-base from its original commit and balloons
> their diffs to thousands of lines (confirmed against v0.3.10's release: PRs
> went from `+80/-1` to `+6626/-300` after a `git reset --hard origin/main` on
> dev). The plain `git pull origin main --no-rebase` above creates a regular merge commit on
> dev. The merge bubble in dev's `git log` is the right cost for preserving
> open-PR sanity.

> **If the sync reports a conflict in `homebrew/archon.rb`, dev's copy wins.** It
> happens when your dev already has CI's formula commit for this release: main
> still has the previous release's formula until the next release PR. Resolve with
> `git checkout origin/dev -- homebrew/archon.rb`, then `git commit --no-edit`.
> Main's copy would put the previous release's formula back.

The GitHub Release is distinct from the git tag — without it, the release won't appear on the repository's Releases page. Always create it.

If the user merges the PR themselves and comes back, still offer to tag, release, and sync.

### Step 9.5: Add the new tag's SQLite vintage fixture

A release tag is a released schema shape. When `vx.y.z` changes the SQLite schema, `check:sqlite-vintages` (the `schema-upgrade` CI job) fails on every PR until the tag's fixture is committed. A tag that keeps the previous schema gets no fixture and needs nothing. Generate it on a branch off dev and commit whatever it writes:

```bash
git fetch --tags origin
bun run generate:sqlite-vintages   # writes packages/core/src/db/fixtures/sqlite-vintages/vx.y.z.sql
bun run check:sqlite-vintages
```

### Step 10: Wait for the Release Workflow and Check the Formula

The tag's run of `.github/workflows/release.yml` builds the binaries and uploads them (`release`, 5-10 minutes). Then it builds and pushes the Docker image (`publish-image`, 15-25 minutes more) and commits the Homebrew formula to dev (`update-homebrew`).

**Wait for the whole run.** The `release` job fails when any upload fails, so its result says whether the release is complete; files on the release page do not.

Run this block in the background, because it outlasts a normal command timeout. If it is interrupted, run it again: it finds the same run, and GitHub's attempt number shows whether the one rerun is used.

```bash
REPO=coleam00/Archon
TAG=vx.y.z
run_field() { gh run view "$RUN_ID" --repo "$REPO" --json "$1" --jq ".$1"; }

# 0: the whole run succeeded. 1: it finished without success.
# `gh run watch` also exits non-zero when its connection drops, so ask whether the run has finished.
wait_for_run() {
  until gh run watch "$RUN_ID" --repo "$REPO" --exit-status --interval 30; do
    RUN_STATE=$(run_field status) || { echo "Cannot read run $RUN_ID. Run this block again."; exit 1; }
    [ "$RUN_STATE" = completed ] && return 1
    sleep 30
  done
}

# The run of this tag, not the newest one. It can take a moment to be listed after the push.
RUN_ID=""
for i in {1..30}; do
  RUN_ID=$(gh run list --repo "$REPO" --workflow release.yml --event push --branch "$TAG" --json databaseId --jq '.[0].databaseId // empty')
  [ -n "$RUN_ID" ] && break
  sleep 10
done
[ -n "$RUN_ID" ] || { echo "No release run found for $TAG. Check that the tag was pushed. This is not the recovery case."; exit 1; }

while ! wait_for_run; do
  ATTEMPT=$(run_field attempt) || exit 1
  if [ "$ATTEMPT" -ge 2 ]; then
    # Recovery deletes the GitHub release, so only the `release` job's result may lead there.
    RELEASE_JOB=$(gh run view "$RUN_ID" --repo "$REPO" --json jobs --jq '.jobs[] | select(.name == "release") | .conclusion') || exit 1
    if [ "$RELEASE_JOB" = success ]; then
      echo "The files of $TAG are published, but another job of run $RUN_ID failed after a rerun. Do NOT go to recovery."
      gh run view "$RUN_ID" --repo "$REPO" --json jobs --jq '.jobs[] | select(.conclusion != "success") | "\(.name): \(.conclusion)"'
    else
      echo "The release job of run $RUN_ID ended '$RELEASE_JOB' after a rerun: $TAG is not complete."
      echo "Go to 'Recovery: deterministic release CI failure'. Do NOT continue past this point."
    fi
    exit 1
  fi
  echo "Run $RUN_ID failed. Rerunning its failed jobs once..."
  gh run rerun "$RUN_ID" --repo "$REPO" --failed || exit 1
  # Until GitHub lists the new attempt, a watch would return the old failure at once.
  until [ "$(run_field attempt)" -gt "$ATTEMPT" ]; do sleep 5; done
done
echo "Release run $RUN_ID succeeded"
```

**When the files are published but another job failed**, read its log (`gh run view <RUN_ID> --repo coleam00/Archon --log-failed`), fix the cause, rerun the failed jobs (`gh run rerun <RUN_ID> --repo coleam00/Archon --failed`) and run the block again.
- `update-homebrew` failed on a rejected push: dev moved while it ran. The rerun checks out dev afresh.
- Only `publish-image` failed: the formula check and Step 11 can go on, but do not announce the release until the image job has passed.

**Check the formula.** `update-homebrew` has committed it to dev. Verify it against the published checksums before Step 11 copies it to the tap: a wrong value here breaks every Homebrew install.

```bash
git checkout dev && git pull origin dev --no-rebase || exit 1

VERSION=x.y.z   # without the leading v
CHECKSUMS_DIR=$(mktemp -d)
gh release download "v$VERSION" --repo coleam00/Archon --pattern checksums.txt --dir "$CHECKSUMS_DIR" || exit 1

fail=0

# Assert the formula version matches the release. A stale version points every
# URL at the wrong release while carrying the new digests.
formula_version=$(awk -F'"' '/^[[:space:]]*version "/ {print $2; exit}' homebrew/archon.rb)
if [ "$formula_version" != "$VERSION" ]; then
  echo "  BAD version: formula says '$formula_version', release is '$VERSION'"
  fail=1
fi

# Compare each digest against the sha256 that FOLLOWS ITS OWN url line. A naive
# `grep -q "$digest" formula` only asks whether the value appears anywhere, so
# two platforms with swapped hashes both pass — and an empty digest degenerates
# to `grep -q ""`, which matches every file.
for p in archon-darwin-arm64 archon-darwin-x64 archon-linux-arm64 archon-linux-x64; do
  real=$(awk -v p="$p" '$2 ~ "(^|/)" p "$" {print $1}' "$CHECKSUMS_DIR/checksums.txt" | head -1)
  if ! printf '%s' "$real" | grep -qE '^[0-9a-f]{64}$'; then
    echo "  BAD $p: no 64-char digest in checksums.txt (got '$real')"
    fail=1
    continue
  fi
  in_formula=$(awk -v p="$p" '
    index($0, "/" p "\"") { seen = 1; next }
    seen && /sha256 "/    { gsub(/.*sha256 "|".*/, ""); print; exit }
  ' homebrew/archon.rb)
  if [ "$in_formula" = "$real" ]; then
    echo "  OK   $p"
  else
    echo "  BAD  $p: formula has '$in_formula', release has '$real'"
    fail=1
  fi
done
rm -rf "$CHECKSUMS_DIR"

[ "$fail" -eq 0 ] || { echo "formula verification FAILED — do not sync the tap"; exit 1; }
echo "formula verified against v$VERSION checksums"
```

Every line must print `OK` and the version must match. On any `BAD`, do not edit the
formula by hand: fix `scripts/update-homebrew.sh` on dev, then rerun the
`update-homebrew` job, which checks out dev, and check again. Get the job's id and rerun it:

```bash
gh run view <RUN_ID> --repo coleam00/Archon --json jobs --jq '.jobs[] | select(.name == "update-homebrew") | .databaseId'
gh run rerun --repo coleam00/Archon --job <JOB_ID>
```

### Step 11: Sync the Homebrew Tap Repo

The `coleam00/homebrew-archon` repository hosts the actual tap formula that Homebrew reads when users run `brew tap coleam00/archon && brew install coleam00/archon/archon`. The file `homebrew/archon.rb` on this repository's dev is the source, and CI writes its version and digests; the file `coleam00/homebrew-archon/Formula/archon.rb` is what users actually install from. These must be kept in sync.

```bash
TAP_DIR=$(mktemp -d)
git clone git@github.com:coleam00/homebrew-archon.git "$TAP_DIR"
cp homebrew/archon.rb "$TAP_DIR/Formula/archon.rb"

cd "$TAP_DIR"
if git diff --quiet; then
  echo "Tap formula already matches — no sync needed"
else
  git add Formula/archon.rb
  git commit -m "chore: sync formula to vx.y.z"
  git push origin main
fi
cd -
rm -rf "$TAP_DIR"
```

If the `git clone` fails with a permissions error, the user running the release skill does not have push access to `coleam00/homebrew-archon`. Ask them to request push access from the repo owner, or to perform the sync manually via the GitHub web UI. Do not skip this step silently — the release is not complete until the tap is synced.

### Step 12: Verify the Release End-to-End

After the formula is synced, the final verification step is to actually install the released binary via Homebrew and run smoke tests. Use the `test-release` skill:

```
/test-release brew x.y.z
```

This will:
- Install via `brew tap coleam00/archon && brew install coleam00/archon/archon`
- Verify the binary reports the correct version and `Build: binary`
- Verify bundled workflows load
- Verify the SDK spawn path works (a one-node `hello` workflow run)
- Verify the env-leak guard strips sensitive keys from a leaky .env (Test 4)
- Verify this release's forge plugin installs and serves GitHub (Test 5b)
- Uninstall cleanly
- Produce a PASS/FAIL report

**If `/test-release brew` fails, the release is not ready to announce.** File a hotfix issue for whatever broke, cut `x.y.z+1` with the fix, and re-run this skill. Do NOT advertise a release that fails `test-release`.

Also run `/test-release curl-mac x.y.z` to cover the curl install path. The two install paths test slightly different things (Homebrew tests the tap formula, curl tests `install.sh` and checksums from the release) and both need to work for users to have a reliable install experience.

If you have a VPS available, also run `/test-release curl-vps x.y.z <vps-target>` to verify the Linux binary.

### Step 13: Release the software factory pack

The recommended factory, `dynamous-community/archon-software-factory`, is a workflow pack in
its own repository. `archon plugin add` installs a pack's default branch, `main`, so `main`
must work on the latest released Archon. Pack work lands on the pack's `dev`, against
Archon's `dev`. At each Archon release, on the same day:

1. **Prove pack `dev` on the released binary** the way a new user installs it. `$BINARY` is a binary
   of this release: `archon-stable` once `/test-release brew` has restored it, or a
   `/test-release curl-mac` install in a temp dir. Use a scratch home, never your live install, and a scratch repository with a GitHub remote:

   ```bash
   PACK_HOME=$(mktemp -d); W=$(mktemp -d)
   pk() { env -u DATABASE_URL ARCHON_HOME="$PACK_HOME" "$BINARY" "$@"; }
   # `plugin add` takes a tag, never a branch, so pack dev is proved from a clone.
   git clone -q -b dev https://github.com/dynamous-community/archon-software-factory.git "$W/pack"
   git clone -q <a repository with a GitHub remote> "$W/repo" && cd "$W/repo"
   pk provider add claude && pk ai default claude
   pk plugin add coleam00/Archon/plugins/forge-github@vx.y.z
   pk validate workflows --workflow-source "$W/pack"     # must list no errors
   pk pack bindings archon-software-factory --workflow-source "$W/pack" --repo github.com/<owner>/<name>
   ```

   Register every file it wrote except the order file and the three label files (the pack
   README's step 4 has the loop), then `pk trigger check` must exit 0. Then order one small item through it on a throwaway repository and see it reach its
   first ask. Remove `$PACK_HOME` and `$W` afterwards.

   After merging (step 2), check that the published pack installs: `pk plugin add
   dynamous-community/archon-software-factory` with no tag gets `main`.

2. **Merge pack `dev` into `main` and tag `main`** with this Archon version:

   ```bash
   cd <pack checkout> && git fetch origin
   git checkout main && git merge --ff-only origin/dev   # a plain merge when main has its own fixes
   git tag vx.y.z && git push origin main vx.y.z
   git checkout dev && git merge origin/main && git push origin dev
   ```

   The tag lets an install pin the pack that matches its binary
   (`archon plugin add dynamous-community/archon-software-factory@vx.y.z`).

3. **Raise the README's minimum Archon version** when the pack now needs this release.

A pack fix that works on the released Archon (a prompt, a README line, a manifest fix) may go
to `main` directly and is merged back into `dev`.

If step 1 fails, do not merge: pack `main` stays on the previous release, and the failure is
a pack or engine issue to file. A brew user must never get a pack that calls an engine
command their Archon lacks.

## Recovery: deterministic release CI failure

Reached only when Step 10 found that the `release` job did not succeed after a rerun. The tag `vx.y.z` is pushed, the GitHub release exists, but assets are missing or incomplete. No Docker image of `x.y.z` exists either: it is built only after the assets are uploaded, so `latest` is still the previous release. Every `install.sh` run currently resolves `releases/latest` to this broken release and 404s on download. Homebrew users are safe because `update-homebrew` runs only after `release` succeeds.

**Do not re-run the release workflow a third time hoping it succeeds.** If the failure was reproducible twice, it's a code bug — you need to ship code to fix it.

### Immediate mitigation (restore `install.sh`)

Delete the GitHub Release so `releases/latest` falls back to the previous version. Keep the git tag — tag immutability matters and there are no shipped artifacts pointing at it anyway.

```bash
gh release delete "vx.y.z" --repo coleam00/Archon --yes
# Do NOT delete the tag:
#   git push --delete origin vx.y.z   ← do not run
# Tag stays so git history records the attempt; no release means no assets
# means releases/latest resolves to the prior working release.
```

Verify:

```bash
gh api repos/coleam00/Archon/releases/latest --jq '.tag_name'
# should now print the prior version (e.g. v0.3.6), not vx.y.z
```

### Diagnose

The release workflow logs tell you which target failed and at what stage (compile vs. smoke-test vs. upload):

```bash
gh run list --repo coleam00/Archon --workflow release.yml --event push --branch vx.y.z --json databaseId,conclusion
gh run view <RUN_ID> --repo coleam00/Archon --log-failed
```

Common causes:
- **Bundler/bytecode bug** — Bun `--bytecode` produces invalid output for the current module graph. Symptom: `TypeError: Expected CommonJS module to have a function wrapper` at binary startup. Historically caused by a new dependency's CJS/ESM shape interacting with `--bytecode` — dropping the flag or lazy-importing the offending module has been the fix.
- **Module-init crash** — a dependency does `readFileSync('package.json')` or similar at module top level via a path that exists in `node_modules/` but not next to a compiled binary. Symptom: every binary subcommand crashes immediately; error typically mentions a missing file adjacent to `process.execPath`. Fix by lazy-importing the dependency behind the code path that actually uses it.
- **Smoke-test timeout on Windows** — not actually a bug in the code; the Windows runner is slow. Rerun once; if it recurs, bump the test timeout.

Step 1.5 now runs a local compiled-binary smoke test before any user-visible step. If the failure mode above reproduces locally, you've found it. If it doesn't, the bug is platform-specific (a Windows-only compile fault, Linux glibc, etc.) and you need the CI logs.

### Fix and re-release as the NEXT patch

**Do not reuse `vx.y.z`.** Cut `vx.y.(z+1)` (or next-minor if warranted) with the fix. Rationale:
- Tag immutability: `vx.y.z` is already recorded in git history and release cache
- Semver clarity: users and tooling should see a new version number when the bits change
- Audit trail: "v0.3.7 was cut but had no shipped binaries; v0.3.8 is the first release with <fix>" is cleaner than rewriting v0.3.7

Steps:

1. Cut a fix branch off dev, implement the fix, PR to dev, merge.
2. Re-run `/release` (it will bump to the next patch — e.g. `0.3.8` — automatically).
3. Step 1.5's pre-flight smoke will catch the same bug locally if the fix didn't actually fix it. Iterate until it passes before tagging.

### CHANGELOG note for the hotfix release

Include a line in the new release's CHANGELOG that references the broken prior version so users understand why there's no binary artifact under that tag:

```markdown
### Fixed

- **First release with working compiled binaries after vx.y.z's <bug>.** vx.y.z was tagged but its binary smoke test failed deterministically (see RUN_ID in CI history). The tag is preserved for history; this release (vx.y.(z+1)) is the first with shipped binaries. `install.sh` and Homebrew were never updated to vx.y.z, so users were not exposed to the broken state.
```

### What NOT to do

- **Do not force-push or rewrite the tag.** Once a tag exists, it's a public promise of that SHA. Deleting and re-creating to a different SHA is tag-spoofing and breaks any downstream that cached the original.
- **Do not skip this recovery path to "just push more binaries to the broken release".** The release exists with a specific commit SHA; uploading binaries built from a newer SHA creates binary/source drift that is hard to diagnose later.
- **Do not point the Homebrew formula at the broken version by hand.** The fixed release's own run writes the formula once its `release` job succeeds.

## Important Rules

- NEVER force push
- **NEVER derive the changelog from `git log main..dev`.** main squash-merges, so
  that range accumulates every previously-released commit and grows each release
  (61 vs 25 actual on 0.7.1). Use dev's last `Release x.y.z` commit as the
  boundary, and cross-check the result against the previous version's changelog
  entries — any PR number appearing in both means the boundary is wrong.
- **ALWAYS pass `--no-rebase` to `git pull`.** The bare form aborts with
  `Need to specify how to reconcile divergent branches` unless `pull.rebase` is
  configured, and a `pull.rebase=true` config would rewrite dev's history.
- **ALWAYS verify sync convergence rather than assuming it.**
  `git merge-base --is-ancestor origin/main origin/dev` after every sync step.
  A commit made directly to main stays stranded silently otherwise.
- **NEVER write the version or digests in `homebrew/archon.rb` by hand.** The CI
  `update-homebrew` job writes them together. Check them against the published
  `checksums.txt` (Step 10) before the tap sync.
- **NEVER judge a release complete by the files on it.** Only the result of the
  tag's `release` job says so (Step 10).
- **Flag a version bump that contradicts the commit range.** If `patch` was
  requested but the range contains `feat:` commits or new user-facing CLI
  surface, say so at the Step 7 review and let the user decide — do not silently
  ship features as a patch.
- **NEVER skip Step 1.5 (pre-flight compiled-binary smoke).** If the stack is a Bun/Node project with a build-binaries script, the `bun build --compile` smoke test runs before version bump, PR, or tag. Skipping it means every bundler regression or module-init crash only surfaces after the tag is pushed — by which point `releases/latest` is already 404-ing for every user. The ~30s cost is paid to keep the failure mode local.
- If Step 1.5 fails, **abort the release** and fix the underlying issue on a feature branch. Do not "just skip it" and hope CI doesn't repro the problem.
- **NEVER merge the release PR or tag before Step 8.5's dry run is green.** Only the dry run smokes the release build itself (dev's `serve-binary` job smokes a build at the package version) and builds every platform; a failure after the tag ships a release with no binaries (0.20.0).
- NEVER skip the review step — always show the changelog before committing
- NEVER include "Co-Authored-By: Claude" or any AI attribution in the commit
- NEVER add emoji to changelog entries unless the user asks
- If the user says "ship it" without specifying bump type, default to patch
- The commit message is just `Release x.y.z` — clean and simple
- **NEVER skip Step 11 (tap sync).** Users do not install from this repository's `homebrew/archon.rb`; they install from `coleam00/homebrew-archon/Formula/archon.rb`. If you update one without the other, users get stale or wrong data.
- **NEVER announce a release that failed `/test-release brew`.** A release that installs but crashes on first invocation is worse than no release — it burns user trust. If the release verification fails, cut a hotfix before telling anyone the release exists.
