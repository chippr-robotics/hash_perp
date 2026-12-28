# Who takes each side, and a vault for the long side

**Status: proposal.** Nothing described under "The vault" exists. HashPerp v0.4.0 is used as it is.

> Committed miners pay ETC holders a premium to absorb the shock when speculative miners show up.

Figures marked "history" come from `scripts/research/funding.js` on Coin Metrics' daily price and
hashrate of ETC, 25 July 2016 to 23 May 2026, 3,590 days. Figures marked "replay" come from the
contract itself at ETC's draft parameters (`test/HashPerp.wrapper.test.js`). [mechanism.md](mechanism.md)
describes the contract.

## 1. Three parties

|                       | Role                | Position      | Gets                                   | Gives                                    |
| --------------------- | ------------------- | ------------- | -------------------------------------- | ---------------------------------------- |
| **Committed miner**   | Buys protection     | Short         | A lump sum when competition arrives    | Funding, while shorts outnumber longs    |
| **ETC holder**        | Sells protection    | Long          | That funding, on coin that sat idle    | Coin when hashrate rises                 |
| **Speculative miner** | Is the event itself | Often neither | Whatever the chain pays while it stays | The uncertainty that the other two trade |

The third party matters whether or not it ever calls the contract. If hashrate never moved nobody
would need cover, and nobody would be paid for giving it.

**It arrives fast and leaves slowly, and part of it stays** (history, Ethereum's Merge):

| Day                             | ETC hashrate, TH/s |
| ------------------------------- | ------------------ |
| 1 September 2022                | 44                 |
| 16 September, the day after     | 230                |
| 30 September                    | 153                |
| 15 March 2023, six months after | 121                |

**It is also the best informed trader there is.** It can short, wait out the notice, switch its
machines on and be paid by the longs. The notice covers what is public and not what a miner plans
([mechanism.md, section 4](mechanism.md#what-this-does-not-cover)). What bounds it is
`maxOpenInterest`, the hashrate it takes to move the index, and that a request is in public view
for two days. A newcomer that shorts to fix today's hashprice before moving machines does the same
thing for an honest reason and cannot be told apart. Longs have to charge for both.

## 2. What the short buys

A position pays on the **change** of the index, once. A miner loses the change every day it lasts.
So the size of a short is hashrate times days of cover. For 50 GH/s earning 3.5 coin a day, half of
it hedged:

|                                    | 1 day of cover | 30 days of cover |
| ---------------------------------- | -------------- | ---------------- |
| Notional                           | 1.75           | 52.5             |
| Margin at 150%                     | 2.625          | 78.75            |
| Hashrate up 20%: the short is paid | 0.29           | 8.75             |
| … the machines lose over 30 days   | 17.5           | 17.5             |
| Hashrate down 20%: the short pays  | 0.44           | 13.1             |
| … the machines gain over 30 days   | 26.3           | 26.3             |

Whether to hold the size or run it down depends on what is being fixed. Standard deviation of the
revenue of one particular month, in days of revenue (random walk of 2.1% a day, no funding):

| Hedge                                  | Left |
| -------------------------------------- | ---- |
| None                                   | 2.06 |
| 1 day of cover, held                   | 1.96 |
| 30 days of cover, held                 | 1.96 |
| 30 days of cover, one day closed a day | 0.00 |

Holding a constant 30 days pays for 30 days of every change, which suits a miner with no end date.
Running it down fixes one month.

The hedge is in coin. It does not cover downtime, the price of ETC, or the part of the short that
has no long opposite it.

## 3. What the long sells

**It is not protection against a fall in price.** The idea was that miners leave when the price
falls, the index rises, and a long gains coin as coin loses value. The history does not support it.
Slope of hashrate on price over 90 days, the second half of 2022 left out:

|            | Price rising | Price falling |
| ---------- | ------------ | ------------- |
| All years  | 0.55         | 0.18          |
| Since 2023 | 0.28         | 0.02          |

Over 24 falls of 30% or more in 30 days, the median change in hashrate was −2.5%. Over 15 falls of
40% or more in 90 days, hashrate ended higher in 10. Coin put into a fully matched long came out of
those falls about where plain coin did: −34% in dollars against −35%, and −46% against −47%
(outside the Merge).

**It is closer to a covered call.** Miners come when the price rises, so the long tends to pay when
the coin it has left is worth more. Over the ten years 67% of a long's losses fell in periods when
the price rose, which were 46% of all periods. Since 2023 it is 47% of losses in 38% of periods, so
the pattern is there and weaker.

**Without funding the long loses.** Hashrate has grown. What a long needs, held 30 days at a time
on 150% margin and fully matched (history):

|               | Since 2023                    | Ten years, the Merge included |
| ------------- | ----------------------------- | ----------------------------- |
| To break even | 0.023% a day, 4% more shorts  | 0.056% a day, 9% more shorts  |
| To earn 10%   | 0.064% a day, 11% more shorts | 0.097% a day, 17% more shorts |
| To earn 20%   | 0.105% a day, 18% more shorts | 0.139% a day, 25% more shorts |
| Worst 30 days | −20% of margin                | −57% of margin                |

"More shorts" is open interest against open interest. Returns are a year on margin. The draft
parameters can pay this: funding reaches its cap of 1% a day at nine shorts to a long.

The averages hide the years. More shorts than longs needed to break even:

| 2017 | 2018 | 2019 | 2020 | 2021 | 2022 | 2023 | 2024 | 2025 |
| ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |
| 138% | none | 4%   | none | 45%  | 58%  | 7%   | 28%  | none |

The break-even is therefore poorly known: 95% of resampled histories since 2023 put it between none
and 22%, and over ten years between none and 42%.

For the short, 25% more shorts than longs costs 0.139% a day on the 80% of its size that is live.
For the miner in section 2 that is about 1.75 coin a month, out of 105 mined.

**Where the ratio settles.** High funding brings longs and low funding sends them away, so the
ratio should rest where the last long is just paid enough. The table puts that at 10% to 25% more
shorts. The notice makes arriving a commitment: requests are public and binding, so longs that
chase the same funding can arrive together and end it, or end up paying it.

## 4. The vault

A vault pools coin from holders, keeps long positions with it and issues ERC-20 shares, which can be
traded. It is an underwriter with a fixed rule and not a fund with a manager.

### Shape

1. **HashPerp**, unchanged.
2. **Lots.** One small contract owns each position. HashPerp credits proceeds to the owner's
   balance, so separate owners keep the proceeds of separate closes apart. Handing over the lot
   hands over the position, which HashPerp itself has no way to do.
3. **The vault**, holding wrapped ETC and lots. Entry and exit follow
   [ERC-7540](https://eips.ethereum.org/EIPS/eip-7540), the standard for vaults where a request is
   made first and claimed later.
4. **Swaps from other tokens** at the edge, with a minimum the user sets. Other tokens held inside
   the vault would need a price feed.

### Shares are priced after the notice

A vault that sells shares at the value of the block that asks undoes the notice for everyone in it.
Hashrate falls by 20%; a long at 200% margin (replay):

|                               | Index   | Worth of the long |
| ----------------------------- | ------- | ----------------- |
| When the deposit is asked for | +0.10%  | +0.06%            |
| A notice later                | +24.96% | +12.97%           |
| Still to come after that      | +0.03%  | +0.21%            |

An account that deposits as much as the vault holds at the first line and is priced there takes
half of the gain from the holders who were in it: 6.45% of its stake.

So deposits and withdrawals are gathered into a batch, the batch makes its requests, and shares are
minted and burned at the value of the block that executes them. A batch that has been submitted
cannot be cancelled, for the reason a request cannot.

**The vault need not be there.** Anyone can execute a request, and HashPerp calls nobody back. But
an active position stores its side's accumulator at activation, so the worth of an older lot in that
block is

```
margin + size × (entryAcc of the new lot − entryAcc of the older lot) / 1e36
```

which the replay finds exact to the wei, with a keeper executing and the index moving on
afterwards. It holds while the older lot's margin and entry are as they were. A liquidation notice
rewrites both, so the vault has to bring a lot's record up to date after one, and after any close.

### Rules

- **Long only.** Miners are natural shorts and longs are what is scarce. A fully matched long is
  not liquidated by a falling index.
- **A fixed margin of 200%** of notional at the request. Returns in section 3 are on 150%; on 200%
  they and the losses are three quarters of that.
- **A floor on funding.** Open new lots only while funding would be at least 0.06% a day, about 10%
  more shorts than longs. Held at that ratio, a long earned about 9% a year on 150% margin since
  2023, and 1% over the ten years. The floor is tested **after** counting the vault's own size and
  every pending request on either side: with shorts `S` and longs `L`, the vault's own among them, new
  lots come to at most `S / 1.1 − L`. Otherwise the vault crowds out what it came for. Coin waits as wrapped ETC until
  there is room.
- **A cap** of half the long side's `maxOpenInterest`. That limit is the budget for what a producer
  can take by moving difficulty ([mechanism.md, section 8](mechanism.md#8-parameters)), and demand
  for the vault is no reason to raise it.
- **A ladder of lot sizes.** There is no partial close, so withdrawals are met by closing whole
  lots.
- **Worth is capped at the side's pot.** `closeValue` caps each position at the pot by itself, so a
  sum over lots can count the same coin twice when the pot is short.
- **A way out in kind.** A holder can take lots for shares, as a proportional slice of size as well
  as of worth.
- **No manager.** There is one market and one side. Roles that move money between markets have
  nothing to do here and would have to be trusted.

### What a holder is told

The premium pays for ordinary months. It does not stop a bad one: the worst 30 days in the history
took 57% of margin. The page that states a return states that beside it.

Shares can trade at once while the vault takes two days or more, so a pool for them reacts to news
before the index does, and whoever provides its liquidity pays for that. When the vault is full
nothing holds a premium down.

## 5. What this does not show

- **That miners will short.** The ratio of shorts to longs is an input to every return above. This
  is the open question, and only a market answers it.
- **Liquidations.** The figures assume a long is always matched. When the index jumps, shorts are
  liquidated and longs lose their match in the middle of what they gain from. Since 2023 the index
  rose by the 35% that puts a short at the minimum below maintenance in about 1% of 30-day periods.
- **That the future is like 2023 to 2026.** Four falls of 40% and five of 30% are a small sample.
  Earlier years had miners whose machines could mine other coins.
- **Funding holds.** Returns are at a constant ratio. The floor governs entry; what the vault does
  when funding falls below it, or turns, with lots open is not decided.

## 6. Also considered

- **A vault on the short side.** It needs margin when the index jumps and competes with miners for
  the same longs.
- **Shares priced at the block that asks.** Section 4.
- **Dated pairs.** Lock coin, issue two tokens, and split the coin at the end of a month by its mean
  hashprice. No margin calls and no funding. It suits a small miner better than locking 78.75 coin,
  needs its own counterparty, and adds no depth to the perp. Proposed in
  [dated-pairs.md](dated-pairs.md), and to be tried before this vault: it asks less of a miner, and
  whether miners will pay for cover is the question both depend on.

## 7. Next

1. The vault on Mordor, with the attack in section 4 replayed against it.
2. A rule for lots that are open when funding falls below the floor.
3. An estimate of how much miners would short, from miners.
