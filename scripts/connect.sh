#!/bin/sh
# Connects your agents to the gateway: installs the MCP server entry and the skill with agentdist.
#
#   scripts/connect.sh [--harness claude,codex] [--user | --local] [--dry-run]
#
# Without options it asks. The entry refers to LOCALBROWSER_TOKEN; the token itself is not written.
set -eu
cd "$(dirname "$0")/.."
ROOT=$PWD
[ -f .env ] || scripts/init-env.sh
LOCALBROWSER_TOKEN=${LOCALBROWSER_TOKEN:-}
if [ -z "$LOCALBROWSER_TOKEN" ]; then
  NEEDS_PROFILE=yes
else
  NEEDS_PROFILE=no
fi
LOCALBROWSER_TOKEN=$(sed -n 's/^CALLER_TOKEN=//p' .env)
export LOCALBROWSER_TOKEN
npx -y agentdist@0.2.0 install --package "$ROOT" "$@"
if [ "$NEEDS_PROFILE" = yes ]; then
  echo
  echo "One more step. Add this line to your shell profile (~/.zshenv for zsh) and open a new terminal:"
  echo
  echo "  export LOCALBROWSER_TOKEN=\"\$(sed -n 's/^CALLER_TOKEN=//p' '$ROOT/.env')\""
fi
