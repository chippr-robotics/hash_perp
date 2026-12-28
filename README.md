# Hash Perp

A cash-settled, non-expiring swap on the Ethereum Classic **hashprice**: what one unit of hashrate
earns per day, in ETC. Miners short it to lock in revenue; anyone else can take the other side.
Collateral and settlement are the chain's native coin.

One immutable contract. No owner, no upgrade path, no oracle, no pool, no token. The index is
computed from two things the EVM already knows: the block height and the block difficulty.

> **Status: testnet research code, unaudited.** The code here is v0.4.0, deployed on the Mordor testnet. Do not
> use it with funds that matter. Every open and close is requested and executed after a notice,
> and there are no fees between positions. v0.4.0 changes the index: it is the mean of a day of
> difficulty readings, where v0.3.0 used one block's, because a month of ETC headers showed that
> difficulty follows the hour of the day and that a position timed to the hour was paid for it.
> Readings are paid for out of what requests pay, so that the index does not depend on any one
> account. Two findings about the mechanism are open. A position timed to the day of the week is
> paid 2% to 3% of its notional a week by the side that holds through it, measured on four years of
> ETC blocks. And a block producer can move ETC's difficulty with its timestamps at no cost, and a
> position timed to that is paid for it here. The reviews of every version and the chain data are in
> [docs/security.md](docs/security.md).

- Dapp: <https://chippr-robotics.github.io/hash_perp/>
- Mordor deployment: v0.4.0 is at
  [`0x78F8f9de398516f1381DDefBFC367297Cc6FC737`](https://etc-mordor.blockscout.com/address/0x78F8f9de398516f1381DDefBFC367297Cc6FC737#code)
  ([record](deployments/mordor.json)), deployed at block 17,654,482. v0.2.0 and
  v0.3.0 were not deployed. v0.1.0 is at
  [`0x57dcA20C28c07184184904E8F94241d285ada396`](https://etc-mordor.blockscout.com/address/0x57dcA20C28c07184184904E8F94241d285ada396#code)
  ([record](deployments/archive/mordor-v0.1.0.json)) and is superseded: its rules and its interface
  are not the ones described here.
- Mechanism: [docs/mechanism.md](docs/mechanism.md)
- Who takes each side, and a proposed vault for the long side: [docs/long-vault.md](docs/long-vault.md)
- A proposed hashprice floor for one month: [docs/dated-pairs.md](docs/dated-pairs.md)
- Deployment: [docs/deployment.md](docs/deployment.md)
- Audit pipeline and invariants: [docs/security.md](docs/security.md)

## How it works

```
index   = 86400 × unitHashrate × blockReward(height) × mean(1 / difficulty)
                                          coin per unit per day; the mean is over a day of readings
matched = min(longOI, shortOI)            only matched size carries exposure; the heavier side is scaled
skew    = (L − S) / (L + S)               mark = index × (1 + premiumScale × skew)
rate    = clamp(K × premium, ±cap)        heavier side pays rate × exposed size × index per interval
notice  = noticeBlocks                    a position is requested, and opens a notice later at the
                                          index of that time; a close is requested the same way
equity  = margin + exposed size × Δindex ± funding
                                          below 85% of notional at the current index anyone can
                                          give notice for a position; below 25% it is removed
```

The first call in each bucket of 200 blocks reads that block's difficulty, and the index is the
mean over the last 32 buckets, about a day. One block's difficulty would do if only its producer
could move it; but hashrate on ETC follows the hour of the day, and a day's mean is the shortest
that does not. With fewer than 24 readings in the window there is no index, and nothing is opened,
executed or liquidated until calls have been made in enough buckets; anyone can make them.
`Δindex` is measured at a constant block reward, so the 20% step at an era boundary moves nothing
between the sides.

Difficulty follows hashrate over hours and the mean follows difficulty over a day, so after
hashrate changes the direction of the index is public long before the index has finished moving. That is why nothing opens or closes at the index
of the block that asks. Requests are binding, wait in one first-in-first-out queue, and are
executed by whoever next calls the contract once they are due, for a bounty the requester paid.
The notice is 13,200 blocks, about two days, in the ETC draft: the window and then the hours
difficulty takes. Mordor's is 300 blocks with a window of 150, which are test settings.

Longs and shorts face each other through two side pots. Every index move and every funding payment
is a transfer from one pot to the other, capped at what the paying pot holds, so the contract can
never owe more than it holds. The price of that guarantee is that a position has exposure only to
the extent someone has taken the other side.

The contract keeps nothing and there are no fees between positions. What moves between accounts is
profit and loss, funding, a bounty to whoever liquidates a position, a bounty to whoever executes
a request and a bounty to whoever takes a reading for the index. The last two are what a request
costs.

## Contract surface

| Call                                                        | Effect                                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `deposit()` payable, or a plain transfer                    | Credits the sender's margin balance                                                              |
| `withdraw(amount)`                                          | Pays out free margin balance                                                                     |
| `requestOpen(isLong, size, margin)` payable                 | Takes the margin and the price of a request; the position becomes active `noticeBlocks` later    |
| `requestClose(id)` payable                                  | Takes the price of a request; the position is closed `noticeBlocks` later, exposed until then    |
| `fundReadings()` payable                                    | Anyone; adds the value sent to the readings pot. It is not returned                              |
| `addMargin(id, amount)` payable, `removeMargin(id, amount)` | Moves margin; removal needs an active position and must leave the initial margin                 |
| `liquidate(id)`                                             | Anyone; below maintenance gives notice for a position, below close-out removes it; pays a bounty |
| `poke(maxRequests)`                                         | Anyone; reads, accrues, executes up to `maxRequests` due requests and pays the caller for each   |

Any `msg.value` sent with a payable call is credited to the sender's margin balance first, and the
call then draws on that balance. `requestOpen`, `requestClose`, `addMargin`, `removeMargin` and
`liquidate` also execute up to two due requests before their own work, and the sender is credited
those bounties. The first call of any kind in a bucket of `readingBlocks` takes the index's
reading and is credited `READING_BOUNTY` from the readings pot, or what the pot holds.

Views: `getIndex`, `getMark`, `getFundingRate`, `getMarginBalance`, `getPosition`, `previewEquity`,
`previewPosition`, `positionCount`, `getPositions`, `queuedRequests`, `dueRequests`, `getRequests`,
`getMarket`, `getParams`, `readingPot`.

Events: `PositionRequested`, `PositionOpened`, `CloseRequested`, `PositionClosed`,
`LiquidationNotice`, `PositionLiquidated`, `RequestExecuted`, `Accrued`, `DifficultyRead`,
`Mutualised`, `MarginAdded`, `MarginRemoved`, `Credited`, `Withdrawn`.

## Integrating

- **Opening is two steps, and the second is not yours.** Call `requestOpen` with the margin and
  the price of a request as value or from the margin balance. The price is the execution bounty
  and whatever the readings pot is short of a reading bounty for each bucket of a notice and of
  one window more: `getMarket().requestPrice` now, `REQUEST_PRICE` at most. Fund the call for
  the most, because a reading taken before your transaction is mined raises the price by a
  bounty; what is not used stays in your margin balance. The margin must
  be at least `initialMarginRatio × size × index` at the index of the block that mines the call;
  lock a little more, because the index can rise between your quote and that block.
  `PositionRequested` gives the position id and `activeFromBlock`. From that block on, any call to
  the market can execute the request, oldest requests first, and `PositionOpened` reports the index
  the position opened at. Until then the position is on no side and has no exposure.
- **Closing is the same.** `requestClose(id)` costs the price of a request again and gives `closeFromBlock` in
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
- **Check `getMarket().ready`.** Without enough readings there is no index: `requestOpen`,
  `removeMargin` and `liquidate` revert with `IndexNotReady(readings, required)`, `poke` takes a
  reading and executes nothing, and every view reports the last index there was and no position
  as liquidatable. One call in each
  bucket of `readingBlocks` brings it back; `poke(0)` is the cheapest. A bucket that went unread
  cannot be read later: on ETC's parameters nine unread buckets in the window stop the index for
  17 hours whatever is done afterwards. `readings == minReadings` in a bucket that has no reading
  yet is the last moment to prevent it.
- **Take readings early in the bucket, and be paid for it.** The first call in a bucket decides
  which block's difficulty is read, and is credited `READING_BOUNTY` from the readings pot, which
  every request tops up for the length of its notice and a window more and anyone can add to
  with `fundReadings`. `getMarket().readingDue` is
  what a call in the current block would be paid: zero once the bucket has its reading or when
  the pot is empty. A keeper that calls in the first blocks of every bucket leaves nobody the
  choice of block, and `poke(n)` takes the reading and executes what is due in one call.
- **Set your own gas limit.** A node estimates gas against the latest block, and the transaction
  is mined in a later one, where it can have more to do. Three things are missed. A reading: the
  first call in a bucket costs 15,000 gas more, 47,000 more when it is paid to an account with
  no margin balance, and up to 117,000 more after buckets nobody called in. Accrual: every
  state-changing call first brings the market forward to the current block, once per block, so an
  estimate made in a block someone else already used the contract in leaves it out. It costs about
  45,000 gas in a running market and up to about 130,000 when it initialises storage. Requests: a
  request can fall due between the estimate and the block, and each call executes up to two. One
  costs about 50,000 gas after refunds and 58,000 to 69,000 before them; the first position ever
  made active in a market cost 119,000 before refunds. Add room for one accrual and two requests to
  every estimate. The dapp sends `estimate × 1.2 + 300,000 + 110,000 × requests`, with `requests`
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
node scripts/research/funding.js etc.csv   # price, hashrate and funding over ten years, for docs/long-vault.md
node scripts/research/pairs.js etc.csv     # what a hashprice floor would have paid, for docs/dated-pairs.md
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
