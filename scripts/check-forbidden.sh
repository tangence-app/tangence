#!/usr/bin/env bash
# Fails if a tracked file holds anything private: env files, private keys,
# internal hostnames or project ids, or a server URL other than the public one.
# Patterns are written with character classes so this file doesn't match itself.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

fail=0
report() { echo "::error::$1"; fail=1; }

# 1. Env files and key files, by name.
if git ls-files | grep -E '(^|/)[.]env($|[.])|[.]env$|[.](pem|key|p12|pfx)$|(^|/)id_(rsa|ed25519|ecdsa)'; then
  report "env or key file tracked (listed above)"
fi

# 2. Content patterns.
patterns=(
  'run[.]app'                              # Cloud Run hostnames
  'redmoon[-]forge'                        # GCP project id
  'BEGIN [A-Z ]*PRIVATE[ ]KEY'             # PEM private keys
  '[.]env([^A-Za-z0-9_]|$)'                # references to env files
  'AKIA[0-9A-Z]{16}'                       # AWS access keys
  'gh[pousr]_[A-Za-z0-9]{36,}'             # GitHub tokens
  'npm_[A-Za-z0-9]{36}'                    # npm tokens
  'sk-ant-[A-Za-z0-9_-]{20,}'              # Anthropic keys
  'mongodb(\+srv)?://'                     # database URLs
  'MCP_EDGE[_]SECRET'                      # private env names
  'MCP_ORIGIN[_]URL'
)
for p in "${patterns[@]}"; do
  if git grep -nIE "$p" -- . ':!scripts/check-forbidden.sh'; then
    report "forbidden pattern: $p"
  fi
done

# 3. The only Tangence server URL is the public one.
if git grep -nIoE 'https?://[A-Za-z0-9.-]*tangence[.]app[^ )"`]*' -- . ':!scripts/check-forbidden.sh' \
  | grep -E 'mcp[.]tangence[.]app' | grep -vE 'https://mcp[.]tangence[.]app(/mcp\b|/[.]well-known/|$)'; then
  report "a server URL other than https://mcp.tangence.app/mcp"
fi

if [ "$fail" -ne 0 ]; then exit 1; fi
echo "forbidden-content check: clean"
