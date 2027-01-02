## Build the container runner image again (issue 9388)

Only for operators who run workflows with `--container` or `container.enabled`.

**What breaks.** A runner image built before this release has Claude Code 2.1.211, which this Archon cannot start. Every Claude step in it fails with `Claude Code process exited with code 1`.

**What to do.** From a clone of Archon at the new version, run `bun run build:runner-image`. If `container.image` names a tag of your own, build that tag again from `packages/isolation/docker/runner.Dockerfile`.

A run that already has a container keeps the old Claude Code when you resume it. If it only waits for you to apply or discard its changes, finish it as usual. If it still has Claude steps to do, build the image, end the run with `archon workflow abandon --run <run-id>` if it is paused, and start it again with `archon workflow restart --run <run-id>`. That drops the changes the run kept and runs every step again.
