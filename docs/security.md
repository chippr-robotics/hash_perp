# Security

HashPerp is unaudited research code. This document describes what is checked automatically, what
the contract assumes, what it knowingly does not protect against, and what stands between it and
real funds.

## Pipeline

Every pull request and every push to `main` runs the following. Each gate fails the build; none is
advisory.

| Gate                                             | Tool                                             | Fails on                                                              |
| ------------------------------------------------ | ------------------------------------------------ | --------------------------------------------------------------------- |
| Solidity lint                                    | solhint                                          | any warning                                                           |
| Script lint, formatting                          | eslint, prettier                                 | any finding                                                           |
| Unit, boundary, real-opcode and deployment tests | Hardhat                                          | any failure                                                           |
| Review regression tests                          | Hardhat, deployment parameters                   | any attack from a past review paying again                            |
| Gas bounds                                       | Hardhat                                          | accrual adding over 130,000 gas, a request 110,000, a reading 54,000  |
| Randomised stateful invariants                   | Hardhat, 12 seeds × 200 actions                  | any violated invariant                                                |
| Nothing changes within the notice                | Hardhat, 24 seeds                                | an account's wealth differing from what doing nothing would have left |
| Differential test against a model                | Hardhat, 12 seeds × 200 actions                  | any difference in state, views or revert reason                       |
| Coverage                                         | solidity-coverage                                | below 100% lines, statements, functions; below 98% branches           |
| Static analysis                                  | Slither 0.11.6                                   | any finding, informational included                                   |
| Stateful fuzzing                                 | Medusa 1.5.1, 150,000 calls                      | any failed property or assertion                                      |
| Contract size                                    | EIP-170 check                                    | runtime bytecode over 24,576 bytes                                    |
| Generated ABI                                    | diff                                             | frontend ABI out of date                                              |
| Frontend                                         | eslint, tsc, vitest, production build            | any failure                                                           |
| End to end                                       | Playwright against a local chain                 | any failed step                                                       |
| Secrets                                          | gitleaks, full history                           | any finding                                                           |
| Dependencies                                     | `npm audit` on the dapp's whole tree             | high severity                                                         |
| Dependency changes                               | dependency review (off until enabled, see below) | high severity introduced by a pull request                            |
| JavaScript and TypeScript analysis               | CodeQL, security-extended                        | any alert (reported to code scanning)                                 |

A nightly workflow (`torture-test.yml`) runs a five-million-call Medusa campaign, 150 invariant
seeds and 150 differential seeds of 400 actions from a seed that changes every night, and mutation
testing.

### Differential test

`test/model.js` is a second implementation of the whole contract, in plain integer arithmetic,
written from [mechanism.md](mechanism.md). `test/HashPerp.differential.test.js` drives both with
the same random actions and requires, after every one, that every stored value, every view, the
whole request queue and every revert reason agree to the wei. Invariants say what must never
happen; this says exactly what must happen. About one step in five is a burst of two to four
actions mined in one block, in order, so that what one transaction leaves is what the next in the
same block finds; inside a burst each action must be mined or reverted as the model says. Half the
seeds use a leveraged parameter set so that liquidations, bad debt and exhausted pots are reached;
the notice, the index's window, the bounty, the open interest limit and an era boundary vary with
the seed; and the default run fails if liquidations, shortfalls, capped transfers, bounties topped
up from a pot, positions made active, closes, closes of positions liquidated while they waited, an
era crossing, reverts inside a burst, readings or steps without an index are not reached. The
model keeps its readings in a map by bucket and sums them afresh each time, where the contract
keeps a ring and a running sum.

The model is written by the same author from the same specification, so it shares the
specification's mistakes: it finds where the contract departs from the rules, not where the rules
are wrong. The review regression tests and the property below are aimed at the rules.

### Nothing changes within the notice

The notice exists so that nothing an account does takes effect on the information it has when it
does it. The second suite in `test/HashPerp.invariant.test.js` builds a random market with
positions active, waiting and closing, then compares two versions of the next stretch of blocks,
shorter than the notice, over the same path of difficulty: one in which an account does nothing,
and one in which it requests positions on either side, asks to close what it holds, adds margin
and withdraws. Its margin balance, plus the equity of its positions, plus what it withdrew must
be the same in both, to the wei, less the price of each request it made.

The positions in that suite are kept far from their margins, so it says nothing about
liquidation. That a liquidation is no way round the notice is tested on its own: a notice leaves
the position where it was, exposed as it was and at or above its close-out margin, and a second
call in the same block reverts (`test/HashPerp.test.js`, `test/HashPerp.review.test.js` and the
fuzzing handler, each from the rule as written and not from the model).

### Fuzzing

`contracts/fuzz/HashPerpFuzz.sol` gives Medusa fifteen handlers (deposit, withdraw, fund the
readings pot, request, request a close, execute the oldest request, add and remove margin,
liquidate a position picked at random with the queue emptied first and behind it, liquidate the
first position a keeper would be paid for, move difficulty by a large step and by a small one,
poke) across four accounts, with assertions on what each call must do, including that nothing is
executed or liquidated while there is no index and that the first call in a bucket, whatever it
is, is paid for the reading, and nine properties checked after every call: the solvency
identity, the readings pot holding a bounty for every unread bucket up to the one the newest
request falls due in, conservation across accrual, the sum of balances, pots covering their
positions and waiting positions worth exactly their margin, the queue in order with one opening
request for each waiting position, `poke` never reverting with the whole queue executed, the
bounds on funding and mark, and the window's count and sum equal to what its stored readings add
up to. After a liquidation that gave notice the handler requires the position to be where it
was, exposed as it was, worth what it was less the bounty and the price of its request, and due
to close a notice later. A run with a counter on each path confirmed that the campaign reaches
activation, a request to close, a liquidation that gives notice, one whose bounty is less than
the penalty, a removal below close-out, the removal of a position that was already closing, a
bounty topped up from the pot and more than two requests due at once. The first such run of this
version showed that it did not reach a notice at all: difficulty moved only in large steps and
positions jumped over the band between maintenance and close-out. The small step and the
keeper's handler were added for that.

### Mutation testing

`npm run test:mutation` changes the two production files one operator or one statement at a time
(460 mutants: arithmetic, comparisons, rounding direction, removed checks, removed re-entrancy
guards, removed state writes) and requires the test suite to fail for each. A mutant the suite
passes is a line no test pins down. The current result is 439 killed, 1 that does not compile and
20 that cannot change behaviour (19 distinct changes); those are listed with the argument for
each in `scripts/audit/mutation-accepted.json`. Anything else that survives fails the nightly run.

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

1. `address(this).balance == totalMarginBalance + longPot + shortPot + pendingMargin +
queuedRequests × executionBounty + readingPot` (≥ if coin is force-sent).
2. Accrual conserves the pots: what one pot loses the other gains, to the wei.
3. `totalMarginBalance` equals the sum of all margin balances.
4. Each pot covers what its active positions would be paid if they all closed, to within rounding
   dust in the pot's favour. A waiting position is worth exactly its margin and is on neither side.
5. The queue is in the order its requests fall due, `dueRequests()` counts those that are, and
   every waiting position has exactly one request to make it active.
6. `poke(n)` never reverts, for any difficulty, any gap in blocks and any `n`.
7. The funding rate stays within the cap and the mark within `index × (1 ± premiumScale)`.
8. After every request is executed, every position closed and every balance withdrawn, the
   contract holds only dust and what is left in the readings pot.
9. The window's count and sum are those of the readings stored for its buckets; the index is the
   mean of the difficulties the `DifficultyRead` events report for those buckets, at this block's
   reward; and there is an index exactly when there are `minReadings` of them. Without one,
   nothing but balances, margins added and requests to close changes.
10. The readings pot is what the events say it is: each request filled it to the readings of a
    notice and a window, each `ReadingsFunded` added to it, and each reading took a bounty from
    it or what was left. A reading taken while a request is waiting out its notice is paid in
    full.

## The assumptions behind the index and the notice

Two things are sized on a model of ETC's difficulty rule, `scripts/research/assumptions.js`: block
intervals are exponential at the rate hashrate and difficulty give, and difficulty follows the
rule block by block. The figures in [mechanism.md](mechanism.md#4-notice) come from it. In short,
for an index that is the mean of a day and a notice of 13,200 blocks:

- With hashrate following the hour as it does on ETC, a position opened and closed at the best
  hours gains 5.6% of notional at one block's index and nothing at the mean of a day.
- After hashrate changes by 20%, 0.03% of the index's 22% move is left for a trader who asks 100
  blocks after the change. With a notice of 6,600 blocks it is 3.7%.
- A miner with 30% of hashrate that stops for 300 blocks moves one block's index by 7.9% and the
  mean by 2.0%. Counting the power it saves and the blocks made up afterwards, the pause pays
  above a notional of about `6,400 × (margin − share)` block rewards (`scripts/research/pause.js`).
- A mean kept from one reading every 270 blocks is within 0.09% of the mean over every block.
- A producer that stamps its own blocks so that the seconds since the parent are a multiple of 9
  moves where difficulty settles: the index 2.3% higher with 10% of blocks and 7.4% with 30%,
  never stamping ahead of the clock, and it mines more blocks meanwhile
  (`scripts/research/timestamps.js`). The model of sections 1 to 6 takes the difference between
  timestamps to be the real interval and cannot see this.

These are a model's figures. `test/HashPerp.review.test.js` replays each through the contract
itself, at ETC's parameters: the timed trade on the measured profile of the day, the trend on the
rule's expected path with the notice as it is and as it was, the pause, and a reader who chooses
which buckets are read. `test/HashPerp.timestamps.test.js` and `test/HashPerp.standstill.test.js`
replay the two findings of the review of v0.4.0 that are open.

### Against the chain

The same statistics were taken from 200,001 consecutive headers of each chain, about 31 days,
ending 23 December 2026 (ETC blocks 25,783,750 to 25,983,750; Mordor 17,452,265 to 17,652,265).
[Longer samples](#half-a-year-of-2026-and-of-2020) follow, and correct two readings of this one.

**ETC: the rule is modelled correctly, and hashrate moves more than the model's noise.** The
equilibrium block time is 13.5 s (model 13.45 s). Difficulty never moved by less than −44/2048
or more than +2/2048 in a block, and no block took 900 s (the longest gap was 411 s). The
standard deviation of difficulty's move over W blocks:

| W blocks                  | 1     | 8     | 32    | 100   | 270   | 1,000 | 1,640 | 3,300 | 6,600 |
| ------------------------- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- |
| Model, no hashrate change | 0.07% | 0.20% | 0.41% | 0.72% | 1.14% | 1.97% | 2.29% | 2.60% | 2.62% |
| ETC headers               | 0.07% | 0.21% | 0.45% | 0.86% | 1.59% | 3.55% | 4.33% | 4.82% | 3.64% |

Up to 32 blocks the two agree, which is the rule and its noise. Beyond that the chain carries
real changes of hashrate, about twice the model's noise at a thousand blocks and more. Over a
notice of 6,600 blocks the index moved by between −12% and +16% in the month (99% of moves within
−9% and +11%), against a rise of 35% that takes a short at the minimum to its maintenance margin
and 100% to close-out.

**What a notice leaves.** The correlation between difficulty's move over the last 1,640 blocks
and its move over the 6,600 blocks that begin a notice later is −0.09. A month holds about
thirty independent windows of that length, so this is not distinguishable from nothing, and it is
not evidence of nothing either.

**The hour of the day is not hidden by a notice. v0.3.0 had no answer to this; it is why v0.4.0
exists.** The chain's figure is larger at 3,300 blocks than at 6,600, which a series without a
cycle does not do, and the cycle is there: by UTC hour, difficulty runs from 2.2% above its daily
mean at 01:00 to 3.4% below it at 18:00, 5.6% from high to low, each hour's mean known to about
half a percent from 26 days. The autocorrelation of difficulty about its trend is −0.22 at half a
day and +0.37 at a day.

A notice stops a trade on what has just become known. The hour is known a year ahead. A position
held for exactly 6,600 blocks, 24.75 hours, opens and closes at nearly the same hour and gains
nothing from it: on the chain, the mean move over 6,600 blocks is within a standard error or
two of the month's drift at every hour. Held 9,900 blocks it is half a cycle off: a long opened at
05:00 gained 5.0% of notional on average and one opened at 18:00 lost 3.7%, each four to five
standard errors from nothing. Replayed through v0.3.0's index with the measured profile
(`test/HashPerp.review.test.js`), a long that asks a day ahead to open at 01:00, and asks at
17:00 to close at 18:00 the next day, makes 5.1% of its notional in 41 hours when it is small,
and 2.5% when it is as large as the long that was already there, which makes 2.5% over those hours
where alone it would have made 5.8%. Funding does not price it: the most the heavier side pays is
1% of notional a day.

**The shape of the day.** Difficulty lags hashrate, so the hours of difficulty are not the hours
of hashrate. Hashrate implied by block times, by UTC hour, is flat near its mean for most of the
day, drops to about 0.92 of it for three hours, 16:00 to 18:00, is back above the mean at 19:00
and runs 4% to 6% above it from 20:00 to 01:00. That is about 8% of the network switching off
for three hours and on again, at the same hours in both halves of the month, and about twice as
deep on weekdays as at weekends in that month, which the longer sample below does not bear out. A
fitted sinusoid is largest at a period of 24 to 24.5 hours (amplitude 1.8% of difficulty), with
1.1% at 12 hours and 0.34% at a week.

**What answers it.** The index of v0.4.0 is the mean of `1 / difficulty` over a day of readings.
`scripts/research/assumptions.js`, section 6, gives hashrate a daily cycle sized to the chain's
and settles the same timed trade two ways: at the block's own index it gains 5.6% of notional, at
the mean of the last day's blocks nothing, and 0.3% if the window is 5% off a true day. The
replay through the contract agrees: across the hours that moved one block's index by 5.6%, the
index moves by less than 0.01%, and the timed long ends 0.14% to 0.55% of its notional behind for
the funding it paid. On the chain's own series, the mean of the last 6,400 blocks moved with a
standard deviation of 2.1% over 6,600 blocks, 2.5% over 13,200 and 2.9% over 26,400, which is the
risk the contract is left carrying; and after a notice of 13,200 blocks nothing tested against
its later moves gave a slope or correlation distinguishable from zero. A month is a weak test of
that last statement.

An average brings back the trade against its own lag, so the notice has to outlast the window:
after a 20% change in hashrate, 3.7% of the move is left with a notice of 6,600 blocks, 0.35% with
9,900 and 0.03% with 13,200 (model); the replay leaves 0.04% at 13,200 and pays the attacker 1.8%
of notional at 6,600. The costs are a notice of two days, an index half a day behind difficulty,
and a mean that is only as good as its readings (trust assumptions, below).

**The limit.** At the last block of the sample difficulty was 2.09e15 and the reward 1.6384, so
one GH/s earned 0.0678 coin a day and network hashrate was about 155 TH/s. The draft limit of
10,000 units a side is 6.5% of that hashrate, 678 coin of notional, 414 block rewards.

**Mordor is not ETC.** In the same month Mordor's difficulty fell by a factor of 200 and rose by
a factor of 81 inside 6,600 blocks, 46 blocks took more than 900 s, and the rule's largest fall
of 99/2048 occurred 46 times: what one mining machine joining and leaving the network does.
Every line a position has can be crossed there in minutes by whoever controls such a machine. A
market on Mordor tests that the contract works. It says nothing about prices or about anyone's
safety.

### Half a year of 2026 and of 2020

The month above was one sample. The same questions were put to two longer ones, read from public
BigQuery copies of the chain with the queries in `scripts/research/bigquery`: the 1.2 million
blocks ending at 26,015,910 on 28 December 2026, and the 1.2 million ending at 11,661,234 on 22
November 2020. Producers and gas prices are from the last million of each. Every one of the
999,999 difficulties checked in each sample is what ETC's rule gives from the parent block, with
no gap and no duplicate, and all 4,999 buckets of 200 blocks also held from a node's headers
match the 2026 copy.

|                                             | July to December 2026 | June to November 2020 |
| ------------------------------------------- | --------------------- | --------------------- |
| Block time                                  | 13.53 s               | 13.03 s               |
| Largest rise of the index over a notice     | +14%                  | +87%                  |
| Largest fall of the index over a notice     | −14%                  | −34%                  |
| Standard deviation of its log over a notice | 3.8%                  | 14.0%                 |
| Weekly swing left in the mean of a day      | 0.15%                 | 2.5%                  |
| Largest producer, share of blocks by month  | 44% to 65%            | 21% to 40%            |
| Its blocks at a multiple of 9 seconds       | none                  | 7.9%                  |

- **The margin lines were sized on a calm half year.** 2020's moves were about four times as
  large. That was a smaller chain with other miners, before the Merge of September 2022 brought
  it Ethereum's, so it shows what the rule allows and is a poor guide to what to expect. What
  that does to a position is in [mechanism.md](mechanism.md) section 8.
- **Neither half year shows anything that predicts the index after its notice.** Four years do:
  see below.
- **The hours of the daily cycle move.** The dip at 16:00 to 18:00 UTC belongs to November and
  December. From August to October hashrate was low from about 04:00 to 18:00 and jumped at 19:00
  to 20:00; July had almost no dip. In 2020 the low was at 13:00 to 16:00 from September on. A
  mean over the whole day does not need to know the hours.
- **Weekdays and weekends looked alike in this half of 2026.** The month's finding that the dip
  was twice as deep on weekdays does not hold over the half year. In 2020 hashrate was about 5%
  higher at weekends, and over four years there is a weekly pattern that half a year was too
  short to show (below).
- **The cause is not settled.** No weekday pattern speaks against a working-day tariff, and there
  is no clean one-hour shift when clocks change. But the largest producers changed places in the
  same weeks, so season, clock and producer cannot be told apart.
- **One producer stamps by a rule and had a majority of blocks from July to October 2026.** See the
  trust assumptions below.

### Every block since the Merge

Ethereum's miners moved to ETC in the middle of September 2022, and mining before that is a poor
guide to mining now. The same bucket and timestamp queries were run from 1 September 2022 to 28
December 2026, 10.2 million blocks. "Settled" starts on 1 November 2022, after the arrival.

- **The margin lines hold.** The largest rise of the index over a notice was 24% (September 2025) and over two notices 30% (September 2022). It takes 35% to bring a short from the
  minimum to maintenance and 44% to bring one that has been given notice, and has paid the
  penalty, to close-out. No window of either length got there. In the worst one a short already
  under notice keeps 45% of its notional. This is one history, and it has no example of a large
  producer leaving ([mechanism.md](mechanism.md), section 8).
- **It has not calmed.** The standard deviation of the index's log over a notice was 2.3% to 3.2% by
  quarter in 2023 and 2024, 6.8% in the third quarter of 2025 and 4.0% in the last quarter of 2026.
- **The day of the week pays, and nothing in v0.4.0 stops it.** The mean of difficulty is high
  around Monday and low in midweek in every full year. Trades chosen on earlier years only and
  then scored on 2025 and 2026 took 1.4% to 3.0% of notional a week, each between 2.9 and 4.4
  standard errors from zero. The candidates were 224 combinations of day, length and side; the
  later years were not used to choose. The figures assume the position is matched and leave out
  the price of requests. **Open: the finding is W-1 in the trust assumptions below.**
- **Recent blocks are worth little.** The distance of difficulty from its mean has a slope that
  can now be told from zero, and explains under 1% of the move after a notice. Traded, it earned
  nothing that can be told from zero in any year, averaged over its starting blocks.
- **One stamping habit, three addresses.** Three addresses in turn never stamped a multiple of 9,
  each from about when the last one stopped, with 18% of blocks in September 2022, 73% in April
  2025 and 44% in December 2026. That they are one operator is an inference. At least one smaller
  address had the habit from June to September 2025.

## Trust assumptions

- **The difficulty opcode reports proof-of-work difficulty.** True on ETC and Mordor. The
  constructor refuses to deploy where it does not.
- **Block producers do not move difficulty to be paid for it here.** They can, and nothing in the
  contract stops them; this assumption is not one to rely on, and `maxOpenInterest` is what a
  side can lose when it fails.
  - _Timestamps._ A producer that stamps its blocks by a rule shifts where difficulty settles
    for the same hashrate, at no cost: with 30% of blocks, 7% to 13% of the index one way, and it
    mines more blocks while it does. A position requested a notice before it starts or stops is
    active for the move. In the replay it takes 6.4% of its notional starting and 7.8% stopping,
    from the side it faces (review of v0.4.0, H-1). Hedgers who mine are made whole by their own
    blocks; whoever holds a position without hashrate behind it is not. It shows in the headers
    as timestamp differences that are multiples of 9 too often, by producer. ETC's largest
    producer does the reverse: from July to December 2026 none of its 563,275 blocks (within a
    minute of their parent) was at a multiple of 9, and 16.7% were one second under, against
    about 9% for others. That holds difficulty 2% to 3% above where it would settle, and it is
    that producer's to stop. If it stamped multiples of 9 instead, the index would rise 14% at
    its share in December (model; [mechanism.md](mechanism.md), section 4).
  - _A pause._ 30% of the network stopped for 300 blocks lifts the mean 2.0% (one block's
    difficulty, which v0.3.0 used, 8.2%). It costs the margin on the revenue not mined, less the
    miner's share of the blocks made up afterwards: it pays above about
    `6,400 × (margin − share)` block rewards of notional, and at any size for a miner whose
    margin is no larger than its share (review of v0.4.0, M-2).
  - A side's limit, in block rewards, is `86400 × unitHashrate × maxOpenInterest / difficulty`;
    the draft limit for ETC was 414 block rewards, about 680 coin, at block 25,983,750. One
    change of stamps by a 30% producer takes at most 47 to 88 coin from a full side at that limit.
    A block producer also orders the transactions in its block, and its stamp on a block that is
    read moves that reading by at most 2/2048, 0.003% of the index. With thin network hashrate
    (Mordor) all of this is cheap; do not read anything into testnet prices.
- **W-1, open: nobody times positions to the day of the week.** They can, and are paid 2% to 3%
  of notional a week by the side that holds through it, on 2025's and 2026's blocks. The notice
  does not help, because the calendar is known further ahead than any notice, and funding is far
  too small. This has to be answered in the contract before a deployment that holds funds of
  value ([mechanism.md](mechanism.md), section 4).
- **No producer uses a majority of blocks against the contract.** One producer had more than
  half of ETC's blocks in each month from March to November 2025 and from May to November 2026,
  and 44% in December, by the address its blocks pay. A lasting majority can keep any
  transaction off the chain and undo recent blocks, so it could stop readings, liquidations and
  executions while it lasted. That is a risk of holding anything on the chain. It is listed here
  because the notice and the paid readings both assume that somebody else's transaction gets in.
- **Someone answers to a bounty.** The index is the mean of the readings that were taken, and
  the first call in a bucket is paid `readingBounty` for taking one, out of a pot that requests
  keep topped up. While any request is waiting out its notice every reading is paid in full, so
  the assumption is that at least one account that does not gain from a gap will make a call for
  the bounty, at a gas price that leaves the bounty worth it: about 3 gwei at the draft's 0.0004
  coin. With nobody calling for more than a quarter of the window the market stands still for
  most of a day; with one party calling alone, that party chooses which block of each bucket is
  read and which buckets are left out, worth about half a percent of the index, and whether the
  market stands still, which is worth far more to it when hashrate has just moved (below).
- **A quiet market looks after itself or lapses.** With no request for longer than a notice and
  a window, and on ETC fewer than one every three days over time, the pot runs out and readings
  are a favour. The index can then lapse, and comes back when somebody who wants it, to open a
  position or to liquidate one, calls in 24 buckets.
- **Nobody knows hashrate's future better than a notice ahead.** A miner who plans a large change
  more than `noticeBlocks` out can be positioned for it. The notice covers what block times make
  public, not what an insider knows.
- **Someone executes requests when they fall due.** Every request has paid a bounty to whoever
  executes it, and any call that touches the market executes up to two. If nobody does, a request
  waits, and its owner can execute it in a block of its choosing (below).
- **Someone liquidates.** Below maintenance anyone is paid 5% of a position's notional to give
  notice for it, and it then leaves from the queue. A position that nobody gives notice for can
  fall further, and one left until it is under water is charged to its side when it goes.

## Known limitations

- **The executor chooses the block.** A due request is executed at the index of whichever block a
  call arrives in. Where nobody else executes, the requester can wait for a block it prefers.
  Anyone can take the choice away by executing first and is paid to. Pinned as open in
  `test/HashPerp.review.test.js`.
- **A close is paid at most what its side holds.** It is binding and carries no minimum. If a
  position on the same side is under water when the close is executed, the close can be paid
  short; the remainder is credited to those who stay on the side. Liquidating the position under
  water first avoids it. Pinned in the same file.
- **A close that is due beats a removal.** A liquidation aimed at a position whose own close is
  among the next two due requests reverts, and the position leaves by its close.
- **No way out before the notice, liquidation included.** A position is exposed for at least one
  notice after it becomes active, and two notices pass between a request to open and the earliest
  close. A position below maintenance is given notice, not removed, and rides the move for a
  notice like any other. Only below the close-out margin, 25% of notional, is a position removed
  at once; a short at the minimum reaches it after losing its whole entry notional.
- **A collapse of hashrate still lets a prepared pair in mid-move.** A long and a short held by
  one owner are flat until the short is removed at its close-out margin, where the index has
  doubled from the level at which that leg held only its initial margin. If hashrate falls by
  more than about a third within hours, that happens while difficulty is still catching up, and
  the pair is a long for the rest: up to 26% of a leg's notional when hashrate halves and 51%
  when it falls by 60%, taken from what the longs who were there would have gained and not from
  anyone's margin (mechanism.md, section 5). Holding the pair costs four bounties and the use of
  its margin.
- **A position left under water is charged to whoever is on its side when it goes,** by size,
  including positions that became active after the loss was made and whose requests were binding
  before it. Once a side's pot is empty nobody is paid to remove its positions, and they stay
  matched: they have nothing more to lose and can regain what the index gives back. Both need a
  position to go unliquidated from 85% of notional to nothing. Whoever is about to join a side, or
  is matched against it, has the reason to remove such a position, and can. Pinned in
  `test/HashPerp.review.test.js`.
- **The penalty for notice is paid only by an owner who lets someone else give it.** An owner
  below maintenance who asks to close first pays the price of the request and no penalty, also in
  the same block as a liquidator's call, which then reverts. The position leaves a notice later
  either way, which is what the penalty is for; a liquidator's reward in that band is not certain.
  Removal below close-out always pays.
- **The reader chooses the block.** The first call in a bucket of 200 blocks takes its reading.
  Where nobody else calls, one account picks the block within each bucket and can leave buckets
  out, down to 24 of 32. Leaving out the six hours of highest difficulty leans the index by 0.5%
  (`test/HashPerp.review.test.js`, on the measured cycle), and 0.5% to 0.7% with the choice of
  block as well (`scripts/research/readers.js`). That is enough to put a position that
  is within half a percent of its maintenance line under it; the position is given notice, not
  removed. Beside one caller early in every bucket the same account's calls take no reading.
- **Without readings the market stands still, for 17 hours once it does.** With fewer than 24
  readings in the window nothing can be opened, executed or liquidated and nothing accrues;
  closes can be requested, margin added, balances deposited and withdrawn. A position under water
  then stays, and one whose close is due waits. An unread bucket cannot be read later, so eight
  of them cost nothing and the ninth, 6 h 45 min without a call, stops the index for 17 h 15 min
  whatever is done afterwards; a week's silence costs the same. `ready` is still true during the
  bucket that decides it. The first call with an index settles the whole gap at once, and every
  position that crossed its maintenance line meanwhile can be given notice in that block.
- **A market's only reader could stop it when that paid.** It leaves one more bucket unread
  after seeing which way the mean is about to move, and its own due request, or anyone else's,
  waits 17 hours for an index that has moved. Replayed: a long due to close just after hashrate
  fell 20% ends 21.2% of notional ahead instead of 1.0%, paid by the short it faced
  (`test/HashPerp.standstill.test.js`). One call from any other account in any of those nine
  buckets ends it, and since the review that call is paid: the request that is waiting has put
  a bounty in the pot for every one of those buckets. It still takes somebody to collect it.
- **During a standstill only the owner can give notice.** `liquidate` reverts and `requestClose`
  does not, so an owner who sees that its position will be below maintenance when the index
  returns asks to close and pays no penalty (`test/HashPerp.v04.notice.test.js`). Refusing the
  request would take away the one thing an owner can always do. Open; with readings paid for, a
  standstill needs a market with nothing waiting in it.
- **A producer's timestamps move the index at no cost to it,** 7% to 13% with 30% of blocks, and
  a position timed to the change is paid for it (`test/HashPerp.timestamps.test.js`). A property
  of ETC's difficulty rule, bounded here only by the open interest limit. Open.
- **A call that reverts takes no reading.** A keeper that only calls `liquidate` does not bring
  back an index; `poke` does.
- **Views when there is no index.** `getIndex`, `getMark`, `getFundingRate` and every preview
  return figures at the last index there was, at the current block's reward, and report no
  position as `liquidatable`. `getMarket().ready` says whether there is an index now, and
  `readings` how many the window holds, counting the one a call in this block would take.
  `dueRequests` counts by the notice alone.
- **The index is half a day behind difficulty,** which is hours behind hashrate. A hedge on it
  tracks what a day of mining paid, not what this hour pays.
- **Views do not execute the queue.** While `dueRequests()` is not zero, `getMarket`,
  `getFundingRate` and `previewPosition` describe the market before those requests are executed.
- **Cycles longer than a day are not averaged out.** The window removes the hour of the day. A
  weekly pattern passes through it, 1.2% to 3.3% from high to low in the full years since the
  Merge, and a position timed to it is paid (W-1).
- **Events public more than a notice ahead** are not in the index until they happen. Positions
  requested before such an event are paid by whoever is still on the other side.
- **A quiet market settles late.** Profit, loss and funding move when the contract is touched.
  The first call after a long silence settles the whole move at once, and funding for the silence
  is charged at the index it began with. A difficulty move that nobody accrued before an era
  boundary is settled at the new era's reward, four fifths of what it would have been.
- **A position has exposure only while matched;** exposure on the heavier side floats, and funding
  is what the heavier side pays for it.
- **Losses beyond a liquidated position's margin, and the bounty for removing it, are borne by the
  rest of its own side,** including when the liquidator is the position's owner.
- **Margin follows the current index.** A long that is not fully matched can fall below
  maintenance as the index rises, without having lost anything. A position the index outran
  during its notice becomes active below its requirement and can be liquidated at once.
- **One account can fill a side, or both.** The open interest limit counts waiting positions, so
  an account can take a side's whole allowance for the cost of locked margin and bounties. Holding
  both sides at the limit is a flat position that pays no funding: it costs four bounties and the
  use of three times one side's notional.
- **The queue can be padded.** Requests ahead of yours must be executed first. Each costs its
  sender a bounty paid to the executor and cannot fail or be reordered; a hundred execute in
  under two million gas.
- The index excludes fees and uncle rewards.
- No partial close, no partial liquidation, no transfer of positions.
- `getPositions` and `getRequests` enumerate; a production interface needs an indexer.
- Mordor's notice of 300 blocks and window of 150 are functional-test settings: they leave most
  of a move to whoever asks first, and the window carries the hour.

## Gas

Every state-changing call first brings the market forward to the current block, once per block,
and every call but `deposit` and `withdraw` then executes up to two due requests.
`eth_estimateGas` runs against the latest block, so it can leave both out: the accrual when the
contract was already touched in that block, the requests when they fall due a block later.
`test/HashPerp.gas.test.js` measures what each adds:

- Accrual: 31,000 to 45,000 gas in a running market, 78,000 the first time value moves between the
  sides of a new one (91,000 was seen on Mordor with v0.1.0). The test fails above 130,000.
- A request: 49,000 gas to make a position active, 46,000 to close one, 13,000 for the close of a
  position already liquidated, after refunds. Before refunds, which is what a gas limit has to
  cover, the two dearest requests there are (the first position on each side of a new market,
  executed by an account with no balance) need 202,000 together. The test fails above 110,000 a
  request either way.
- A queue of 100 due requests executes in 1.95 million gas, under 18,000 a request once the
  storage they share is warm. ETC's block gas limit is 8 million.
- A reading: 15,000 gas for the first call in a bucket, 30,000 when it is paid for and 47,000
  when the caller had no margin balance. After buckets with no call it also looks at one stored
  reading for each: 117,000 in all after 31 of ETC's 32, and nothing more after 32. The test
  fails above 54,000 and 135,000. The largest window the constructor accepts, 256 readings,
  costs 846,000 at its worst.
- A call that does nothing but take a paid reading, `poke(0)`: 109,000 to 131,000 gas in all,
  the most for a caller with no margin balance. The test fails above 150,000. This is the
  figure the reading bounty has to cover.
- A request that fills an empty readings pot costs 20,000 more than one that finds it full,
  and `fundReadings` costs 64,000, or 81,000 into an empty pot. The tests fail above 25,000 and
  95,000.

Position count and queue length change none of these. A transaction that runs out of gas costs its
fee and moves nothing else.

The dapp sets its own limit of `estimate × 1.2 + 300,000 + 110,000 × requests`, where `requests`
is 2 for an ordinary call and `n` for `poke(n)`; the 300,000 is 150,000 for an accrual and
150,000 for a reading the estimate did not see. Anything else that sends transactions must do the
same; see [Integrating](../README.md#integrating).

## Before real funds

The checks above are evidence that the contract does what [mechanism.md](mechanism.md) says. They
are not evidence that the mechanism is safe to put money behind, and they do not replace review by
someone who did not write it. Before a deployment that holds funds of value:

1. **An independent audit.** Everything here was written and checked by the same author.
2. **An answer to the day of the week (W-1).** v0.4.0 should not hold funds of value without
   one. The margin lines were checked against every block since the Merge and hold.
3. **A capped launch.** The contract has no owner and no pause. `maxOpenInterest` bounds each
   side's open interest for the life of a deployment, and is the whole of what a side can lose to
   a producer that moves difficulty (trust assumptions). The draft value for ETC is a placeholder
   to be set against that: ETC's largest producer already stamps by a rule and has had more than
   the 30% of blocks the finding was sized on. Raising it is a new
   deployment at a new address.
4. **A keeper, and more than one.** Someone must call in every bucket of the index's window,
   early in it, so that the index has its readings and nobody chooses them or stops them: 32
   calls a day on ETC. They are paid for while requests come at least every three days, and it
   has to be somebody other than the party that gains from a gap. Someone must
   run `poke(n)` when requests fall due, give notice for positions
   below maintenance and remove those below close-out; the bounties pay for all three, but only if
   somebody is there to collect them. Removal is the one that cannot wait: a position at its
   close-out margin covers a further rise of a fifth in the index and no more.
5. **The open items above, accepted.** They are properties of the design, not defects in the code.

## Reviews

Adversarial reviews have been run of every version: one of v0.1.0, three of v0.2.0 as it
changed, those of v0.3.0 and those of v0.4.0 below, each by a reviewer that had no part in
writing the code and each with a runnable proof of concept for every finding. All were
commissioned by the author with the author's tooling. None replaces a third-party audit.

None found a defect in arithmetic, accounting, access control or re-entrancy: no way to make the
contract insolvent, to strand funds or to take principal. Each found weaknesses in the mechanism,
and each fix was the next review's subject. `test/HashPerp.review.test.js` replays the attacks
that have been fixed, at the parameters in `scripts/deploy/params/etc.json`, and requires that
they no longer pay; it also pins those that are open.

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

### Reviews of v0.3.0

v0.3.0 does not repair what the reviews of v0.2.0 left open. It removes what they attacked: there
is no average to lag (the second review's M-2), no fee for anyone to be paid (the third review's
M-1), and a trade asked for on a public trend is executed a notice later (H-1; replayed, the
attacker ends 0.15% of notional behind where v0.2.0 left it 18.4% ahead).

Two reviewers then took v0.3.0 as first written, one as a trader, miner and keeper looking for
value, one reading the code for states it should not reach. The second found no way to break the
solvency identity, the position list or the queue, to strand a wei, or to make `poke`, `withdraw`,
a due close or a liquidation revert, at sizes near 1e30, margins near 2^128, funding of 100% a
block, any difficulty and gaps of a billion blocks. The first found the mechanism's remaining gap.

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Since                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M-1 | **Liquidation was an exit without notice that an owner controls.** A long and a short of equal size are no position; the short, brought next to its maintenance line by removing margin while the index was low, was liquidated by its owner as hashrate fell, and the pair was a long for the rest of the move: 11.5% of a leg's notional on a 20% fall of hashrate (6.4% when a keeper took the penalty), and 31.5% on a halving with no preparation at all. The longs who were there lost half their gain. | **Fixed for falls of hashrate up to about a third; open beyond.** A liquidation below maintenance gives notice and removes nothing; a position is removed at once only below a close-out margin of 25% (mechanism.md, section 5). Replayed: −0.002% and −5.1% for the prepared pair on a 20% fall; −0.12%, −0.05% and −0.003% for the unprepared pair on falls of 50%, 40% and 30%. A prepared pair is still closed out mid-move when the index doubles from where its short leg was set: up to +9.9% of a leg's notional on a 40% fall and +26.3% on a halving, out of the other longs' gain. Pinned. |
| M-2 | **A miner can move the index its own close settles at** by pausing hashrate for the last blocks of the notice: 8.2% for 30% of hashrate over 300 blocks, at the cost of about 123 block rewards.                                                                                                                                                                                                                                                                                                              | Open, and not closable in code short of settling on an average. Bounded by `maxOpenInterest`; see the trust assumptions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| L-1 | **A side emptied or left in deficit charges whoever joins it.** A position left under water is charged by size to the positions on its side when it goes, the bounty with it, including one that became active after the loss; and once the pot is empty nobody is paid to remove it.                                                                                                                                                                                                                         | Open; needs a position unliquidated from 85% of notional to nothing. Pinned, and the comment that said otherwise corrected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| L-2 | **One block's difficulty decides a liquidation.** A producer's timestamp is worth a 2048th or two in its own block, enough to put a position that close to its line under it.                                                                                                                                                                                                                                                                                                                                 | Open. It now costs the position a penalty and a notice, not its place.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| L-3 | **Both sides of the limit can be held flat** for four bounties, with no exposure and no funding, for as long as the owner likes.                                                                                                                                                                                                                                                                                                                                                                              | Open; see the known limitations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| I-1 | Views bring accrual forward but not the queue.                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Documented on the views and in the README.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| I-2 | The constructor accepts parameters that make a dead or unsafe market: a limit below the dust floor, no bounties, a penalty equal to maintenance.                                                                                                                                                                                                                                                                                                                                                              | The deployment script refuses them; the constructor checks arithmetic only, and says so.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Ideas the first reviewer tried that did not pay: stuffing the queue to delay a close (a request
costs more gas to make than to execute, and pays its executor); farming or starving bounties;
the era boundary; making a binding request a no-op; liquidating oneself above maintenance; wash
size to farm or flip funding; sandwiching an activation or a close; choosing the accrual sample;
rounding and dust.

### Review of the liquidation rule

The fix for M-1 was written after those two reviews, so a third reviewer took it alone: the
accounting of a notice, liveness of the queue behind it, and whether it leaves any cheaper way
out. Nothing above low. The solvency identity and each pot against its positions held through a
notice with equity above the pot, with the pot nearly empty, on a partly exposed position with
funding owed and across an era boundary; a due close of a position given notice cannot revert;
the views agree with the call.

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                           | Since                                                                                                                                                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| L-1 | **A notice could itself put a position below its close-out margin.** The penalty and the price of the request were taken without regard to where that left the position. One within the penalty of the line could be given notice and removed in the same block: two penalties for a liquidator, and for an owner with a second account a way out on the day from 30% of notional instead of 25%. | **Fixed.** The bounty for a notice is at most what the position holds above its close-out margin after paying for its request; a position that cannot pay for the request and stay at the margin is removed, and one that is closing is removed only below the margin itself. Replayed at four index levels in `test/HashPerp.review.test.js`.                           |
| L-2 | **The figures given for the pair assumed a keeper took the penalty for the notice.** The owner's second account can give it, or the owner can ask to close the leg before it reaches maintenance.                                                                                                                                                                                                 | The figures above and in mechanism.md are now the pair at its best. The limit is the same in kind.                                                                                                                                                                                                                                                                       |
| I-1 | The suite that checks that nothing changes within the notice never liquidates; the differential run reached few notices and none that paid less than the penalty; the model mirrors the contract's liquidation line for line; the fuzzing handler tolerated L-1; one boundary test depended on the order of the files.                                                                            | The differential run now aims at positions between their margins and fails if no notice pays less than the penalty; the fuzzing handler requires a position to be at or above its close-out margin and not liquidatable after a notice; unit tests cover the bounty at, above and below each limit from the rule as written; the boundary test reads the era it runs in. |
| I-2 | In the last block of an era a position can be given notice that would be above maintenance one block later, when notional steps down by a fifth and its equity does not.                                                                                                                                                                                                                          | Open. The era's block is known years ahead; a position near its line then should add margin or ask to close.                                                                                                                                                                                                                                                             |

### Reviews of v0.4.0

Two reviewers took v0.4.0 as first written, with the index a mean of a day's readings and nobody
paid to take them: one for value, as a trader, a block producer and a keeper, and one reading the
new code for states it should not reach. The second compared the ring of readings with a
brute-force reference over ten window shapes and the contract with the model at difficulties of
0, 1 and up to 2^256 − 1, and found no way to break the ring, the accrual across a standstill or
the solvency identity. Its tests are in the suite (`test/HashPerp.v04.*.test.js`, and the
extreme run of the differential test). The first found what the mean had cost.

Economic review:

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Since                                                                                                                                                                                                                                                                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H-1 | **A block producer's timestamps move difficulty at no cost to it.** ETC's rule divides the seconds between two blocks by 9 and drops the remainder. A producer that stamps its own blocks so that nothing is dropped settles difficulty 7.4% lower with 30% of blocks and 13.7% lower using the 15 seconds ahead that nodes accept, and mines more blocks meanwhile. A position requested a notice before the change took 6.4% of its notional as the producer started and 7.8% as it stopped (`test/HashPerp.timestamps.test.js`). True of any index made from difficulty, v0.3.0's included. | Open. Nothing in a contract can see it. `maxOpenInterest` is what a side can lose, and is to be set as that. Whether any producer on ETC stamps this way has been asked of the chain's headers.                                                                                                                                                    |
| M-1 | **A market's only reader could stop it when that paid.** An unread bucket cannot be read later, so the ninth of a day, 6 h 45 min without a call, stops the index for 17 h 15 min whatever is done afterwards. A reader with a close due just after hashrate fell left one more bucket unread and ended 21.2% of notional ahead instead of 1.0% (`test/HashPerp.standstill.test.js`).                                                                                                                                                                                                          | **Answered.** Readings are paid for out of what requests pay: a request puts a bounty in the pot for every bucket of its notice and of a window more, and the first call in a bucket takes one. While anything is waiting to be settled, each bucket the reader leaves is paid to whoever reads it. A market with nothing waiting can still lapse. |
| M-2 | **A pause costs a miner its margin less its share of the blocks made up, not the revenue.** It pays above a notional of about `6,400 × (margin − share)` block rewards, and at any size once the margin is no larger than the share. The figure of 6,000 block rewards given before was wrong.                                                                                                                                                                                                                                                                                                 | Documented; the open interest limit is sized against it (mechanism.md, section 8).                                                                                                                                                                                                                                                                 |
| L-1 | Nobody was paid for a reading; executors were paid without having to read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | **Fixed** with M-1. An executor takes its bucket's reading on the way and is paid for both.                                                                                                                                                                                                                                                        |
| L-2 | After a standstill everything moves in one block, at a bucket known hours ahead: every position that crossed its line can be given notice at once.                                                                                                                                                                                                                                                                                                                                                                                                                                             | Open; documented.                                                                                                                                                                                                                                                                                                                                  |
| I-1 | A call that reverts takes no reading, so a keeper that only liquidates never brings an index back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Documented, and the views no longer invite it (below).                                                                                                                                                                                                                                                                                             |
| I-2 | The era rebase leaves hashrate's own response to the step tradeable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Open; the step is known years ahead and the response is a matter of days.                                                                                                                                                                                                                                                                          |
| I-3 | Figures in this document: 0.45% for the pause's effect on the mean (2.0%), and "as much again" for the reader's choice of block (0.5% to 0.7% in all).                                                                                                                                                                                                                                                                                                                                                                                                                                         | Corrected.                                                                                                                                                                                                                                                                                                                                         |

Tried and found not to pay: asking after hashrate has fallen; timing the hour of the day; pausing
only before the blocks that are read; rented hashrate at a premium of 5%; choosing the bucket
boundary; racing a keeper for the reading.

Code review:

| #   | Finding                                                                                                                                                                                                                                                                                              | Since                                                                                                                                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L-1 | **During a standstill only the owner can give notice.** `liquidate` reverts for want of an index and `requestClose` does not, so an owner who sees its position will be below maintenance when the index returns asks to close and pays no penalty (`test/HashPerp.v04.notice.test.js`).             | Open. The alternative is to refuse a request to close, the one thing an owner can otherwise always do. With readings paid for, a standstill needs a market with nothing waiting in it.                         |
| L-2 | **Views misled while there was no index.** `liquidatable` was true where `liquidate` reverts; after an era boundary the index, notional and maintenance were shown at the old reward, a quarter too high.                                                                                            | **Fixed.** Nothing is `liquidatable` without an index, and the last index is reported at the current block's reward (`test/HashPerp.v04.views.test.js`). `dueRequests` counts by the notice alone and says so. |
| I-1 | **Four changes to the new code that the suite let through:** a zero difficulty counted as a reading in a ring of several slots, the era rebase skipped after a long silence, the guard for a slot never written, and a tie in rounding. The mutation gate still held the previous version's figures. | The reviewer's test for each is in the suite, the harness can report a difficulty of zero, and the gate's figures are this version's.                                                                          |
| I-2 | A `readingBlocks` near 2^256 reverted with a panic and not `InvalidParams`; `minReadings` equal to the window, or to one, deploys.                                                                                                                                                                   | The first is fixed. The deployment script refuses `minReadings` below 2; a window that needs every reading is a parameter set to avoid, and is pinned in `test/HashPerp.v04.params.test.js`.                   |

Paid readings were written after both reviews, and a third reviewer took that change alone,
code and economics. No Critical or High. The identity held after every step; a reading is
paid once a bucket, never to a call that reverts and never for a zero difficulty; the
guarantee held at its tightest shape (a window of one reading, a notice that is not a multiple
of the bucket, a request in a bucket's last block); the liquidation rule was exact one wei
either side of each line; the pot could not be drained or starved.

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                | Outcome                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M-1 | The payment works only if someone collects it, and 0.0003 coin is thin: a paid reading costs about 110,000 gas, not the 12,000 the documents gave (which was the increment). With nobody collecting, the sole-reader replay ends as before, +21.24% of notional against +0.98%. One collector ends it. Suspected, by arithmetic: outbidding collectors that bid up to the bounty for nine buckets costs about 40 coin. | Open, and a parameter: the documents now give the whole-call gas and the gas price the draft bounty is worth collecting at, and say what a larger bounty costs ([mechanism.md](mechanism.md) section 8). The draft is 0.0004 coin since gas prices on ETC were measured. Letting unread bounties roll over to the next reader was proposed and left out: it pays a lone keeper to stay away (section 7). |
| M-2 | The change was not carried through: 26 replay tests still sent the execution bounty alone and failed, and the README, dapp and ABI described the old price.                                                                                                                                                                                                                                                            | Fixed. The reviewer worked on a snapshot taken before the tests and the dapp were finished; the suite it found red is the one this pipeline runs.                                                                                                                                                                                                                                                        |
| L-1 | Every request added 98 bounties to the pot whatever it held, and the pot pays 32 a day: ten requests left thirty days of readings in it, and an active market's pot grew without limit.                                                                                                                                                                                                                                | Fixed: a request tops the pot up to 98 bounties and pays the difference, so requests pay between them what readers were paid.                                                                                                                                                                                                                                                                            |
| L-2 | With the price of a request in the close-out rule, a position at the 0.5-coin floor that is not closing is removed at once at 27.5% of notional, not 25.2%; a notice at the floor costs 11.3% of notional.                                                                                                                                                                                                             | Documented in section 5. It is a property of small positions: the request a notice queues has to be paid for by the position.                                                                                                                                                                                                                                                                            |
| L-3 | With the index lapsed, the account that wants it back cannot pay for its readings: `requestOpen` reverts without an index, and it made 24 unpaid calls over 17 hours.                                                                                                                                                                                                                                                  | Fixed: `fundReadings()` lets anyone add to the pot.                                                                                                                                                                                                                                                                                                                                                      |
| I   | The liquidation rule's use of the full price, and who is credited for a reading, were pinned only by the model and the fuzz harness; part payment of a reading was unreachable; one imported test depended on the order tests ran in.                                                                                                                                                                                  | Fixed: unit tests pin both, `fundReadings` makes part payment reachable and it is tested, and the test no longer depends on the block height it starts at.                                                                                                                                                                                                                                               |

## Reporting

Please report vulnerabilities privately through GitHub's "Report a vulnerability" on this
repository, not in a public issue.
