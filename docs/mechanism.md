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
to be built from samples. The contract keeps a block-weighted exponential moving average, updated
whenever any state-changing function runs:

```
ema ← ema + (difficulty − ema) × min(elapsed, W) / W
```

One storage slot, no keeper schedule. If the contract is not touched for `W` blocks or more the next
touch sets the average to the current difficulty. Consensus limits how fast difficulty can move
(about 0.05% per block up, under 5% per block down), which bounds what any one sample can do.

**Era boundary.** The subsidy falls by a fifth at each boundary and the index falls with it in one
block. The step is known years ahead. The contract does not smooth it away: the intent was that a
move everyone can see coming is priced by who is willing to stand on which side (section 3). In
v0.1.0 it is not: capped funding cannot price a 20% step, and a short opened in the last block
collects it. See [security.md](security.md#mechanism-findings), finding 3.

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
  nominal size and pushes skew, and so the funding rate the whole side pays, towards the cap. The
  race is bounded by capital and self-penalising, but it exists.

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

Funding is the only thing that pays the scarce side to show up. Ahead of an era boundary shorts
crowd in, are scaled down and pay longs. The cap on the rate keeps that payment far below the step
itself.

## 4. Margin and liquidation

Ratios are immutable constructor parameters measured against **entry notional**
(`size × index` at entry, rounded up) on the full nominal size:

|                    | Default                                                   |
| ------------------ | --------------------------------------------------------- |
| Initial margin     | 150%                                                      |
| Maintenance margin | 115%                                                      |
| Liquidation bounty | 5% of entry notional, capped at what the position is paid |

Margin above 100% of notional is deliberate. The index is a ratio with difficulty in the
denominator: a fall in hashrate raises it without bound, so a short's loss is unbounded while a
long's is capped at its notional at the current index. That is its entry notional only for a
position matched since it opened: one left unmatched while the index rose can lose several times
its entry notional (security.md, finding 1). `openPosition` takes a `[minIndex, maxIndex]` band; margin sized for
`maxIndex` is sufficient anywhere inside it.

Anyone may call `liquidate` on a position whose equity is below maintenance. The position is settled
as a close and the caller's margin balance is credited the bounty. There is no partial liquidation.

## 5. Solvency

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

Rule 3 is the residual risk a participant carries: a late liquidation on your side costs your side.
The maintenance buffer and the open bounty are what make late liquidations unlikely; nothing makes
them impossible.

## 6. Liveness

Every state-changing call first accrues to the current block. Accrual cannot revert for any
difficulty, any gap in blocks or any pot size, so a position can always be closed and a balance
withdrawn. If the chain's difficulty opcode stops reporting proof-of-work difficulty the index
stops meaning anything; the constructor refuses to deploy on such a chain, and positions can still
be closed.

## 7. Parameters

| Parameter                 | Mordor     | ETC (draft) | Meaning                               |
| ------------------------- | ---------- | ----------- | ------------------------------------- |
| `eraLength`               | 2,000,000  | 5,000,000   | ECIP-1017 era length                  |
| `unitHashrate`            | 1e3 (kH/s) | 1e9 (GH/s)  | Hashes per second in one unit         |
| `emaWindowBlocks`         | 270        | 270         | About an hour                         |
| `fundingIntervalBlocks`   | 270        | 270         | About an hour                         |
| `initialMarginRatio`      | 1.5        | 1.5         |                                       |
| `maintenanceMarginRatio`  | 1.15       | 1.15        |                                       |
| `liquidationPenaltyRatio` | 0.05       | 0.05        |                                       |
| `premiumScale`            | 0.1        | 0.1         | Mark premium at full skew             |
| `fundingK`                | 0.125      | 0.125       | Rate per interval per unit of premium |
| `fundingCap`              | 0.01       | 0.01        | Per interval                          |
| `minNotional`             | 0.01 coin  | 0.01 coin   | Dust floor                            |

Mordor's hashrate is tiny and erratic (a few hundred kH/s in total, with the index swinging
severalfold within a month); its unit is chosen so that the index is a readable number, between
about 8 and 30 coin per kH/s per day through 2026, not to model anything. The deployment script prints the starting index before it sends anything.

## 8. Differences from the original concept note

| Concept note                            | Contract                                                                           | Why                                                                      |
| --------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Unspecified counterparty                | Skew-scaled pari-mutuel pots                                                       | Solvent by construction with no pool, oracle or admin                    |
| Index includes fees                     | Subsidy only                                                                       | Fees are not readable on chain                                           |
| Windowed TWAP of difficulty             | Lazy block-weighted EMA                                                            | One slot, no keeper schedule                                             |
| Margin below notional                   | 150% / 115% of entry notional                                                      | A short's loss is unbounded                                              |
| `openPosition(isLong, size, maxIndex)`  | `openPosition(isLong, size, margin, minIndex, maxIndex)`                           | Explicit margin; a band protects both sides and bounds the margin needed |
| `addMargin(id)` payable only            | `addMargin(id, amount)` payable                                                    | Can draw on the margin balance                                           |
| Liquidation penalty on remaining margin | Bounty as a share of entry notional, capped at payout                              | Does not shrink as the position decays, until its payout falls below it  |
| —                                       | `poke`, `getMark`, `getMarket`, `getOpenPositions`, `previewPosition`, `getParams` | Keepers and the dapp need them                                           |
