# Hash Perp

A cash-settled, non-expiring swap on the Ethereum Classic **hashprice**: what one unit of hashrate
earns per day, in ETC. Miners short it to lock in revenue; anyone else can take the other side.
Collateral and settlement are the chain's native coin.

One immutable contract. No owner, no upgrade path, no oracle, no pool, no token. The index is
computed from two things the EVM already knows: the block height and the block difficulty.

> **Status: testnet research code, unaudited. v0.3.0 is in progress.** The code here is v0.3.0. It
> has not yet had an adversarial review and is not deployed. Do not use it with funds that matter.
> v0.3.0 changes the mechanism: the index reads the current block's difficulty with no averaging,
> every open and close is requested and executed after a notice, and there are no fees between
> positions. The reviews of v0.1.0 and v0.2.0 that led to it are in
> [docs/security.md](docs/security.md).

- Dapp: <https://chippr-robotics.github.io/hash_perp/>
- Mordor deployment: none of v0.3.0 yet; the dapp shows that state until there is one. v0.2.0 was
  not deployed. v0.1.0 is at
  [`0x57dcA20C28c07184184904E8F94241d285ada396`](https://etc-mordor.blockscout.com/address/0x57dcA20C28c07184184904E8F94241d285ada396#code)
  ([record](deployments/archive/mordor-v0.1.0.json)) and is superseded: its rules and its interface
  are not the ones described here.
- Mechanism: [docs/mechanism.md](docs/mechanism.md)
- Deployment: [docs/deployment.md](docs/deployment.md)
- Audit pipeline and invariants: [docs/security.md](docs/security.md)

## How it works

```
index   = 86400 × unitHashrate × blockReward(height) / difficulty        coin per unit per day
matched = min(longOI, shortOI)            only matched size carries exposure; the heavier side is scaled
skew    = (L − S) / (L + S)               mark = index × (1 + premiumScale × skew)
rate    = clamp(K × premium, ±cap)        heavier side pays rate × exposed size × index per interval
notice  = noticeBlocks                    a position is requested, and opens a notice later at the
                                          index of that time; a close is requested the same way
equity  = margin + exposed size × Δindex ± funding
                                          below 85% of notional at the current index anyone can
                                          give notice for a position; below 25% it is removed
```

`difficulty` is the difficulty of the block that reads it. Under ETC's rule the producer of a
block can move it by 0.098% at most, so it is used as it is, with no average. `Δindex` is measured
at a constant block reward, so the 20% step at an era boundary moves nothing between the sides.

Difficulty follows hashrate over hours, so after hashrate changes the direction of the index is
public long before the index has finished moving. That is why nothing opens or closes at the index
of the block that asks. Requests are binding, wait in one first-in-first-out queue, and are
executed by whoever next calls the contract once they are due, for a bounty the requester paid.
The notice is 6,600 blocks, about a day, in the ETC draft and 300 blocks on Mordor, which is a
test setting.

Longs and shorts face each other through two side pots. Every index move and every funding payment
is a transfer from one pot to the other, capped at what the paying pot holds, so the contract can
never owe more than it holds. The price of that guarantee is that a position has exposure only to
the extent someone has taken the other side.

The contract keeps nothing and there are no fees between positions. What moves between accounts is
profit and loss, funding, a bounty to whoever liquidates a position and a bounty to whoever
executes a request.

## Contract surface

| Call                                                        | Effect                                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `deposit()` payable, or a plain transfer                    | Credits the sender's margin balance                                                              |
| `withdraw(amount)`                                          | Pays out free margin balance                                                                     |
| `requestOpen(isLong, size, margin)` payable                 | Takes the margin and one execution bounty; the position becomes active `noticeBlocks` later      |
| `requestClose(id)` payable                                  | Takes one execution bounty; the position is closed `noticeBlocks` later and keeps exposure until |
| `addMargin(id, amount)` payable, `removeMargin(id, amount)` | Moves margin; removal needs an active position and must leave the initial margin                 |
| `liquidate(id)`                                             | Anyone; below maintenance gives notice for a position, below close-out removes it; pays a bounty |
| `poke(maxRequests)`                                         | Anyone; accrues, executes up to `maxRequests` due requests and pays the caller their bounties    |

Any `msg.value` sent with a payable call is credited to the sender's margin balance first, and the
call then draws on that balance. `requestOpen`, `requestClose`, `addMargin`, `removeMargin` and
`liquidate` also execute up to two due requests before their own work, and the sender is credited
those bounties.

Views: `getIndex`, `getMark`, `getFundingRate`, `getMarginBalance`, `getPosition`, `previewEquity`,
`previewPosition`, `positionCount`, `getPositions`, `queuedRequests`, `dueRequests`, `getRequests`,
`getMarket`, `getParams`.

Events: `PositionRequested`, `PositionOpened`, `CloseRequested`, `PositionClosed`,
`PositionLiquidated`, `RequestExecuted`, `Accrued`, `Mutualised`, `MarginAdded`, `MarginRemoved`,
`Credited`, `Withdrawn`.

## Integrating

- **Opening is two steps, and the second is not yours.** Call `requestOpen` with the margin and
  `executionBounty` (read it from `getParams`) as value or from the margin balance. The margin must
  be at least `initialMarginRatio × size × index` at the index of the block that mines the call;
  lock a little more, because the index can rise between your quote and that block.
  `PositionRequested` gives the position id and `activeFromBlock`. From that block on, any call to
  the market can execute the request, oldest requests first, and `PositionOpened` reports the index
  the position opened at. Until then the position is on no side and has no exposure.
- **Closing is the same.** `requestClose(id)` costs one more bounty and gives `closeFromBlock` in
  `CloseRequested`. The position keeps its exposure until the close is executed, and is removed
  before that only if it falls below its close-out margin. `PositionClosed` reports what was paid to the margin balance; `withdraw` takes it out.
- **Requests are binding.** There is no cancel, no index limit and no minimum payout. Margin is not
  checked again when the position becomes active, so a position the index outran during the notice
  starts below its initial margin and, after a rise of about 76%, below maintenance. Add margin
  while it waits if the index is rising.
- **Execute what is due.** `dueRequests()` says how many requests can be executed in the current
  block, and `poke(n)` executes up to `n` of them, oldest first, and returns how many it executed.
  A request is executed at the index of the executing block, so a request left waiting is executed
  wherever its executor chooses. If you do not want that choice left to others, execute your own
  request in the block it falls due; requests older than yours are executed first and pay you
  their bounties.
- **Set your own gas limit.** A node estimates gas against the latest block, and the transaction
  is mined in a later one, where it can have more to do. Two things are missed. Accrual: every
  state-changing call first brings the market forward to the current block, once per block, so an
  estimate made in a block someone else already used the contract in leaves it out. It costs about
  45,000 gas in a running market and up to about 130,000 when it initialises storage. Requests: a
  request can fall due between the estimate and the block, and each call executes up to two. One
  costs about 50,000 gas after refunds and 58,000 to 69,000 before them; the first position ever
  made active in a market cost 119,000 before refunds. Add room for one accrual and two requests to
  every estimate. The dapp sends `estimate × 1.2 + 150,000 + 110,000 × requests`, with `requests`
  2 for ordinary calls, `n` for `poke(n)` and 0 for `deposit` and `withdraw`
  (`frontend/src/lib/gas.ts`).
- **Margin follows the index.** Maintenance is 85% of `size × index` now, not at entry. A position
  that is not fully matched can fall below it as the index rises; watch `previewPosition`.
- **Liquidation gives notice.** `liquidate` on a position below maintenance (85%) credits the
  caller up to 5% of its notional out of the position and queues its close; the position stays
  exposed until then. `LiquidationNotice` and `CloseRequested` report it. Only below the close-out margin
  (25%) is the position removed in the same block (`PositionLiquidated`). `previewPosition` gives
  `liquidatable` (the call would succeed) and `closeout` (it would remove). A position that is
  already closing cannot be given notice again: the call reverts with `CloseAlreadyRequested`.
- **Liquidating behind a close.** `liquidate` reverts with `UnknownPosition` when the target's own
  close is one of the two due requests the call executes first. Send `poke` instead.
- **Views describe the latest block, before any request is executed.** A transaction mined later
  accrues at least one more block and may find more requests due. While `dueRequests()` is not
  zero, the open interest, skew, funding rate and each position's exposed size are those of the
  market before those requests are executed; the first call that touches it changes them.

## Repository

| Path                                                          | Contents                                                                                                                                                        |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts/HashPerp.sol`, `contracts/libraries/Hashprice.sol` | The contract and the index arithmetic                                                                                                                           |
| `contracts/test/`, `contracts/fuzz/`                          | Test doubles and the Medusa harness (never deployed)                                                                                                            |
| `test/`                                                       | Hardhat tests: unit, boundary, gas, real-opcode, deployment, replays of review findings, randomised invariants, and a differential test against `test/model.js` |
| `scripts/deploy/`                                             | CREATE2 deployment and its parameters per network                                                                                                               |
| `scripts/research/`                                           | A model of ETC's difficulty rule, which the notice is sized from                                                                                                |
| `scripts/audit/`                                              | Mutation testing                                                                                                                                                |
| `deployments/`                                                | Recorded deployments                                                                                                                                            |
| `frontend/`                                                   | The dapp (React, Vite, wagmi, injected wallets only)                                                                                                            |
| `.github/workflows/`                                          | CI, CodeQL, nightly torture test, Pages deployment                                                                                                              |

## Develop

Node 22 or later.

```bash
npm ci
npm test                  # unit, deployment and randomised invariant tests
npm run coverage          # fails below 100% lines / 98% branches
npm run lint              # solhint + eslint
npm run slither           # needs slither-analyzer 0.11.6
npm run medusa            # needs medusa 1.5.1 and slither-analyzer (crytic-compile)
node scripts/research/assumptions.js   # the model behind the figures in docs/mechanism.md
```

Run the dapp against a local chain:

```bash
npx hardhat node
npx hardhat run scripts/dev/deploy-local.js --network localhost
cd frontend && npm ci && VITE_CHAIN=local npm run dev
```

The local deployment uses a notice of 5 blocks, and a Hardhat node makes a block only when it is
sent a transaction; [frontend/README.md](frontend/README.md) shows how to mine the notice.
`bash scripts/ci/e2e.sh` does all of that and drives the page end to end in Chromium.

## Deploy

Deployment is manual and deterministic (CREATE2). Print the plan, which sends nothing:

```bash
npx hardhat run scripts/deploy/create2-deploy.js
```

Then follow [docs/deployment.md](docs/deployment.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
