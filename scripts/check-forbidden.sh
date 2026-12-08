#!/usr/bin/env bash
# Fails if a tracked file holds anything private: env files, private keys, backend code, service-account keys,
# internal hostnames or project ids, tokens, or a Tangence server URL other than the public one.
# Patterns are written with character classes so this file doesn't match itself.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

fail=0
report() { echo "::error::$1"; fail=1; }
self=':!scripts/check-forbidden.sh'

# 1. Files that must never be tracked, by name.
if git ls-files | grep -E '(^|/)[.]env($|[.])|[.]env$|[.](pem|key|p12|pfx)$|(^|/)id_(rsa|ed25519|ecdsa)'; then
  report "env or key file tracked (listed above)"
fi
if git ls-files | grep -E '(^|/)backend/|[.]py$|redmoon[-]forge.*[.]json'; then
  report "backend code or a service-account key tracked (listed above)"
fi

# 2. Content patterns.
patterns=(
  'run[.]app'                                  # Cloud Run hostnames
  'redmoon[-]forge'                            # GCP project id
  'BEGIN [A-Z ]*PRIVATE[ ]KEY'                 # PEM private keys
  '(^|[^A-Za-z0-9_])[.]env([^A-Za-z0-9_]|$)'   # env-file references; process[.]env and import.meta[.]env pass
  'AKIA[0-9A-Z]{16}'                           # AWS access keys
  'AIza[0-9A-Za-z_-]{35}'                      # Google API keys (Firebase, Gemini)
  'gh[pousr]_[A-Za-z0-9]{36,}'                 # GitHub tokens
  'npm_[A-Za-z0-9]{36}'                        # npm tokens
  'sk-ant-[A-Za-z0-9_-]{20,}'                  # Anthropic keys
  'sk_live_[0-9A-Za-z]{20,}'                   # Stripe live keys
  '(^|[^A-Za-z0-9_])re_[A-Za-z0-9_]{20,}'      # Resend keys
  'eyJ[A-Za-z0-9_-]{10,}[.]eyJ'                # JWTs (header.payload)
  'mongodb(\+srv)?://'                         # database URLs
  'http://[A-Za-z0-9.-]*tangence[.]app'        # Tangence over plain HTTP
  'MCP_EDGE[_]SECRET'                          # private env names
  'MCP_ORIGIN[_]URL'
  '(GEMINI_API|SECRET|JWT_SECRET)[_]KEY'       # the backend's secrets, by name
  'MONGO[_]URL'
  'CLAUDE_CODE_MESSAGING[_](TOKEN|SOCKET)["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"']?[^[:space:]"'"'"'$]'  # messaging token or socket with a value: env, JSON or YAML
  '@(gmail|googlemail)[.]com'                  # personal addresses; the repo uses tangence.app ones
  'tangence[_]tm'                              # local test databases
  '(^|[^A-Za-z0-9_~])/(home|Users)/[A-Za-z]'   # absolute home paths (Linux, macOS); "~/" passes
  '[.]t3/(worktrees|userdata)'                 # T3 Code's local worktree and data folders
  '[.]claude/(skills/tangence|tangence-skill)' # the maintainer's own skill, outside this plugin
  '(^|[^0-9A-Za-z])[0-9a-f]{24}([^0-9A-Za-z]|$)' # 24-hex ids (projects, tasks); 40-hex commit SHAs pass
  'RELAY[_]BACKEND[_]SECRET'                   # the relay's shared secret, by name
  '[Xx][-][Rr][Ee][Ll][Aa][Yy][-][Ss][Ee][Cc][Rr][Ee][Tt]' # and its header
  'tgc[_]mt_[0-9A-Fa-f]{8,}'                   # machine tokens; tests build them at run time
  'tangence[_]ar'                              # the agent runs plan's lane databases
)
for p in "${patterns[@]}"; do
  if git grep -nIE "$p" -- . "$self"; then
    report "forbidden pattern: $p"
  fi
done

# 3. Tangence hosts. tangence.app itself is the public site. On mcp.tangence.app only the server URL
#    (https://mcp.tangence.app/mcp, optionally with ?query or #fragment) and /.well-known/ paths pass.
#    The relay passes as its bare host or wss://relay.tangence.app/ws (the CLI builds every other path).
#    Any other host under tangence.app fails (staging, internal names).
server_path='^(/mcp([?#].*)?|/[.]well-known/.*)?$'
relay_path='^(/ws)?$'
bad_tangence_urls() {
  local hit url host rest
  while IFS= read -r hit; do
    url=${hit#*:*:}                                      # drop "file:line:"; the match starts at the host
    while [[ "$url" == *[.,\;:*] ]]; do url=${url%?}; done  # trailing prose or Markdown punctuation
    host=${url%%[/?#:]*}
    rest=${url#"$host"}
    if [ "$host" = tangence.app ] || [ "$host" = www.tangence.app ]; then
      continue
    elif [ "$host" = mcp.tangence.app ] && [[ "$rest" =~ $server_path ]]; then
      continue
    elif [ "$host" = relay.tangence.app ] && [[ "$rest" =~ $relay_path ]]; then
      continue
    fi
    echo "$hit"
  done
}
bad_urls=$(git grep -nIoE '[A-Za-z0-9.-]*tangence[.]app[^][:space:]()"`'"'"'<>]*' -- . "$self" | bad_tangence_urls || true)
if [ -n "$bad_urls" ]; then
  echo "$bad_urls"
  report "a Tangence host or server URL other than https://mcp.tangence.app/mcp or the relay (listed above)"
fi

# 4. Plain-text WebSocket URLs: only to loopback (tests and local lanes). wss:// passes.
bad_ws_urls() {
  local hit url host
  while IFS= read -r hit; do
    url=${hit#*:*:}            # drop "file:line:"
    url=${url#*://}            # drop the scheme (and the character before it)
    host=${url%%[/?#:]*}
    case $host in 127.0.0.1 | localhost) continue ;; esac
    echo "$hit"
  done
}
bad_ws=$(git grep -nIoE '(^|[^A-Za-z0-9+.-])[w]s://[^][:space:]()"`'"'"'<>]*' -- . "$self" | bad_ws_urls || true)
if [ -n "$bad_ws" ]; then
  echo "$bad_ws"
  report "a ws:// URL to a host other than 127.0.0.1 or localhost (listed above)"
fi

if [ "$fail" -ne 0 ]; then exit 1; fi
echo "forbidden-content check: clean"
