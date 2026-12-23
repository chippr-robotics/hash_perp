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
| Review regression tests                          | Hardhat, deployment parameters                   | any attack from a past review paying again                  |
| Gas bounds                                       | Hardhat                                          | accrual adding more than 130,000 gas to any call            |
| Randomised stateful invariants                   | Hardhat, 12 seeds × 200 actions                  | any violated invariant                                      |
| Nothing to gain inside a block                   | Hardhat, 24 seeds                                | an account better off for what it opened and closed         |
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
what must happen. About one step in five is a burst of two to four actions mined in one block, in
order, so that what one transaction leaves is what the next in the same block finds; inside a
burst each action must be mined or reverted as the model says. Half the seeds use a leveraged
parameter set so that liquidations, bad debt and exhausted pots are reached; the fee, the sample
cap, the open interest limit and an era boundary vary with the seed; and the default run fails if
liquidations, shortfalls, capped transfers, bounties topped up from a pot, entry fees split between
the sides, exit fees, fees paid to a leaver's own side, an era crossing or reverts inside a burst
are not reached.

The model is written by the same author from the same specification, so it shares the
specification's mistakes: it finds where the contract departs from the rules, not where the rules
are wrong. The review regression tests and the property below are aimed at the rules.

### Nothing to gain inside a block

Fees are paid for exposure, and an account acting alone carries nothing inside one block. The second suite in
`test/HashPerp.invariant.test.js` builds a random market with a lead in one direction or the other,
then compares two versions of the next block: one with only a keeper's call, and one in which an
account also opens and closes two to six positions on either side, beside whatever it already
holds. Its margin balance plus the equity of its positions must be no higher in the second. The
block holds nobody else's transactions: with two exits by others in it the property does not hold
(third review, M-1), and `test/HashPerp.review.test.js` pins that case as it stands.

### Mutation testing

`npm run test:mutation` changes the two production files one operator or one statement at a time
(351 mutants: arithmetic, comparisons, rounding direction, removed checks, removed re-entrancy
guards, removed state writes) and requires the test suite to fail for each. A mutant the suite
passes is a line no test pins down. The current result is 333 killed, 1 that does not compile and 19 that cannot change behaviour (18 distinct changes); those are listed with
the argument for each in `scripts/audit/mutation-accepted.json`. Anything else that survives fails
the nightly run.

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
  hashrate and forgoing block rewards for as long as the average is to stay moved. The profit from
  doing so is bounded by the matched size the miner holds. With thin network hashrate (Mordor)
  this is cheap; do not read anything into testnet prices.
- **Someone calls the contract.** The moving average is sampled when the contract is touched. One
  call stands for at most `emaSampleCapBlocks` blocks, so whoever ends a quiet stretch moves the
  average by at most 11% of its gap to that block's difficulty, and an untouched market has a
  stale index until it has been touched a few dozen times. A keeper that calls `poke()` every 32
  blocks or less keeps the average what it would be if sampled in every block, and liquidations
  need a caller in any case. Nobody is paid to be that keeper. When there is none, the cost falls
  on whoever closes a winning position into the stale index, and a keeper slower than the cap
  leaves an edge to an account that touches the contract only in blocks whose difficulty suits it
  (second review, M-2).

## Known limitations

- A position has exposure only while matched; exposure on the heavier side floats.
- Losses beyond a liquidated position's margin, and the bounty for removing it, are borne by the
  rest of its own side.
- Margin follows the current index. A long that is not fully matched can fall below maintenance as
  the index rises, without having lost anything.
- The lead is measured from this block's difficulty. It does not see where difficulty itself is
  heading, which block times foretell for hours after hashrate moves. A position can enter or
  leave on that information for the flat fee and a small part of the move (finding H-1 below).
- Fees are paid to whoever is on the receiving side when they fall due. An account that opens
  beside the first of two positions leaving opposite sides in one block is paid by both and leaves
  for nothing (third review, M-1). A liquidation is such an exit, and anyone can call it.
- The index is only as fresh as the last calls. Nobody is paid to call `poke()`, and a position
  that closes into a stale index leaves the rest of its gain with the other side (second review,
  M-2).
- One account can hold both sides up to the open interest limit at no cost but locked margin, and
  nobody else can then open (finding M-2 below).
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
2. **A capped launch.** The contract has no owner and no pause. `maxOpenInterest` bounds each
   side's open interest for the life of a deployment; the draft value for ETC is a placeholder to
   be set against what a first deployment should be allowed to hold. Raising it is a new
   deployment at a new address.
3. **A keeper.** Someone must call `poke()` regularly and liquidate; see the trust assumptions.
4. **The open findings below, fixed or accepted.** They are properties of the design, not defects
   in the code. H-1 in particular should be settled before a deployment that holds value.

## Reviews

Four adversarial reviews have been run, one of v0.1.0 and three of v0.2.0 as it changed, each by a
reviewer that had no part in writing the code and each with a runnable proof of concept for every
finding. All were commissioned by the author with the author's tooling. None replaces a
third-party audit.

None found a defect in arithmetic, accounting, access control or re-entrancy: no way to make the
contract insolvent, to strand funds or to take principal. Each found weaknesses in the mechanism,
and each fix was the next review's subject. `test/HashPerp.review.test.js` replays the attacks
that have been fixed, at the parameters in `scripts/deploy/params/etc.json`, and requires that
they no longer pay; it also pins one that is open.

### Review of v0.1.0

| #   | v0.1.0                                                                                                                                                                                      | Since                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **The index lags a public number and trading against it was free.** With the average 1.75% from difficulty an entrant took 1.1% of notional from a lone hedger in one window.               | The lead: the whole of the move the average has yet to make at this block's difficulty, charged with the flat fee on the exposure a trade takes or gives up, and paid to whoever would otherwise bear it. The same entrant ends the window behind.  |
| 2   | **The era step went to whoever was short in the last block.** A short 99 times the incumbent's size took 99% of a 20% step after one block of funding.                                      | The step is not settled: profit and loss across a boundary are measured at one block reward. The same short pays a fee for the share of the match it takes and a block of funding, and receives nothing.                                            |
| 3   | **Margin went stale while a position was unmatched.** A long whose notional had grown 7.5 times kept its entry requirement, was matched across a 20% step and took an honest long's margin. | Maintenance, the requirement for removing margin and the bounty are measured at the current index. An unmatched long is liquidatable once the index has risen about 76%, long before it can be turned on its side; and the step no longer moves it. |
| 4   | **A shortfall was charged late, to whoever was there,** and liquidating a position with nothing left paid no bounty.                                                                        | The bounty is 5% of current notional, topped up from the position's side. `closePosition` takes `minPaid`. A shortfall is still charged when the position leaves, to those then on its side: that is the design, and prompt liquidation bounds it.  |
| 5   | **A quiet market trusted its next caller.** After one window without a touch the next call set the average outright; over a 2% excursion one call moved the index 1.96% and took a bounty.  | One call stands for at most 32 blocks of a 270-block window: 11% of the gap, where a call in every block of the window closes 63%.                                                                                                                  |
| 6   | **Funding was high for a hedging product:** up to about 5% a day of a lone side's notional.                                                                                                 | The interval is 6,600 blocks, about a day, instead of 270: at most 1% of matched notional a day at full skew.                                                                                                                                       |
| 7   | **Size on the heavier side was a free claim on a fixed pool.**                                                                                                                              | An entry pays the positions already on its side for the share of the match it takes from them.                                                                                                                                                      |

### Review of v0.2.0

The first draft of v0.2.0 charged a fee on entry only: 1% of nominal size plus the lead, split at
the point where the entry brought its side level, to whoever was already there, with leaving free.
The review's verdict on that draft was not to put real funds behind it. Its findings, and what was
done:

| #   | Finding                                                                                                                                                                                                                                                                                               | Status                                                                                                                                                                                                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H-1 | **Difficulty's trend is public before the lead sees it.** Difficulty follows hashrate over some 1,500 blocks; the lead only measures the average against this block's difficulty.                                                                                                                     | **Open.** See below.                                                                                                                                                                                                                                                                                      |
| H-2 | **The fee and the lead were paid up front and leaving was free.** A counterparty there for one block took 1% from an entrant; the recipient of a 3.4% fee and lead left in the next block and kept it; a maker opening and closing around an entry diverted a fee meant for the positions it diluted. | **Fixed.** Fees are charged on exposure, in and out: a leaver pays the flat fee and the lead on the exposure it takes away. Each of the three attacks now nets nothing, and a property test requires that no sequence of opens and closes inside a block leaves an account better off.                    |
| M-1 | **A dust position on an empty side collected the first real entrant's whole fee** (2.3% of notional) while giving it no exposure.                                                                                                                                                                     | **Fixed.** An entry pays only for exposure it adds to the match or takes from positions already there. With nobody on the other side it pays nothing.                                                                                                                                                     |
| M-2 | **The first account can fill both sides to the limit** for no fee and no exposure, locking about 300% of one side's notional, and nobody else can then open.                                                                                                                                          | **Open, accepted for a capped test deployment.** It earns nothing and costs locked margin. A deployment meant to hold value needs a remedy: a limit on imbalance instead of on each side, or a holding charge.                                                                                            |
| M-3 | **One call after a gap still chose the sample:** 63% of the average after one quiet window, 86% after two. A 1.5% dip moved the index 0.25% in a market touched in every block and 1.31% when touched once, by a liquidator.                                                                          | **Fixed.** One call stands for at most 32 blocks (11% of a gap). The same liquidation now fails.                                                                                                                                                                                                          |
| M-4 | **Maintenance on the whole size liquidates positions with little at risk:** an unmatched long at 1.76 times its entry index; a long matched on a tenth of its size when the index doubles, for a penalty of 5% of its whole notional.                                                                 | **Open, by design.** A position's match can grow without its consent, so its margin has to cover the size it offers. For a long that is conservative, since a long cannot lose more than its notional; separate ratios for longs and shorts would fix most of it and are a candidate for a later version. |
| L-1 | **A liquidation bounty topped up from the side's pot is paid by the position's neighbours,** including when the liquidator owns the position, and is nothing when the pot is empty.                                                                                                                   | **Open, accepted.** The alternative is a position nobody is paid to remove. Maintenance at 85% of notional makes a position with less than the 5% bounty left a rare event.                                                                                                                               |
| L-2 | **Across an era boundary a move not yet accrued is settled at the new reward** (four fifths of its size), and a lead paid in the last block of an era is a quarter too high.                                                                                                                          | **Open, accepted.** Bounded by one accrual gap of difficulty change, once every several years. A `poke` in the last block of an era removes the first part.                                                                                                                                               |
| L-3 | **The lead overcharges in quiet conditions** (the average never quite reaches spot), and the other side is not shown the gap.                                                                                                                                                                         | **Partly.** `previewPosition` now reports the exit fee and `previewEntryFee` the entry fee by side. The overcharge stands: an order that waits pays the flat fee only.                                                                                                                                    |
| I-1 | **The constructor accepts degenerate parameters:** a one-block average, an index of zero at deployment, no dust floor, a penalty equal to maintenance.                                                                                                                                                | **Fixed where it matters.** The constructor refuses an index of zero. The deployment script refuses parameter files with a short window, a loose sample cap, a low dust floor, a high penalty or initial margin below notional. The constructor still accepts a one-block window, which the tests use.    |
| I-3 | **The model is a transliteration of the contract;** the regression tests held difficulty still, never let a paid recipient leave, and sent one transaction a block.                                                                                                                                   | **Addressed.** The differential test mines several actions in one block. The regression tests replay the review's proofs of concept with difficulty on the expected path of ETC's rule, with recipients that leave, and with transactions ordered inside a block.                                         |

**H-1 in numbers.** With `etc.json`, a keeper touching the contract in every block, and difficulty
on the expected path of ETC's rule after hashrate changes by 20% (a model, not chain data):

- A long that opens against a lone short 100 blocks after hashrate falls pays 0.5% and a lead of
  1.4% of notional, and is up 18.4% of notional 3,000 blocks later. The short would have lost the
  same to any long that matched it; what the late long buys cheaply is a move that is no longer
  uncertain.
- A long that joins a level market at the same moment takes half the match from the long already
  there, pays it about 1% of notional, and nets 9.4%; the first long ends with 11.4% instead of
  21.0%.
- A long that leaves 100 blocks after hashrate rises pays the short 1.4% of notional and avoids a
  14% loss. The short's hedge pays 1.4% instead of 14.0%.

The lead prices the average's lag behind difficulty. It does not price difficulty's lag behind
hashrate. Closing that needs the fee to be measured against where difficulty is heading (a
hashrate estimate from block timestamps, which is noisy over short windows and miner-influenced),
or needs exposure that cannot be withdrawn faster than difficulty moves (an exit delay of the
order of difficulty's own lag, hours rather than blocks). Either is a change of mechanism and
neither is in v0.2.0. An entry delay of a few blocks or an averaging window does not help: the
information lasts for hours.

The reviewer's remarks on parameters, not all taken: the margin ratios are very safe for solvency
and tight for a short at the minimum (liquidated after a 35% rise in the index); the penalty could
be nearer 1%; the dust floor was too low for a bounty to pay for gas (raised to 0.1 coin in the
ETC draft); the 270-block window is short next to difficulty's own lag.

### Second review of v0.2.0

A second independent review looked only at what the first one changed: fees on exposure in both
directions, the cap on what one sample moves the average, and the parameter guards. It found no
way to make the contract insolvent, strand a position, make a close or `poke()` revert, or move
the average by more than 32 blocks' worth in one call. Its verdict was still "not ready", on M-1.

| #   | Finding                                                                                                                                                                                                                                                                                                                                              | Status                                                                                                                                                                                                                                                                                                                                                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M-1 | **Size parked on the heavier side took the resting side's flat fee.** Free to open and hold while nothing was matched, it collected its share of the next taker's fee and left for the lead alone: 90% of the fee with nine times the resting size, with no exposure, no ordering and no time limit.                                                 | **Fixed.** Exposure a leaver passes to its own side is charged the flat fee as well as the lead. The reviewer's five proofs no longer work, and its search of every attacker sequence round one or two transactions by others (2.4 million sequences on the model) finds none that gains when the others bound their fee.                                                         |
| M-2 | **The sample cap has a cost.** A winner that closes after 1,000 untouched blocks collects an eighth of the move it is owed (nearly all of it before the cap), and the loser keeps the rest. A keeper slower than every 32 blocks leaves an edge of about 0.6% of notional a day to an account that touches the contract only in blocks that suit it. | **Open.** It is the price of M-3 above and a dependence on liveness: someone must call `poke()` every 32 blocks and nobody is paid to. The notes now say who pays when nobody does, and the dapp warns before a close that leaves more than 1% behind. Paying for the call from fees, or sampling missed blocks from header proofs, is a change of mechanism for a later version. |
| L-1 | **Liquidation was an exit that paid neither fee nor lead:** through a second account the owner kept its whole equity where a close would have paid 4.5% of notional to the other side.                                                                                                                                                               | **Fixed.** A liquidation pays the bounty first and the exit fee from what is left.                                                                                                                                                                                                                                                                                                |
| L-2 | **First in the block.** An entry onto an empty side is free, so an account that goes in front of the entry it should have paid a lead to is paid a fee by it instead, if that entry accepts any fee.                                                                                                                                                 | **Mitigated.** `maxFee` at the quote makes the victim's entry revert. The contract's notes no longer offer "no bound" and the dapp passes the quote plus 0.25% of notional.                                                                                                                                                                                                       |
| L-3 | **A fee or lead paid in the last block of an era is returned at four fifths in the next,** so a one-block counterparty keeps a fifth of it, once per era.                                                                                                                                                                                            | **Open, accepted,** with L-2 of the first review: bounded, and once in about two years on ETC.                                                                                                                                                                                                                                                                                    |
| I-2 | **Parameter files that still passed:** funding of 100% a block, no bounty, maintenance of one wei, a sample cap of one block.                                                                                                                                                                                                                        | **Fixed in `checkParams`,** except a `unitHashrate` too small for the chain's difficulty and an `eraLength` that is not the chain's, which nothing off chain can check: read the index the dapp shows after deploying.                                                                                                                                                            |
| I-3 | **The notes described rules the code no longer had.**                                                                                                                                                                                                                                                                                                | **Fixed.**                                                                                                                                                                                                                                                                                                                                                                        |
| I-4 | **`openedAtBlock` is written and never read** by the contract.                                                                                                                                                                                                                                                                                       | **Kept.** It is returned with the position for whoever reads it off chain.                                                                                                                                                                                                                                                                                                        |

### Third review of v0.2.0

The fixes for M-1 and L-1 above were made after the second review, so a third looked at those two
changes alone. Both do what they say: an exit is charged once on the exposure it has, a
liquidation cannot revert or overpay and its bounty is what it was, previews match what is
charged, and the contract stays solvent. One claim did not survive.

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M-1 | **Two exits on opposite sides in one block pay an account between them twice.** It opens beside the first leaver, is paid for the exposure that leaver passes to it, is paid again by the second leaver for losing that exposure, and leaves unmatched for nothing: 0.75% of the smaller leaver's notional with no lead, 2.9% with hashrate 3% down. With a liquidation as one exit the account calls it itself: 3.95% of the liquidated notional beside one honest close, with nothing to lose if the order fails; 11.1% with two liquidations and nobody else. Both leavers are paid at least their quote, so `minPaid` does not stop it; what is taken is the fee one leaver would have had from the other. | **Open.** It was there before the two fixes for two closes; charging the flat fee on passed exposure raised what it pays, and charging a liquidation the exit fee gave it a leg the attacker can trigger. No small patch closed it on the model without reopening an earlier finding. The cause is that fees are earned by being present when they fall due; the remedy is to let them vest to exposure carried over time, which is a change of mechanism for the next version. A test pins the case as it stands. |
| L-1 | **An owner that liquidates its own position through a second account keeps up to the bounty more than a close leaves,** once the position cannot pay both bounty and exit fee (equity near 5% to 10% of notional).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | **Open, accepted.** The keeper is paid before the fee so that a position is always worth removing; the other order takes the bounty from the position's neighbours instead. The notes no longer claim otherwise.                                                                                                                                                                                                                                                                                                   |
| I-1 | The comment on a guard in `_exitFee` described a case that cannot arise.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | **Fixed.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| I-2 | An exit fee paid to a side can lift a position on it back over maintenance, so a liquidation behind a close in the same block can revert.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Noted for keepers in deployment.md.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

After three reviews the contract has no known way to lose, strand or misdirect principal. What is
open is who ends up with fees and with moves the index has not yet made: H-1, the second review's
M-2 and this M-1. None is closed by a parameter. They are the reason this version is for a test
network with capped open interest, and the agenda for the next one.

## Reporting

Please report vulnerabilities privately through GitHub's "Report a vulnerability" on this
repository, not in a public issue.
