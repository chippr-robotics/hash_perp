# Security

HashPerp is unaudited research code. This document describes what is checked automatically, what
the contract assumes, what it knowingly does not protect against, and what stands between it and
real funds.

## Pipeline

Every pull request and every push to `main` runs the following. Each gate fails the build; none is
advisory.

| Gate                                             | Tool                                             | Fails on                                                    |
| ------------------------------------------------ | ------------------------------------------------ | ----------------------------------------------------------- |
| Solidity lint                                    | solhint                                          | any warning                                                 |
| Script lint, formatting                          | eslint, prettier                                 | any finding                                                 |
| Unit, boundary, real-opcode and deployment tests | Hardhat                                          | any failure                                                 |
| Gas bounds                                       | Hardhat                                          | accrual adding more than 130,000 gas to any call            |
| Randomised stateful invariants                   | Hardhat, 12 seeds × 200 actions                  | any violated invariant                                      |
| Differential test against a model                | Hardhat, 12 seeds × 200 actions                  | any difference in state, views or revert reason             |
| Coverage                                         | solidity-coverage                                | below 100% lines, statements, functions; below 98% branches |
| Static analysis                                  | Slither 0.11.6                                   | any finding, informational included                         |
| Stateful fuzzing                                 | Medusa 1.5.1, 150,000 calls                      | any failed property or assertion                            |
| Contract size                                    | EIP-170 check                                    | runtime bytecode over 24,576 bytes                          |
| Generated ABI                                    | diff                                             | frontend ABI out of date                                    |
| Frontend                                         | eslint, tsc, vitest, production build            | any failure                                                 |
| End to end                                       | Playwright against a local chain                 | any failed step                                             |
| Secrets                                          | gitleaks, full history                           | any finding                                                 |
| Dependencies                                     | `npm audit` on the dapp's whole tree             | high severity                                               |
| Dependency changes                               | dependency review (off until enabled, see below) | high severity introduced by a pull request                  |
| JavaScript and TypeScript analysis               | CodeQL, security-extended                        | any alert (reported to code scanning)                       |

A nightly workflow (`torture-test.yml`) runs a five-million-call Medusa campaign, 150 invariant
seeds and 150 differential seeds of 400 actions from a seed that changes every night, and mutation
testing.

### Differential test

`test/model.js` is a second implementation of the whole contract, in plain integer arithmetic,
written from [mechanism.md](mechanism.md). `test/HashPerp.differential.test.js` drives both with
the same random actions and requires, after every one, that every stored value, every view and
every revert reason agrees to the wei. Invariants say what must never happen; this says exactly
what must happen. Half the seeds use a leveraged parameter set so that liquidations, bad debt and
exhausted pots are reached, and the default run fails if they are not.

### Mutation testing

`npm run test:mutation` changes the two production files one operator or one statement at a time
(263 mutants: arithmetic, comparisons, rounding direction, removed checks, removed re-entrancy
guards, removed state writes) and requires the test suite to fail for each. A mutant the suite
passes is a line no test pins down. The current result is 247 killed, 1 that does not compile and
15 that cannot change behaviour; those are listed with the argument for each in
`scripts/audit/mutation-accepted.json`. Anything else that survives fails the nightly run.

Two things the pipeline does not gate, and why:

- **Dependency review** needs GitHub's dependency graph, which is a repository setting. Turn the
  graph on under Settings → Advanced Security, then set the repository variable
  `DEPENDENCY_REVIEW` to `true`; the step is skipped until then.
- **`npm audit` on the contract tooling.** Hardhat 2's toolchain carries known advisories in
  development-only transitive packages (`tmp` through `solc`, `ws` through ethers v5). None of it
  is deployed or shipped to a browser. The dapp's tree, which is, audits clean and is gated.

Tools are pinned: npm packages by exact version and lockfile, actions by commit, downloaded
binaries by SHA-256.

## Invariants

Checked after every action in the randomised tests and as Medusa properties:

1. `address(this).balance == totalMarginBalance + longPot + shortPot` (≥ if coin is force-sent).
2. Accrual conserves the pots: what one pot loses the other gains, to the wei.
3. `totalMarginBalance` equals the sum of all margin balances.
4. Each pot covers what its positions would be paid if they all closed, to within rounding dust in
   the pot's favour.
5. `poke()` never reverts, for any difficulty and any gap in blocks.
6. The funding rate stays within the cap and the mark within `index × (1 ± premiumScale)`.
7. After every position is closed and every balance withdrawn, the contract holds only dust.

## Trust assumptions

- **The difficulty opcode reports proof-of-work difficulty.** True on ETC and Mordor. The
  constructor refuses to deploy where it does not.
- **Miners do not find it profitable to move difficulty.** Raising the index means withholding
  hashrate and forgoing block rewards, for the smoothing window when the contract is touched
  often and for as little as one block when it is not (finding 5). The profit from doing so
  is bounded by the matched size the miner holds. With thin network hashrate (Mordor) this is
  cheap; do not read anything into testnet prices.
- **Someone calls the contract.** The moving average is sampled when the contract is touched.
  Whoever touches it chooses the block, and so the sample, within what consensus allows difficulty
  to move per block.

## Known limitations

- A position has exposure only while matched; exposure on the heavier side floats.
- Losses beyond a liquidated position's margin are borne by the rest of its own side.
- Positions on the heavier side can dilute each other by adding nominal size.
- The index excludes fees and uncle rewards.
- No partial close, no partial liquidation, no transfer of positions.
- `getOpenPositions` enumerates all positions; a production interface needs an indexer.

## Gas

Every state-changing call first brings the market forward to the current block, once per block.
`eth_estimateGas` runs against the latest block, so when the contract was already touched there
the estimate leaves that work out, and the transaction, mined a block later, needs more than was
estimated. `test/HashPerp.gas.test.js` measures the difference for every function: about 45,000 gas in a
running market, more the first time value moves between the sides of a new market (71,000 measured
locally, 91,000 seen on Mordor), and the test fails above 130,000. Position count does not change
it. A transaction that runs out this way costs its fee and moves nothing else.

The dapp sets its own limit of `estimate × 1.2 + 150,000`. Anything else that sends transactions
must do the same; see [Integrating](../README.md#integrating).

## Before real funds

The checks above are evidence that the contract does what [mechanism.md](mechanism.md) says. They
are not evidence that the mechanism is safe to put money behind, and they do not replace review by
someone who did not write it. Before a deployment that holds funds of value:

1. **An independent audit.** Everything here was written and checked by the same author.
2. **A capped launch.** The contract has no owner, no pause and no limit on open interest beyond
   an overflow guard. A first deployment with value should bound what can be lost, by a
   constructor limit on open interest that a later deployment raises. That is a contract change
   and a new address.
3. **A keeper.** Someone must call `poke()` regularly and liquidate; see the trust assumptions.
4. **The mechanism findings below, fixed or accepted.** They are properties of the design, not
   defects in the code.

### Mechanism findings

An adversarial review of v0.1.0, with a proof of concept for each finding, found no defect in
arithmetic, accounting, access control or re-entrancy. It found the following in the mechanism.
Each is reproduced by a test under `test/poc/`, which asserts the behaviour as it is in v0.1.0 and
is to be inverted by its fix. All apply to the deployed parameters. Findings 1 and 2 need no precondition and would happen in
any live market; 3 and 4 can cost an honest position more than the market moved against it.

1. **The index is a lagging average of a public number, and trading against it is free.** When
   the average differs from current difficulty, the direction of the next few hundred index
   updates is known. Opening and closing cost nothing, so a counterparty can be present only for
   the legs the passive side loses. Shown: with the average 1.75% from difficulty, an entrant
   takes 1.1% of notional from a lone hedger in one window, and the hedger gets nothing back on
   the return because nobody faces it then. A simulation of ETC's difficulty rule at constant
   hashrate puts the typical gap at 0.6% and the loss to a passive hedger at several percent of
   notional a day; that figure is a model, not a measurement. Fix: an entry and exit fee paid to
   the pots, set above the expected lag, or entry at the mark.
2. **The era step is taken by whoever is short in the last block.** The index falls 20% in one
   block at each era boundary. Funding is capped at 1% per interval, 0.004% per block, and cannot
   price that. A short opened in the last block collects the step after one block of funding, and
   by adding size to the short side takes it from shorts who held and paid funding through the
   era. Shown: a short 99 times the incumbent's size takes 99% of the step and leaves the
   incumbent 1% of its hedge. Longs' only answer is to leave before the boundary, so the step
   cannot be hedged here at all. Fix: take the step out of settlement by dividing the era factor
   out of the profit and loss at the boundary.
3. **Margin goes stale while a position is unmatched.** Requirements are measured against
   notional at entry, and an unmatched position neither gains nor loses. A long that sits
   unmatched while the index rises tenfold carries 15% of its current notional, is not
   liquidatable, and can be matched at will. A fall larger than that in one accrual, the era step
   being one, leaves it under water, and the shortfall is taken from the other longs. Whoever
   holds both that long and the short matching it collects the honest long's margin. Shown: an
   honest long at 150% loses all of it on a 20% step. It needs the index to rise 7.5 times while
   the position waits: remote on ETC, plausible on Mordor. Fix: measure maintenance and the
   requirement for removing margin against current notional.
4. **A shortfall is charged late, to whoever is there.** A position under water is charged to its
   side only when it is closed or liquidated. Until then the pot holds less than the side is owed:
   a new entrant's margin pays the others out with no move in the index, those already there are
   paid in the order they leave, and liquidating a position with nothing left pays no bounty, so
   nobody is paid to end it. A side whose pot is empty also keeps its upside: what the winner was
   not paid is forgiven, and the move back is charged in full. It needs a position with negative
   equity, which with the deployed parameters means a move above 150% of entry notional between
   liquidations, or finding 3. Fix: finding 3, a minimum bounty from the side's pot, and a minimum
   payout argument on `closePosition`.
5. **A quiet market trusts its next caller.** After a gap as long as the averaging window, the
   next call sets the average to that block's difficulty outright, and `liquidate` is such a call.
   Shown: over the same 2% excursion in difficulty, a market poked every block moves 0.4% and a
   position near maintenance survives; left alone, one call moves it 1.96% and takes the 5%
   bounty. Fix: weight the sample by `1 − (1 − 1/W)^elapsed`, so that no gap gives one block the
   whole average; until then, a keeper that pokes far more often than the window.
6. **Funding rates are high for a hedging product.** By calculation, not demonstrated on chain: a
   counterparty at 41% of a lone side's size collects the most, about 0.21% of that side's
   notional per interval, 5% a day. A hedger at minimum margin who is not watching reaches
   liquidation in about a week.
7. **Size on the heavier side is a claim on a fixed pool.** Exposure there is shared by nominal
   size, so anyone with capital can shrink the others' hedge by adding size. Funding on matched
   size does not charge for it.

Smaller points from the same review: `closePosition` takes no minimum payout; `Deposited` is
emitted for every credit to a margin balance, including close proceeds and bounties; the mark and
its premium feed only the funding rate.

## Reporting

Please report vulnerabilities privately through GitHub's "Report a vulnerability" on this
repository, not in a public issue.
