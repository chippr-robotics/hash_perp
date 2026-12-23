# Hash Perp

A cash-settled, non-expiring swap on the Ethereum Classic **hashprice**: what one unit of hashrate
earns per day, in ETC. Miners short it to lock in revenue; anyone else can take the other side.
Collateral and settlement are the chain's native coin.

One immutable contract. No owner, no upgrade path, no oracle, no pool, no token. The index is
computed from two things the EVM already knows: the block height and the block difficulty.

> **Status: testnet research code, unaudited.** The dapp targets the Mordor testnet. Do not use it
> with funds that matter. Adversarial reviews of v0.1.0 and v0.2.0 found no way to take or strand
> funds, and left mechanism findings open: a trader who reads block times can trade ahead of the
> index, fees can be collected by an account that arrives just before they fall due, and the index
> is only as fresh as the last calls. They are listed in [docs/security.md](docs/security.md#reviews).

- Dapp: <https://chippr-robotics.github.io/hash_perp/>
- Mordor deployment: v0.2.0 is not deployed yet; the dapp shows that state until it is. v0.1.0 was at
  [`0x57dcA20C28c07184184904E8F94241d285ada396`](https://etc-mordor.blockscout.com/address/0x57dcA20C28c07184184904E8F94241d285ada396#code)
  ([record](deployments/archive/mordor-v0.1.0.json)); its rules differ, see [docs/security.md](docs/security.md#reviews).
- Mechanism: [docs/mechanism.md](docs/mechanism.md)
- Deployment: [docs/deployment.md](docs/deployment.md)
- Audit pipeline and invariants: [docs/security.md](docs/security.md)

## How it works, in six lines

```
index   = 86400 × unitHashrate × blockReward(height) / emaDifficulty     coin per unit per day
matched = min(longOI, shortOI)            only matched size carries exposure; the heavier side is scaled
skew    = (L − S) / (L + S)               mark = index × (1 + premiumScale × skew)
rate    = clamp(K × premium, ±cap)        heavier side pays rate × exposed size × index per interval
fee     = 0.5% × e × index + e × lead     on the exposure e a trade adds, takes or removes, in and out,
                                          paid to the positions it is taken from or given to
equity  = margin + exposed size × Δindex ± funding + fees received
                                          liquidatable below 85% of notional at the current index
```

`Δindex` is measured at a constant block reward, so the 20% step at an era boundary moves nothing
between the sides. `lead` is how far this block's difficulty has already moved the index beyond its
average, in the direction that favours the trade: towards an entrant, or against a position that is
leaving. A trade that changes nobody's exposure pays nothing.

Longs and shorts face each other through two side pots. Every index move and every funding payment
is a transfer from one pot to the other, capped at what the paying pot holds, so the contract can
never owe more than it holds. The price of that guarantee is that a position has exposure only to
the extent someone has taken the other side.

## Contract surface

| Call                                                                     | Effect                                                                              |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `deposit()` payable, or a plain transfer                                 | Credits the sender's margin balance                                                 |
| `withdraw(amount)`                                                       | Pays out free margin balance                                                        |
| `openPosition(isLong, size, margin, minIndex, maxIndex, maxFee)` payable | Opens at the current index if it is inside the band and the fee is within the limit |
| `closePosition(id, minPaid)`                                             | Settles to the margin balance less the exit fee, or reverts below `minPaid`         |
| `addMargin(id, amount)` payable, `removeMargin(id, amount)`              | Moves margin; removal must leave the initial margin                                 |
| `liquidate(id)`                                                          | Anyone; closes a position below maintenance and pays the caller a bounty            |
| `poke()`                                                                 | Anyone; brings the index and funding forward to the current block                   |

Views: `getIndex`, `getMark`, `getFundingRate`, `getMarginBalance`, `previewEntryFee`, `getPosition`,
`previewEquity`, `previewPosition`, `getOpenPositions`, `getMarket`, `getParams`.

## Integrating

- **Set your own gas limit.** Every state-changing call first brings the market forward to the
  current block, and does that work once per block. A node estimates gas against the latest block,
  so if someone else used the contract in that block the estimate leaves the accrual out and the
  transaction, mined a block later, runs out of gas. Accrual costs about 45,000 gas in a running
  market and up to about 130,000 when it initialises storage. Add a fixed reserve to every
  estimate; the dapp sends `estimate × 1.2 + 150,000` (`frontend/src/lib/gas.ts`).
- **Pass an index band.** `openPosition` settles at the index of the block that mines it. Size
  margin for `maxIndex` and it cannot fail for margin inside the band.
- **Bound the fee and the payout.** Fees are set by the block that mines the call. Quote the entry
  fee with `previewEntryFee`, pass a `maxFee` a little above the quote, and send or hold the margin
  plus that limit; what is not charged stays in the margin balance. For a close, `previewPosition`
  gives `closeValue` and `exitFee`; pass a `minPaid` a little below `closeValue − exitFee`. What a
  close pays depends on the index, the difficulty, the match and the side's pot in that block.
- **Poke.** One call moves the average by at most `emaSampleCapBlocks` (32) blocks' worth. A
  keeper that calls `poke()` at least that often keeps the index current; a market left untouched
  has a stale index, and trades against it pay the lead.
- **Margin follows the index.** Maintenance is 85% of `size × index` now, not at entry. A position
  that is not fully matched can fall below it as the index rises; watch `previewPosition`.
- **Views describe the latest block.** A transaction mined later accrues at least one more block.

## Repository

| Path                                                          | Contents                                                                                                                            |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `contracts/HashPerp.sol`, `contracts/libraries/Hashprice.sol` | The contract and the index arithmetic                                                                                               |
| `contracts/test/`, `contracts/fuzz/`                          | Test doubles and the Medusa harness (never deployed)                                                                                |
| `test/`                                                       | Hardhat tests: unit, boundary, gas, real-opcode, deployment, randomised invariants, and a differential test against `test/model.js` |
| `scripts/deploy/`                                             | CREATE2 deployment and its parameters per network                                                                                   |
| `scripts/audit/`                                              | Mutation testing                                                                                                                    |
| `deployments/`                                                | Recorded deployments                                                                                                                |
| `frontend/`                                                   | The dapp (React, Vite, wagmi, injected wallets only)                                                                                |
| `.github/workflows/`                                          | CI, CodeQL, nightly torture test, Pages deployment                                                                                  |

## Develop

Node 22 or later.

```bash
npm ci
npm test                  # unit, deployment and randomised invariant tests
npm run coverage          # fails below 100% lines / 98% branches
npm run lint              # solhint + eslint
npm run slither           # needs slither-analyzer 0.11.6
npm run medusa            # needs medusa 1.5.1 and slither-analyzer (crytic-compile)
```

Run the dapp against a local chain:

```bash
npx hardhat node
npx hardhat run scripts/dev/deploy-local.js --network localhost
cd frontend && npm ci && VITE_CHAIN=local npm run dev
```

`bash scripts/ci/e2e.sh` does all of that and drives the page end to end in Chromium.

## Deploy

Deployment is manual and deterministic (CREATE2). Print the plan, which sends nothing:

```bash
npx hardhat run scripts/deploy/create2-deploy.js
```

Then follow [docs/deployment.md](docs/deployment.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
