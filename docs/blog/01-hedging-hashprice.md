# Hedging hashprice on Ethereum Classic

_Draft for review. For miners and for traders who want hashprice exposure. The figures are the
draft parameters for Ethereum Classic and can change before a deployment that holds value._

A miner is paid in coin and pays in electricity. The coin a machine earns each day depends on two
things the miner does not control: the block reward and the network difficulty. When other miners
switch on, difficulty rises and every hash earns less. Hash Perp is a contract that lets a miner
sell that risk and lets someone else take it.

## What the contract tracks

The contract tracks hashprice. Hashprice is the coin that one unit of hashrate earns in one day.
On Ethereum Classic the unit is one gigahash per second.

The contract computes hashprice from two numbers every block already carries: its height, which
gives the block reward, and its difficulty. There is no price feed and no operator. The index is
the average of a day of difficulty readings. It answers one question: what did a gigahash earn
over the last day.

## Long and short

A long position receives the index. It gains when hashprice rises, which is when difficulty falls.
A short position pays the index. It gains when hashprice falls, which is when difficulty rises.

A miner already owns the long side. The machines earn the index every day. A miner who wants a
steadier income therefore takes a short position.

A position pays when the index changes, and it pays once. If hashprice falls by a tenth and stays
there, the machines earn a tenth less every day, and the short is paid a tenth of its notional one
time. So the size of the short is the hashrate to be hedged times the number of days it should
cover. A short the same size as the hashrate covers one day.

Take 50 gigahashes that earn 3.5 coin a day, and a miner who wants to cover half of that for 30
days. The short is 25 units times 30 days, or 750 units, with a notional of 52.5 coin. If hashrate
on the network rises by a fifth, the machines earn 17.5 coin less over the next 30 days, and the
short is paid 8.75 coin, half of it. If hashrate falls by a fifth, the machines earn 26.3 coin more
over the 30 days, and the short pays 13.1 coin at once.

A miner who keeps that size is paid for 30 days of every change. A miner who wants to fix the
income of one particular month opens 30 short positions and closes one a day, because each day that
passes leaves one day less to cover.

The long side suits someone who wants what a miner earns without owning machines. It also suits
someone who has agreed to buy hashrate later and wants today's hashprice.

The scheduled cut in the block reward is left out. The reward falls by a fifth at a block known
years ahead. Nobody is paid for that step and nobody pays for it. A position settles on difficulty
alone.

## Nothing happens on the day

A position does not open in the block that asks for it. A request is made, and the position
becomes active about two days later at the index of that later time. Closing works the same way.
A request cannot be withdrawn once it is made.

The delay has a reason. Difficulty follows hashrate with a lag of hours, so the direction of the
index is partly public before the index moves. A trade at today's index would be a trade on
tomorrow's news. With a notice of two days, a trader who asked after a public fall in hashrate
ended behind in our replay. With a notice of one day the same trader ended ahead.

The cost is immediacy. A hedge is decided two days before it starts and two days before it ends.
This suits a miner who plans by the month. It does not suit someone who wants to trade the day.

## Margin

A position locks margin of 150 percent of its notional value at the time of the request. The
figure is above 100 percent because a short has no ceiling on its loss. The index can double. Since
September 2022 it has never risen more than 24 percent in two days.

The margin follows the notional, so it grows with the days covered. The short in the example above
locks 78.75 coin, which is more than 22 days of what the whole farm earns.

A position whose equity falls below 85 percent of its notional can be given notice by anyone. It
then pays a penalty of 5 percent and closes two days later like any other position. It is removed
at once only below 25 percent. A position owner who is watching can add margin at any time.

## Who is on the other side

There is no pool and no market maker. Longs face shorts directly. Only the matched amount carries
exposure. If there are 100 units long and 60 units short, each long position has 60 percent of its
size exposed.

Please check the matched size before relying on a hedge. A short with no long opposite it hedges
nothing.

The heavier side pays funding to the lighter side. The rate grows with the imbalance and is capped
at 1 percent a day. Funding is how the contract pays a scarce counterparty to arrive.

## What it costs

The contract charges no trading fee and keeps nothing. A request costs between 0.002 and 0.0412
coin on the draft parameters. The 0.002 pays whoever executes the request when it falls due. The
rest tops up a pot that pays whoever takes the index's readings. A request made soon after
another finds the pot full and pays 0.002. The first request after three quiet days pays the
most. A position pays for a request when it opens and again when it closes.

The smallest position is 0.5 coin of notional.

## What can go wrong

The index is about half a day behind difficulty. A hedge tracks what a day of mining paid. It does
not track this hour.

A large block producer can shift difficulty by the way it stamps the time on its own blocks. Our
model puts the effect at 7 to 13 percent of the index for a producer with 30 percent of blocks. A
miner who is hedged is made whole by its own machines. A trader without hashrate behind the
position is not. The contract limits the open interest on each side, and that limit is the most a
side can lose this way.

The largest block producer on Ethereum Classic already stamps its blocks by a rule. If it stopped,
the index would rise by 2 to 3 percent, and only that producer would know when. It also mined more
than half of all blocks for much of 2025 and 2026. A producer with that share can delay any
transaction on the chain, including yours.

Hashrate on Ethereum Classic is higher at weekends. The index is low around Monday and high in
midweek. A trader who opens and closes on the right days was paid 2 to 3 percent of notional a week
by the positions held through the week, on the blocks of 2025 and 2026. A hedge is such a position.
This version does not prevent it, and it should not hold real funds until a later one does.

A side shares its own losses. If a position on your side is liquidated late and ends below zero,
the shortfall is spread across the positions that remain on that side.

In a market with no requests for several days, nobody is paid to keep the index read, and it can
lapse. It returns after about 17 hours of calls from anyone who wants it back.

The code is research code on a test network. It has been through adversarial reviews run by
its author, and it has not had an independent audit. Please do not use it with funds
that matter.

The mechanism is set out in full in [mechanism.md](../mechanism.md), and the reviews and open
findings are in [security.md](../security.md).
