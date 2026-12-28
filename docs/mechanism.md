# Mechanism

This document states what the contract does and why, including where it departs from a textbook
perpetual. It describes v0.4.0. The contract source is the authority; section names below match its
comments.

Figures marked "model" come from `scripts/research/assumptions.js`, which simulates ETC's
difficulty rule with random block times. They are not measurements of the chain. Figures marked
"headers" come from 200,001 ETC block headers, blocks 25,783,750 to 25,983,750, 31 days. Figures
marked "chain" come from two longer samples, 1.2 million blocks to 28 December 2026 and 1.2
million to 22 November 2020, before Ethereum's miners moved to ETC at the Merge of September 2022. Figures marked "since the Merge" come from the 10.2 million blocks from 1 September 2022
to 28 December 2026 ([security.md](security.md#against-the-chain)). Figures marked "replay" come
from `test/HashPerp.review.test.js`, which runs the contract itself at ETC's parameters.

## 1. Index

```
era(n)        = (n − 1) / eraLength                      ECIP-1017
blockReward   = 5 coin × (4/5)^era                       one truncating division
index         = 86400 × unitHashrate × blockReward × mean(1 / difficulty)
```

A miner with hashrate `h` finds a block with probability `h / difficulty` per second, so expected
revenue per hash is `reward / difficulty`. The target block time cancels. The index is that figure
scaled to one unit of hashrate (`unitHashrate` hashes per second) for one day, in wei. The mean is
over readings of the `DIFFICULTY` opcode taken across the last day or so; the reward is this
block's.

**What is in it.** The base subsidy only. Transaction fees and uncle rewards are not readable from
the EVM and are left out. On ETC they are a small share of miner revenue; a miner hedging with this
contract hedges the subsidy component. The index follows difficulty, and difficulty follows
hashrate with a lag of hours (section 4), so the index is not a reading of hashrate in this block.
It is what a unit of hashrate earned a day over the last day.

**The window.** Blocks are cut into buckets of `readingBlocks`. The first call in a bucket reads
that block's difficulty and stores `1 / difficulty` as the bucket's reading. The index is the mean
of the readings in the last `windowReadings` buckets. On ETC that is 32 buckets of 200 blocks:
6,400 blocks, a day at the chain's 13.5 seconds.

```
bucket(n)   = n / readingBlocks + 1                      whole division; what DifficultyRead reports
reading     = round(2^160 / difficulty)                  first call in the bucket, once
index       = round(86400 × unitHashrate × blockReward × mean(readings) / 2^160)
```

A bucket nobody called in has no reading and is left out of the mean. With fewer than
`minReadings` readings in the window there is **no index**: nothing is executed, liquidated or
accrued until calls have brought the count back (section 7). ETC needs 24 of 32.

The mean is of `1 / difficulty` and not of difficulty, because that is what a miner earns: revenue
over a day is the sum over its blocks of `reward / difficulty`. A hedge settled on this index
tracks a day of mining, hour by hour.

**Why a mean, when one block cannot be moved.** ETC's rule sets each block's difficulty from its
parent's:

```
difficulty = parent + (parent / 2048) × k
k          = max((2 if the parent has uncles, else 1) − Δt / 9, −99)
```

with `Δt` the seconds between the two blocks' timestamps and both divisions truncating. One block
moves difficulty by between −4.83% and +0.098%, and a block producer choosing its timestamp moves
that block's by a thousandth at most. v0.3.0 concluded from this that one block's difficulty
needed no average, and used it as the index. The bound holds for a block; the conclusion did not.
(Nor does the bound hold for a producer that stamps all its blocks by a rule: section 4, what
this does not cover.) Two things move one block's index that have nothing to do with who makes
the block:

- **The hour.** Hashrate on ETC follows the time of day. Over a month, difficulty stood 2.2% above
  its daily mean at 01:00 UTC and 3.4% below it at 18:00 (headers), the same in both halves of the
  month. The hours change with the season, and there was such a cycle in five of the six months
  before and in 2020 (chain). That is known a notice ahead. Against v0.3.0 a long that gave every
  notice properly, opened at 01:00 and closed at 18:00 the next day, took 5.1% of its notional in
  41 hours from the positions held through the day (replay).
- **A pause.** A miner with 30% of hashrate that stops for 300 blocks lifts one block's index by
  8%, at the cost of the blocks it did not mine, and a close settled in that block is paid the 8%.

A mean over a whole day carries neither. Every hour is in it once, so it has no hour: across the
same two days of the replay the index moves by less than a hundredth of a percent, and the timed
long ends 0.14% to 0.55% of its notional behind, having paid funding for making its side the
heavier one. The pause moves it 2%, a quarter as far. In general a pause of `T` blocks moves a
mean over `W` blocks about `T / W` as far as it moves one block's index, and costs the same, so
a pause has to be paid for by a position about four times the size (section 8).

**What the mean costs.** It lags. After hashrate changes, difficulty takes hours to follow and the
mean takes a day more to follow difficulty. The notice exists to outlast exactly that, and has to
be longer than the window by enough: two days on ETC (section 4). It has to be read, so somebody
has to call the contract, and whoever calls first in a bucket decides which block is read
(section 4, what this does not cover). And a market left alone for most of a day has no index
until calls have been made.

v0.1.0 and v0.2.0 also averaged difficulty, with an exponential average and no notice, and the
reviews of both found the lag first: the index was known to be about to move and could be traded
at once. The lag is the same here. What differs is that nothing can be traded inside it.

**Era boundary.** The subsidy falls by a fifth at each boundary and the index falls with it in one
block. The step is known years ahead to the block, so it is not a risk that needs a hedge, and
paying anyone for it only rewards whoever arrives last. The contract does not settle it. Profit and
loss for an accrual are measured between two indexes computed with the **same** block reward, the
one in force now:

```
previous = index(reward now, difficulty at the last accrual)
current  = index(reward now, difficulty now)
transfer = matched × (current − previous)
```

Within an era this is the ordinary change in the index. Across a boundary it is the change in
difficulty alone. The index itself, and with it notional, margin requirements and the size of a
liquidation bounty, steps down by a fifth; nothing moves between longs and shorts because of it.
One consequence: a change in difficulty that had not been accrued when the boundary passed is
settled at the new reward, four fifths of what it would have been a block earlier. Any call in the
last block of an era removes the gap.

## 2. Counterparty: skew-scaled, pari-mutuel

There is no order book, no liquidity pool and no insurance fund. Each side has a pot holding the
margin of its active positions plus everything the side has won and minus everything it has lost.

```
matched        = min(longOI, shortOI)
exposed size   = size × matched / (open interest on the position's side)
```

Open interest (`OI`) is the sum of the sizes of a side's **active** positions. A position that has
been requested and is still waiting (section 4) is not in it. When the index moves by `Δ`,
`matched × Δ` moves from one pot to the other, capped at the paying pot. Each side's share is
tracked with a per-size accumulator; a position's equity is its margin plus
`size × (acc − entryAcc)`.

Consequences worth knowing before trading:

- **A lone position has no exposure.** A hedger who is the only short is not hedged.
- **Exposure on the heavier side floats.** It is diluted when others join that side and grows when
  they leave. A miner who needs a fixed hedge ratio must watch the matched fraction.
- **Pro rata, not first come first served.** A participant on the heavier side can claim a larger
  share of the match by opening more nominal size. Doing so locks initial margin on the whole
  nominal size, takes a notice, and pushes skew and so the funding rate the whole side pays towards
  the cap. Nothing else prices it: there is no fee for taking a share of the match (section 4).

## 3. Mark and funding

With no trades there is no traded price to average. The mark is synthetic:

```
skew     = (L − S) / (L + S)                                active open interest only
premium  = premiumScale × skew
mark     = index × (1 + premium)
rate     = clamp(fundingK × premium, ±fundingCap)          per fundingIntervalBlocks
payment  = rate × matched × index × elapsed / interval     heavier side → lighter side
```

Nothing is settled at the mark. It is a published figure, and the skew behind it sets the funding
rate.

Funding accrues block by block on the **matched** size. Charging the heavier side on its full
nominal size would let a dust position on the empty side collect funding on someone else's entire
unmatched position; charging on matched size keeps the rate per unit of exposure at or below the
cap for both payer and receiver. No funding moves while one side is empty.

Open interest changes only inside a call, after that call has accrued, so the rate over the
elapsed blocks is exact. The index used for those blocks is **the one the period began with**: the
index at the last accrual, taken at this block's reward. A period ends in whichever block next
calls the contract, and the caller chooses that block. Charged at the index the period ended with,
funding for every block before it would follow that choice. Charged at the index the period began
with, the amount owed for a stretch of blocks is fixed before anyone decides to end it.

Funding is what pays the scarce side to show up. It is deliberately small next to the index's own
moves: at the default parameters the most the heavier side pays is 1% of matched notional per
interval of about a day.

## 4. Notice

Nothing is opened or closed at the index of the block that asks. A position is **requested**, and
becomes active `noticeBlocks` later at the index of the block that executes the request. A close is
requested the same way and happens `noticeBlocks` later, at the index of that block.

**Why.** Difficulty follows hashrate slowly. After hashrate changes, block times change at once and
anyone can read them, but the rule moves difficulty by a thousandth a block at most, so the index
takes hours to finish a move whose direction is public from its first minutes. A trade at the
current index is then a trade on public information against whoever is already in the book. The
table shows how much of the index's move is still to come for a trader who sees the change in
hashrate by block 100, asks then, and is executed after a notice of `D` blocks (model, expected
path without noise):

| Hashrate | Whole move | D = 0   | 270     | 1,640   | 3,300  | 6,600  | 13,200 |
| -------- | ---------- | ------- | ------- | ------- | ------ | ------ | ------ |
| × 0.5    | +69.31%    | +62.63% | +48.40% | +15.67% | +4.60% | +0.44% | 0.00%  |
| × 0.8    | +22.31%    | +20.62% | +16.71% | +6.03%  | +1.83% | +0.18% | 0.00%  |
| × 0.9    | +10.54%    | +9.78%  | +8.01%  | +2.98%  | +0.92% | +0.09% | 0.00%  |
| × 1.1    | −9.53%     | −8.91%  | −7.43%  | −2.91%  | −0.91% | −0.09% | 0.00%  |
| × 1.2    | −18.23%    | −17.10% | −14.36% | −5.74%  | −1.83% | −0.18% | 0.00%  |
| × 2.0    | −69.31%    | −65.98% | −57.51% | −26.38% | −9.04% | −0.93% | −0.01% |

Moves are logarithmic, and the index moves opposite to difficulty. The gap between difficulty and
its new level falls to 1/e in 1,318 blocks after hashrate falls by 20% and in 1,513 blocks after
it rises by 20%. That table is for one block's difficulty. The index is the mean of the last
6,400 blocks of it, which is a day further behind, so the notice has to be a day longer to leave
the same (model, same trader):

| Hashrate | D = 6,600 | 9,900  | 13,200 | 16,500 |
| -------- | --------- | ------ | ------ | ------ |
| × 0.5    | +9.89%    | +0.87% | +0.08% | +0.01% |
| × 0.8    | +3.70%    | +0.35% | +0.03% | 0.00%  |
| × 1.2    | −3.44%    | −0.35% | −0.03% | 0.00%  |
| × 2.0    | −15.36%   | −1.77% | −0.18% | −0.02% |

ETC's notice is 13,200 blocks, a little over two days. With the notice of a day that v0.3.0 had,
a twentieth of the move would be on offer to whoever asked first.

The same holds without any shock. At constant hashrate, difficulty wanders around its equilibrium
with a standard deviation of 1.94% and is pulled back to it (model). Somebody who knows where
equilibrium is can take the side difficulty will revert to. Held for 6,600 blocks, that trade gains
on average, as a share of notional:

| Notice `D` in blocks             | 0      | 32     | 270    | 1,640  | 3,300  | 6,600   |
| -------------------------------- | ------ | ------ | ------ | ------ | ------ | ------- |
| Trader who knows hashrate        | 1.553% | 1.506% | 1.263% | 0.415% | 0.148% | −0.022% |
| Trader with the chain's own data | 0.862% | 0.837% | 0.682% | 0.165% | 0.100% | −0.000% |

The second row is a trader who uses only what the chain records: the move of difficulty over the
last 1,640 blocks, with the direction to trade fitted on the first half of the simulated path
and scored on the second. With look-backs of 270 and 6,600 blocks the figures at a notice of
6,600 blocks are +0.008% and −0.089%. A day's notice removes the edge on one block's difficulty,
and a notice of minutes removes almost none of it. The headers agree at short range and not at
long: over windows of up to 32 blocks difficulty moved as the model says, and over 1,000 blocks
and more about twice as far, because real hashrate is not constant. On the mean of a day, after
a notice of 13,200 blocks, what recent blocks say is worth little: over the four years since the
Merge, the last day's move and the distance of difficulty from its mean explain less than 1% of
the move that follows, and a trade on that distance earned nothing that can be told from zero in
any year when averaged over its possible starting blocks. The calendar is another matter. It is
known further ahead than any notice, and a position timed to the day of the week is paid for it:
see "The day of the week" below.

**Requests.** `requestOpen(isLong, size, margin)` checks the margin against the index of its own
block (section 5), takes the margin and the price of the request from the caller's balance and
stores the position as not yet active. `requestClose(id)` takes the price of a request and
marks an active position as closing. Each adds an entry to one queue. The price of a request
is its `executionBounty`, held for whoever executes it, and whatever the readings pot is short
of a `readingBounty` for every bucket of a notice and of one window more (section 7). That is
`REQUEST_PRICE` at most, when the pot is empty, and the execution bounty alone when an earlier
request has just filled it. `getMarket().requestPrice` is what a request made in the current
block pays.

- **Binding.** A request cannot be withdrawn, and it carries no limit on the index or on what a
  close pays. A request that could be dropped or bounded would be an option on what the notice
  period reveals: ask early, and keep the request only if the trend holds.
- **First in, first out.** The notice is the same length for every request, so requests fall due
  in the order they were made, and they are executed in that order only. Nobody can execute a
  request ahead of an older one.
- **Executed by any call that touches the market.** `requestOpen`, `requestClose`, `addMargin`,
  `removeMargin` and `liquidate` each execute up to two due requests (`REQUESTS_PER_CALL`) before
  they do their own work. `poke(n)` executes up to `n` and does nothing else. `deposit` and
  `withdraw` execute none.
- **At the index of the executing block.** Not the index of the block the request fell due in. A
  request executed late is executed at the later index.
- **For a bounty the requester paid.** Each executed request credits `executionBounty` to the
  account that sent the executing call. The contract holds the bounties of queued requests until
  then (section 6).

**No margin check at activation.** Margin is checked when the position is requested and not again
when it becomes active. Execution therefore has no condition that can fail, and a request at the
head of the queue cannot block the requests behind it. A position whose margin the index outran
during the notice becomes active all the same and can be liquidated from its first block
(section 5).

**A waiting position.** Between the request and its execution the position is on no side. It has
no exposure, pays and receives no funding, is in neither side's open interest and cannot be
liquidated. It is worth its margin. Its owner can add margin to it. Margin cannot be removed from
it and its close cannot be requested until it is active (`NotActive`).

**A closing position.** A position whose close has been requested keeps its full exposure and pays
and receives funding until the close is executed. A hedge that is to end on a given day has to be
given notice the day before. If the position falls below its close-out margin during the notice
it is removed (section 5); its close request stays in the queue, and executing it does nothing and
still pays the bounty.

**A close that is due comes first.** `liquidate` executes up to two due requests before it looks
at its target. If the target's own close is one of them, the position is closed and there is
nothing left to remove: the call reverts with `UnknownPosition`, and the close it executed is
undone with it. The position then leaves when any other call executes the request, by its close
and without a penalty. The owner asked a notice ago and that request stands.

**No fees between positions.** The only payments between accounts are profit and loss, funding,
the liquidation bounty and execution bounties. v0.2.0 charged an entry and an exit fee on the
exposure a trade added, took or removed, plus a "lead" meant to price the catch-up of its averaged
index. They were there because a trade at the current index was a trade at a price known to be
about to move. Each rule became something to attack:

- The lead measured the average against the current block's difficulty, not against where
  difficulty was heading. A long opened 100 blocks after hashrate fell by 20%, against a lone
  short, paid the lead and the fee and still ended 18.4% of its notional ahead (first review of
  v0.2.0, H-1).
- Fees were paid to whoever was on the receiving side at the moment they fell due. An account that
  opened beside two positions leaving opposite sides in one block was paid by both: 0.75% of the
  smaller leaver's notional, and up to 11.1% when both exits were liquidations it called itself
  (third review of v0.2.0, M-1).

The notice removes the trade the fees were pricing, so the fees are gone and with them the bounds
a caller had to pass (`maxFee`, `minPaid`, the index band). `test/HashPerp.review.test.js` replays
both findings. In the first, with ETC's parameters and difficulty on the expected path of the rule,
the index rises 25.0% in all, and all of it after the attacker asks; 0.04% is left when the
attacker's position becomes active, and the attacker ends 0.5% of notional behind after two
bounties and the funding its side paid. With the notice cut to 6,600 blocks the same attacker
ends 1.8% ahead. In the second the account beside the two leavers is paid nothing.

### What this does not cover

- **The executor chooses the block, until someone else executes.** A due request is executed at
  the index of whichever block a call arrives in. In a market nobody else touches, the requester
  can let its own request sit and execute it in a block it likes better. With the index a mean
  over 6,400 blocks, waiting `W` blocks moves it about `W / 6,400` as far as it moves one block's
  difficulty: the mean of a day moved with a standard deviation of 2.1% over 6,600 blocks
  (headers), so a wait of an hour moves it by about a tenth of a percent. Anyone can take the
  choice away by executing first, and the bounty pays them to. The defence is an executor that is
  awake, not a rule. A test pins this as open.
- **The reader chooses the block, until someone else reads.** The same for readings. The first
  call in a bucket takes its reading, so in a market nobody else touches one account decides
  which of a bucket's 200 blocks is read, and which buckets are read at all, down to the 24 the
  index needs. Leaving out the six hours in which difficulty is highest leans the mean by 0.5%
  (replay, on the measured daily cycle). Choosing the block within each bucket as well, deciding
  block by block without hindsight, brings the whole to 0.34% on the model's noise and 0.5% to
  0.7% with the daily cycle (`scripts/research/readers.js`). One caller early in every bucket
  removes both: the replay has the same account make the same calls beside a keeper, and they
  change nothing. While a request is waiting that caller is paid (section 7), and the first
  block of a bucket is the one a paid reader races for.
- **A reader with nobody beside it could stop the market, and so put off its own request.** A
  bucket nobody called in can never be read afterwards, and it stays in the window for a day. So
  the standstill does not last as long as the silence did: eight unread buckets cost nothing,
  and the ninth, 6 h 45 min of silence, stops the index for the 23 buckets that follow, 17 h 15
  min, whatever anyone then does (section 7). A reader that already leaves eight buckets a day
  unread is always one bucket from that, and chooses when. In the replay
  (`test/HashPerp.standstill.test.js`) its long had a close due an hour after hashrate fell by
  20%: with the readings kept up the close is executed on time and the long ends 1.0% of
  notional ahead; with one more bucket left unread it is executed 4,550 blocks late, with a
  keeper calling in every bucket from the block it was due, and ends 21.2% ahead, paid by the
  short it faced. When hashrate rises instead it keeps the readings up and leaves on time. That
  is the option on what the notice reveals which a binding request is meant to remove. It needs
  no other account to call for 6 h 45 min, and one call from anyone in any of those buckets ends
  it. As v0.4.0 was first written nobody was paid to make that call. Now every request leaves
  the pot holding the readings of its own notice and of a window more, and whoever makes the
  first call in a bucket is paid one of them (section 7): the reader's own close request fills
  the pot to 98 bounties, each of the nine buckets it leaves unread pays the first account that
  calls, and the replay with such an account ends with the close executed on time. What is left
  of this is a market where nobody at all answers to the bounty, and the bounty is small: at the
  draft's 0.0004 coin it is worth the call up to a gas price of about 3 gwei (section 8). With
  nobody collecting, the replay ends as before, 21% of notional to the reader. An attacker with
  less than half of all blocks cannot keep a collector's transaction out of other producers'
  blocks (one with more than half can, and ETC has had one: below), but it can fill those blocks
  above the price a collector bidding up to the bounty will pay: about 53 coin for the nine
  buckets, by arithmetic on the measured gas, which is worth it against a position of about 260
  coin of notional or more. A counterparty with its own money at stake has reason to bid past
  the bounty; nothing makes it.
- **A block producer moves difficulty with its timestamps, for nothing.** The rule divides the
  seconds between two blocks' timestamps by 9 and drops the remainder. A producer that stamps
  each of its own blocks so that the difference is a multiple of 9 takes its remainders out, and
  difficulty settles lower for the same hashrate: by 2.3% with a tenth of the blocks and 7.4%
  with 30%, without ever stamping ahead of the clock, and 4.7% and 13.7% using the 15 seconds
  ahead that nodes accept (model, `scripts/research/timestamps.js`). Stamped the other way it
  settles higher. Blocks then really do come faster and a hash really does earn more, so the
  index is right, and the producer mines more blocks while it does it: the move costs it nothing.
  A position requested a notice before it changes its stamps is active for the whole move. In
  the replay (`test/HashPerp.timestamps.test.js`, every reading taken by a keeper and every
  notice given) a producer with 30% gains 6.4% of its notional with a long as it starts, and
  7.8% with a short as it stops, from the side that faces it. This is a property of the chain's
  rule and holds for any index made from difficulty; v0.3.0 had it too. Nothing in the contract
  prevents it. What a side can lose to it is bounded by `maxOpenInterest` (section 8), and it
  can be seen: such a producer's blocks have timestamp differences that are multiples of 9 far
  more often than one in nine.

  ETC's largest producer does stamp by a rule, the other way. In a million blocks from July to
  December 2026 not one of its 563,275 blocks (of those within a minute of their parent) had a
  timestamp difference that is a multiple of 9, in any month. It has 16.7% at one second under a
  multiple where other producers have about 9%: it stamps a second early whenever the clock
  would give a multiple. No other producer did it in those months, and none did from June to
  November 2020 (chain). A block stamped that way is heavier than a rival at the same height,
  which wins ties; it is the practice described for Ethereum's proof of work as "Uncle Maker"
  (Yaish, Stern and Zohar), and it was there before this contract and without regard to it.

  Its effect is real and is in the index. The model of the rule, given that habit and the
  producer's share, has difficulty settle 2.2% higher at 43% of blocks and 3.3% higher at 65%,
  and blocks come every 13.4 to 13.5 seconds where honest stamps give 13.1
  (`scripts/research/timestamps.js`, section 3). The chain ran at 13.03 seconds in 2020 and runs
  at 13.53 now. The habit is older than that producer's address. Since the Merge three addresses
  have had it, each starting as the one before stopped, which looks like one operator changing
  the address it is paid at; that is an inference. Together they mined 18% of blocks in
  September 2022, 73% in April 2025 and 44% in December 2026. What matters here is that one
  party can end it, and it alone knows when: the index would rise 2% to 3% over the following
  days. If it turned to stamping multiples of 9 instead, the rise at 43% of blocks would be 14%
  without stamping ahead of the clock (model). That is the finding above with a real producer in
  it, and one with a larger share than the 30% it was written for.

- **A producer with more than half of all blocks.** The same producer mined more than half of
  ETC's blocks in each month from March to November 2025 (73% in April) and from May to November
  2026, and 44% in December. Another address did in July, August and December 2024 and January 2025. No address did in the 22 months before that. Shares are by the address a block pays
  (since the Merge). A producer with a lasting majority can leave any transaction out of the
  chain, other producers' blocks included. It could then keep readings, liquidations and
  executions out for as long as it held the majority, and undo recent blocks. No contract on the
  chain is safe from that, and paid readings do not help against it. Nothing in the data
  suggests it was done.
- **A close is paid at most what its side holds.** A close is binding and carries no minimum. If a
  position on the same side is under water when the close is executed, the pot may be short and the
  close is paid what is there (section 6). Anyone can liquidate the position that is under water
  first, for a bounty; the close is then paid all it is worth. A test pins this too.
- **Plans known more than a notice ahead.** A miner who knows it will switch a large share of
  hashrate on or off more than `noticeBlocks` from now can request a position today and have it
  active when the index starts to move. The notice covers what block times make public, not what an
  insider knows.
- **Events public more than a notice ahead.** If everyone knows a day or more ahead that hashrate
  will change, the index still does not move until it does. A traded price would absorb the news;
  an index computed from difficulty cannot. Requests made before the event are active for it and
  are paid by whoever is still on the other side. Those positions had the same news and the same
  notice to leave in. The skew such an event produces moves the mark and the funding rate, and
  funding is capped far below a move of that kind.
- **The day of the week. This is open, and v0.4.0 has no answer to it.** The mean removes the
  hour because the window is a day; it passes a pattern over a week through. ETC has had one in
  every full year since the Merge: more hashrate at weekends, so the mean of difficulty is high
  from Sunday to Monday and low from Tuesday to Friday. From high to low it was 1.2% in 2023,
  1.4% in 2024, 3.3% in 2025 and 2.0% in 2026, where chance alone would give 1.1% to 2.1% one
  time in twenty. The profiles of 2025 and 2026 are nearly the same (correlation 0.98). It is
  known as far ahead as the calendar is, so a notice does nothing against it. A long asked for
  early on Saturday becomes active near the low of the index and, held for two days, leaves near
  the high. Chosen on 2022 to 2024 alone, that trade then took 3.0% of its notional a week in
  2025 (standard error 0.7%) and 2.3% in 2026 (0.7%), before the price of its requests and while
  it was matched. Funding of 0.1% a day takes back about 0.2%. It is paid by whoever holds the
  other side through the week, and that is a miner's hedge. A window of a week would remove it
  and, with the notice as it is, leave two thirds of a public fall in hashrate to a late
  request; a week's window with a notice of more than a week removes both and makes every exit
  take eight days; settling every request on one day of the week removes both, because every
  position is then held for whole weeks (model, `scripts/research/weekly.js`). No version does
  any of these yet.
- **The length of the day.** A window off a day by 5% brings back 0.3% of the
  daily trade (model), so the window has to be set from the chain's real block time:
  `scripts/deploy/create2-deploy.js` prints it in hours before sending anything.
- **Spam in the queue.** Requests ahead of yours have to be executed before yours can be. Each one
  cost its sender a bounty, which goes to whoever executes it, and a request to open also locks at
  least the initial margin on `minNotional` until the position has been made active, given notice
  and closed. Spam cannot reorder the queue or stop it: execution cannot fail, a request costs
  about 50,000 gas to execute, and `poke(n)` clears as many as a block's gas allows.
- **A short notice.** Mordor's notice is 300 blocks and its window 150, so that a request can be
  followed through in one sitting. They are settings for a functional test: by the tables above
  they leave most of a move to whoever asks first, and a window of half an hour carries the
  hour.

## 5. Margin and liquidation

Ratios are immutable constructor parameters measured against **notional at the current index**
(`size × index`) on the full nominal size:

|                    | Default                                                                 |
| ------------------ | ----------------------------------------------------------------------- |
| Initial margin     | 150%                                                                    |
| Maintenance margin | 85%: below it anyone can give notice for the position                   |
| Close-out margin   | 25%: below it anyone can remove the position at once                    |
| Liquidation bounty | 5% of notional, from the position; at removal, then from its side's pot |

**At the request.** `requestOpen` requires `margin ≥ initialMarginRatio × size × index` at the
index of the block that mines the request, and a notional of at least `minNotional`. The index can
rise between a quote and that block, so a caller should lock a little more than the minimum; the
dapp sizes margin for an index 1% above the one it shows.

**At activation.** Nothing is checked (section 4). The position becomes active at an index nobody
knew when the margin was set. If the index rose during the notice the position starts with less
than the initial ratio, and if it rose by more than `1.5 / 0.85 − 1`, about 76%, it starts below
maintenance and can be given notice in its first block (sixfold, and it starts below the close-out
margin). Its owner can add margin while it waits.

**While active.** Maintenance is measured at the current index, not at entry, so a position's
requirement follows what it is worth now:

- A **short** loses one for one as the index rises while its requirement rises too. Active at the
  minimum and fully exposed, it is below maintenance after a rise of `(1.5 − 0.85) / 1.85`, about
  35%, and below the close-out margin after a rise of `(1.5 − 0.25) / 1.25`, 100%.
- A fully exposed **long** at the minimum cannot be liquidated by a falling index: its requirement
  falls with its equity, and it still has margin when the index reaches zero. Its loss is capped
  at its notional.
- A **long that is not fully exposed** gains on its exposed size while its requirement grows on its
  whole size. A rising index can take it below maintenance: unexposed, after a rise of about 76%.
  This is the rule that gives a stale position its notice, and it means a position left idle on
  the heavier side through a large rise has to be topped up or closed.

The maintenance ratio is at most 100%. Initial margin above 100% of notional is deliberate: the
index has difficulty in the denominator, so a short's loss is unbounded. Margin can be removed from
an active position while its equity stays at or above the initial requirement at the current index.

**Liquidation gives notice.** Anyone may call `liquidate` on an active position whose equity is
below maintenance. Above the close-out margin the position is not removed. The call gives notice
for it:

- The position pays the price of the request that is queued for it, as any request does, and the
  caller's margin balance is credited the bounty out of the position: 5% of its notional, or
  what it holds above its close-out margin after setting `REQUEST_PRICE` aside, the most its
  request can cost, or what its side's pot can pay, whichever is least. Giving notice therefore
  never leaves a position below its close-out margin, and the same call cannot be followed by a
  removal in the same block.
- What the position had gained and lost becomes its margin, less those two payments, and it
  carries on from there: fully exposed, paying and receiving funding, for `noticeBlocks`. Its
  close is then executed from the queue like any other.
- Notice is given once. A position that is already closing, by its owner's request or by an
  earlier liquidation, cannot be charged again while it is above the close-out margin. An owner
  near the line who asks to close first leaves without the penalty, a notice later.

**Why not at once.** v0.3.0 was first written with liquidation as an immediate close, and its
review showed what that is: a way out on the day, for an owner who decides not to add margin. One
owner holds a long and a short of equal size, which together are no position. The short can be
brought next to its maintenance line for nothing, by taking margin out of it while the index is
low. When hashrate falls and the index starts to rise, the short crosses the line within a hundred
blocks, its owner liquidates it from another account and collects its own penalty, and the pair is
a long for the rest of a move everyone can see coming: 11.5% of a leg's notional on a 20% fall of
hashrate, taken from the longs who were there all along (review of v0.3.0, finding 1). An exit by
liquidation has to take the same notice as any other exit, or the notice protects nothing.
`test/HashPerp.review.test.js` replays the attack: the pair now ends 0.002% of notional behind,
and 5.1% behind when someone else liquidates the short first.

**Close-out.** Below the close-out margin a position is removed in the block that finds it so,
closing or not. The caller is credited the bounty. It comes out of what the position is paid, and
if that is less than the bounty the rest is taken from the position's side and charged to the
positions that remain there (`Mutualised`). The bounty therefore does not vanish as a position
decays, while its side's pot holds anything; the cost of having left a position there falls on its
own side, also when the caller is the position's owner under another account. The owner is
credited what is left. A position that is not yet closing and cannot set `REQUEST_PRICE` aside
and still be at its close-out margin has no notice it could be given, and is removed in the same
way: for such a position the line is `closeoutMarginRatio × notional + REQUEST_PRICE`, which is
27.5% of notional at ETC's smallest position after the index has doubled and 25% for any position
of size.
There is no partial liquidation.

Close-out is the one way out without notice, and it is far from where a position starts: a short
at the minimum reaches it when the index has doubled. What the 25% buys the rest of the side is a
cushion: a position removed at the line still covers a further rise of a fifth before it costs its
neighbours anything. A position above maintenance cannot be liquidated by its owner or anyone
else, and cannot be brought below it by removing margin, because a removal has to leave the
initial ratio.

**What close-out leaves open.** The pair above still has a line at which its short leg goes at
once: the index at twice the lowest level at which that leg held only its initial margin. A fall
of hashrate that carries the index through that level while difficulty is still catching up
closes the leg out in the middle of the move, and the pair shares the rest of it with the longs
that were there. Measured with the short leg set at an index 25% below the starting one, on the
rule's expected path:

| Hashrate falls to | Index, whole move | Leg closed out at | Pair's gain, of a leg's notional | If a keeper gives the notice and removes the leg |
| ----------------- | ----------------- | ----------------- | -------------------------------- | ------------------------------------------------ |
| 80%               | +25%              | never             | −0.002%                          | −5.1% (notice only)                              |
| 60%               | +66%              | +46%, block 1,651 | +9.9%                            | −2.5%                                            |
| 50%               | +100%             | +46%, block 871   | +26.3%                           | +13.9%                                           |
| 40%               | +150%             | +46%, block 511   | +51.2%                           | +38.8%                                           |

The first figure is the pair at its best: its owner's other account gives the notice in the first
block it can and removes the leg at the line, so both penalties stay with the owner. Each penalty
a keeper takes instead costs the pair 5% of the leg's notional at that index.

The gain is not taken from anyone's margin. It is a share of what the other longs would have
gained on the rest of the move: at a halving the long that was there keeps 72.5% of a leg's
notional where it would have made 99.7%, which is what it would have made all along had the pair
been a plain long. No line removes this while positions are matched by size and a position that
is nearly spent has to be taken out at once. A lower close-out margin moves the line further off
and thins the cushion. It is an accepted limit of this version: it needs hashrate to fall by more
than about a third in hours. `test/HashPerp.review.test.js` pins the halving.

## 6. Solvency

The contract's whole balance is accounted for at all times:

```
address(this).balance ≥ totalMarginBalance + longPot + shortPot
                        + pendingMargin + queuedRequests × executionBounty + readingPot
```

with equality unless someone force-sends coin (which is then stuck, and harmless).
`pendingMargin` is the margin of positions that are waiting out their notice; it joins a pot
when the position becomes active. Each queued request has one bounty set aside for whoever
executes it, and `readingPot` is what requests and `fundReadings` have paid for readings that
nobody has yet taken. The rules that keep the identity:

1. A transfer between pots is capped at the paying pot (`Accrued.capped`).
2. A position leaving a side is paid `clamp(equity, 0, pot)`.
3. If a position leaves with negative equity, or is paid less than its equity, the difference is
   spread over the positions remaining on **its own side** (`Mutualised`). The other side has
   already been paid from the pot.
4. Rounding always favours the pots: losers are rounded up, winners down.

Rule 3 is the residual risk a participant carries: a late liquidation on your side costs your side,
bounty included. The maintenance buffer and the bounty are what make late liquidations unlikely;
nothing makes them impossible. A close cannot decline to be paid less than its equity. Its
protection is that anyone can liquidate the position that caused the shortfall before the close is
executed (section 4).

Each side's open interest is limited to `maxOpenInterest`, counting positions that are waiting.
The limit bounds what a new deployment can hold while it is being proven; it is not a solvency
rule. It is also the only thing that bounds what a miner can gain by moving the index its own
close settles at, and has to be sized for that (section 8, `maxOpenInterest`). One account can
fill a side's limit with its own positions, at the cost of locking their margin, and nobody else
can then request a position on that side.

## 7. Liveness

Every state-changing call except a plain transfer of coin first accrues to the current block.
Accrual cannot revert for any difficulty, any gap in blocks or any pot size. Executing a request
has no condition that can fail. So a balance can always be withdrawn, a close can always be
requested, and a request that is due can always be executed once there is an index.

**The index needs readers, and pays them.** A bucket has a reading only if somebody called the
contract in it. Any call that succeeds counts, `deposit` and `withdraw` included, and `poke(0)`
does it and nothing else. On ETC one call every 45 minutes keeps all 32 readings, and the index
holds on 24.

The first successful call in a bucket is credited `readingBounty` from the readings pot, or
what the pot holds if that is less (`DifficultyRead` names the caller and the amount, and
`getMarket().readingDue` says what a call in this block would be paid). The pot is filled by
requests: each one, a liquidator's notice included, tops it up to a bounty for every bucket of
a notice and of one window more, `noticeBlocks / readingBlocks + windowReadings` of them, 98 on
ETC, and pays the difference. A request falls due within its notice, so what it leaves in the
pot outlasts it:

> While any request is waiting out its notice, the reading of every bucket is paid for in full.

That is checked from the events in the randomised runs and held as a property in fuzzing. So
whenever something is waiting to be settled at the index, a bucket nobody has read is money for
the first account that reads it, and stopping the index takes every such account staying away,
not one.

Because a request fills the pot and does not add to it, requests pay between them what readers
were paid, and never more than one full pot beyond that. A request made just after another pays
its execution bounty alone; the first request after three quiet days pays for all 98 readings.
Who pays is therefore uneven by up to 0.03 coin on ETC, and what is paid in all is the cost of
the readings: 32 bounties a day, 0.0096 coin, whatever the number of requests. (As first written
every request added 98 bounties whatever the pot held, and a market with ten requests a day
would have put thirty times the cost of its readings into a pot that could never pay it out.)

The extra window carries a market over its quiet stretches: on ETC one request every three days
pays for every reading there is. With fewer the pot runs out and readings are a favour again.
Anyone can then pay for them: `fundReadings()` adds what it is sent to the pot, and it is not
returned. It is for whoever wants the index kept up when no request is paying, a holder of a
position that has years to run, or a venue that lists the market. Without an index nothing can
be requested, so funding the pot is the only way to pay for the readings that bring one back;
otherwise somebody who wants it back makes those calls for nothing. A producer can always take
the bounty in its own block; it is a reading all the same.

The bounty is the same for the ninth bucket of a silence as for the first. Letting unread
buckets' bounties roll over to the next reader would raise the prize for breaking a silence,
and was considered. It was left out because it pays a reader for staying away: with one keeper
in the market, which is the likely case, the keeper that reads every bucket earns a bounty a
call, and the keeper that reads every ninth earns nine bounties for one call's gas. A bounty
that is lost when its bucket passes is what makes reading every bucket the keeper's best
course.

When the window has fewer than `minReadings`:

- `requestOpen`, `removeMargin` and `liquidate` revert with `IndexNotReady`, and take no reading.
- `poke` takes its reading and executes nothing. Requests that are due wait.
- `requestClose`, `addMargin`, `deposit` and `withdraw` work as usual, without executing anything.
- Nothing accrues. `getIndex` and every preview return the last index there was, at the reward
  of the current block, `getMarket().ready` is false, and no position is reported as
  `liquidatable`. `dueRequests` still counts by the notice alone.
- Readings are paid for as at any other time.

A bucket that went unread cannot be read later, and it counts against the window until it leaves
it. So the standstill is as long as it takes the unread buckets to leave, not as long as the
silence was: on ETC eight unread buckets, six hours, cost nothing, and a ninth stops the index
for the next 23 buckets, 17 h 15 min, with a call in every one of them or without. A silence of
a week costs the same 17 h 15 min. `getMarket().ready` is still true all through the bucket that
decides it, because the view counts the reading a call in that block would take; `readings`
equal to `minReadings` in a bucket that has no reading yet is the warning.

The first call after the window has its readings back accrues the whole gap in one step: profit
and loss from the last index to the new one, funding for every block between at the old index.
Every position that crossed its maintenance line meanwhile can be given notice in that block, in
a bucket known hours ahead, without the index having shown a value in between; an owner who
watches can add margin or ask to close during the standstill. A position in a stopped market
rides whatever happened meanwhile. This is the price of not settling anything at an index made
of two or three readings somebody chose.

During a standstill only an owner can give notice for its position, by asking to close; a
liquidator's call reverts. An owner who sees that its position will be below maintenance when
the index returns leaves for the price of a request and pays no penalty. With a request waiting
the readings are paid for and a standstill should not happen; in a market so quiet that the pot
is empty, it can.

A call that reverts takes no reading. `requestOpen`, `removeMargin` and `liquidate` revert while
there is no index, so a keeper that only liquidates never brings the index back; `poke` does.

**The queue needs executors, and pays them.** A request is executed only when somebody calls the
contract after it is due. Ordinary use does this two requests at a time, and `poke(n)` does it for
the bounties alone. `dueRequests()` returns how many requests can be executed in the current block.
If no one else comes, an owner can execute its own request with `poke`; because the queue is first
in, first out, it executes the older requests on the way and is paid their bounties. Liquidations
need a caller as before, and pay one. An executor takes the reading of its bucket on the way and
is paid for that as well, so the account that executes requests has every reason to be the one
that reads.

If the chain's difficulty opcode stops reporting proof-of-work difficulty the index stops meaning
anything; the constructor refuses to deploy on such a chain, and requests can still be made and
executed. A block whose difficulty reads zero uses up its bucket without a reading.

## 8. Parameters

| Parameter                 | Mordor     | ETC (draft) | Meaning                                         |
| ------------------------- | ---------- | ----------- | ----------------------------------------------- |
| `eraLength`               | 2,000,000  | 5,000,000   | ECIP-1017 era length                            |
| `unitHashrate`            | 1e3 (kH/s) | 1e9 (GH/s)  | Hashes per second in one unit                   |
| `noticeBlocks`            | 300        | 13,200      | Blocks from a request to its earliest execution |
| `readingBlocks`           | 10         | 200         | Blocks in a bucket: one reading each            |
| `windowReadings`          | 15         | 32          | Buckets in the index's window                   |
| `minReadings`             | 3          | 24          | Readings the window needs for an index          |
| `fundingIntervalBlocks`   | 6,600      | 6,600       | About a day                                     |
| `initialMarginRatio`      | 1.5        | 1.5         | Of notional at the index of the request         |
| `maintenanceMarginRatio`  | 0.85       | 0.85        | Of notional at the current index; at most 1     |
| `closeoutMarginRatio`     | 0.25       | 0.25        | Of notional at the current index                |
| `liquidationPenaltyRatio` | 0.05       | 0.05        | Of notional at the current index                |
| `premiumScale`            | 0.1        | 0.1         | Mark premium at full skew                       |
| `fundingK`                | 0.125      | 0.125       | Rate per interval per unit of premium           |
| `fundingCap`              | 0.01       | 0.01        | Per interval                                    |
| `minNotional`             | 0.02 coin  | 0.5 coin    | Dust floor                                      |
| `maxOpenInterest`         | 1,000      | 10,000      | Units per side, waiting positions included      |
| `executionBounty`         | 0.001 coin | 0.002 coin  | Paid by each request to whoever executes it     |
| `readingBounty`           | 0.00002    | 0.0004 coin | Paid from the pot to whoever takes a reading    |

A request costs at most `executionBounty + readingBounty × (noticeBlocks / readingBlocks +
windowReadings)` besides its margin, when the pot is empty: 0.0019 coin on Mordor, where that
is 45 readings, and 0.0412 coin on ETC, where it is 98. With the pot full it costs the
execution bounty.

**`readingBlocks`, `windowReadings`.** Together the window: 200 × 32 = 6,400 blocks, 24.05 hours
at the 13.53 seconds ETC averaged from July to December 2026, with no month outside 13.49 to
13.56. The window has to be a day, because the cycle it is there to remove is a day long; 5% off
and 0.3% of the timed trade is back (model). On the chain the mean of 32 readings carries a
daily swing of 0.02%, and a mean of 30 or 34 one of 0.3%. Block time is not fixed for good: at
2020's 13.03 seconds 33 readings would have been the day, and the largest producer dropping its
stamping habit (section 4) would take the chain more than half of the way back there. A reading
every 100 blocks keeps the mean within 0.03% of the mean over every block and one every 270
within 0.09% (model, standard deviations), and 32 readings bound the work of the first call
after a silence: it looks at one stored reading for every bucket missed, which with the payment
costs 117,000 gas after 31 of them (`test/HashPerp.gas.test.js`). The constructor refuses a
window of more than 256 readings.

**`minReadings`.** How much of the window may be missing. With 24 of 32 the index survives six
hours without a call, and a reader with nobody beside it, in a market so quiet that readings are
not being paid for, can leave out a quarter of the day, which leans the mean by 0.5%. Once more
than that is missing the index is gone for `minReadings − 1` buckets, however short the silence
over the line was (section 7). Lower, and a sole reader can lean it further but a silence has to
be longer to stop the market and stops it for less; higher, the reverse. With 16 of 32 it would
take 12 h 45 min of silence to stop the market for 11 h 15 min.

**`noticeBlocks`.** 13,200 blocks on ETC is a little over two days: the window, and then five
time constants of difficulty's response to a change in hashrate. By the model it leaves 0.03% of
a 22% move (section 4), and the replay leaves 0.04%. The constructor refuses a notice shorter
than the window and the deployment script one shorter than twice the window. The cost is that
every entry and exit is decided two days ahead. Mordor's 300 blocks is a functional-test setting:
long enough to show the queue working, far too short to do the notice's job.

**`executionBounty`.** Executing a request costs about 50,000 gas after refunds
(`test/HashPerp.gas.test.js` measures 49,222 to make a position active and 46,070 to close one).
0.002 coin pays for that at a gas price of up to about 40 gwei, and the test requires that a queue
of 90 requests is still worth executing at 20 gwei. The constructor refuses a bounty above one
coin.

**`readingBounty`.** What the first call in a bucket is paid. It has to be worth the call at the
gas prices the chain sees, or the pot is full and nobody comes. A call that only takes a reading
and is paid for it uses between 109,000 and 131,000 gas, the most when the caller has no margin
balance yet (`test/HashPerp.gas.test.js`), so 0.0004 coin is worth collecting up to a gas price
of about 3 gwei whoever calls, and 3.7 for a caller that already has a margin balance. Above
that the bounty goes uncollected until gas falls, and the index has the six hours `minReadings`
allows. What ETC asks is about 1 gwei: in the last quarter of 2026 the cheapest transaction in a
block paid a median of 1.0 to 1.15 gwei. From July to September the median was 10, but a
transaction at 1.5 gwei or less was in at least one non-empty block in twenty, and 65% to 77% of
all blocks are empty, so space is not scarce. The longest stretch in which no block carried a
transaction at 3 gwei or less was 184 non-empty blocks, or about 790 blocks at that month's
share of empty ones: four buckets, and the index can lose eight (chain). A cheap transaction can
be the producer's own, so for a keeper the stretch may have been longer. The draft was 0.0003
coin until this was measured, which stopped at 2.3 gwei; 0.0004 covers 3 and still fits a
`minNotional` of 0.5 coin. The execution bounty is sized for 40 gwei, and a reading bounty sized
the same way would be about 0.005 coin, half a coin for a full pot. What a larger bounty costs
is 32 of them a day between all requests, and a first request after a quiet stretch that pays
for 98. That request is why the deployment script refuses a `REQUEST_PRICE` above a tenth of
`minNotional`: a position can pay it twice. ETC's `minNotional` is 0.5 coin for that reason, and
a bounty of 0.001 coin would make it one coin. Mordor's 0.00002 coin tests the accounting and
not the incentive: in the first hours of the deployment a call that took a paid reading used a
median 96,000 gas, which at the 1 gwei Mordor's miners accept costs five times the bounty, and
the keeper there came out ahead only on what it was paid for executing requests. Set to zero,
nothing is paid and the index depends on whoever calls, as v0.4.0 was first written; the script
refuses that. The constructor refuses a bounty above one coin.

**`closeoutMarginRatio`.** The line below which a position leaves without notice has to be out
of reach of a trend that is already public. From its maintenance line to 25% of notional a short
needs the index to rise by 44%, inside the one notice a liquidator has started. On the rule's
expected path that takes hashrate falling by about half. Since the Merge, the arrival of
Ethereum's miners included, the index never rose by more than 24% over one notice or 30% over
two, against the 35% that takes a short from the minimum to maintenance. No position at its
maintenance line would have reached close-out. The largest single move was the other way: the
index fell by three quarters in the notice after the Merge, which leaves a long at its minimum
margin well above every line. In 2020, on the smaller chain ETC was before the Merge, it did
reach the line: between 30 August and 1 September the mean of a day fell so far that the index
rose by 87% in one notice, and rises of more than 75% were one window in two hundred of that
half year (chain). A short opened at the minimum just before the worst of those ends at 33% of
its notional and is not removed; one already at its maintenance line is removed at once on the
way, and if nobody removes it, it ends owing its side 1%. The lines hold for every block since
the Merge. What that history does not hold is a producer of today's size leaving. If the largest
one, at 44% of blocks, stopped for good, the index would settle 79% higher: a short at the
minimum would be left with about 40% of its notional, before a penalty, and one at maintenance
would be removed on the way (arithmetic). The deployment script refuses a close-out margin above
half of maintenance or below twice the penalty.

**`maxOpenInterest`.** This is what one side can lose to whoever can move the index, and it is
the only bound on that. Two ways of moving it are known.

A producer's timestamps (section 4) cost it nothing, so no size of position makes them
unprofitable: with 30% of blocks one change of stamping moves 7% to 13% of matched notional from
one side to the other, and the two changes in sequence 14% to 24%. The limit is a budget for
that loss and not a deterrent.

A pause has a price. 30% of the network paused for 300 blocks does not mine about 123 block
rewards and lifts the index 2% (replay; one block's difficulty moves 8%). But the machines that
are off burn no power, so what is lost is the margin `m` on that revenue; and while difficulty is
low afterwards the network makes up blocks and the miner takes its share `p` of them, 34 of the
123 here. For a short pause it pays above a notional of about `6,400 × (m − p)` block rewards
(model, `scripts/research/pause.js`): 4,500 for a 30% miner whose power is free, 1,400 at a
margin of half its revenue, and at any size once its margin is no larger than its share.

A side's limit in block rewards is `86400 × unitHashrate × maxOpenInterest / difficulty`, which
the deployment script prints from the chain before it sends anything: 414 for the draft's 10,000
units, about 680 coin. At that limit a pause pays for a miner with 5% of hashrate if its margin
is under 11.5% of revenue, and one change of stamps by a producer with 30% takes at most 47 to 88
coin from a full side. Raising the limit later means a new deployment.

**The rest.** Funding in v0.1.0 ran on a 270-block interval, which at full skew moved about 1.25%
of matched notional an hour; the interval has been a day since v0.2.0. The ETC column is a draft:
the open interest limit in particular is a placeholder to be set against the size the first
deployment should be allowed to reach.

The constructor refuses parameters that break the contract's arithmetic.
`scripts/deploy/create2.js` additionally refuses parameter files that would deploy a market
nobody should use: a notice under 100 blocks, a dust floor under 0.01 coin, a penalty below
0.1%, a close-out margin above half of maintenance or below twice the penalty, initial margin
below notional, maintenance below 1%, a funding interval under 100 blocks, a funding cap above
10% per interval, no execution bounty, no reading bounty, a request that costs more than a tenth
of the dust floor, a notice under twice the index's window, a window of fewer than 8 readings,
or `minReadings` below 2.

Mordor's hashrate is tiny and erratic (a few hundred kH/s in total; its difficulty moved by a
factor of 200 and of 81 within single stretches of 6,600 blocks); its unit is chosen so that the
index is a readable number, not to model anything. The deployment script
prints the starting index before it sends anything.

## 9. Differences from the original concept note and from earlier versions

| Concept note                            | Contract                                                                                                                 | Why                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Unspecified counterparty                | Skew-scaled pari-mutuel pots                                                                                             | Solvent by construction with no pool, oracle or admin                   |
| Index includes fees                     | Subsidy only                                                                                                             | Fees are not readable on chain                                          |
| Windowed TWAP of difficulty             | Mean of `1 / difficulty` over a day of readings                                                                          | What a day of mining earns; carries neither the hour nor one block      |
| Era step left in the index              | In the index, not in profit and loss                                                                                     | A scheduled step is not a risk, and settling it pays the last to arrive |
| Open and close at once                  | Requested, and executed a notice later                                                                                   | The index's direction is public hours before it has moved               |
| Margin below notional                   | 150% of notional at the request, 85% at the current index                                                                | A short's loss is unbounded; a requirement fixed at entry goes stale    |
| `openPosition(isLong, size, maxIndex)`  | `requestOpen(isLong, size, margin)`                                                                                      | Explicit margin; a bound would be an option on the notice period        |
| `closePosition(id)`                     | `requestClose(id)`                                                                                                       | The same notice on the way out                                          |
| `addMargin(id)` payable only            | `addMargin(id, amount)` payable                                                                                          | Can draw on the margin balance                                          |
| Liquidation closes the position         | Gives notice for it; removal only below the close-out margin                                                             | An exit on the day is a trade on a public trend                         |
| Liquidation penalty on remaining margin | Bounty as a share of current notional; at removal, topped up from the side's pot                                         | Does not shrink as the position decays                                  |
| —                                       | `poke(n)`, `dueRequests`, `getRequests`, `getMark`, `getMarket`, `getPositions`, `previewPosition`, `getParams` and more | Executors and the dapp need them                                        |

**From v0.3.0.** v0.4.0 changes the index and nothing else in the mechanism.

- **The index is a mean again.** v0.3.0 read the current block's difficulty, on the argument that
  the rule bounds what a block producer can do to it. A month of headers showed what that left
  out: the hour of the day, worth 5% of notional every 41 hours to a position timed to it, and a
  pause by a large miner (section 1). v0.4.0 takes the mean of `1 / difficulty` over a day of
  readings. `readingBlocks`, `windowReadings` and `minReadings` are new, as are the
  `DifficultyRead` event, the `IndexNotReady` error and `spotIndex`, `readings` and `ready` in
  `getMarket`. `lastDifficulty` is replaced by `lastInverse`.
- **The notice is two days**, to outlast the mean's lag: 13,200 blocks on ETC, from 6,600.
- **The market can stand still.** With too few readings there is no index and nothing is
  executed, liquidated or accrued until there is (section 7). v0.3.0 could always settle.
- **Unchanged:** the queue, the bounties, liquidation by notice, the close-out line, funding, the
  era rebase, the pots and the solvency rules.

**From v0.2.0 to v0.3.0.** A change of mechanism, not a repair. It reversed two decisions, and
v0.4.0 has taken the first of them back in a different form.

- **The smoothed index went.** The design chosen for v0.1.0 and kept in v0.2.0 averaged
  difficulty with an exponential average. v0.3.0 read the current block's difficulty. The average
  was the source of two findings: its lag made the index's next move public, and its sampling
  needed an unpaid keeper and gave the caller a choice of sample. `emaWindowBlocks` and
  `emaSampleCapBlocks` no longer exist. v0.4.0's mean has the lag and the reader again; the
  reader is paid out of what requests pay (section 7), and there is no trade inside the lag,
  because of the next point.
- **The fees went.** Entry fees, exit fees and the lead priced a trade at an index known to be
  about to move. They did not price it fully, and the rules for who is paid were themselves open to
  attack (section 4). The notice removes the trade instead. `feeRatio`, `maxFee`, `minPaid`, the
  index band and `previewEntryFee` no longer exist.

What else changed:

- **Opens and closes take a notice.** `openPosition` and `closePosition` are replaced by
  `requestOpen` and `requestClose`, a first-in-first-out queue and an execution bounty. `poke()`
  is now `poke(maxRequests)`.
- **A request pays for the index's readings** as well as for its own execution, and whoever
  takes a reading is paid from that (section 7). Anyone else may pay for them too
  (`fundReadings`).
- **Funding is charged at the index the period began with**, not the one it ended with
  (section 3).
- **Liquidation gives notice.** Below maintenance a position is charged the penalty and leaves a
  notice later; only below the new `closeoutMarginRatio` is it removed at once (section 5).
- **Unchanged:** the pari-mutuel pots, the era rebase, margin measured at the current index,
  the bounty for removing a position topped up from its side's pot, and the solvency rules.

What the notice gives up is immediacy. A hedger cannot enter or leave on the day, or on ETC the
day after, and a position that wants out of a move in progress rides it for a notice. That is
the price of settling at an index instead of a traded price without paying whoever reads block
times first.
