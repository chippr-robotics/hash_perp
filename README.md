# Hash Perp

A cash-settled, non-expiring swap on the Ethereum Classic **hashprice**: what one unit of hashrate
earns per day, in ETC. Miners short it to lock in revenue; anyone else can take the other side.
Collateral and settlement are the chain's native coin.

One immutable contract. No owner, no upgrade path, no oracle, no pool, no token. The index is
computed from two things the EVM already knows: the block height and the block difficulty.

> **Status: testnet research code, unaudited.** The dapp targets the Mordor testnet. Do not use it
> with funds that matter.

- Dapp: <https://chippr-robotics.github.io/hash_perp/>
- Mordor deployment: [`0x57dcA20C28c07184184904E8F94241d285ada396`](https://etc-mordor.blockscout.com/address/0x57dcA20C28c07184184904E8F94241d285ada396#code) (unit: 1 kH/s)
- Mechanism: [docs/mechanism.md](docs/mechanism.md)
- Deployment: [docs/deployment.md](docs/deployment.md)
- Audit pipeline and invariants: [docs/security.md](docs/security.md)

## How it works, in five lines

```
index   = 86400 × unitHashrate × blockReward(height) / emaDifficulty     coin per unit per day
matched = min(longOI, shortOI)            only matched size carries exposure; the heavier side is scaled
skew    = (L − S) / (L + S)               mark = index × (1 + premiumScale × skew)
rate    = clamp(K × premium, ±cap)        heavier side pays rate × exposed size × index per interval
equity  = margin + exposed size × Δindex ± funding      liquidatable below 115% of entry notional
```

Longs and shorts face each other through two side pots. Every index move and every funding payment
is a transfer from one pot to the other, capped at what the paying pot holds, so the contract can
never owe more than it holds. The price of that guarantee is that a position has exposure only to
the extent someone has taken the other side.

## Contract surface

| Call                                                             | Effect                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `deposit()` payable, or a plain transfer                         | Credits the sender's margin balance                                      |
| `withdraw(amount)`                                               | Pays out free margin balance                                             |
| `openPosition(isLong, size, margin, minIndex, maxIndex)` payable | Opens at the current index if it is inside the band                      |
| `closePosition(id)`                                              | Settles to the margin balance                                            |
| `addMargin(id, amount)` payable, `removeMargin(id, amount)`      | Moves margin; removal must leave the initial margin                      |
| `liquidate(id)`                                                  | Anyone; closes a position below maintenance and pays the caller a bounty |
| `poke()`                                                         | Anyone; brings the index and funding forward to the current block        |

Views: `getIndex`, `getMark`, `getFundingRate`, `getMarginBalance`, `getPosition`, `previewEquity`,
`previewPosition`, `getOpenPositions`, `getMarket`, `getParams`.

## Integrating

- **Set your own gas limit.** Every state-changing call first brings the market forward to the
  current block, and does that work once per block. A node estimates gas against the latest block,
  so if someone else used the contract in that block the estimate leaves the accrual out and the
  transaction, mined a block later, runs out of gas. Accrual costs about 45,000 gas in a running
  market and up to about 130,000 when it initialises storage. Add a fixed reserve to every
  estimate; the dapp sends `estimate × 1.2 + 150,000` (`frontend/src/lib/gas.ts`).
- **Pass an index band.** `openPosition` settles at the index of the block that mines it. Size
  margin for `maxIndex` and it cannot fail for margin inside the band.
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
