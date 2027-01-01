#!/bin/sh
# Connects your agents to the gateway: installs the MCP server entry and the skills with agentdist.
#
#   scripts/connect.sh [--harness claude,codex] [--user | --local] [--dry-run]
#
# In a terminal it asks for what you leave out. From an agent or a script, give --harness and --user or --local.
# The entry refers to LOCALBROWSER_TOKEN; the token itself is not written.
set -eu
DRY_RUN=no
for option in "$@"; do
  case $option in --dry-run | -n) DRY_RUN=yes ;; esac
done
cd "$(dirname "$0")/.."
ROOT=$PWD
[ -f .env ] || [ "$DRY_RUN" = yes ] || scripts/init-env.sh
LOCALBROWSER_TOKEN=${LOCALBROWSER_TOKEN:-}
if [ -z "$LOCALBROWSER_TOKEN" ]; then
  NEEDS_PROFILE=yes
else
  NEEDS_PROFILE=no
fi
if [ -f .env ]; then
  LOCALBROWSER_TOKEN=$(sed -n 's/^CALLER_TOKEN=//p' .env)
fi
export LOCALBROWSER_TOKEN
npx -y agentdist@0.2.0 install --package "$ROOT" "$@"
if [ "$NEEDS_PROFILE" = yes ] && [ "$DRY_RUN" = no ]; then
  echo
  echo "One more step. Add this line to your shell profile (~/.zshenv for zsh) and open a new terminal:"
  echo
  echo "  export LOCALBROWSER_TOKEN=\"\$(sed -n 's/^CALLER_TOKEN=//p' '$ROOT/.env')\""
fi
