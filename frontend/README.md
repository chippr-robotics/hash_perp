# Hash Perp frontend

A static single-page app for the HashPerp contract: Vite, React, TypeScript, wagmi and viem. It has
no server, no accounts and no analytics. Wallets connect through the browser's injected provider
only (EIP-6963 discovery, `window.ethereum` as the fallback).

The page talks to one chain per build: Mordor (chain id 63) by default.

## Commands

```bash
npm ci
npm run dev        # http://localhost:5173
npm run lint
npm run typecheck
npm test           # unit tests for the arithmetic in src/lib
npm run build      # type-checks, then writes dist/
```

`dist/` uses relative asset paths, so the same build works at a domain root and under a
sub-path such as GitHub Pages' `/hash_perp/`.

## Which contract the page uses

In order:

1. `?address=0x…` in the page URL.
2. `VITE_HASHPERP_ADDRESS` at build time.
3. `src/contracts/deployments.json`, the entry for the chain.

`src/contracts/hashPerpAbi.ts` and `src/contracts/deployments.json` are generated from the Hardhat
build and `deployments/*.json` by `npm run sync:frontend` in the repository root. Do not edit them
by hand.

If there is no address, or no code at it, the page says so and still shows the network figures and
the hashprice chart, which are computed from block headers alone.

## Configuration

All optional; see `.env.example`.

| Variable | Effect |
|---|---|
| `VITE_CHAIN=local` | Target a Hardhat node at `http://127.0.0.1:8545` (chain 31337) instead of Mordor |
| `VITE_RPC_URL` | Override the chain's JSON-RPC endpoint |
| `VITE_HASHPERP_ADDRESS` | Override the address from `deployments.json` |

## Running against a local chain

From the repository root:

```bash
npx hardhat node                                                   # terminal 1
npx hardhat run scripts/dev/deploy-local.js --network localhost    # terminal 2
cd frontend && VITE_CHAIN=local npm run dev
```

`deploy-local.js` deploys `HashPerpHarness`, the test double whose difficulty is set by a
transaction instead of read from the block, and writes its address to
`src/contracts/deployments.local.json` (not committed). A Hardhat chain has no proof-of-work
difficulty in its headers, so in local mode the chart takes difficulty from the harness.

Import one of the Hardhat node's printed private keys into a browser wallet to trade by hand.

## End-to-end smoke test

With the local stack above running:

```bash
node e2e/smoke.mjs
```

The script drives Chromium through Playwright (`npx playwright install chromium` once, to fetch the
browser). `bash scripts/ci/e2e.sh` from the repository root starts the whole stack, runs the test
against a production build and stops everything again; CI runs exactly that. The test injects a stand-in wallet that forwards requests to the Hardhat node, then: connects, deposits,
opens a long, has a second account open a short over JSON-RPC, moves the index and checks profit,
adds and removes margin, liquidates the short and checks the bounty, checks a 375 px viewport for
overflow, closes, withdraws, and checks the not-deployed state. It snapshots the chain first and
reverts at the end, so it can be run repeatedly.

| Variable | Default |
|---|---|
| `APP_URL` | `http://127.0.0.1:5173/` |
| `RPC_URL` | `http://127.0.0.1:8545` |
| `SHOTS_DIR` | unset; set it to save full-page screenshots |

## Layout

| Path | What |
|---|---|
| `src/config/` | Chain definitions, wagmi config, contract address resolution |
| `src/contracts/` | Generated ABI and deployments |
| `src/lib/` | Pure bigint helpers mirroring the contract (reward schedule, hashprice, funding, scaling, liquidation estimate), formatting, error decoding; unit-tested |
| `src/hooks/` | Contract reads, block-header sampling, transaction lifecycle |
| `src/components/` | Desk (stats, chart, order ticket, positions, keeper table) and How it works |
| `e2e/` | The smoke test |

Money is `bigint` end to end. Floats appear only where a number is drawn on the chart.
