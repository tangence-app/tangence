#!/usr/bin/env bash
# Runs `claude plugin validate --strict` on the marketplace and the plugin.
# Until the first release, plugin.json deliberately has no `version`; that one
# warning is allowed while the field is absent. Every other warning fails.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
plugin_json=plugins/tangence/.claude-plugin/plugin.json

if jq -e 'has("version")' "$plugin_json" >/dev/null; then
  allow='^$'   # version set: nothing is allowed
else
  allow='(^|→ )version$'
fi

fail=0
for target in . plugins/tangence; do
  out=$(claude plugin validate --strict --json "$target" || true)
  echo "$out" | jq -e . >/dev/null || { echo "::error::validator gave no JSON for $target"; echo "$out"; exit 1; }
  errors=$(echo "$out" | jq -r '[.manifest.errors[]?, (.contents[]?.errors[]?)] | .[] | "\(.path): \(.message)"')
  warnings=$(echo "$out" | jq -r --arg allow "$allow" \
    '[.manifest.warnings[]?, (.contents[]?.warnings[]?)] | map(select(.path | test($allow) | not)) | .[] | "\(.path): \(.message)"')
  if [ -n "$errors$warnings" ]; then
    echo "::error::claude plugin validate --strict $target"
    printf '%s\n' "$errors" "$warnings" | sed '/^$/d'
    fail=1
  else
    echo "claude plugin validate --strict $target: ok"
  fi
done

# The directory profile: what the plugin catalog would refuse.
if ! claude plugin validate --profile directory plugins/tangence; then
  echo "::error::claude plugin validate --profile directory plugins/tangence"
  fail=1
fi
exit "$fail"
