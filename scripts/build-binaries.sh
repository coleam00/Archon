#!/usr/bin/env bash
# scripts/build-binaries.sh
# Build standalone server, CLI, maintained provider plugin, and first-party forge
# and chat plugin binaries for all supported platforms. Every binary embeds the
# same build-time constants, so a provider plugin reports the CLI's version and
# resolves its agent binary as a release binary does. scripts/compile-archon.ts owns how
# each binary is compiled; this script picks the targets, entries and companion files.
#
# Modes:
#   - Multi-target (local dev): no env vars → builds all 4 local targets into dist/binaries/
#   - Single-target (CI):       TARGET + OUTFILE set → builds only that target
#
# Env vars:
#   VERSION    - version string (default: from package.json)
#   GIT_COMMIT - short git commit (default: from `git rev-parse --short HEAD`)
#   TARGET     - bun target triple (e.g. bun-darwin-arm64); CI mode
#   OUTFILE    - output path for the CLI binary; CI mode. The server and plugin
#                binaries, and the companion files a provider plugin's manifest
#                declares, are written beside it under their release asset names.

set -euo pipefail

VERSION="${VERSION:-$(grep '"version"' package.json | head -1 | cut -d'"' -f4)}"
GIT_COMMIT="${GIT_COMMIT:-$(git rev-parse --short HEAD 2>/dev/null || echo 'unknown')}"
TARGET="${TARGET:-}"
OUTFILE="${OUTFILE:-}"

echo "Building Archon server, CLI and plugins v${VERSION} (commit: ${GIT_COMMIT})"

# Compute SHA-256 of the web dist tarball when available (CI publishes it before binaries).
is_release_build() {
  [ -n "${CI:-}" ] || { [ -n "$TARGET" ] && [ -n "$OUTFILE" ]; }
}

is_valid_sha256() {
  printf '%s' "$1" | grep -Eq '^[0-9a-f]{64}$'
}

compute_sha256() {
  bun -e 'console.log(new Bun.CryptoHasher("sha256").update(await Bun.file(process.argv[1]).arrayBuffer()).digest("hex"));' "$1"
}

WEB_DIST_SHA256=""
if [ -f "archon-web.tar.gz" ]; then
  # An unreadable artifact yields an empty hash, so release builds fail closed
  # while local development retains its existing remote-checksum fallback.
  WEB_DIST_SHA256="$(compute_sha256 archon-web.tar.gz 2>/dev/null || true)"
  if is_valid_sha256 "$WEB_DIST_SHA256"; then
    echo "Embedded web dist SHA-256: ${WEB_DIST_SHA256}"
  else
    if is_release_build; then
      echo "ERROR: invalid SHA-256 for archon-web.tar.gz (${WEB_DIST_SHA256:-empty}) — refusing CI/release build" >&2
      exit 1
    fi
    echo "WARNING: failed to compute a valid SHA-256 for archon-web.tar.gz — remote fallback will be used" >&2
    WEB_DIST_SHA256=""
  fi
else
  if is_release_build; then
    echo "ERROR: archon-web.tar.gz not found — refusing to build CI/release binary without embedded web dist checksum" >&2
    exit 1
  fi
  echo "WARNING: archon-web.tar.gz not found — BUNDLED_WEB_DIST_SHA256 will be empty (remote fallback)" >&2
fi

# Determine which targets to build
if [ -n "$TARGET" ] && [ -n "$OUTFILE" ]; then
  # Single-target mode (CI): one target, caller-supplied output path
  TARGETS=("$TARGET:$OUTFILE")
elif [ -n "$TARGET" ] || [ -n "$OUTFILE" ]; then
  echo "ERROR: TARGET and OUTFILE must be set together (CI mode) or both unset (local mode)" >&2
  exit 1
else
  # Multi-target mode (local dev)
  DIST_DIR="dist/binaries"
  mkdir -p "$DIST_DIR"
  TARGETS=(
    "bun-darwin-arm64:${DIST_DIR}/archon-darwin-arm64"
    "bun-darwin-x64:${DIST_DIR}/archon-darwin-x64"
    "bun-linux-x64:${DIST_DIR}/archon-linux-x64"
    "bun-linux-arm64:${DIST_DIR}/archon-linux-arm64"
  )
fi

# Build each target
for target_pair in "${TARGETS[@]}"; do
  IFS=':' read -r target outfile <<< "$target_pair"
  server_asset=$(TARGET="$target" bun -e 'import { serverReleaseAsset } from "./packages/paths/src/server-launch.ts"; console.log(serverReleaseAsset(process.env.TARGET));')
  server_outfile="$(dirname "$outfile")/$server_asset"
  # Plugins and their companion files are named the way `archon provider add` and
  # `archon plugin add` request them. Each line is `entry <source entry> <asset>` or
  # `companion <source> <asset>`.
  plugins=$(TARGET="$target" bun -e '
    const { relative } = await import("node:path");
    const { MAINTAINED_PROVIDER_IDS } = await import("./packages/provider-contract/src/registration.ts");
    const { getSourceProviderEntry } = await import("./packages/paths/src/archon-paths.ts");
    const { pluginCompanionAsset, pluginManifestSchema, pluginReleaseAsset, providerManifestSchema } = await import("./packages/plugin-manifest/src/index.ts");
    const { companionSource } = await import("./scripts/plugin-companion-sources.ts");
    for (const id of MAINTAINED_PROVIDER_IDS) {
      const manifest = providerManifestSchema.parse(await Bun.file(`plugins/provider-${id}/archon-plugin.json`).json());
      console.log("entry", relative(process.cwd(), getSourceProviderEntry(id)), pluginReleaseAsset(manifest.executable, process.env.TARGET));
      for (const file of manifest.companions ?? []) {
        console.log("companion", relative(process.cwd(), companionSource(file)), pluginCompanionAsset(manifest.executable, file));
      }
    }
    // The first-party plugins that are not providers, by manifest folder and source entry.
    for (const [plugin, entry] of [
      ["forge-github", "packages/adapters/src/forge/github/plugin.ts"],
      ["chat-slack", "packages/chat-slack/src/main.ts"],
    ]) {
      const manifest = pluginManifestSchema.parse(await Bun.file(`plugins/${plugin}/archon-plugin.json`).json());
      console.log("entry", entry, pluginReleaseAsset(manifest.executable, process.env.TARGET));
    }
  ')
  entry_outputs=("packages/server/src/bin.ts:$server_outfile" "packages/cli/src/entry.ts:$outfile")
  while read -r kind source asset; do
    if [ "$kind" = 'companion' ]; then
      echo "Copying $source → $(dirname "$outfile")/$asset"
      cp "$source" "$(dirname "$outfile")/$asset"
    else
      entry_outputs+=("$source:$(dirname "$outfile")/$asset")
    fi
  done <<< "$plugins"
  # The server is built first with no server checksum; the CLI and plugins embed its SHA-256.
  SERVER_SHA256=''
  for entry_output in "${entry_outputs[@]}"; do
    IFS=':' read -r entry output <<< "$entry_output"
    echo "Building $target → $output"
    bun scripts/compile-archon.ts \
      --entry "$entry" \
      --outfile "$output" \
      --target "$target" \
      --version "$VERSION" \
      --commit "$GIT_COMMIT" \
      --web-dist-sha256 "$WEB_DIST_SHA256" \
      --server-sha256 "$SERVER_SHA256" \
      --untracked refuse
    echo "  -> $output"
    if [ "$entry" = 'packages/server/src/bin.ts' ]; then
      SERVER_SHA256="$(compute_sha256 "$output" 2>/dev/null || true)"
      if ! is_valid_sha256 "$SERVER_SHA256"; then
        echo "ERROR: invalid server SHA-256 for $output — refusing to build CLI" >&2
        exit 1
      fi
    fi
  done
done

echo ""
echo "Build complete."
