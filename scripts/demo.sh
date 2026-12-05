#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22.13 or newer is required." >&2
  exit 1
fi

IFS=. read -r NODE_MAJOR NODE_MINOR _ <<<"$(node -p 'process.versions.node')"
if (( NODE_MAJOR < 22 || (NODE_MAJOR == 22 && NODE_MINOR < 13) )); then
  NODE_VERSION="$(node -p 'process.versions.node')"
  echo "Node.js 22.13 or newer is required (found $NODE_VERSION)." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "npm is required to install and run the project." >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required to check the local Hardhat RPC." >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 is required to expose temporary demo wallet data." >&2
  exit 1
fi

if [[ ! -x node_modules/.bin/hardhat || ! -x node_modules/.bin/ts-node || ! -x node_modules/.bin/next ]]; then
  npm ci
fi

export IDENTITY_ISSUER_KEY="${IDENTITY_ISSUER_KEY:-$(node -e 'process.stdout.write(require("ethers").Wallet.createRandom().privateKey)')}"
export IDENTITY_ISSUER_ADDRESS="$(node -e 'const { Wallet } = require("ethers"); process.stdout.write(new Wallet(process.env.IDENTITY_ISSUER_KEY).address)')"
export IDENTITY_REVIEWER_PASSWORD="${IDENTITY_REVIEWER_PASSWORD:-$(node -e 'process.stdout.write(require("node:crypto").randomBytes(18).toString("base64url"))')}"
export IDENTITY_REVIEWER_USERNAME="${IDENTITY_REVIEWER_USERNAME:-reviewer}"
export IDENTITY_PORT="${IDENTITY_PORT:-3000}"
FRONTEND_PORT="${FRONTEND_PORT:-4173}"
export IDENTITY_PROVIDER_ORIGIN="${IDENTITY_PROVIDER_ORIGIN:-http://127.0.0.1:$IDENTITY_PORT}"
export IDENTITY_FRONTEND_ORIGIN="${IDENTITY_FRONTEND_ORIGIN:-http://127.0.0.1:$FRONTEND_PORT}"
export NEXT_PUBLIC_IDENTITY_PROVIDER_URL="${NEXT_PUBLIC_IDENTITY_PROVIDER_URL:-$IDENTITY_PROVIDER_ORIGIN}"
IPFS_DEFAULT_API_URL="http://127.0.0.1:5001/api/v0"
export NEXT_PUBLIC_IPFS_API_URL="${NEXT_PUBLIC_IPFS_API_URL:-$IPFS_DEFAULT_API_URL}"
export NEXT_PUBLIC_IPFS_GATEWAY_URL="${NEXT_PUBLIC_IPFS_GATEWAY_URL:-http://127.0.0.1:8080/ipfs/}"
export IDENTITY_RPC_URL="http://127.0.0.1:8545"
export IDENTITY_DEPLOYMENT=".identity-data/deployment.json"
export IDENTITY_DATABASE=".identity-data/demo-reviews.sqlite"
export DEMO_WALLETS_FILE=".identity-data/demo-wallets.json"
DEMO_EXPORT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/student-club-demo.XXXXXX")"
export DEMO_ACCOUNTS_FILE="$DEMO_EXPORT_DIR/demo-accounts.json"
DEMO_DATA_PORT="${DEMO_DATA_PORT:-4174}"

IPFS_API_BASE="${NEXT_PUBLIC_IPFS_API_URL%/}"
IPFS_API_ENDPOINT="$IPFS_API_BASE/id"
IPFS_LOCAL_API=0
case "$IPFS_API_BASE" in
  "$IPFS_DEFAULT_API_URL"|"http://localhost:5001/api/v0") IPFS_LOCAL_API=1 ;;
esac
ipfs_api_ready() {
  curl --silent --fail --max-time 1 --request POST "$IPFS_API_ENDPOINT" >/dev/null 2>&1
}

ipfs_cors_ready() {
  local headers
  headers="$(curl --silent --fail --max-time 2 --request POST \
    --header "Origin: $IDENTITY_FRONTEND_ORIGIN" \
    --dump-header - --output /dev/null "$IPFS_API_ENDPOINT" 2>/dev/null)" || return 1
  printf '%s\n' "$headers" | tr -d '\r' | grep -Fqi "Access-Control-Allow-Origin: $IDENTITY_FRONTEND_ORIGIN"
}

RPC_URL="$IDENTITY_RPC_URL"
EXISTING_CHAIN_RESPONSE="$(curl --silent --fail --max-time 1 \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
  "$RPC_URL" 2>/dev/null || true)"
if [[ -n "$EXISTING_CHAIN_RESPONSE" ]] &&
  [[ "$EXISTING_CHAIN_RESPONSE" != *'"result":"0x7a69"'* ]]; then
  echo "The service at $RPC_URL is not on the expected local chain (31337)." >&2
  exit 1
fi

CHAIN_PID=""
FRONTEND_PID=""
DEMO_DATA_PID=""
IPFS_STARTED=0

cleanup() {
  local exit_code=$?
  trap - EXIT INT TERM
  if [[ -n "$FRONTEND_PID" ]] && kill -0 "$FRONTEND_PID" 2>/dev/null; then
    kill "$FRONTEND_PID" 2>/dev/null || true
    wait "$FRONTEND_PID" 2>/dev/null || true
  fi
  if [[ -n "$DEMO_DATA_PID" ]] && kill -0 "$DEMO_DATA_PID" 2>/dev/null; then
    kill "$DEMO_DATA_PID" 2>/dev/null || true
    wait "$DEMO_DATA_PID" 2>/dev/null || true
  fi
  if [[ -n "$CHAIN_PID" ]] && kill -0 "$CHAIN_PID" 2>/dev/null; then
    kill "$CHAIN_PID" 2>/dev/null || true
    wait "$CHAIN_PID" 2>/dev/null || true
  fi
  if [[ "$IPFS_STARTED" -eq 1 ]]; then
    docker compose stop ipfs >/dev/null || true
  fi
  rm -rf "$DEMO_EXPORT_DIR"
  exit "$exit_code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ! ipfs_api_ready; then
  if [[ "$IPFS_LOCAL_API" -ne 1 ]]; then
    echo "The configured IPFS API is unavailable at $IPFS_API_ENDPOINT." >&2
    exit 1
  fi
  if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
    echo "Docker Compose is required to start the local IPFS service." >&2
    exit 1
  fi
  if docker compose ps --status running --services ipfs | grep -Fxq ipfs; then
    echo "The IPFS container is running, but its API is unavailable at $IPFS_API_ENDPOINT." >&2
    exit 1
  fi

  echo "Starting local IPFS with Docker Compose..."
  docker compose up -d ipfs
  IPFS_STARTED=1
  IPFS_READY=0
  for ((attempt = 0; attempt < 60; attempt++)); do
    if ipfs_api_ready; then
      IPFS_READY=1
      break
    fi
    if ! docker compose ps --status running --services ipfs | grep -Fxq ipfs; then
      docker compose logs --tail=80 ipfs >&2
      echo "The local IPFS container stopped before its API became ready." >&2
      exit 1
    fi
    sleep 1
  done
  if [[ "$IPFS_READY" -ne 1 ]]; then
    echo "The local IPFS API did not become ready at $IPFS_API_ENDPOINT." >&2
    exit 1
  fi

  CORS_ORIGIN_JSON="$(node -e 'process.stdout.write(JSON.stringify([process.argv[1]]))' "$IDENTITY_FRONTEND_ORIGIN")"
  docker compose exec -T ipfs ipfs config --json API.HTTPHeaders.Access-Control-Allow-Origin "$CORS_ORIGIN_JSON"
  docker compose exec -T ipfs ipfs config --json API.HTTPHeaders.Access-Control-Allow-Methods '["GET","POST","PUT","OPTIONS"]'
  docker compose exec -T ipfs ipfs config --json API.HTTPHeaders.Access-Control-Allow-Headers '["Content-Type"]'
  docker compose restart ipfs

  IPFS_READY=0
  for ((attempt = 0; attempt < 30; attempt++)); do
    if ipfs_api_ready; then
      IPFS_READY=1
      break
    fi
    sleep 1
  done
  if [[ "$IPFS_READY" -ne 1 ]]; then
    echo "The local IPFS API did not return after applying browser CORS settings." >&2
    exit 1
  fi
fi

if ! ipfs_cors_ready; then
  echo "The IPFS API at $IPFS_API_ENDPOINT does not allow browser requests from $IDENTITY_FRONTEND_ORIGIN." >&2
  echo "Configure its Access-Control-Allow-Origin header for that exact origin and restart IPFS." >&2
  exit 1
fi

if [[ -z "$EXISTING_CHAIN_RESPONSE" ]]; then
  ./node_modules/.bin/hardhat node &
  CHAIN_PID=$!
else
  echo "Reusing the local chain already running at $RPC_URL."
fi

CHAIN_READY=0
for ((attempt = 0; attempt < 30; attempt++)); do
  CHAIN_RESPONSE="$(curl --silent --fail --max-time 1 \
    -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
    "$RPC_URL" 2>/dev/null || true)"
  if [[ "$CHAIN_RESPONSE" == *'"result":"0x7a69"'* ]]; then
    CHAIN_READY=1
    break
  fi
  if [[ -n "$CHAIN_PID" ]] && ! kill -0 "$CHAIN_PID" 2>/dev/null; then
    echo "The local Hardhat chain stopped before it became ready." >&2
    exit 1
  fi
  sleep 1
done

if [[ "$CHAIN_READY" -ne 1 ]]; then
  echo "The local Hardhat chain did not become ready at $RPC_URL." >&2
  exit 1
fi

RESET_RESPONSE="$(curl --silent --fail --max-time 5 \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","method":"hardhat_reset","params":[],"id":1}' \
  "$RPC_URL" 2>/dev/null || true)"
if [[ -z "$RESET_RESPONSE" || "$RESET_RESPONSE" == *'"error"'* ]]; then
  RESET_RESPONSE="$(curl --silent --fail --max-time 5 \
    -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","method":"anvil_reset","params":[],"id":1}' \
    "$RPC_URL" 2>/dev/null || true)"
fi
if [[ -z "$RESET_RESPONSE" || "$RESET_RESPONSE" == *'"error"'* ]]; then
  echo "Could not reset the local chain at $RPC_URL. Use a Hardhat or Anvil 31337 node." >&2
  exit 1
fi
echo "Reset the local chain to a clean state."

mkdir -p "$(dirname "$IDENTITY_DATABASE")"
rm -f "$IDENTITY_DATABASE" "$IDENTITY_DATABASE-wal" "$IDENTITY_DATABASE-shm"

npm run deploy:local

python3 -m http.server "$DEMO_DATA_PORT" --bind 0.0.0.0 --directory "$DEMO_EXPORT_DIR" >/dev/null 2>&1 &
DEMO_DATA_PID=$!
DEMO_DATA_READY=0
for ((attempt = 0; attempt < 20; attempt++)); do
  if curl --silent --fail --max-time 1 "http://127.0.0.1:$DEMO_DATA_PORT/demo-accounts.json" >/dev/null; then
    DEMO_DATA_READY=1
    break
  fi
  if ! kill -0 "$DEMO_DATA_PID" 2>/dev/null; then
    echo "The temporary demo data server stopped before it became ready." >&2
    exit 1
  fi
  sleep 1
done
if [[ "$DEMO_DATA_READY" -ne 1 ]]; then
  echo "The temporary demo data server did not become ready on port $DEMO_DATA_PORT." >&2
  exit 1
fi

(cd frontend && exec ../node_modules/.bin/next dev --hostname 127.0.0.1 --port "$FRONTEND_PORT") &
FRONTEND_PID=$!
FRONTEND_READY=0
for ((attempt = 0; attempt < 30; attempt++)); do
  if curl --silent --fail --max-time 1 "$IDENTITY_FRONTEND_ORIGIN/" >/dev/null; then
    FRONTEND_READY=1
    break
  fi
  if ! kill -0 "$FRONTEND_PID" 2>/dev/null; then
    echo "The frontend stopped before it became ready." >&2
    exit 1
  fi
  sleep 1
done
if [[ "$FRONTEND_READY" -ne 1 ]]; then
  echo "The frontend did not become ready at $IDENTITY_FRONTEND_ORIGIN." >&2
  exit 1
fi

cat <<EOF

Demo is ready:
  Student portal: $IDENTITY_FRONTEND_ORIGIN/
  Reviewer page:  http://127.0.0.1:$IDENTITY_PORT/reviewer
  Reviewer user:  $IDENTITY_REVIEWER_USERNAME
  Reviewer pass:  $IDENTITY_REVIEWER_PASSWORD
  Local RPC:      $RPC_URL (chain ID 31337)
  IPFS API:       $NEXT_PUBLIC_IPFS_API_URL
  IPFS gateway:   $NEXT_PUBLIC_IPFS_GATEWAY_URL
  Demo accounts:  http://127.0.0.1:$DEMO_DATA_PORT/demo-accounts.json
  macOS setup:    bash scripts/demo-macos.sh

Alice and Bob are joined demo members; Guest is a funded non-member wallet.
Run scripts/demo-macos.sh on macOS while this process is running. It will install Chromium and jq with Homebrew, fetch the temporary account data, and open three isolated browser profiles.
These are disposable local-chain keys. The HTTP endpoint exposes their private keys and is removed when this launcher stops.
Press Ctrl+C to stop the provider and any chain/IPFS service started by this launcher.
EOF

npm run identity:start
