#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: test-docker-slack-upgrade.sh <production-image>}
root=$(cd "$(dirname "$0")/.." && pwd)
prefix="archon-slack-upgrade-$$-$(date +%s)"
container="${prefix}-app"
volume="${prefix}-data"
tampered_image="${prefix}:tampered"
service="${prefix}-slack"
holder="${prefix}-holder"
network="${prefix}-network"
scratch=$(mktemp -d)
cleanup() {
  result=$?
  if [ "$result" -ne 0 ]; then docker logs "$container" 2>&1 || true; fi
  docker rm -f "$container" "$service" "$holder" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  if [ -z "${WORKFLOW_ID:-}" ]; then
    docker image rm --no-prune "$tampered_image" >/dev/null 2>&1 || true
  fi
  rm -rf "$scratch"
  exit "$result"
}
trap cleanup EXIT

docker volume create "$volume" >/dev/null
# Model the pre-plugin deployment's persistent home and workspace, without a receipt.
docker run --rm --network none --entrypoint bash -v "$volume:/.archon" "$image" -c \
  'mkdir -p /.archon/workspaces; echo upgrade-sentinel > /.archon/workspaces/upgrade-sentinel; echo SLACK_BOT_TOKEN=dummy > /.archon/.env'

network_mode=none
start() {
  local selected_image=$1
  shift
  docker run -d --name "$container" --network "$network_mode" \
    -e ARCHON_DOCKER=true -e PORT=3000 -e ARCHON_TELEMETRY_DISABLED=1 \
    -v "$volume:/.archon" -v "$root/scripts/fixtures:/app/scripts/fixtures:ro" \
    "$@" "$selected_image" >/dev/null
}
stop() { docker rm -f "$container" >/dev/null; }
wait_health() {
  local require_live=${1:-false}
  for ((attempt=0; attempt<60; attempt++)); do
    if docker exec "$container" bun -e '
      const response = await fetch("http://localhost:3000/api/health");
      if (!response.ok) process.exit(1);
      const body = await response.json();
      if (process.argv[1] === "true" && !body.activePlatforms?.includes("Chat: slack")) process.exit(1);
    ' "$require_live" >/dev/null 2>&1; then return; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$container")" != true ]; then
      echo 'Container stopped before health was ready' >&2
      return 1
    fi
    sleep 1
  done
  echo 'Timed out waiting for container health' >&2
  return 1
}
check() { docker exec -u appuser "$container" bun scripts/fixtures/check-docker-slack.ts "$1"; }
plugin=coleam00/Archon/plugins/chat-slack
old_release=v0.12.1
fresh_volume() {
  docker volume rm "$volume" >/dev/null
  docker volume create "$volume" >/dev/null
}
# A volume whose Slack plugin is the real old release, as an earlier image left it. Needs network.
seed_old_release() {
  fresh_volume
  docker run --rm -u appuser -e ARCHON_DOCKER=true -e ARCHON_TELEMETRY_DISABLED=1 \
    --entrypoint bun -v "$volume:/.archon" "$image" run cli plugin add "$plugin@$old_release"
}
# Rewrites the installed receipt with a jq filter, then moves it to the folder of plugin id $1.
edit_receipt() {
  docker run --rm -u appuser --network none --entrypoint bash -v "$volume:/.archon" "$image" -ec '
    installed=/.archon/plugins/installed
    jq "$3" "$installed/$1/receipt.json" > /tmp/receipt.json
    rm "$installed/$1/receipt.json"
    mkdir -p "$installed/$2"
    cp /tmp/receipt.json "$installed/$2/receipt.json"
  ' _ "$plugin" "$1" "$2"
}
# The digests of the installed Slack executable and of every receipt.
installed_state() {
  docker run --rm --network none --entrypoint bash -v "$volume:/.archon" "$image" -ec \
    'cd /.archon/plugins; find installed archon-chat-slack -type f -exec sha256sum {} + | sort -k 2'
}
expect_log() { docker logs "$container" 2>&1 | grep -F "$1"; }
remove_plugin() { docker exec -u appuser "$container" bun run cli plugin remove coleam00/Archon/plugins/chat-slack; }

start "$image"
wait_health
check real
docker logs "$container" 2>&1 | grep -F 'Provisioned Slack because Slack token configuration is present'
test "$(docker exec "$container" cat /.archon/workspaces/upgrade-sentinel)" = upgrade-sentinel
fingerprint=$(check fingerprint)
stop
start "$image"
wait_health
test "$(check fingerprint)" = "$fingerprint"
docker logs "$container" 2>&1 | grep -F 'retained coleam00/Archon/plugins/chat-slack'
remove_plugin
stop
# Token still in /.archon/.env: removal is undone by the next offline boot.
start "$image"
wait_health
check real
remove_plugin
docker exec -u appuser "$container" sh -c 'echo SLACK_BOT_TOKEN= > /.archon/.env'
stop
start "$image"
wait_health
check absent
stop

# Fresh home, container-env declaration, same real executable.
fresh_volume
start "$image" -e SLACK_BOT_TOKEN=dummy
wait_health
check real
stop

# An older Slack plugin of our own ends on the image's version, offline.
seed_old_release
start "$image" -e SLACK_BOT_TOKEN=dummy
wait_health
check real
expect_log "Updated $plugin: $old_release"
stop

# A newer one stays, and so does an older one from another source.
edit_receipt "$plugin" '.tag = "v999.0.0"'
before=$(installed_state)
start "$image" -e SLACK_BOT_TOKEN=dummy
wait_health
expect_log "retained $plugin@v999.0.0"
stop
test "$(installed_state)" = "$before"
edit_receipt operator/slack '.id = "operator/slack" | .tag = "v0.0.1"'
before=$(installed_state)
start "$image" -e SLACK_BOT_TOKEN=dummy
wait_health
expect_log 'retained operator/slack@v0.0.1'
stop
test "$(installed_state)" = "$before"

# A start that was killed between placing the receipt and the executable is settled by the next one.
# --init: a process that is PID 1 cannot kill itself.
seed_old_release
stopped=0
docker run --rm --init -u appuser --network none -e ARCHON_DOCKER=true \
  -e ARCHON_TELEMETRY_DISABLED=1 -e SLACK_BOT_TOKEN=dummy \
  -e STOP_BEFORE_RENAME_TO=archon-chat-slack \
  -v "$volume:/.archon" -v "$root/scripts/fixtures:/app/scripts/fixtures:ro" \
  --entrypoint bun "$image" --preload ./scripts/fixtures/stop-plugin-change.preload.ts \
  scripts/provision-docker-plugins.ts || stopped=$?
test "$stopped" = 137
docker run --rm --network none --entrypoint bash -v "$volume:/.archon" "$image" -c \
  'test -f /.archon/plugins/.mutation-work/journal.json && test ! -e /.archon/plugins/archon-chat-slack'
start "$image" -e SLACK_BOT_TOKEN=dummy
wait_health
check real
stop

# The lock holds between containers that share the folder, and goes with the container that had it.
remove_from_new_container() {
  docker run --rm -u appuser --network none -e ARCHON_DOCKER=true -e ARCHON_TELEMETRY_DISABLED=1 \
    --entrypoint bun -v "$volume:/.archon" "$image" run cli plugin remove "$plugin" 2>&1
}
docker run -d --name "$holder" -u appuser --network none -v "$volume:/.archon" \
  -v "$root/scripts/fixtures:/app/scripts/fixtures:ro" \
  --entrypoint bun "$image" scripts/fixtures/hold-plugin-lock.ts /.archon/plugins >/dev/null
for ((attempt=0; attempt<30; attempt++)); do
  if docker logs "$holder" 2>&1 | grep -qx held; then break; fi
  sleep 1
done
before=$(installed_state)
if refusal=$(remove_from_new_container); then
  echo 'A plugin command ran while another container held the lock' >&2
  exit 1
fi
grep -F 'Plugin mutation locked' <<<"$refusal"
test "$(installed_state)" = "$before"
docker rm -f "$holder" >/dev/null
remove_from_new_container

# Exercise the unmodified release against a controlled TLS Slack service.
# The internal network has no route to Slack or release downloads.
mkdir -p "$scratch/tls"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=slack.com \
  -addext subjectAltName=DNS:slack.com -keyout "$scratch/tls/key.pem" \
  -out "$scratch/tls/cert.pem" >/dev/null 2>&1
chmod 644 "$scratch/tls/key.pem"
docker network create --internal "$network" >/dev/null
docker run -d --name "$service" --network "$network" --network-alias slack.com \
  --entrypoint bun -v "$root/scripts/fixtures:/fixtures:ro" -v "$scratch/tls:/test-tls:ro" \
  "$image" /fixtures/docker-slack-service.ts >/dev/null
network_mode=$network
for source in container home /app/packages/server/.archon/.env /app/.env; do
  echo "Checking Slack configuration source: $source"
  docker volume rm "$volume" >/dev/null
  docker volume create "$volume" >/dev/null
  docker run --rm --network none --entrypoint bash -v "$volume:/.archon" "$image" -c \
    'mkdir -p /.archon/workspaces; echo upgrade-sentinel > /.archon/workspaces/upgrade-sentinel'
  if [ "$source" = container ]; then
    source_args=(-e SLACK_BOT_TOKEN=xoxb-upgrade-test -e SLACK_APP_TOKEN=xapp-upgrade-test)
  else
    target=$source
    if [ "$source" = home ]; then target=/.archon/.env; fi
    printf 'SLACK_BOT_TOKEN=xoxb-upgrade-test\nSLACK_APP_TOKEN=xapp-upgrade-test\n' > "$scratch/source.env"
    if [ "$source" = home ]; then
      docker run --rm --network none --entrypoint bash -v "$volume:/.archon" \
        -v "$scratch/source.env:/source.env:ro" "$image" -c 'cp /source.env /.archon/.env'
      source_args=(-e SLACK_BOT_TOKEN= -e SLACK_APP_TOKEN=)
    else
      source_args=(-v "$scratch/source.env:$target:ro")
    fi
  fi
  start "$image" -v "$scratch/tls:/test-tls:ro" \
    -e NODE_EXTRA_CA_CERTS=/test-tls/cert.pem "${source_args[@]}"
  wait_health true
  check live
  test "$(docker exec "$container" cat /.archon/workspaces/upgrade-sentinel)" = upgrade-sentinel
  stop
done

cat > "$scratch/Dockerfile" <<'DOCKERFILE'
ARG BASE
FROM ${BASE}
RUN echo tampered >> /opt/archon/image-plugins/archon-chat-slack
DOCKERFILE
verification_build=(--network none --build-arg "BASE=$image" -f "$scratch/Dockerfile" -t "$tampered_image")
if [ -n "${WORKFLOW_ID:-}" ]; then
  # The record tells Archon this run built an image, so it cleans it up.
  mkdir -p "${ARTIFACTS_DIR:?ARTIFACTS_DIR is required with WORKFLOW_ID}/verification-images"
  verification_build+=(--label "archon.run_id=$WORKFLOW_ID"
    --iidfile "$ARTIFACTS_DIR/verification-images/slack-upgrade")
fi
docker build "${verification_build[@]}" "$root"
docker volume rm "$volume" >/dev/null
docker volume create "$volume" >/dev/null
network_mode=none
start "$tampered_image" -e SLACK_BOT_TOKEN=dummy
for ((attempt=0; attempt<30; attempt++)); do
  if [ "$(docker inspect -f '{{.State.Running}}' "$container")" = false ]; then break; fi
  sleep 1
done
test "$(docker inspect -f '{{.State.Running}}' "$container")" = false
result=$(docker inspect -f '{{.State.ExitCode}}' "$container")
test "$result" != 0
docker logs "$container" 2>&1 | grep -F 'does not match the image bundle receipt'
if docker logs "$container" 2>&1 | grep -F 'server_ready'; then
  echo 'Server started despite failed provisioning' >&2
  exit 1
fi
stop

# With a working Slack installed, the same damaged bundle is reported and the server starts.
seed_old_release
before=$(installed_state)
start "$tampered_image" -e SLACK_BOT_TOKEN=dummy
wait_health
expect_log "Slack was not updated and stays at $plugin@$old_release"
stop
test "$(installed_state)" = "$before"
echo 'Docker Slack upgrade, offline provisioning, update, retention, removal, recovery of a stopped update, the plugin lock, actual release delivery and checksum refusal passed.'
