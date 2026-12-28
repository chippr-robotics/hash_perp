# An index nobody runs: how Hash Perp works underneath

_Draft for review. For keepers, protocol developers and readers who care about mechanism design.
Chain figures come from Ethereum Classic blocks of the second half of 2026 unless a year is given._

Hash Perp is a perpetual contract on hashprice with no owner, no oracle and no upgrade path. Every
parameter is fixed at deployment. This post explains the three decisions that make that possible
and the one problem that remains open.

## The index comes from the chain itself

Hashprice is the coin a unit of hashrate earns in a day. It is the block reward divided by the
difficulty, scaled by the seconds in a day. A contract on a proof of work chain can read both
inputs directly. The reward follows from the block height. The difficulty is an opcode.

The first versions used the difficulty of a single block. A month of headers showed why that
fails. Difficulty on Ethereum Classic follows the hour of the day. It runs about 2 percent above
its mean near 01:00 UTC and about 3 percent below near 18:00 UTC. A position opened and closed
at the right hours was paid 5.6 percent for knowing the clock.

The index is now the mean of a day of readings. Blocks are cut into buckets of 200. The first
call in a bucket stores that block's difficulty. The index is the mean over the last 32 buckets,
which is one day. The same timed trade earns nothing against the mean.

The mean is taken over the inverse of difficulty. That is what a miner earns, so that is what a
hedge should pay.

## Nothing settles on the day

Difficulty lags hashrate by hours, and the mean lags difficulty by half a day. After hashrate
moves, the direction of the index is public long before the index arrives. Any trade at the
current index would be a trade on that.

Fees do not solve this. Earlier versions tried entry and exit fees, and each rule for who is paid
became a target. The current design removes the trade. A request to open or close is binding and
is executed about two days later at the index of that later block. Requests wait in one queue,
first in, first out.

Two days is the window plus the time difficulty needs to catch up. In the replay, a trader who
asked 100 blocks after a 20 percent fall in hashrate ended half a percent behind. With half the
notice the same trader ended 1.8 percent ahead.

Liquidation follows the same rule. A position below maintenance is given notice and leaves two
days later. Removing it at once would give an owner a way out without notice. Only a position
below a much lower line is removed in the block that finds it.

## Readers are paid

An index made of readings needs someone to take them. A bucket that nobody called in has no
reading, and it cannot be read later. The index needs 24 of its 32 buckets. With fewer, nothing
can be opened, executed or liquidated until the count returns.

This has a sharp edge. Eight unread buckets in a day cost nothing. The ninth stops the index for
about 17 hours, whatever anyone does afterwards.

An economic review found what that edge is worth. A market's only reader can decide when the
index stops. In the replay, a reader with a close falling due just after hashrate fell left one
more bucket unread. Its close was executed 17 hours late, at a better index, and it ended 21
percent of notional ahead where it would have ended 1 percent ahead.

The fix is to pay for readings out of what requests already cost. Every request tops a pot up to
one reading bounty for each bucket of its notice and for one window more. The first successful
call in a bucket is paid one bounty from that pot. This gives one guarantee:

> While any request is waiting out its notice, the reading of every bucket is paid for in full.

Whenever something is waiting to be settled, an unread bucket is money for the first account that
reads it. Stopping the index now takes every such account staying away. It no longer takes one.

Requests fill the pot and do not add to it. Between them they pay what readers were paid and no
more.

The pot empties in a market with no requests for several days. Readings are then a favour and the
index can lapse. No request is waiting in such a market. Anyone who wants the index kept can send
coin to the pot with `fundReadings`. A holder of a long dated position or a venue that lists the
market has that reason.

The bounty has a limit. It is a fixed amount of coin and the call costs gas. On the draft
parameters the bounty covers the call up to a gas price of about 3 gwei. Above that price
a keeper reads at a loss or waits. In the last months of 2026 blocks took transactions at about 1
gwei. The size of the bounty is the parameter I expect to change before a deployment with real
funds.

## What a keeper does

A keeper has three jobs and each one pays.

The first is to call `poke` early in every bucket. This takes the reading and collects the reading
bounty. On the draft parameters that is 32 calls a day.

The second is to execute requests when they fall due. `poke(n)` does this in the same call, and
each request pays its executor.

The third is to give notice for positions below maintenance and to remove positions below the
close out line. The first pays a penalty of up to 5 percent of the position's notional.

A keeper should set its own gas limit. A node estimates against the latest block, and the
transaction is mined in a later one where it can have a reading, an accrual and two requests more
to do.

## What remains open

The day of the week is open. The mean of a day removes the hour and keeps the week. Hashrate on
Ethereum Classic has been higher at weekends in every full year since Ethereum's Merge, so the
index is low around Monday and high in midweek. A notice of two days does not help, because the
calendar is known years ahead. We chose a trade on the blocks of 2022 to 2024 and scored it on later
ones. It took 3.0 percent of notional a week in 2025 and 2.3 percent in 2026. The positions that hold
through the week pay for it. A deployment with real funds has to wait for an answer.

Ethereum Classic's difficulty rule divides the seconds between two blocks by 9 and drops the
remainder. A producer that stamps its own blocks so that nothing is dropped moves the level
difficulty settles at. Our model gives 7 percent with 30 percent of blocks, and 13 percent using
the 15 seconds ahead that nodes accept. The producer mines more blocks while it does this, so the
move costs it nothing.

A position requested two days before the producer changes its stamps is paid for the move. No
contract can see this, because the blocks really do arrive faster and a hash really does earn
more. The limit on open interest is the most a side can lose to it.

We looked at a million blocks to see whether any producer stamps by a rule. The largest one does,
in the opposite direction. None of its blocks lands on a multiple of 9 seconds after its parent.
This holds difficulty 2 to 3 percent higher than it would be. It began before this contract
existed. That producer can stop on any day, and nobody else will know the day in advance.

The same producer mined more than half of all blocks in each month from May to November 2026. It
mined 44 percent in December. A producer with a lasting majority can keep any transaction off the
chain. No contract can defend against that.

A pause is the other way to move the index, and it has a price. It pays only above a notional of
about 6,400 block rewards multiplied by the gap between the miner's margin and its share of the
network.

## How it was checked

A second implementation of the contract, in plain integer arithmetic, runs beside it through
random sequences of actions. Every stored value, every view and every revert reason must agree to
the wei. Randomised invariants, a fuzzing campaign and mutation testing run in the same pipeline.

Each version has had adversarial reviews, one for value and one for code. Their findings, fixed
and open, are in [security.md](../security.md). The full mechanism is in
[mechanism.md](../mechanism.md).

The code is unaudited research code on a test network. It is published so that it can be attacked.
