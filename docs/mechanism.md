# Mechanism

This document states what the contract does and why, including where it departs from a textbook
perpetual. The contract source is the authority; section names below match its comments.

## 1. Index

```
era(n)        = (n − 1) / eraLength                      ECIP-1017
blockReward   = 5 coin × (4/5)^era                       one truncating division
index         = 86400 × unitHashrate × blockReward / emaDifficulty
```

A miner with hashrate `h` finds a block with probability `h / difficulty` per second, so expected
revenue per hash is `reward / difficulty`. The target block time cancels. The index is that figure
scaled to one unit of hashrate (`unitHashrate` hashes per second) for one day, in wei.

**What is in it.** The base subsidy only. Transaction fees and uncle rewards are not readable from
the EVM and are left out. On ETC they are a small share of miner revenue; a miner hedging with this
contract hedges the subsidy component.

**Smoothing.** The EVM exposes the difficulty of the current block only, so a windowed average has
to be built from samples. The contract keeps an exponential moving average, updated whenever any
state-changing function runs:

```
ema ← ema + (difficulty − ema) × (1 − (1 − 1/W)^n)        n = min(elapsed, emaSampleCapBlocks)
```

One storage slot, no keeper schedule. The weight is what `n` samples of this block's difficulty,
one per block, would have given. Touched in every block, the average closes 63% of a gap to the
current difficulty in one window.

A sample is evidence about its own block and little about a long gap before it, so one call stands
for at most `emaSampleCapBlocks` blocks (32 of a 270-block window: at most 11% of a gap), however
long the contract went untouched. v0.1.0 gave the block that ended a one-window gap the whole
average; an uncapped exponential weight still gives it 63%, and 86% after two windows, which lets
whoever ends a quiet stretch pick the block whose difficulty the index takes. With the cap the
average is left behind after a gap and catches up over the calls that follow. The cost is that a
market nobody touches for hours has a stale index until it has been touched a few dozen times, 32
blocks apart. An entry against a stale index pays the lead of section 4. A close does not collect
one: a position the move went for, closing into a stale index, is paid for the part of the move
the average has reached and leaves the rest with the other side (after 1,000 untouched blocks and
a 30% move, about an eighth of it). A regular `poke`, every 32 blocks or less, keeps the average
what it would be if sampled in every block; nobody is paid to send it, and a slower keeper does
not fully cancel an account that touches the contract only in blocks that suit it.

**Era boundary.** The subsidy falls by a fifth at each boundary and the index falls with it in one
block. The step is known years ahead to the block, so it is not a risk that needs a hedge, and
paying anyone for it only rewards whoever arrives last. The contract does not settle it. Profit and
loss for an accrual are measured between two indexes computed with the **same** block reward, the
one in force now:

```
previous = index(reward now, average at the last accrual)
current  = index(reward now, average now)
transfer = matched × (current − previous)
```

Within an era this is the ordinary change in the index. Across a boundary it is the change in
difficulty alone. The index itself, and with it notional, margin requirements and the size of a
liquidation bounty, steps down by a fifth; nothing moves between longs and shorts because of it.

## 2. Counterparty: skew-scaled, pari-mutuel

There is no order book, no liquidity pool and no insurance fund. Each side has a pot holding the
margin of its positions plus everything the side has won and minus everything it has lost.

```
matched        = min(longOI, shortOI)
exposed size   = size × matched / (open interest on the position's side)
```

When the index moves by `Δ`, `matched × Δ` moves from one pot to the other, capped at the paying
pot. Each side's share is tracked with a per-size accumulator; a position's equity is its margin
plus `size × (acc − entryAcc)`.

Consequences worth knowing before trading:

- **A lone position has no exposure.** A hedger who is the only short is not hedged.
- **Exposure on the heavier side floats.** It is diluted when others join that side and grows when
  they leave. A miner who needs a fixed hedge ratio must watch the matched fraction.
- **Pro rata, not first come first served.** A participant on the heavier side can claim a larger
  share of the match by opening more nominal size. Doing so locks initial margin on the whole
  nominal size, pushes skew and so the funding rate the whole side pays towards the cap, and pays
  a fee on the share it takes to the positions it takes it from (section 4).

## 3. Mark and funding

With no trades there is no traded price to average. The mark is synthetic:

```
skew     = (L − S) / (L + S)
premium  = premiumScale × skew
mark     = index × (1 + premium)
rate     = clamp(fundingK × premium, ±fundingCap)          per fundingIntervalBlocks
payment  = rate × matched × index × elapsed / interval     heavier side → lighter side
```

Funding accrues block by block on the **matched** size. Charging the heavier side on its full
nominal size would let a dust position on the empty side collect funding on someone else's entire
unmatched position; charging on matched size keeps the rate per unit of exposure at or below the
cap for both payer and receiver. No funding moves while one side is empty.

Between two touches of the contract open interest cannot change, so the rate over the elapsed
blocks is exact. The index used for those blocks is the one at the later touch.

Funding is what pays the scarce side to show up. It is deliberately small next to the index's own
moves: at the default parameters the most a fully one-sided book pays is 1% of matched notional per
interval of about a day.

## 4. Fees

Whoever changes the match pays the positions it changes it for. The contract keeps nothing. A fee
is charged on **exposure**, not on nominal size:

```
fee(e)  = ceil(ceil(e × index) × feeRatio) + ceil(e × lead)
spot    = index(reward now, this block's difficulty)        no average
```

| Call            | Paid to                | Exposure `e` charged                                             | Charged           |
| --------------- | ---------------------- | ---------------------------------------------------------------- | ----------------- |
| `openPosition`  | the other side         | what the entry adds to the matched size                          | flat fee and lead |
| `openPosition`  | the entrant's own side | the share of the match it takes from the positions already there | flat fee and lead |
| `closePosition` | the other side         | what the exit removes from the matched size                      | flat fee and lead |
| `closePosition` | the leaver's own side  | the rest of the leaver's exposure, which passes to them          | flat fee and lead |

The lead is charged when the index is about to move the entrant's way, or against the leaver:

```
lead = max(0, spot − index)    long opening, short closing     (the rise still to come)
       max(0, index − spot)    short opening, long closing     (the fall still to come)
```

With `own` and `opposite` the open interest on the two sides before the call:

```
open:   given = min(own + size, opposite) − min(own, opposite)                → other side
        taken = min(own, opposite) − min(own + size, opposite) × own / (own + size)   → own side
close:  removed = min(own, opposite) − min(own − size, opposite)              → other side
        passed  = size × min(own, opposite) / own − removed                   → own side
```

A fee is added to the receiving side's pot and accumulator while the payer is not on that side's
books (before an entrant joins, after a leaver has gone), so nobody has a share in their own fee.
An exit fee comes out of what the position is paid and cannot exceed it. A liquidation pays the
bounty first and then the same exit fee from what is left, so that being liquidated is not a
cheaper way out than closing. (Where the position cannot pay both, the keeper is paid first: an
owner liquidating through a second account then keeps up to the bounty more than a close leaves.)

**Why exposure and not size.** v0.2.0 as first written charged the entry fee on nominal size, to
whoever was already there, and let them leave for nothing. The review (security.md) showed what
that allows: a dust position on an empty side collecting the first real entrant's whole fee; a
counterparty that appears in an entrant's block, is paid the fee and is gone before the next one;
a counterparty that is paid a lead and leaves before the move the lead paid for. Charged on
exposure in both directions, each of those nets nothing:

- An entry that neither adds to the match nor takes from anybody is free. So is an exit that
  leaves the match as it was and passes on no exposure. The first position in an empty market and
  a position that was never matched pay nothing.
- A counterparty that arrives is paid by the positions it serves and pays them the same on the way
  out. Round one transaction by somebody else, being there for a block earns nothing; a test
  drives random sequences of opens and closes inside one block and requires that the account never
  ends it better off.
- What an entry pays the positions it dilutes does not depend on what else is opened and closed
  around it in the block.
- Exposure taken on for a fee cannot be handed on for nothing. A position on the heavier side that
  leaves while its side is matched passes its exposure to its neighbours and pays them for it, as
  it was paid. Without that, size parked beside a resting position took its share of every
  taker's fee and left the resting position all of the exposure (second review, M-1). The cost
  falls on an honest position too: leaving the heavier side of a matched book is not free.

**What this does not cover.** A fee is paid to whoever is on the receiving side at the moment it
falls due. When two positions on opposite sides leave in one block, an account that opens beside
the first is paid by it for the exposure it inherits and by the second for losing that exposure
again, and then leaves unmatched for nothing. Both leavers are paid what they were quoted; what the
account takes is the fee one of them would have had from the other. This is open (security.md,
third review). Closing it needs fees that are earned by carrying exposure over time and not by
being present at an event, which is a change of mechanism.

**Why the lead.** The average lags difficulty by design, so when difficulty has moved, part of the
index's next move is public. In v0.1.0 that was free money against whoever was already in the
book. The lead is the whole of the move the average has yet to make at this block's difficulty,
charged to whoever would gain from it by entering or escape it by leaving, and paid to whoever
would otherwise bear it.

**What the lead does not see.** Difficulty itself lags hashrate: ETC moves it by at most 1/2048 a
block, so after hashrate changes, difficulty follows over some 1,500 blocks and block times say so
from the start. The lead measures the average against this block's difficulty, not against where
difficulty is heading. After a 20% change in hashrate, 100 blocks on, the lead is about 1.4% of
notional and the move still to come about 14% to 20%. A position that enters or leaves on that
information pays the 1.4% and the flat fee and keeps the rest. This is the largest open finding of
the review and is stated in security.md with numbers; it is a property of opening and closing at
an index instead of a traded price, and the remedies (a lead measured against a hashrate estimate
from block times, or an exit delay as long as difficulty's own lag) are mechanism changes for a
later version.

**What it costs an honest trader.** The flat fee on the exposure they take or give up, in and out,
and, for an order placed in the direction the index is already moving, the catch-up everyone can
see. An order that waits for the average to catch up pays only the flat fee. Both calls take a
bound because the fee is set by the block that mines them: `maxFee` on `openPosition`, quoted by
`previewEntryFee`, and `minPaid` on `closePosition`, quoted as `closeValue − exitFee` by
`previewPosition`.

## 5. Margin and liquidation

Ratios are immutable constructor parameters measured against **notional at the current index**
(`size × index`) on the full nominal size:

|                    | Default                                                        |
| ------------------ | -------------------------------------------------------------- |
| Initial margin     | 150%                                                           |
| Maintenance margin | 85%                                                            |
| Liquidation bounty | 5% of notional, from the position and then from its side's pot |

v0.1.0 measured both against notional at entry. A position that sat unmatched while the index rose
then kept a requirement from a market that no longer existed, and could be matched later with a
fraction of the margin its real exposure called for; its loss became its side's (security.md).
Measured at the current index, a position's requirement follows what it is worth now:

- A **short** loses one for one as the index rises while its requirement rises too. Opened at the
  minimum and fully exposed, it is liquidated after a rise of `(1.5 − 0.85) / 1.85`, about 35%.
- A fully exposed **long** opened at the minimum cannot be liquidated by a falling index: its
  requirement falls with its equity, and it still has margin when the index reaches zero. Its loss
  is capped at its notional.
- A **long that is not fully exposed** gains on its exposed size while its requirement grows on its
  whole size. A rising index can take it below maintenance: unexposed, after a rise of
  `1.5 / 0.85 − 1`, about 76%. This is the rule that removes the stale position, and it means a
  position left idle on the heavier side through a large rise has to be topped up or closed.

The maintenance ratio is at most 100%. Initial margin above 100% of notional is deliberate: the
index has difficulty in the denominator, so a short's loss is unbounded. `openPosition` takes a
`[minIndex, maxIndex]` band; margin sized for `maxIndex` is sufficient anywhere inside it. Margin
can be removed while equity stays at or above the initial requirement at the current index.

Anyone may call `liquidate` on a position whose equity is below maintenance. The position is
settled as a close. The caller's margin balance is credited the bounty: it comes out of what the
position is paid, and if that is less than the bounty the rest is taken from the position's side
and charged to the positions that remain there (`Mutualised`). The bounty therefore does not
vanish as a position decays; a position with nothing left is still worth removing, and the cost of
having left it there falls on its own side. There is no partial liquidation.

## 6. Solvency

The contract's whole balance is accounted for at all times:

```
address(this).balance ≥ totalMarginBalance + longPot + shortPot
```

with equality unless someone force-sends coin (which is then stuck, and harmless). The rules that
keep it so:

1. A transfer between pots is capped at the paying pot (`Accrued.capped`).
2. A position leaving a side is paid `clamp(equity, 0, pot)`.
3. If a position leaves with negative equity, or is paid less than its equity, the difference is
   spread over the positions remaining on **its own side** (`Mutualised`). The other side has
   already been paid from the pot.
4. Rounding always favours the pots: losers are rounded up, winners down.

Rule 3 is the residual risk a participant carries: a late liquidation on your side costs your side,
bounty included. The maintenance buffer and the bounty are what make late liquidations unlikely;
nothing makes them impossible. `closePosition` takes `minPaid`, so a position whose side is short
can decline to leave for less than it expects.

Fees move coin from a payer's balance or proceeds into a pot and raise that side's accumulator by
the same amount, rounded down, so they do not touch the identity above.

Each side's open interest is limited to `maxOpenInterest`. The limit bounds what a new deployment
can hold while it is being proven; it is not a solvency rule.

## 7. Liveness

Every state-changing call first accrues to the current block. Accrual cannot revert for any
difficulty, any gap in blocks or any pot size, so a position can always be closed and a balance
withdrawn. If the chain's difficulty opcode stops reporting proof-of-work difficulty the index
stops meaning anything; the constructor refuses to deploy on such a chain, and positions can still
be closed.

## 8. Parameters

| Parameter                 | Mordor     | ETC (draft) | Meaning                                     |
| ------------------------- | ---------- | ----------- | ------------------------------------------- |
| `eraLength`               | 2,000,000  | 5,000,000   | ECIP-1017 era length                        |
| `unitHashrate`            | 1e3 (kH/s) | 1e9 (GH/s)  | Hashes per second in one unit               |
| `emaWindowBlocks`         | 270        | 270         | About an hour                               |
| `emaSampleCapBlocks`      | 32         | 32          | Most blocks one sample stands for           |
| `fundingIntervalBlocks`   | 6,600      | 6,600       | About a day                                 |
| `initialMarginRatio`      | 1.5        | 1.5         | Of notional at the current index            |
| `maintenanceMarginRatio`  | 0.85       | 0.85        | Of notional at the current index; at most 1 |
| `liquidationPenaltyRatio` | 0.05       | 0.05        | Of notional at the current index            |
| `premiumScale`            | 0.1        | 0.1         | Mark premium at full skew                   |
| `fundingK`                | 0.125      | 0.125       | Rate per interval per unit of premium       |
| `fundingCap`              | 0.01       | 0.01        | Per interval                                |
| `minNotional`             | 0.01 coin  | 0.1 coin    | Dust floor                                  |
| `feeRatio`                | 0.005      | 0.005       | Flat fee on exposure, each way; at most 0.1 |
| `maxOpenInterest`         | 1,000      | 10,000      | Units per side                              |

Funding in v0.1.0 ran on a 270-block interval, which at full skew moved about 1.25% of matched
notional an hour; the interval is now a day. The ETC column is a draft: the open interest limit in
particular is a placeholder to be set against the size the first deployment should be allowed to
reach.

The constructor refuses parameters that break the contract's arithmetic. `scripts/deploy/create2.js`
additionally refuses parameter files that would deploy a market nobody should use: an average
window under 16 blocks, a sample cap above a quarter of the window, a dust floor under 0.01 coin, a
penalty above a quarter of maintenance, or initial margin below notional.

Mordor's hashrate is tiny and erratic (a few hundred kH/s in total, with the index swinging
severalfold within a month); its unit is chosen so that the index is a readable number, between
about 8 and 30 coin per kH/s per day through 2026, not to model anything. The deployment script prints the starting index before it sends anything.

## 9. Differences from the original concept note

| Concept note                            | Contract                                                                                              | Why                                                                     |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Unspecified counterparty                | Skew-scaled pari-mutuel pots                                                                          | Solvent by construction with no pool, oracle or admin                   |
| Index includes fees                     | Subsidy only                                                                                          | Fees are not readable on chain                                          |
| Windowed TWAP of difficulty             | Lazy exponential average                                                                              | One slot, no keeper schedule                                            |
| Era step left in the index              | In the index, not in profit and loss                                                                  | A scheduled step is not a risk, and settling it pays the last to arrive |
| No fee                                  | Fees on exposure, in and out, paid to the positions it is taken from or given to                      | The index lags, so a trade at the index is a trade at a stale price     |
| Margin below notional                   | 150% / 85% of notional at the current index                                                           | A short's loss is unbounded; a requirement fixed at entry goes stale    |
| `openPosition(isLong, size, maxIndex)`  | `openPosition(isLong, size, margin, minIndex, maxIndex, maxFee)`                                      | Explicit margin; bounds on everything the mining block decides          |
| `closePosition(id)`                     | `closePosition(id, minPaid)`                                                                          | What a close pays depends on the block, the match and the side's pot    |
| `addMargin(id)` payable only            | `addMargin(id, amount)` payable                                                                       | Can draw on the margin balance                                          |
| Liquidation penalty on remaining margin | Bounty as a share of current notional, topped up from the side's pot                                  | Does not shrink as the position decays                                  |
| —                                       | `poke`, `getMark`, `getMarket`, `getOpenPositions`, `previewPosition`, `previewEntryFee`, `getParams` | Keepers and the dapp need them                                          |
