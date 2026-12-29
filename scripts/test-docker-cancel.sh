#!/usr/bin/env bash
# In a container started from the image, a detached run can be cancelled, none of its processes
# is left as a zombie, and stopping the container still shuts the server down cleanly.
# A container needs a PID 1 that reaps orphans for the first two: a killed run's owner that
# stays a zombie reads as alive, so neither cancel nor abandon can end the run.
set -euo pipefail

image="${1:?usage: test-docker-cancel.sh <image>}"
name="archon-cancel-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
fail() {
  echo "FAILED: $*" >&2
  docker logs "$name" 2>&1 | tail -40 >&2
  exit 1
}

docker run -d --name "$name" -e ARCHON_DOCKER=true -e PORT=3000 -e ARCHON_TELEMETRY_DISABLED=1 "$image" >/dev/null
for _ in $(seq 60); do
  docker exec "$name" curl -sf http://localhost:3000/api/health >/dev/null && break
  sleep 1
done
docker exec "$name" curl -sf http://localhost:3000/api/health >/dev/null || fail "the server did not start"

# `docker exec` sets no USER, which the CLI reads to know who starts the run.
in_app() { docker exec -u appuser -e USER=appuser "$name" "$@"; }
archon() { in_app bun run --silent cli "$@"; }

in_app bash -c '
  set -e
  git config --global user.name demo
  git config --global user.email demo@example.com
  mkdir -p /tmp/repo/.archon/workflows && cd /tmp/repo && git init -q -b main
  printf "name: hold\ndescription: hold\nnodes:\n  - id: wait\n    bash: touch /tmp/node-started; sleep 300\n" > .archon/workflows/hold.yaml
  git add -A && git commit -qm init'
archon project add --path /tmp/repo --name demo
started=$(archon workflow run --workflow hold --project demo --no-worktree --no-follow --json) ||
  fail "the run was not started: $started"
run=$(jq -er .runId <<<"$started") || fail "the start names no run: $started"
status() { archon workflow get "$run" --json | jq -r .status; }
for _ in $(seq 60); do
  in_app test -e /tmp/node-started && break
  sleep 1
done
in_app test -e /tmp/node-started || fail "the run's node did not start; the run reads $(status)"

archon workflow cancel --run "$run" || fail "cancel did not end the run"
[ "$(status)" = cancelled ] || fail "the run reads $(status), not cancelled"
sleep 2
zombies=$(docker exec "$name" bash -c 'grep -hs "^State:.*zombie" /proc/[0-9]*/status | wc -l')
[ "$zombies" = 0 ] || fail "$zombies zombie processes are left"

docker stop -t 30 "$name" >/dev/null
code=$(docker inspect -f '{{.State.ExitCode}}' "$name")
[ "$code" = 0 ] || fail "the server was killed before it shut down (exit $code)"
echo "cancel ends a detached run, no zombie is left, and the server stops cleanly"
