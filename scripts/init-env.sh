#!/bin/sh
# Creates .env with fresh secrets if it does not exist. Never overwrites one that does.
set -eu
cd "$(dirname "$0")/.."
if [ -f .env ]; then
  echo ".env already exists; leaving it alone."
  exit 0
fi
rand() { openssl rand -hex 32; }
sed -e "s/^CALLER_TOKEN=.*/CALLER_TOKEN=$(rand)/" \
    -e "s/^AGENT_TOKEN=.*/AGENT_TOKEN=$(rand)/" \
    -e "s/^EXTENSION_SECRET=.*/EXTENSION_SECRET=$(rand)/" \
    .env.example > .env
chmod 600 .env
echo "wrote .env"
