# Mechanism

This document states what the contract does and why, including where it departs from a textbook
perpetual. It describes v0.3.0. The contract source is the authority; section names below match its
comments.

Figures marked "model" come from `scripts/research/assumptions.js`, which simulates ETC's
difficulty rule with random block times. They are not measurements of the chain. Statistics from
chain data have been asked for and are not in yet; where they disagree with the model, the figures
here are the ones to replace.

## 1. Index

```
era(n)        = (n − 1) / eraLength                      ECIP-1017
blockReward   = 5 coin × (4/5)^era                       one truncating division
index         = 86400 × unitHashrate × blockReward / difficulty
```

A miner with hashrate `h` finds a block with probability `h / difficulty` per second, so expected
revenue per hash is `reward / difficulty`. The target block time cancels. The index is that figure
scaled to one unit of hashrate (`unitHashrate` hashes per second) for one day, in wei.
`difficulty` is what the `DIFFICULTY` opcode returns in the block that reads it.

**What is in it.** The base subsidy only. Transaction fees and uncle rewards are not readable from
the EVM and are left out. On ETC they are a small share of miner revenue; a miner hedging with this
contract hedges the subsidy component. The index follows difficulty, and difficulty follows
hashrate with a lag of hours (section 4), so the index is not a reading of hashrate in this block.

**No smoothing.** The index uses the difficulty of the current block as it is. Earlier versions
kept an exponential average of difficulty, on the view that one block's value could be pushed
around. ETC's rule does not allow that. It sets each block's difficulty from its parent's:

```
difficulty = parent + (parent / 2048) × k
k          = max((2 if the parent has uncles, else 1) − Δt / 9, −99)
```

with `Δt` the seconds between the two blocks and both divisions truncating. So:

- One block moves difficulty by between −4.83% (`k = −99`) and +0.098% (`k = +2`).
- A block producer chooses its timestamp within about 15 seconds. That is one or two steps of
  1/2048: at most 0.098% of the index.
- A fall of 0.098% in one block needs 27 seconds between the blocks, and the full 4.83% needs 15
  minutes without a block. A miner that withholds blocks to get there gives up the blocks.
- At constant hashrate the index moves from one block to the next with a standard deviation of
  0.07% (model).

A value that whoever makes the block can move by a thousandth at most does not need an average to
protect it, and an average has costs of its own. It lags, so the index is known to be about to
move, which is the first thing the reviews of v0.1.0 and v0.2.0 found. It has to be sampled, so
somebody has to keep calling the contract, and whoever calls chooses the samples. With the block's
own difficulty the index is never out of date and nobody maintains it. A block with no difficulty
to read leaves the index where it was.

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
  the cap. Nothing else prices it: v0.3.0 has no fee for taking a share of the match (section 4).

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
it rises by 20%. A notice of 6,600 blocks, about a day at the model's block time of 13.45 seconds,
is four to five of those time constants: 0.18% of a 22% move is left.

The same holds without any shock. At constant hashrate, difficulty wanders around its equilibrium
with a standard deviation of 1.94% and is pulled back to it (model). Somebody who knows where
equilibrium is can take the side difficulty will revert to. Held for 6,600 blocks, that trade gains
on average, as a share of notional:

| Notice `D` in blocks             | 0      | 32     | 270    | 1,640  | 3,300  | 6,600   |
| -------------------------------- | ------ | ------ | ------ | ------ | ------ | ------- |
| Trader who knows hashrate        | 1.553% | 1.506% | 1.263% | 0.415% | 0.148% | −0.022% |
| Trader with the chain's own data | 0.862% | 0.837% | 0.682% | 0.165% | 0.100% | −0.000% |

The second row is a trader who uses only what the chain records: the move of difficulty over the
last 1,640 blocks, with the direction to trade fitted on the first half of the simulated path and
scored on the second. With look-backs of 270 and 6,600 blocks the figures at a notice of 6,600
blocks are +0.008% and −0.089%. A day's notice removes the edge. A notice of minutes removes
almost none of it.

**Requests.** `requestOpen(isLong, size, margin)` checks the margin against the index of its own
block (section 5), takes `margin + executionBounty` from the caller's balance and stores the
position as not yet active. `requestClose(id)` takes one `executionBounty` and marks an active
position as closing. Each adds an entry to one queue.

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
the index rises 25.0% in all and 23.3% after the attacker asks; 0.22% is left when the attacker's
position becomes active, and the attacker ends 0.15% of notional behind after two bounties and the
funding its side paid. In the second the account beside the two leavers is paid nothing.

### What this does not cover

- **The executor chooses the block, until someone else executes.** A due request is executed at
  the index of whichever block a call arrives in. In a market nobody else touches, the requester
  can let its own request sit and execute it in a block it likes better. Executing at the best of
  the next `W` blocks instead of the first gains on average 0.026% of notional for `W` = 2, 0.11%
  for 8, 0.28% for 32, 0.52% for 100, 0.88% for 270 and 1.67% for 1,000 (model, constant hashrate;
  the best block is picked with hindsight, so these are upper bounds). Anyone can take the choice
  away by executing first, and the bounty pays them to. The defence is an executor that is awake,
  not a rule. A test pins this as open.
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
- **The hour of the day.** The one such event that happens every day. On ETC, hashrate follows
  the hour: over a month of headers difficulty ran 5.6% from its daily high at 01:00 UTC to its
  low at 18:00. A position timed to those hours, with every notice properly given, collected
  about 5% of its notional in 41 hours from the positions beside it that were held through the
  day ([security.md](security.md#against-the-chain)). This version has no answer to it, and
  should not hold value on ETC until the index is one that does not carry the hour.
- **Spam in the queue.** Requests ahead of yours have to be executed before yours can be. Each one
  cost its sender a bounty, which goes to whoever executes it, and a request to open also locks at
  least the initial margin on `minNotional` until the position has been made active, given notice
  and closed. Spam cannot reorder the queue or stop it: execution cannot fail, a request costs
  about 50,000 gas to execute, and `poke(n)` clears as many as a block's gas allows.
- **A short notice.** Mordor's notice is 300 blocks, so that a request can be followed through in
  one sitting. It is a setting for a functional test. By the table above it leaves about three
  quarters of a move to whoever asks first.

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

- The position pays the `executionBounty` of the request that is queued for it, and the caller's
  margin balance is credited the bounty out of the position: 5% of its notional, or what it holds
  above its close-out margin after paying for the request, or what its side's pot can pay,
  whichever is least. Giving notice therefore never leaves a position below its close-out margin,
  and the same call cannot be followed by a removal in the same block.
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
credited what is left. A position that is not yet closing and cannot pay for its request and
still be at its close-out margin has no notice it could be given, and is removed in the same way.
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
                        + pendingMargin + queuedRequests × executionBounty
```

with equality unless someone force-sends coin (which is then stuck, and harmless). `pendingMargin`
is the margin of positions that are waiting out their notice; it joins a pot when the position
becomes active. Each queued request has one bounty set aside for whoever executes it. The rules
that keep the identity:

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
close settles at, and has to be sized for that (section 8, `maxOpenInterest`). One account can fill a side's limit with its own positions, at the cost of locking their
margin, and nobody else can then request a position on that side.

## 7. Liveness

Every state-changing call except a plain transfer of coin first accrues to the current block.
Accrual cannot revert for any difficulty, any gap in blocks or any pot size. Executing a request
has no condition that can fail. So a balance can always be withdrawn, a close can always be
requested, and a request that is due can always be executed.

**Freshness needs nobody.** The index is read from the block that asks. No call has to be made to
keep it current, and a market nobody has touched for a week settles the whole move in the first
call after it.

**The queue needs executors, and pays them.** A request is executed only when somebody calls the
contract after it is due. Ordinary use does this two requests at a time, and `poke(n)` does it for
the bounties alone. `dueRequests()` returns how many requests can be executed in the current block.
If no one else comes, an owner can execute its own request with `poke`; because the queue is first
in, first out, it executes the older requests on the way and is paid their bounties. Liquidations
need a caller as before, and pay one.

If the chain's difficulty opcode stops reporting proof-of-work difficulty the index stops meaning
anything; the constructor refuses to deploy on such a chain, and requests can still be made and
executed.

## 8. Parameters

| Parameter                 | Mordor     | ETC (draft) | Meaning                                         |
| ------------------------- | ---------- | ----------- | ----------------------------------------------- |
| `eraLength`               | 2,000,000  | 5,000,000   | ECIP-1017 era length                            |
| `unitHashrate`            | 1e3 (kH/s) | 1e9 (GH/s)  | Hashes per second in one unit                   |
| `noticeBlocks`            | 300        | 6,600       | Blocks from a request to its earliest execution |
| `fundingIntervalBlocks`   | 6,600      | 6,600       | About a day                                     |
| `initialMarginRatio`      | 1.5        | 1.5         | Of notional at the index of the request         |
| `maintenanceMarginRatio`  | 0.85       | 0.85        | Of notional at the current index; at most 1     |
| `closeoutMarginRatio`     | 0.25       | 0.25        | Of notional at the current index                |
| `liquidationPenaltyRatio` | 0.05       | 0.05        | Of notional at the current index                |
| `premiumScale`            | 0.1        | 0.1         | Mark premium at full skew                       |
| `fundingK`                | 0.125      | 0.125       | Rate per interval per unit of premium           |
| `fundingCap`              | 0.01       | 0.01        | Per interval                                    |
| `minNotional`             | 0.02 coin  | 0.1 coin    | Dust floor                                      |
| `maxOpenInterest`         | 1,000      | 10,000      | Units per side, waiting positions included      |
| `executionBounty`         | 0.002 coin | 0.002 coin  | Paid by each request to whoever executes it     |

**`noticeBlocks`.** 6,600 blocks on ETC is about a day and four to five time constants of
difficulty's response to a change in hashrate. By the model it leaves 0.18% of a 22% move and no
measurable edge to a trader who reads difficulty's trend (section 4). The cost is that every entry
and exit is decided a day ahead. Mordor's 300 blocks is a functional-test setting: long enough to
show the queue working, far too short to do the notice's job.

**`executionBounty`.** Executing a request costs about 50,000 gas after refunds
(`test/HashPerp.gas.test.js` measures 49,222 to make a position active and 46,070 to close one).
0.002 coin pays for that at a gas price of up to about 40 gwei, and the test requires that a queue
of 90 requests is still worth executing at 20 gwei. A position pays the bounty twice, to open and
to close, so the deployment script refuses a bounty above a tenth of `minNotional`; Mordor's
`minNotional` is 0.02 coin for that reason. The constructor refuses a bounty above one coin.

**`closeoutMarginRatio`.** The line below which a position leaves without notice has to be out of
reach of a trend that is already public. From its maintenance line to 25% of notional a short
needs the index to rise by 44%, inside the one notice a liquidator has started. On the rule's
expected path that takes hashrate falling by about half. The deployment script refuses a close-out margin above half of
maintenance or below twice the penalty.

**`maxOpenInterest`.** A request settles at the index of one block, and a miner with a position can
move it by pausing hashrate before its close: 30% of the network paused for 300 blocks lifts the
index about 8% and costs the miner about 123 block rewards of revenue. The gain is that 8% of the
notional it holds, so the pause pays only above a notional of about 1,500 block rewards, and less
than that if the paused machines earn elsewhere meanwhile. A side's limit in block rewards is
`86400 × unitHashrate × maxOpenInterest / difficulty`, which the deployment script prints from the
chain before it sends anything. Keep it to a few hundred. Raising the limit later means a new
deployment, and should come with settlement over more than one block.

**The rest.** Funding in v0.1.0 ran on a 270-block interval, which at full skew moved about 1.25%
of matched notional an hour; the interval has been a day since v0.2.0. The ETC column is a draft:
the open interest limit in particular is a placeholder to be set against the size the first
deployment should be allowed to reach.

The constructor refuses parameters that break the contract's arithmetic. `scripts/deploy/create2.js`
additionally refuses parameter files that would deploy a market nobody should use: a notice under
100 blocks, a dust floor under 0.01 coin, a penalty below 0.1%, a close-out margin above half of
maintenance or below twice the penalty, initial margin below notional, maintenance below 1%, a funding interval under 100 blocks, a funding
cap above 10% per interval, no execution bounty, or one above a tenth of the dust floor.

Mordor's hashrate is tiny and erratic (a few hundred kH/s in total, with the index swinging
severalfold within a month); its unit is chosen so that the index is a readable number, between
about 8 and 30 coin per kH/s per day through 2026, not to model anything. The deployment script
prints the starting index before it sends anything.

## 9. Differences from the original concept note and from v0.2.0

| Concept note                            | Contract                                                                                                                 | Why                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Unspecified counterparty                | Skew-scaled pari-mutuel pots                                                                                             | Solvent by construction with no pool, oracle or admin                   |
| Index includes fees                     | Subsidy only                                                                                                             | Fees are not readable on chain                                          |
| Windowed TWAP of difficulty             | The current block's difficulty                                                                                           | The rule bounds one block's move; an average lags and needs a keeper    |
| Era step left in the index              | In the index, not in profit and loss                                                                                     | A scheduled step is not a risk, and settling it pays the last to arrive |
| Open and close at once                  | Requested, and executed a notice later                                                                                   | The index's direction is public hours before it has moved               |
| Margin below notional                   | 150% of notional at the request, 85% at the current index                                                                | A short's loss is unbounded; a requirement fixed at entry goes stale    |
| `openPosition(isLong, size, maxIndex)`  | `requestOpen(isLong, size, margin)`                                                                                      | Explicit margin; a bound would be an option on the notice period        |
| `closePosition(id)`                     | `requestClose(id)`                                                                                                       | The same notice on the way out                                          |
| `addMargin(id)` payable only            | `addMargin(id, amount)` payable                                                                                          | Can draw on the margin balance                                          |
| Liquidation closes the position         | Gives notice for it; removal only below the close-out margin                                                             | An exit on the day is a trade on a public trend                         |
| Liquidation penalty on remaining margin | Bounty as a share of current notional; at removal, topped up from the side's pot                                         | Does not shrink as the position decays                                  |
| —                                       | `poke(n)`, `dueRequests`, `getRequests`, `getMark`, `getMarket`, `getPositions`, `previewPosition`, `getParams` and more | Executors and the dapp need them                                        |

**From v0.2.0.** v0.3.0 is a change of mechanism, not a repair. It reverses two decisions.

- **The smoothed index is gone.** The design chosen for v0.1.0 and kept in v0.2.0 averaged
  difficulty over a window. v0.3.0 reads the current block's difficulty. The average protected
  nothing that the difficulty rule does not already bound (section 1), and it was the source of
  two findings: its lag made the index's next move public, and its sampling needed an unpaid keeper
  and gave the caller a choice of sample. `emaWindowBlocks` and `emaSampleCapBlocks` no longer
  exist.
- **The fees are gone.** Entry fees, exit fees and the lead priced a trade at an index known to be
  about to move. They did not price it fully, and the rules for who is paid were themselves open to
  attack (section 4). The notice removes the trade instead. `feeRatio`, `maxFee`, `minPaid`, the
  index band and `previewEntryFee` no longer exist.

What else changed:

- **Opens and closes take a notice.** `openPosition` and `closePosition` are replaced by
  `requestOpen` and `requestClose`, a first-in-first-out queue and an execution bounty. `poke()`
  is now `poke(maxRequests)`.
- **Funding is charged at the index the period began with**, not the one it ended with
  (section 3).
- **Liquidation gives notice.** Below maintenance a position is charged the penalty and leaves a
  notice later; only below the new `closeoutMarginRatio` is it removed at once (section 5).
- **Unchanged:** the pari-mutuel pots, the era rebase, margin measured at the current index,
  the bounty for removing a position topped up from its side's pot, and the solvency rules.

What v0.3.0 gives up is immediacy. A hedger cannot enter or leave on the day, and a position that
wants out of a move in progress rides it for a notice. That is the price of settling at an index
instead of a traded price without paying whoever reads block times first.
