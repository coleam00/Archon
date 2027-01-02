#!/bin/sh
# Git credential helper for the Archon GitHub App.
#
# Called by git when authenticating against the GitHub host (github.com, or the
# GitHub Enterprise Server GITHUB_URL names) on a worktree where Archon registered
# this helper for that host. The credential source decides whether it answers for
# the protocol and host git asks about; this script only forwards them.
#
# Protocol (https://git-scm.com/docs/gitcredentials):
#   stdin (helper get):
#     protocol=https
#     host=github.com
#     path=owner/repo.git
#     (blank line)
#   stdout:
#     username=x-access-token
#     password=<fresh installation token>
#
# Talks to Archon's credential source over loopback only; the source binds 127.0.0.1
# itself. Sends ARCHON_GIT_CREDENTIAL, which the source checks before it answers (see
# run-git-credential-binding.ts). On any failure (malformed request, refused host,
# source unreachable, empty response) the script exits 0 with a one-line stderr
# diagnostic; a repository outside the project's token reach gets the remedy instead.
# Registered by the chain the engine writes for App-mode git, it is called with
# `--stop-on-failure` before git's action and then also prints `quit=1`, so git stops there
# instead of asking a later helper, an askpass program or the terminal, any of which would
# answer as the operator. The plain registration in a checkout's own git config has no such
# argument, so there git falls through to the next helper, whatever the process env holds.

stop=""
if [ "${1:-}" = "--stop-on-failure" ]; then
  stop=1
  shift
fi
action="${1:-}"
[ "$action" = "get" ] || exit 0

fail() {
  printf 'git-credential-archon: %s\n' "$1" >&2
  [ -n "$stop" ] && printf 'quit=1\n'
  exit 0
}

protocol=""
host=""
path=""
while IFS='=' read -r key value; do
  [ -z "$key" ] && break
  case "$key" in
    protocol) protocol="$value" ;;
    host) host="$value" ;;
    path) path="$value" ;;
  esac
done

# Interpolated into JSON below, so only scheme and host[:port] characters pass.
case "$protocol" in
  http|https) ;;
  *)
    fail "ignoring non-http protocol"
    ;;
esac
case "$host" in
  ''|*[!a-zA-Z0-9.:-]*)
    fail "malformed host"
    ;;
esac

# GitHub names contain no JSON metacharacters, so interpolation preserves the literal path.
# The source owns the owner/repo shape check; a path it rejects gets no token.
case "$path" in
  *[!a-zA-Z0-9_./-]*)
    fail "malformed path; expected owner/repo[.git]"
    ;;
  */*) ;;
  *)
    fail "malformed path; expected owner/repo[.git]"
    ;;
esac

# The process hosting the credential source publishes its bound port before starting child work.
port="${ARCHON_GIT_CREDENTIAL_PORT:-}"
case "$port" in
  ''|*[!0-9]*|??????*)
    fail "missing or invalid credential source port"
    ;;
esac
if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  fail "missing or invalid credential source port"
fi
url="http://127.0.0.1:$port/git-credential"

# The caller's credential: a run's, a chat turn's, or the server's own. Archon answers no other process,
# so a shell in a managed clone falls through to the next helper.
credential="${ARCHON_GIT_CREDENTIAL:-}"
case "$credential" in
  '')
    fail "no Archon git credential; Archon answers only its runs, its chat turns and its own git"
    ;;
  *[!a-zA-Z0-9.-]*)
    fail "malformed Archon git credential"
    ;;
esac

# Bound curl's wait without forwarding server or transport text into diagnostics. The body
# goes through stdin from the printf builtin, so the credential is in no process argument.
# A curl failure is the status that matters, not printf's. No -f: a refusal's body is read
# below, and any answer without a token fails there.
# --noproxy, because curl would otherwise send this loopback request, and the credential in
# its body, to the proxy the environment names.
resp=$(printf '{"protocol":"%s","host":"%s","path":"%s","credential":"%s"}' \
  "$protocol" "$host" "$path" "$credential" |
  curl -sS --noproxy 127.0.0.1 --connect-timeout 2 --max-time 5 -X POST \
    -H 'Content-Type: application/json' --data-binary @- "$url" 2>/dev/null)
curl_status=$?
if [ "$curl_status" -ne 0 ]; then
  fail "curl to $url failed (exit $curl_status)"
fi

# The one refusal with a remedy: the repository is outside the project's token reach.
# The source names the project's tokenRepositories key; only key characters pass through.
case "$resp" in
  *'"refused":"outside_reach"'*)
    project=$(printf '%s' "$resp" | sed -n 's/.*"project":"\([a-zA-Z0-9_./-]*\)".*/\1/p')
    fail "${path%.git} is outside the token reach of ${project:-this project}; list it under githubApp.tokenRepositories for ${project:-the project} in ~/.archon/config.yaml"
    ;;
esac

# Minimal JSON extract: only `{"token":"..."}` is supported. If the response
# shape grows we should switch to a small Node/Bun script.
token=$(printf '%s' "$resp" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
if [ -z "$token" ]; then
  fail "server returned no token (resp len=$(printf '%s' "$resp" | wc -c | tr -d ' '))"
fi

printf 'username=x-access-token\npassword=%s\n' "$token"
