#!/usr/bin/env bash
# End-to-end smoke test: a local Hardhat chain, the test harness, a production build of the dapp
# in local mode, and Playwright driving it with a stand-in injected wallet. Run from the repo root.
set -euo pipefail

# Hardhat's built-in `localhost` network.
RPC_PORT=8545
APP_PORT="${APP_PORT:-4173}"
LOG_DIR="$(mktemp -d)"
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT

wait_for() {
  local url="$1" name="$2"
  for _ in $(seq 1 60); do
    if curl -s -o /dev/null --max-time 2 -X POST -H 'content-type: application/json' \
      --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$url"; then
      return 0
    fi
    sleep 1
  done
  echo "$name did not start; logs in $LOG_DIR" >&2
  return 1
}

npx hardhat compile
npx hardhat node --port "$RPC_PORT" >"$LOG_DIR/node.log" 2>&1 &
pids+=($!)
wait_for "http://127.0.0.1:$RPC_PORT" "Hardhat node"

npx hardhat run --no-compile scripts/dev/deploy-local.js --network localhost

(
  cd frontend
  VITE_CHAIN=local VITE_RPC_URL="http://127.0.0.1:$RPC_PORT" npm run build
  npx vite preview --host 127.0.0.1 --port "$APP_PORT" --strictPort >"$LOG_DIR/preview.log" 2>&1 &
  echo $! >"$LOG_DIR/preview.pid"
)
pids+=("$(cat "$LOG_DIR/preview.pid")")
wait_for "http://127.0.0.1:$APP_PORT/" "Preview server"

(
  cd frontend
  APP_URL="http://127.0.0.1:$APP_PORT/" RPC_URL="http://127.0.0.1:$RPC_PORT" node e2e/smoke.mjs
)
