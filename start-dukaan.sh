#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

PROD_MODE=0
OPEN_ADMIN="${DUKAAN_OPEN_ADMIN:-auto}"

for arg in "$@"; do
  case "$arg" in
    --prod) PROD_MODE=1 ;;
    --open) OPEN_ADMIN=1 ;;
    --no-open) OPEN_ADMIN=0 ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--prod] [--open|--no-open]" >&2
      exit 2
      ;;
  esac
done

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

fail() {
  echo -e "\n${RED}${BOLD}✗ ABORTED:${NC} $1" >&2
  echo -e "${YELLOW}Any previously healthy running service was left untouched.${NC}\n" >&2
  exit 1
}

echo -e "${BOLD}${CYAN}═══════════════════════════════════════════════════════════════${NC}"
echo -e "${BOLD}  Dukaan Stack — Fail-Closed Docker Preflight, Test & Launch${NC}"
echo -e "${BOLD}${CYAN}═══════════════════════════════════════════════════════════════${NC}"

# ── GATE 1: Preflight ──────────────────────────────────────────────────────────
echo -e "\n${BOLD}[GATE 1] Checking Docker, .env, secrets & persistent mounts...${NC}"

if ! command -v docker >/dev/null 2>&1; then
  fail "Docker CLI is not installed."
fi

if ! docker info >/dev/null 2>&1; then
  if [ "$(uname -s)" = "Darwin" ] && [ -d "/Applications/Docker.app" ]; then
    echo "  Docker daemon is stopped; starting Docker Desktop..."
    open -g -a Docker || true
    for _ in $(seq 1 30); do
      if docker info >/dev/null 2>&1; then
        break
      fi
      sleep 2
    done
  fi
fi

if ! docker info >/dev/null 2>&1; then
  fail "Cannot reach Docker daemon. Start Docker Desktop/Engine and retry."
fi

if ! docker compose version >/dev/null 2>&1; then
  fail "'docker compose' plugin is required."
fi

if [ ! -f ".env" ]; then
  fail "Missing .env in $ROOT_DIR (copy .env.example to .env first)."
fi

env_has_value() {
  local key="$1"
  grep -Eq "^[[:space:]]*${key}[[:space:]]*=.+" .env 2>/dev/null
}

if ! env_has_value "SUPABASE_SERVICE_KEY" && ! env_has_value "SUPABASE_SERVICE_ROLE_KEY" && ! env_has_value "SUPABASE_SECRET_KEY"; then
  echo -e "  ${YELLOW}⚠️  WARNING: No SUPABASE_SERVICE_KEY / SUPABASE_SECRET_KEY found in .env${NC}"
fi
if [ "$PROD_MODE" -eq 1 ] && ! env_has_value "DUKAAN_DOMAIN" && [ -z "${DUKAAN_DOMAIN:-}" ]; then
  fail "DUKAAN_DOMAIN must be set in .env before running with --prod (Caddy TLS)."
fi
if ! env_has_value "OPENCODE_API_KEY" && ! env_has_value "OPENROUTER_API_KEY" && ! env_has_value "GROQ_API_KEY"; then
  echo -e "  ${YELLOW}⚠️  WARNING: No AI key (OPENCODE_API_KEY / OPENROUTER_API_KEY) configured in .env${NC}"
fi
if [ ! -f ".secrets/firebase-admin.json" ]; then
  echo -e "  ${YELLOW}⚠️  WARNING: .secrets/firebase-admin.json not found (FCM push disabled until present)${NC}"
fi

mkdir -p whatsapp/auth_info whatsapp/store .secrets .work
# The paired WhatsApp session and the secrets dir (Firebase service account)
# are credentials, not world-readable state: owner-only. The order store
# stays 755 so the container's dukaan user can traverse/mount it as before.
chmod 700 whatsapp/auth_info .secrets
chmod 755 whatsapp/store
echo -e "  ${GREEN}✓ Preflight checks ready.${NC}"

# ── GATE 2: Fail-Closed Multi-Stage Docker Build & Tests ───────────────────────
echo -e "\n${BOLD}[GATE 2] Building Docker image (running tsc, unit tests, stress & secret guard)...${NC}"
if ! docker compose build; then
  fail "Docker test-gate or build failed! Fix the failing check before restarting."
fi
echo -e "  ${GREEN}✓ Stage 1 test-gate and Stage 2 runtime image succeeded cleanly.${NC}"

# ── Step 3: Free non-Docker conflicting local listeners only AFTER Gate 2 succeeds ─
echo -e "\n${BOLD}[LAUNCH] Switching over cleanly to container dukaan-stack...${NC}"
for port in 5001 5055; do
  pids="$(lsof -tiTCP:${port} -sTCP:LISTEN 2>/dev/null || true)"
  for pid in $pids; do
    comm="$(ps -p "$pid" -o comm= 2>/dev/null || true)"
    if echo "$comm" | grep -Eiq 'docker|orbstack|colima|lima|qemu|vpnkit'; then
      continue
    fi
    echo "  Stopping local host listener on port ${port} (${pid}: ${comm})..."
    kill -TERM "$pid" 2>/dev/null || true
    sleep 1
  done
done

if [ "$PROD_MODE" -eq 1 ]; then
  docker compose --profile prod up -d --remove-orphans
else
  docker compose up -d --remove-orphans
fi

# ── Step 4: Poll Container Health (up to 45s) ──────────────────────────────────
echo "  Waiting for dukaan-stack healthcheck..."
HEALTH_STATUS="starting"
for _ in $(seq 1 22); do
  HEALTH_STATUS="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' dukaan-stack 2>/dev/null || echo "unknown")"
  if [ "$HEALTH_STATUS" = "healthy" ]; then
    break
  fi
  if [ "$HEALTH_STATUS" = "unhealthy" ]; then
    docker compose logs --tail=60 dukaan >&2 || true
    fail "Container dukaan-stack became unhealthy."
  fi
  sleep 2
done

if [ "$HEALTH_STATUS" != "healthy" ]; then
  docker compose logs --tail=60 dukaan >&2 || true
  fail "Timed out waiting for dukaan-stack healthcheck (status: $HEALTH_STATUS)."
fi
echo -e "  ${GREEN}✓ Container dukaan-stack is HEALTHY.${NC}"

# ── Step 5: Live Endpoint & Security Smoke Verification ────────────────────────
echo -e "\n${BOLD}[SMOKE] Running live security & health probes...${NC}"
assert_http() {
  local desc="$1"
  local expected="$2"
  shift 2
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$@")" || code="000"
  if [ "$code" != "$expected" ]; then
    fail "Smoke check failed for ${desc}: expected HTTP ${expected}, got HTTP ${code}"
  fi
  echo -e "  ${GREEN}✓${NC} ${desc} -> HTTP ${code}"
}

assert_http "WhatsApp Bot /api/status" "200" "http://127.0.0.1:5001/api/status"
assert_http "Admin /api/admin/ping" "200" "http://127.0.0.1:5055/api/admin/ping"
assert_http "Admin UI GET /" "200" "http://127.0.0.1:5055/"
assert_http "Admin spoofed Host guard" "403" -H "Host: attacker.com" "http://127.0.0.1:5055/api/admin/health"
assert_http "Admin Origin: null guard" "403" -H "Origin: null" "http://127.0.0.1:5055/api/admin/health"
assert_http "Admin unauthenticated API guard" "401" "http://127.0.0.1:5055/api/admin/health"

LAN_IP=""
if [ "$(uname -s)" = "Darwin" ]; then
  LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
fi

echo -e "\n${BOLD}${GREEN}═══════════════════════════════════════════════════════════════${NC}"
echo -e "${BOLD}${GREEN}  ✓ DUKAAN STACK IS LIVE & VERIFIED${NC}"
echo -e "${BOLD}${GREEN}═══════════════════════════════════════════════════════════════${NC}"
echo -e "  Bot / API (local):  ${CYAN}http://127.0.0.1:5001${NC}"
if [ -n "$LAN_IP" ]; then
  echo -e "  Bot / API (LAN):    ${CYAN}http://${LAN_IP}:5001${NC}"
fi
echo -e "  Boss Admin (local): ${CYAN}http://127.0.0.1:5055${NC}  (localhost-only + password auth)"
PASSCODE_LINE="$(docker compose logs --no-color dukaan 2>/dev/null | grep -E 'One-time startup passcode:|Password protected' | tail -n 1 || true)"
if [ -n "$PASSCODE_LINE" ]; then
  echo -e "  Boss Admin Auth:    ${YELLOW}${PASSCODE_LINE#*Auth:     }${NC}"
fi
echo -e "  Logs:               docker compose logs -f dukaan"
echo -e "  Stop stack:         npm run docker:stop"
echo ""

if [ "$(uname -s)" = "Darwin" ]; then
  if [ "$OPEN_ADMIN" = "1" ] || { [ "$OPEN_ADMIN" = "auto" ] && [ -t 0 ]; }; then
    open "http://127.0.0.1:5055" >/dev/null 2>&1 || true
  fi
fi
