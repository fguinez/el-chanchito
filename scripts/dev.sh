#!/bin/sh
# Full local dev stack in one command: postgres (Docker) + scraper service
# (host, with the on-demand control endpoint) + Next.js dashboard.
#
# Usage: scripts/dev.sh   (or `make dev`)
# Ctrl+C stops the dashboard and shuts the scraper service down with it.
# Scraper logs go to local/scrapers-dev.log (gitignored).

set -eu

cd "$(dirname "$0")/.."

# The web needs Node >= 24.7 (see package.json engines / .nvmrc): the
# credentials page imports crypto.encapsulate, which 24.7 added. If the
# active node is older, try to switch via nvm before anything runs pnpm.
node_ok() {
  # Succeeds when `node -v` reports 24.7 or later.
  node -v 2>/dev/null | awk -F. '{ sub(/^v/, "", $1); ok = $1 > 24 || ($1 == 24 && $2 >= 7) } END { exit !ok }'
}
ensure_node() {
  if node_ok; then
    return
  fi
  NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$NVM_DIR/nvm.sh" ]; then
    . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 || true
    nvm use >/dev/null 2>&1 || nvm use 24 >/dev/null 2>&1 || true
  fi
  if ! node_ok; then
    echo "!!  Node >= 24.7 required (found: $(node -v 2>/dev/null || echo none))." >&2
    echo "!!  Install it (e.g. 'nvm install 24') and retry." >&2
    exit 1
  fi
}
ensure_node

# Sync node_modules with the lockfile so a pulled dependency bump takes effect
# without a manual `make install`. Frozen: never rewrites pnpm-lock.yaml.
echo "==> Syncing Node dependencies"
pnpm install --frozen-lockfile

# Secrets come from the secret store (scripts/secret_store.py); identifiers
# come from .env (the scraper service loads it via python-dotenv).
. ./scripts/load-secrets.sh

DATABASE_URL="${DATABASE_URL:-postgres://finance:finance@localhost:5435/finance}"
export DATABASE_URL

# Everything listens on loopback by default: the control endpoint is an
# unauthenticated trigger for live bank logins, and the dashboard serves real
# data with no login under `next dev`. DASHBOARD_HOST=0.0.0.0 opts the
# dashboard in to LAN access, and only with DASHBOARD_PASSWORD set (see
# USAGE.md > Reaching the dashboard from another device).
SCRAPER_CONTROL_HOST="${SCRAPER_CONTROL_HOST:-127.0.0.1}"
DASHBOARD_HOST="${DASHBOARD_HOST:-127.0.0.1}"
. ./scripts/require-dashboard-password.sh

# Probe the address the control server binds. 8080 is a popular port: if
# another stack already holds it, fall back to the next free one instead of
# crashing the scraper service (and pointing the dashboard at whatever else is
# listening there). An explicitly set port is never moved.
port_free() {
  .venv/bin/python -c 'import socket,sys
s = socket.socket()
try:
    s.bind((sys.argv[1], int(sys.argv[2])))
except OSError:
    sys.exit(1)' "$SCRAPER_CONTROL_HOST" "$1"
}
if [ -n "${SCRAPER_CONTROL_PORT:-}" ]; then
  if ! port_free "$SCRAPER_CONTROL_PORT"; then
    echo "!!  SCRAPER_CONTROL_PORT=$SCRAPER_CONTROL_PORT is already in use; pick another." >&2
    exit 1
  fi
else
  SCRAPER_CONTROL_PORT=8080
  while ! port_free "$SCRAPER_CONTROL_PORT"; do
    SCRAPER_CONTROL_PORT=$((SCRAPER_CONTROL_PORT + 1))
    if [ "$SCRAPER_CONTROL_PORT" -gt 8099 ]; then
      echo "!!  No free scraper control port in 8080-8099; set SCRAPER_CONTROL_PORT." >&2
      exit 1
    fi
  done
  if [ "$SCRAPER_CONTROL_PORT" -ne 8080 ]; then
    echo "==> Port 8080 is busy; scraper control endpoint will use :$SCRAPER_CONTROL_PORT"
  fi
fi

echo "==> Starting PostgreSQL"
docker compose up -d --wait postgres

echo "==> Running migrations"
pnpm --filter @chanchito/db-schema migrate

mkdir -p local
echo "==> Starting scraper service (control endpoint $SCRAPER_CONTROL_HOST:$SCRAPER_CONTROL_PORT, log: local/scrapers-dev.log)"
(
  cd apps/scrapers
  SCRAPER_MODE=scheduled SCRAPER_CONTROL_PORT="$SCRAPER_CONTROL_PORT" \
    SCRAPER_CONTROL_HOST="$SCRAPER_CONTROL_HOST" \
    exec ../../.venv/bin/python main.py
) >>local/scrapers-dev.log 2>&1 &
SCRAPERS_PID=$!

cleanup() {
  kill "$SCRAPERS_PID" 2>/dev/null || true
}
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

# If the service died right away (e.g. no scrapers configured), say so instead
# of leaving the dashboard's refresh button to fail mysteriously.
sleep 1
if ! kill -0 "$SCRAPERS_PID" 2>/dev/null; then
  echo "!!  Scraper service exited early; see local/scrapers-dev.log."
  echo "!!  The dashboard still works, but on-demand refresh will be unavailable."
fi

if [ "$DASHBOARD_HOST" = "127.0.0.1" ]; then
  echo "==> Starting dashboard on http://localhost:3000"
else
  echo "==> Starting dashboard (listening on $DASHBOARD_HOST:3000)"
fi
# Next.js only reads apps/web/.env*, so pass the optional map settings from the
# repo's .env (an exported value wins). Unset means OpenStreetMap.
dotenv_value() {
  [ -f .env ] || return 0
  # Last assignment wins; tolerates CRLF, `export `, a trailing ` #comment`
  # and surrounding quotes.
  tr -d '\r' <.env |
    sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1=//p" |
    tail -n 1 |
    sed -e 's/[[:space:]]\{1,\}#.*$//' -e 's/[[:space:]]*$//' \
      -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}
GOOGLE_MAPS_API_KEY="${GOOGLE_MAPS_API_KEY:-$(dotenv_value GOOGLE_MAPS_API_KEY)}"
GOOGLE_MAPS_MAP_ID="${GOOGLE_MAPS_MAP_ID:-$(dotenv_value GOOGLE_MAPS_MAP_ID)}"
export GOOGLE_MAPS_API_KEY GOOGLE_MAPS_MAP_ID

SCRAPER_CONTROL_URL="${SCRAPER_CONTROL_URL:-http://127.0.0.1:$SCRAPER_CONTROL_PORT}" \
  pnpm --filter @chanchito/web dev --hostname "$DASHBOARD_HOST"
