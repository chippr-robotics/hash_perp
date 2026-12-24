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

## The index on the page

The contract's index is the mean of readings of difficulty. Blocks are grouped into buckets, the
first call to the contract in a bucket takes that bucket's reading, and the index is the mean over
the buckets of a window. The desk shows that index with the number of readings behind it, and
beside it the figure at the latest block's difficulty alone, which nothing is settled at. The chart
draws the one-block figure from headers and the contract's index over it.

With fewer readings in the window than the deployment requires there is no index. The contract then
refuses requests to open, removing margin and liquidation, and executes no request; the page shows a
notice, disables those actions with the reason, and offers **Take a reading**, which sends
`poke(0)`. Requests to close, adding margin, deposits and withdrawals stay available. Which buckets
have a reading is read from the contract's `DifficultyRead` events over the window; an endpoint that
will not serve those logs leaves the page without the per-bucket strip.

A bucket nobody called in cannot be read later, and it counts against the window until it leaves it.
The page works out what that means from the per-bucket readings (`windowOutlook` in
`src/lib/perp.ts`):

- Beside the strip it says how many readings the window can lose before the index stops.
- In the bucket that decides it, it shows a warning: if this bucket goes unread there is no index for
  a stated number of buckets, whatever is done afterwards. The warning carries **Take a reading**. It
  is shown only where leaving the bucket unread really loses the index, which is not every bucket
  with no reading to spare: where the bucket about to leave the window is itself unread, nothing is
  lost yet.
- While there is no index, the notice says when there can be one again at the earliest, with a call
  in every bucket from now.

Readings are paid for from a pot, and the first call in a bucket is credited one reading bounty
from it. A request costs its margin plus the price of a request: the execution bounty, and what the
pot is short of full. A full pot holds one reading bounty for each bucket of the notice and of one
window more, so the most a request can cost is fixed at deployment (`REQUEST_PRICE`), and with the
pot full a request costs the execution bounty alone. The page works the price out for the block a
transaction sent now would be mined in (`requestPriceAt` in `src/lib/perp.ts`, the same sum as
`getMarket().requestPrice`): the pot as it is, less the reading the request's own call would be
credited. The ticket shows that price, both parts and the most it can be, and a request to close
shows the same. The price can change before the transaction is mined, because a reading paid in
between raises it by one bounty and another request lowers it. So the page funds a request for the
most it can cost, and what is not used stays in the margin balance.

Beside the strip the page shows what the pot holds, how many readings that pays for and what a full
pot is; **Take a reading** says what it pays when it pays ("Take a reading · pays 0.000020"), and a
cell of the strip says who took its reading and what they were paid. With the pot empty the page
says that readings are unpaid until the next request or until somebody funds it. **Fund the
readings pot** opens a small form that sends `fundReadings` with an amount from the wallet. It is
for whoever wants the index kept up when no request is paying for it, and it is the only way to pay
for the readings that bring a lapsed index back, because nothing can be requested without an index.
What is added is not returned. The form is open from the start in the no-index notice, and under
the positions table when the pot cannot pay for a reading.

Without the logs the page falls back to the contract's count. It then treats the current bucket as
unread, warns whenever no reading is to spare, and gives both lengths as "up to" one bucket fewer
than the minimum number of readings.

Every transaction is sent with its own gas limit: the node's estimate plus a fifth, plus room for
the accrual, the reading and the queued requests that a later block can add (`src/lib/gas.ts`).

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
`src/contracts/deployments.local.json` (not committed). It uses Mordor's parameters with a notice of
8 blocks in place of 300 and a window of 4 buckets of 2 blocks, 2 of which must have a reading, in
place of 15 buckets of 10 blocks: the contract requires the window to fit inside the notice. With
Mordor's execution bounty of 0.001 and reading bounty of 0.00002, a request there costs 0.00116 at most: the
execution bounty and a full pot of 8 readings, 4 for the notice and 4 for the window. The readings pot starts
empty, so the first request pays all of that and fills it; later ones pay what has been paid out since. It then
sets the difficulty and calls the contract in every block until each bucket of the window has a
reading at it, so the index is 2 coins per kH/s per day when the script ends. A Hardhat chain has no
proof-of-work difficulty in its headers, so in local mode the chart takes difficulty from the
harness.

A Hardhat node makes a block only when it is sent a transaction, so a notice does not run out by
waiting, and neither does a bucket. Send eight transactions, or make the blocks directly:

```bash
curl -s -X POST -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"hardhat_mine","params":["0x8"]}' http://127.0.0.1:8545
```

Blocks made that way carry no call to the contract, and eight of them are a whole window: every
reading is then out of date and the page reports that there is no index. Press **Take a reading**
in two different buckets to bring it back. While the button says the bucket has its reading, make
one more block (`"params":["0x1"]`). Transactions sent from the page take readings as they go, so
a notice waited out by sending eight transactions leaves the index in place.

The harness's `setDifficulty` changes what later readings read. The index moves as those readings
replace the earlier ones, and reaches the new level when the whole window was read after the
change: eight blocks with a call in each.

Import one of the Hardhat node's printed private keys into a browser wallet to trade by hand.

## End-to-end smoke test

With the local stack above running:

```bash
node e2e/smoke.mjs
```

The script drives Chromium through Playwright (`npx playwright install chromium` once, to fetch the
browser). `bash scripts/ci/e2e.sh` from the repository root starts the whole stack, runs the test
against a production build and stops everything again; CI runs exactly that. The test injects a stand-in wallet that forwards requests to the Hardhat node, then: connects,
checks the index is shown as the mean of the window's readings, deposits, requests a long and checks
it waits on no side, mines the notice and executes the request with Poke, has a second account
request a short over JSON-RPC, moves the index and checks profit, adds and removes margin, lets the
window go out of date and checks the page says there is no index, disables what needs one and gives
the reason, checks the ticket states the price of a request, its two parts and the most it can be, checks the
price shown is what a request debits on-chain and that a second request with the pot full pays the execution
bounty alone, funds the pot from the page and checks it rises by the amount, checks a reading taken
from the page with the pot funded raises the margin balance by the reading bounty, checks the notice says how long until there can be an index, takes readings from the
page until the index is back, lets buckets go unread until the next one decides whether the index
stops, checks the warning at 1280 and 375 px and takes the reading from it, moves the index until the short is
below maintenance, gives notice for it and checks the penalty and that it stays open and closing,
moves the index again until it is below close-out, removes it and checks the penalty, requests a
close, checks a 375 px viewport for overflow, mines the notice and executes the close, withdraws,
checks the gas limit of every transaction the page sent, and checks the not-deployed state. A third
account plays the keeper: it calls `poke(0)` in every block the test makes, so the window keeps its
readings except where the test lets it go out of date. It snapshots the chain
first and reverts at the end, so it can be run repeatedly.
