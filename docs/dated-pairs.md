# Dated pairs: a hashprice floor for one month

**Status: proposal.** Nothing described under "A series" exists. HashPerp v0.4.0 is used as it is, for
its index and nothing else.

> A miner pays a small premium. An ETC holder keeps it, and makes good the first 30% that hashprice
> falls that month.

Figures marked "history" come from `scripts/research/pairs.js` on Coin Metrics' daily hashrate of
ETC, 25 July 2016 to 23 May 2026. What the design takes from the contract is checked in
`test/HashPerp.series.test.js`. [long-vault.md](long-vault.md) describes the parties and the history of
price and hashrate, [mechanism.md](mechanism.md) the contract.

## 1. Why another instrument

A miner that wants 30 days of cover from the perp locks 150% of 30 days of the revenue it hedges.
For a farm of 50 GH/s that earns 3.5 coin a day and hedges half of it, that is 78.75 coin, more than
22 days of everything it earns, to stand behind a loss without a limit. Most small farms do not have
it.

A dated pair asks for the most that can be lost and no more. A pot is filled on the first day and
divided on the last. One token owns what the miner is owed, the other owns the rest, and the two
together always own the pot. There is nothing to top up and nobody to liquidate.

|                        | Perp                            | Dated pair, a floor               |
| ---------------------- | ------------------------------- | --------------------------------- |
| The farm above puts up | 78.75 coin, returned at the end | 2.6 coin, spent (a premium of 5%) |
| Ends                   | When the owner closes           | On a date                         |
| Costs                  | Funding, which changes          | The premium, known at the start   |
| Pays                   | When the index moves            | Once, at the end                  |
| Covers                 | Any move                        | The first 30%                     |
| When hashprice rises   | The short pays                  | The miner keeps it                |
| The other side         | Has to be matched every day     | Is paid in full on the first day  |

It does not replace the perp. A miner with no end date and the capital for it is better served by a
position than by a new series every month.

## 2. What it pays

A series has a start, a length of 30 days and a range. Let `s` be the hashprice at the start and
`m` the mean over the month, both at the same block reward. For every coin in the pot:

```
floor token  = clamp((high − m / s) / (high − low), 0, 1)
backer token = 1 − floor token
```

A **floor** has the range 70% to 100%. A pot of one coin covers 1 / 0.3 = 3.33 coin of revenue. The
farm hedges 52.5 coin with a pot of 15.75.

At a premium of 5% of the revenue hedged, the farm pays 2.625 and backers put in 13.125:

| The month         | Mined | Floor pays | Farm ends with | Backers gain or lose |
| ----------------- | ----- | ---------- | -------------- | -------------------- |
| Hashrate down 20% | 131.3 | 0          | 128.6          | +2.6 (+20% of stake) |
| No change         | 105.0 | 0          | 102.4          | +2.6 (+20%)          |
| Hashprice down 5% | 99.8  | 2.6        | 99.8           | 0                    |
| Hashrate up 20%   | 87.5  | 8.75       | 93.6           | −6.1 (−47%)          |
| Hashrate up 50%   | 70.0  | 15.75      | 83.1           | −13.1 (−100%)        |

The mean of the month and not its last day, because a miner earns every day of it. A rise in hashrate
on the twentieth costs a miner ten days and moves the mean by ten days.

**The same contract with a range of 70% to 130% is a lock**: the farm gives up the good months inside
the range as well, and pays about half of a pot twice the size: 15.75 coin where the floor costs 2.6. The floor
comes first.

## 3. What a floor is worth

History, every day as a start, a floor of 30% for 30 days. Premiums are shares of the revenue hedged.

|                                     | Since 2023   | Ten years, the Merge included |
| ----------------------------------- | ------------ | ----------------------------- |
| Paid out on average: the break-even | 2.2%         | 4.8%                          |
| … 95% of resampled histories        | 1.8% to 3.0% | 3.3% to 6.4%                  |
| Paid something                      | 55%          | 51%                           |
| Paid the whole pot                  | none         | 3.1%                          |

|                | Since 2023: mean on stake, ahead, worst | Ten years: mean on stake, ahead, worst |
| -------------- | --------------------------------------- | -------------------------------------- |
| Backer paid 3% | +3.0%, 73%, −54%                        | −6.5%, 65%, −100%                      |
| Backer paid 5% | +11.3%, 85%, −50%                       | +1.0%, 72%, −100%                      |
| Backer paid 6% | +15.9%, 88%, −48%                       | +5.2%, 75%, −100%                      |

Returns are for one month on the stake, not a year.

| Year       | 2017  | 2018 | 2019 | 2020 | 2021 | 2022 | 2023 | 2024 | 2025 |
| ---------- | ----- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |
| Break-even | 11.2% | 5.3% | 3.2% | 5.2% | 5.4% | 6.3% | 1.8% | 3.0% | 2.1% |

**A backer is ahead in most months at a premium that loses money.** At 3% over the ten years it was
ahead in 65% of them and lost 6.5% of its stake in the average one. The page that shows a return
shows this table with it.

The two columns are what the sides will argue about. A miner points at the first and a backer at the
second, and an auction has room between about 2% and 5%.

**Range and length.** Since 2023 the width changes nothing: 2.1% for a floor of 10% and 2.2% for 20%,
30% and 50%, because no month fell far. Over ten years it is 3.0%, 4.2%, 4.8% and 5.0%. A width of
30% takes nearly all of what a wider one would and leaves the backer a known limit. A longer series
costs more: 3.1% for 60 days and 3.9% for 90 since 2023, 6.5% and 7.7% over ten years.

## 4. A series

### Settling on HashPerp

HashPerp keeps one day of readings, so a series has to write the month down itself. It uses
`lastInverse`, the mean of `1 / difficulty` over the last window, which is public.

- **One look a window.** Windows of 6,400 blocks lie end to end, so the mean of 30 looks taken a
  window apart is the mean of all 960 readings. The test finds them equal.
- **No block reward in it.** The index falls by a fifth when an era ends, and `lastInverse` does not.
  Nobody is paid for a date known years ahead, as in the perp. The test takes a month across an era.
- **A look is `poke(0)` and a read, and then a check** that `lastAccrualBlock` is this block. While
  HashPerp has no index the call succeeds and `lastInverse` is an old one.
- **Anyone can take it, for a bounty.** The first look in each window counts. Whoever is ahead has
  its own reason to take it.
- **The readings have to be there.** In a quiet perp market nobody pays for them. A series pays for its
  own month with `fundReadings`: 30 × 32 × 0.0004 = 0.384 coin at the ETC draft, out of the auction.
  `poke` credits the series with a reading bounty when it takes one, so it needs a way to pass that on.

A window nobody looked in is left out of the mean. If fewer than 20 of 30 were taken the series has not
measured the month, and the pot goes back as it came: the premium to floor tokens and the stake to
backer tokens.

### From auction to payout

1. **Auction.** Miners bid the premium they would pay and backers the premium they want, both as a
   share of the pot, since the starting hashprice is not known yet. Orders are backed by coin and
   binding. One price clears the lot.
2. **Notice.** The start is read at least `noticeBlocks` after the auction closes, 13,200 on ETC, for
   the reason a request waits: hashrate that has changed shows in block times days before it is in the
   index. An auction held against a start already known sells the difference.
3. **The month.** Thirty looks. Both tokens are ERC-20 and can be sold. The price moves on news before
   the mean does, and a pool's liquidity pays for that.
4. **Payout.** Each token takes its share of the pot.

**A whole pair can be made or redeemed at any time** for one coin, with no index, no notice and no
effect on anyone, because the two halves always add up to the pot. That holds before, during and after
the month and does not depend on HashPerp. The series size limit applies to making them.

### Rules

- **Coin only.** The pot is wrapped ETC and pays wrapped ETC. No price feed.
- **No manager and no way to change a series.** Range, length and limit are fixed when it is made.
- **A size limit for each series**, and one budget with the perp (section 5).
- **One series a month to begin with.** Every further range and date divides the same few backers.

## 5. What can go wrong

- **The buyer knows more.** A miner about to switch machines on can buy floors first. The notice covers
  what is public and not what a miner plans. Nothing here prevents it; backers have to charge for it.
- **A producer moves difficulty with its timestamps, for nothing**
  ([mechanism.md, section 4](mechanism.md#what-this-does-not-cover)). What hurts a backer is a high
  start and a low month. By the model there, the largest producer stamping multiples of 9 would raise
  the index by 14% at 43% of blocks. If it did that before the start and went back to its habit after,
  the month would be about 12% under the start: two fifths of the pot, for a premium of a sixth of it
  (arithmetic on the model, not a replay).
- **The start is one day.** The month is a mean of 30 windows and the start is a single one, so moving
  the start is worth thirty times moving any other day. A pause by a miner with 30% of hashrate moves a
  day's mean by 2%. Taking the start as the mean of several days makes this dearer and makes the start
  staler. Not decided.
- **The limits add up.** The same move of difficulty pays on the perp and on every series open at the
  time. `maxOpenInterest` and the size of all open series are one budget and have to be set as one.
- **A producer with most of the blocks** can keep looks and readings out, as it can any transaction.
  One had 61% to 65% of ETC's blocks from July to October 2026. A holder that is losing gets its money
  back if ten looks are missed, so for a producer this rule is worth something. It has to be weighed
  against settling on whatever was measured.
- **Cover ends with the month.** The next series starts from the hashprice of its own day. If
  competition arrives and stays, a miner is made good for one month and not for good.
- **In coin.** Downtime, power and the price of ETC are the miner's own.

## 6. The backer

A backer is long hashprice with a limit on both ends. What [long-vault.md](long-vault.md#3-what-the-long-sells)
found applies: the loss comes when hashrate arrives. Over ten years two thirds of a long's losses came
while the price of ETC rose, and since 2023 about half.

Backing floors and holding a long lose in the same months, so a holder with both has more of one bet and
not two. A backer can hedge with a short on the perp only in part: at the start that takes a short of
about half the revenue covered, at 150% margin, three times the backer's own stake, and the right size
changes daily while the perp takes two days to follow.

**A vault for backers** pools coin and bids in each auction. It is a simpler contract than the long
vault: entry and exit fall between series, when everything it owns is coin, so its shares need no
estimate of what a position is worth. It needs a lowest premium it accepts, set in advance and in
public. That figure is the whole of its risk policy, and section 3 is what there is to set it with.

## 7. What this does not show

- **That miners will pay it.** The history says what a floor would have cost a backer, not what a miner
  would give.
- **That the future is like either column.** 1,209 overlapping starts since 2023 are about 40 separate
  months. The ten years hold one Merge, and miners whose machines could mine other coins.
- **What an auction clears at with few bidders.** ETC has little on-chain liquidity. One backer facing
  many miners sets the price.

## 8. Next

1. **Ask miners:** _would you pay 2.5% of a month's output to have half your income covered against the
   first 30% that hashprice falls?_ That is the farm above at a premium of 5%.
2. If they would: one series on Mordor, with a fixed premium in place of an auction, to test the looks
   and the payout.
3. Replay the start-day attack against it, then settle the start, the rule for missed looks and the size
   limit.
4. The auction, and after it a vault for backers.
