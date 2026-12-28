import type { ReactNode } from "react";
import type { AbiParameter } from "viem";
import { chain, symbol } from "../config/chains";
import { hashPerpAbi } from "../contracts/hashPerpAbi";
import type { AppData } from "../hooks/useAppData";
import { formatBlocksDuration, formatCoin, formatCompact, formatIndex, formatPercent, formatSize } from "../lib/format";
import { blockReward, era, nextEraBlock } from "../lib/hashprice";
import { WAD, readingsPaidFor, sideScale, windowBlocks } from "../lib/perp";
import { Row } from "./ui";

/** Where the reviews of the contract, their findings and what was done about each are written up. */
const SECURITY_DOC = "https://github.com/chippr-robotics/hash_perp/blob/main/docs/security.md";

const WRITE_ORDER = ["deposit", "withdraw", "requestOpen", "requestClose", "addMargin", "removeMargin", "liquidate", "poke", "fundReadings"];
const VIEW_ORDER = [
  "getIndex",
  "getMark",
  "getFundingRate",
  "getMarket",
  "getParams",
  "getMarginBalance",
  "getPosition",
  "previewEquity",
  "previewPosition",
  "positionCount",
  "getPositions",
  "queuedRequests",
  "getRequests",
];

function typeName(parameter: AbiParameter): string {
  const internal = "internalType" in parameter ? parameter.internalType : undefined;
  return (internal ?? parameter.type).replace(/^struct /, "").replace(/^HashPerp\./, "");
}

/** `name(type arg, …) payable → type`, read from the ABI so this page cannot drift from the contract. */
function signature(name: string): string | undefined {
  const item = hashPerpAbi.find((entry) => entry.type === "function" && entry.name === name);
  if (!item || item.type !== "function") return undefined;
  const inputs = item.inputs.map((input) => `${typeName(input)}${input.name ? ` ${input.name}` : ""}`).join(", ");
  const outputs = item.outputs.map(typeName).join(", ");
  return `${name}(${inputs})${item.stateMutability === "payable" ? " payable" : ""}${outputs ? ` → ${outputs}` : ""}`;
}

const surface = (names: string[]): string => names.map(signature).filter(Boolean).join("\n");

export function Mechanics({ data }: { data: AppData }) {
  const { params, market, headers, unit, unitHashrate, eraLength, blockTimeMs } = data;

  const blockNumber = market?.blockNumber ?? headers?.latest.block;
  const reward = market?.blockReward ?? (blockNumber !== undefined ? blockReward(blockNumber, eraLength) : undefined);
  const difficulty = market?.difficulty ?? headers?.latest.difficulty;
  const index = market?.index ?? headers?.latest.spot;
  // What the index would be at this block's difficulty alone. Nothing is settled at it.
  const spot = market?.spotIndex ?? headers?.latest.spot;
  const nextEra = blockNumber !== undefined ? nextEraBlock(blockNumber, eraLength) : undefined;
  const nextReward = nextEra !== undefined ? blockReward(nextEra, eraLength) : undefined;

  const pct = (wad: bigint | undefined, digits = 0): string => (wad === undefined ? "a ratio fixed at deployment" : formatPercent(wad, digits));
  const initial = pct(params?.initialMarginRatio);
  const maintenance = pct(params?.maintenanceMarginRatio);
  const closeout = pct(params?.closeoutMarginRatio);
  const penalty = pct(params?.liquidationPenaltyRatio);
  // A fully exposed short opened at the minimum: equity falls and the requirement rises with the
  // index, so it reaches a line at `ratio` after a rise of (initial − ratio) / (1 + ratio).
  const shortRise = (ratio: bigint): string | undefined =>
    params && params.initialMarginRatio >= ratio ? formatPercent(((params.initialMarginRatio - ratio) * WAD) / (WAD + ratio), 0) : undefined;
  const shortRoom = params ? shortRise(params.maintenanceMarginRatio) : undefined;
  const shortCloseout = params ? shortRise(params.closeoutMarginRatio) : undefined;
  const interval = params
    ? `${params.fundingIntervalBlocks.toLocaleString("en-US")} blocks (${formatBlocksDuration(params.fundingIntervalBlocks, blockTimeMs)})`
    : "a fixed number of blocks";
  const notice = params
    ? `${params.noticeBlocks.toLocaleString("en-US")} blocks (${formatBlocksDuration(params.noticeBlocks, blockTimeMs)})`
    : "a number of blocks fixed at deployment";
  const bounty = params ? `${formatCoin(params.executionBounty, 6)} ${symbol}` : "an amount fixed at deployment";
  // The most a request costs besides margin, what one costs now, the bounty for one reading, and
  // how many readings a full pot holds.
  const price = data.maxRequestPrice !== undefined ? `${formatCoin(data.maxRequestPrice, 6)} ${symbol}` : "an amount fixed at deployment";
  const priceNow = data.requestPrice !== undefined ? `${formatCoin(data.requestPrice, 6)} ${symbol}` : undefined;
  const readingBounty = params ? `${formatCoin(params.readingBounty, 6)} ${symbol}` : "an amount fixed at deployment";
  const paidFor = params ? readingsPaidFor(params) : undefined;
  const readingShare = data.fullPot !== undefined ? `${formatCoin(data.fullPot, 6)} ${symbol}` : undefined;
  const span = params ? windowBlocks(params) : undefined;
  const count = (n: bigint): string => `${n.toLocaleString("en-US")} ${n === 1n ? "block" : "blocks"}`;
  const bucket = params ? `${count(params.readingBlocks)} (${formatBlocksDuration(params.readingBlocks, blockTimeMs)})` : "a number of blocks fixed at deployment";
  const windowText =
    params && span !== undefined
      ? `${params.windowReadings.toString()} buckets, ${count(span)} (${formatBlocksDuration(span, blockTimeMs)})`
      : "a number of buckets fixed at deployment";
  const needed = params ? params.minReadings.toString() : "a number fixed at deployment";
  // On this deployment: how many buckets in a row can go unread before the index stops, and how
  // long it then stays stopped, which does not depend on how long the silence was.
  const standstill = params
    ? (() => {
        const tolerated = params.windowReadings - params.minReadings;
        const silence = (tolerated + 1n) * params.readingBlocks;
        const gone = (params.minReadings - 1n) * params.readingBlocks;
        return ` On this deployment: ${tolerated.toString()} unread ${tolerated === 1n ? "bucket costs" : "buckets cost"} nothing; one more, ${count(silence)} without a call (${formatBlocksDuration(silence, blockTimeMs)}), stops the index for ${count(gone)} (${formatBlocksDuration(gone, blockTimeMs)}).`;
      })()
    : "";

  return (
    <div className="grid min-w-0 gap-4">
      <section className="min-w-0 rounded-2xl border border-line bg-surface p-5">
        <p className="text-xs uppercase tracking-wide text-jade">How the instrument works</p>
        <h2 className="mt-2 text-2xl font-semibold tracking-tight">A perpetual on ETC hashprice, settled in the chain's own coin.</h2>
        <p className="mt-3 max-w-3xl text-muted">
          Hashprice is the block subsidy one {unit} of hashrate is expected to earn in a day. The contract has no expiry. Longs receive
          changes in that number and shorts pay them. Only {symbol} changes hands; no hashrate is delivered. There is one immutable contract
          with no owner, no upgrade path and no external price feed. The figures on this page are read from {chain.name}.
        </p>
        <p className="mt-3 max-w-3xl text-muted">
          This page describes version 0.4 of the contract. It differs from version 0.3 in one way: the index is no longer one block's
          difficulty. It is the mean of readings of difficulty taken through a window of blocks, and the notice is long enough to
          outlast that window. Because the index then depends on somebody taking the readings, readings are paid for: every
          request tops up a pot that pays for those of its notice, and anyone can add to that pot. The rest is as it was: every open and close is requested and executed after a
          notice, liquidation gives notice as well and removes a position only below a lower close-out margin, and there are no
          fees between positions.
        </p>
        <p className="mt-3 max-w-3xl text-muted" data-testid="review-status">
          Independent adversarial reviews of version 0.3.0 were run. They found no accounting or solvency defect. One finding of
          medium severity, that liquidation could be used to leave a position without notice, led to the liquidation rule described
          below. That rule closes it for falls of hashrate up to about a third; a larger and faster fall still closes positions out
          while the index is moving. A month of ETC block headers then showed that difficulty follows the hour of the day, which an
          index at one block's difficulty passes on to whoever trades by the clock. Version 0.4.0 changes the index for that reason.
          The change has replays in test/HashPerp.review.test.js. Two independent reviews of version 0.4.0 were run, one of the
          code and one of the economics. The economic review made two findings that are not defects in the code, both described
          under the index below. One is open: a block producer can move difficulty with its timestamps at no cost to itself.
          The other was that a market with only one reader can be stopped by that reader when it pays. Readings are now paid
          for out of what requests pay, which answers it for as long as any request is waiting. In a quiet market with no
          requests the pot runs out, and whoever wants the index kept up can fund it. They are replayed in test/HashPerp.timestamps.test.js and
          test/HashPerp.standstill.test.js. The reviews, their findings, what was done about each and what remains open are in{" "}
          <a href={SECURITY_DOC} target="_blank" rel="noreferrer" className="text-fg underline decoration-line underline-offset-2">
            docs/security.md
          </a>{" "}
          in the repository. The contract has had no external audit.
        </p>
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <Card title="Who stands where">
          <ul className="grid gap-3 text-sm">
            <li>
              <span className="text-copper">Short: the miner.</span> Posts margin and sells hashprice. When hashrate joins the network,
              difficulty rises and each {unit} earns less; the short gains and offsets the weaker mining revenue. The miner keeps mining. The
              contract hedges only the revenue side.
            </li>
            <li>
              <span className="text-jade">Long: capital.</span> Receives the floating index: exposure to mining revenue without machines,
              power or hosting. It gains when hashrate leaves and difficulty falls.
            </li>
            <li className="text-muted">
              A position's profit is a one-time amount: the index change times its exposed size. Hedging thirty days of revenue from one{" "}
              {unit} means a size of thirty units, not one.
            </li>
          </ul>
        </Card>
        <Card title="What is not in the price">
          <p className="text-sm text-muted">
            Transaction fees and uncle rewards. A contract can read the current block's difficulty and height, and nothing else about
            mining revenue: fees are not in the block header, and past blocks' difficulties are not visible to the EVM. Both are a small
            share of revenue on ETC, and leaving them out means the index needs nothing but difficulties the contract has read itself
            and the block height. Electricity, pool fees, hardware
            and downtime are also outside the contract. So is any {symbol} price in another currency: nothing here is quoted in dollars.
          </p>
        </Card>
      </section>

      <Card title="The index: the mean of the readings in a window">
        <p className="text-sm text-muted">
          A hash wins a block with probability 1/difficulty, so one hash per second earns 86,400 × reward / difficulty
          per day. The target block time cancels out, so no block-time estimate is involved. The reward is the ECIP-1017
          schedule: 5 coins, multiplied by 4/5 every {eraLength.toLocaleString("en-US")} blocks on this chain.
        </p>
        <p className="mt-3 text-sm text-muted">
          Nothing is settled at one block's difficulty. Blocks are grouped into buckets of {bucket}. The first call to the contract
          in a bucket reads the difficulty of the block it is mined in, and that is the bucket's reading; later calls in the same
          bucket add nothing. The index is the reward at the current height times the mean of 1/difficulty over the readings of the
          last {windowText}. A reading leaves the mean when its bucket leaves the window. The contract cannot look back at a block
          nobody called it in, which is why a reading takes a call.
        </p>
        <pre className="mt-4 overflow-x-auto rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg" data-testid="index-formula">{`index = 86400 × unit × reward(height) × mean(1 / difficulty of each reading)

unit       = ${unitHashrate.toLocaleString("en-US")} H/s  (1 ${unit})
height     = ${blockNumber !== undefined ? blockNumber.toLocaleString("en-US") : "—"}  (era ${blockNumber !== undefined ? (era(blockNumber, eraLength) + 1n).toString() : "—"})
reward     = ${reward !== undefined ? formatCoin(reward, 6) : "—"} ${symbol}
window     = ${params && span !== undefined ? `${params.windowReadings.toString()} buckets of ${count(params.readingBlocks)} = ${count(span)}` : "—  (needs the contract)"}
readings   = ${market && params ? `${market.readings.toString()} of ${params.windowReadings.toString()} as of this block; ${params.minReadings.toString()} needed for an index` : "—  (needs the contract)"}
index      = ${market && index !== undefined ? `${formatIndex(index)} ${symbol} per ${unit} per day${market.ready ? "" : "  (the last there was: too few readings now)"}` : "—  (needs the contract)"}
this block = difficulty ${difficulty !== undefined ? `${difficulty.toLocaleString("en-US")}  (${formatCompact(difficulty)})` : "—"}
             ${spot !== undefined ? formatIndex(spot) : "—"} ${symbol} per ${unit} per day at it alone${market ? "" : "  (from the latest header)"}`}</pre>
        <p className="mt-3 text-sm text-muted">
          Version 0.3 took the index from one block's difficulty, on the ground that ETC's difficulty rule limits how far one block
          can move it: each block's difficulty is its parent's, changed by a few steps of 1/2048. That holds from one block to the
          next and says nothing about a day. Over a month of ETC headers, difficulty ran 5.6% from its daily high, at about 01:00
          UTC, to its low, at about 18:00. An index at one block's difficulty carries the hour, and everyone knows the hour in
          advance: replayed on those headers, a position timed to it took about 5% of its notional from positions held through the
          day. A mean over a day does not carry the hour.
        </p>
        <p className="mt-3 text-sm text-muted">
          A mean also gives a large miner less to move by stopping. A miner with 30% of the hashrate that stops for 300 blocks
          moved one block's index by 8% in a replay. It moved the mean by 2%. The pause is not as dear as the blocks it gives up:
          machines that are off burn no power, and the miner takes its share of the blocks the network makes up afterwards. On a
          model of the rule, with ETC's window, a short pause pays above a notional of about 6,400 × (margin − share) block
          rewards, where margin is the miner's profit as a share of its revenue and share is its part of the hashrate. For a miner
          whose margin is no larger than its share it pays at any size.
        </p>
        <ul className="mt-3 grid list-disc gap-2 pl-5 text-sm text-muted" data-testid="index-limits">
          <li>
            <span className="text-fg">The mean is of the readings that were taken.</span> It is not a mean over every block. If one
            party makes every call to a market, it chooses which buckets get a reading. Choosing 24 of 32 leaned the mean by about
            0.5% in a replay. One caller that calls early in every bucket removes that, and anyone can be that caller.
          </li>
          <li>
            <span className="text-fg">Too few readings, no index.</span> If the window holds fewer than {needed} readings there is
            no index. Nothing can be requested to open, no request is executed, no margin is removed and nothing is liquidated until
            enough calls have been made. Anyone can make them: poke(0) takes a reading and does nothing else. Requests to close,
            added margin, deposits and withdrawals do not need an index. No profit, loss or funding accrues while there is none; the
            whole stretch is accrued in one step when there is an index again.
          </li>
          <li data-testid="standstill-limit">
            <span className="text-fg">A short silence stops the index for most of a day.</span> A bucket nobody called in cannot be
            read afterwards, and it counts against the window until it leaves it. So the index is not gone for as long as the
            silence lasted. On the parameters drafted for ETC, eight unread buckets cost nothing, and a ninth, 6 h 45 min without a
            call, stops the index for the next 17 h 15 min whatever is done afterwards. A week of silence costs the same.
            {standstill} The desk warns in the bucket that decides it.
          </li>
          <li data-testid="reader-limit">
            <span className="text-fg">A market's only reader could choose that moment. Paid readings are the answer.</span> With
            readings unpaid, a reader with nobody beside it could leave one more bucket unread after seeing which way the mean was
            about to move, and a request that was due waited for an index that had moved. In a replay, a long that was due to
            close just after hashrate fell by 20% ended 21% of its notional ahead instead of 1%, paid by the short it faced. One
            call from anyone else in any of those buckets ends it, and for as long as any request is waiting out its notice that
            call is now paid for (below). What remains open is a quiet market: with no request for longer than a request pays
            for, the pot is empty unless somebody has funded it, nobody is paid to read, and the index can stop as before.
          </li>
          <li data-testid="timestamp-limit">
            <span className="text-fg">A block producer can move difficulty with its timestamps, at no cost to itself.</span> This
            is open. ETC's rule divides the seconds between two blocks' timestamps by 9 and drops the remainder. One block's timestamp moves
            that block's difficulty by a thousandth at most. A producer that stamps all its blocks by a rule shifts where
            difficulty settles for the same hashrate: on a model of the rule, 7% to 13% of the index with 30% of the blocks, and
            the producer mines more blocks while it does. A position requested a notice before the change is paid by the side
            facing it: 6% to 8% of its notional in a replay. This is a property of ETC's difficulty rule. The contract does not
            prevent it, and what a side can lose to it is bounded only by the open interest limit. ETC's
            largest producer already stamps by a rule, the other way: none of its blocks from July to December 2026 is a multiple of
            9 seconds after its parent. That holds difficulty 2% to 3% up, and the index would rise by as much if it stopped.
          </li>
          <li data-testid="majority-limit">
            <span className="text-fg">A producer with most of the blocks can keep transactions out.</span> The same producer mined
            more than half of ETC's blocks in each month from May to November 2026, and 44% in December. While a majority lasts it
            can stop readings, liquidations and executions. No contract on the chain can prevent that.
          </li>
          <li>
            <span className="text-fg">The index trails.</span> A change in hashrate is in the index in full only when every reading
            in the window was taken after it.
            {params && span !== undefined && span < 3_300n
              ? ` This deployment's window is ${count(span)}, ${formatBlocksDuration(span, blockTimeMs)}: it is set for testing, and is far too short to take the hour of the day out of the index.`
              : ""}
          </li>
        </ul>
      </Card>

      <Card title="Readings are paid for">
        <p className="text-sm text-muted" data-testid="paid-readings">
          The index needs somebody to call the contract in most buckets, and nobody can be made to. So readings are paid for
          from a pot. Whoever makes the first call in a bucket is credited one reading bounty of {readingBounty} from it,
          whatever else the call does. Besides the bounty for its own execution, every request tops the pot up to one reading
          bounty for each bucket of its notice and of one window more
          {paidFor !== undefined && readingShare ? `: ${paidFor.toString()} readings, ${readingShare}, on this deployment` : ""}.
        </p>
        <ul className="mt-3 grid list-disc gap-2 pl-5 text-sm text-muted">
          <li>
            <span className="text-fg">While any request is waiting, an unread bucket is money for whoever reads it.</span> A request
            leaves the pot holding a bounty for every bucket up to the one it falls due in, so the pot cannot run out before
            then. No single account can stop the index by keeping quiet: the reading it leaves is paid to the next account that
            calls.
          </li>
          <li>
            <span className="text-fg">A request pays what the pot is short of, and no more.</span> That is what readers have
            been paid since the last request. With the pot full a request costs its execution bounty alone, and the most one
            can cost is {price}, after a stretch long enough to empty the pot. Requests between them pay what readers are paid,
            so the pot does not grow beyond what it needs.
          </li>
          <li>
            <span className="text-fg">When requests stop, so does the pay.</span> With no request for longer than a request pays
            for, the pot runs out and a reading is a favour again. The index can then lapse, and it takes calls in{" "}
            {params ? `${params.minReadings.toString()} buckets` : "enough buckets"} to bring it back. A position held through such a
            stretch cannot be given notice or removed until it is back. The next request fills the pot again.
          </li>
          <li>
            <span className="text-fg">Anyone can fund the pot.</span> fundReadings adds what is sent with it to the pot, and it
            is not returned. It is for whoever wants the index kept up when no request is paying for it. Without an index
            nothing can be requested, so it is the only way to pay for the readings that bring a lapsed index back.
          </li>
        </ul>
        {market && params ? (
          <p className="mt-3 font-mono text-xs text-muted" data-testid="pot-figures">
            Readings pot {formatCoin(market.readingPot, 6)} {symbol}
            {params.readingBounty > 0n ? ` · ${(market.readingPot / params.readingBounty).toLocaleString("en-US")} readings' worth` : ""}
            {readingShare ? ` · full at ${readingShare}` : ""} · a reading now pays {formatCoin(data.readingPays ?? 0n, 6)} {symbol}
            {priceNow ? ` · a request now costs ${priceNow}` : ""}
          </p>
        ) : null}
      </Card>

      <Card title="Notice: nothing opens or closes at the index it was asked at">
        <p className="text-sm text-muted">
          Difficulty follows hashrate, but slowly. When hashrate leaves the network, blocks slow down at once and difficulty then
          falls a little with every block for hours. Anyone watching block times knows which way the index is going before it gets
          there. The mean makes the index slower still: it goes on moving until every reading in the window was taken after the
          change. If a position could be opened or closed at the index of the block that asks, that knowledge would be paid for by
          whoever is on the other side.
        </p>
        <p className="mt-3 text-sm text-muted">
          So nothing is opened or closed when it is asked for. A position is requested, and opens after a notice of {notice} at the
          index of the block that executes the request. A close is requested in the same way and happens a notice later. The notice
          is fixed at deployment and is the same for everyone.
        </p>
        <p className="mt-3 text-sm text-muted" data-testid="notice-window">
          The notice has to outlast the window. A request made just after hashrate changes is executed a notice later. If the
          window has turned over by then, every reading in it was taken after the change, and the index the request gets already
          contains it. In a replay at the parameters written for ETC, a fifth of the hashrate leaves and somebody who has seen it
          asks to go long 100 blocks later. With a notice of 13,200 blocks, a little over two windows of 6,400, the index had 0.04%
          left to move when the request was executed. With a notice of 6,600 blocks, a little over one window, the same request
          gained 1.8% of its notional.
          {params && span !== undefined
            ? ` This deployment's notice is ${count(params.noticeBlocks)} against a window of ${span.toLocaleString("en-US")}${params.noticeBlocks < 2n * span ? ", less than two windows" : ""}${params.noticeBlocks < 3_300n ? ": it is set for testing, and leaves much of such a move to whoever asks first" : ""}.`
            : ""}
        </p>
        <ol className="mt-3 grid list-decimal gap-2 pl-5 text-sm text-muted">
          <li>
            <span className="text-fg">A request is binding.</span> It cannot be withdrawn or changed. Margin for the position and
            the price of a request are taken when it is made: {bounty} for whoever executes it, and what the readings pot is short of full, so {price} at most. The margin must be at least {initial} of notional, which is size × index, at
            the index when the request is made; the index when the position opens will be different.
          </li>
          <li>
            <span className="text-fg">A requested position is on no side.</span> Until it opens it has no exposure, pays and receives
            nothing, and nobody can give notice for it or remove it. Its margin is held apart from both pots. Margin can be added to it but not removed.
          </li>
          <li>
            <span className="text-fg">A position that is closing is still open.</span> It keeps its exposure, and pays and receives
            funding, until the close is executed. It is then paid what it is worth at that block. It leaves sooner only if its equity
            falls below the close-out margin, when anyone can remove it.
          </li>
          <li>
            <span className="text-fg">Requests are executed first in, first out.</span> Opens and closes share one queue. Because the
            notice is the same for all, they come due in the order they were made.
          </li>
          <li>
            <span className="text-fg">Anyone executes them, for the bounty.</span> When there is an index, every call that touches the
            market first executes up to two requests that are due, and poke executes as many as its caller asks for. Whoever sends the transaction is credited
            the bounty of each request it executes. The requester does not have to come back, and does not choose the block.
          </li>
        </ol>
        {market ? (
          <p className="mt-3 font-mono text-xs text-muted">
            {market.queuedRequests.toString()} {market.queuedRequests === 1n ? "request is" : "requests are"} waiting
            {market.queuedRequests > 0n ? `, the oldest executable from block ${market.nextExecutableFromBlock.toLocaleString("en-US")}` : ""} · block{" "}
            {market.blockNumber.toLocaleString("en-US")} · {market.readings.toString()} readings in the window{market.ready ? "" : ", too few for an index"}
          </p>
        ) : null}
      </Card>

      <Card title="Matching: only the matched size is exposed">
        <p className="text-sm text-muted">
          There is no order book and no liquidity pool. Longs and shorts face each other directly. If open longs total L and open shorts
          total S, only min(L, S) carries index exposure. The lighter side is fully exposed. The heavier side is scaled down pro rata: every
          position on it carries min(L, S) / (its side's total) of its size. Each index move is then a transfer from one side to the other
          of exactly the same amount, so the contract can never owe more than it holds.
        </p>
        <pre className="mt-4 overflow-x-auto rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg">{`matched      = min(L, S)
exposed size = size × matched / (open interest on your side)
pnl          = Δindex × exposed size      (+ for longs when the index rises)
${
  market
    ? `
now: L = ${formatSize(market.longOpenInterest)} ${unit}, S = ${formatSize(market.shortOpenInterest)} ${unit}
     longs exposed ${formatPercent(sideScale(market.longOpenInterest, market.shortOpenInterest), 1)}, shorts exposed ${formatPercent(sideScale(market.shortOpenInterest, market.longOpenInterest), 1)}
     waiting to open: ${formatSize(market.longPending)} ${unit} long, ${formatSize(market.shortPending)} ${unit} short`
    : ""
}`}</pre>
        <p className="mt-3 text-sm text-muted">
          The cost of this design is that a hedge is only as large as the other side allows. A position on the heavier side is partly
          idle until counterparties arrive, and its exposure changes as others open and close. A position alone on its side of an empty
          market carries no exposure at all. Positions that are waiting to open are not counted in L or S. They are counted against the
          limit on each side's size.
        </p>
      </Card>

      <section className="grid gap-4 lg:grid-cols-2">
        <Card title="Funding">
          <pre className="overflow-x-auto font-mono text-xs leading-relaxed text-fg">{`skew    = (L − S) / (L + S)
premium = ${params ? formatPercent(params.premiumScale, 0) : "premiumScale"} × skew
mark    = index × (1 + premium)
rate    = clamp(${params ? formatSize(params.fundingK, 3) : "K"} × premium, ±${params ? formatPercent(params.fundingCap, 2) : "cap"})   per interval
payment = rate × exposed size × index     paid by the heavier side`}</pre>
          <p className="mt-3 text-sm text-muted">
            With no order book there are no trades to average, so the mark is synthetic: the index plus a premium proportional to the
            imbalance. The heavier side pays the rate on its <em>exposed</em> size every {interval}, accrued block by block, and the lighter
            side receives it. Like profit and loss, funding touches only the matched size, so nobody pays for exposure they do not have
            and the rate per unit of exposure never exceeds the cap. No funding moves while one side is empty. Funding for a stretch of
            blocks is charged at the index that stretch began with, so the transaction that ends it does not choose the index.
            {market ? ` Right now the rate is ${formatPercent(market.fundingRate < 0n ? -market.fundingRate : market.fundingRate, 3)} per interval${market.fundingRate > 0n ? ", paid by longs" : market.fundingRate < 0n ? ", paid by shorts" : ""}.` : ""}
          </p>
        </Card>
        <Card title="Margin">
          <pre className="overflow-x-auto font-mono text-xs leading-relaxed text-fg">{`notional = size × index now
equity   = margin + pnl + funding
ratio    = equity / notional`}</pre>
          <p className="mt-3 text-sm text-muted">
            A request takes at least {initial} of notional at the index when it is made. Once a position is open, every ratio is
            measured against notional at the current index, on the full size, so its requirement follows what it is worth now and
            not what it was worth when it was requested. Margin can be removed from an open position while equity stays at or
            above {initial}. When equity falls below {maintenance}, anyone can give notice for the position. When it falls below{" "}
            {closeout}, anyone can remove it at once. Both include the block it opens in, if the index rose far enough during the
            notice.
            {shortRoom && shortCloseout
              ? ` A fully exposed short with the minimum margin reaches maintenance after the index rises about ${shortRoom}, and close-out after about ${shortCloseout}. A fully exposed long with the minimum margin reaches neither by a falling index: its requirement falls with it. A long that is only partly exposed can reach both by a rising index, because its requirement grows faster than its equity.`
              : ""}
            {params
              ? ` The smallest position is ${formatCoin(params.minNotional)} ${symbol} of notional, and each side is limited to ${formatSize(params.maxOpenInterest)} ${unit}, counting positions that are waiting to open.`
              : ""}
          </p>
          {params ? (
            <dl className="mt-4 grid gap-2 border-t border-line pt-3 font-mono text-xs" data-testid="margin-parameters">
              <Row k="Initial margin" v={`${initial} of notional`} />
              <Row k="Maintenance margin" v={`${maintenance} of notional`} />
              <Row k="Close-out margin" v={`${closeout} of notional`} />
              <Row k="Liquidation penalty" v={`${penalty} of notional`} />
              <Row k="Notice" v={notice} />
              <Row k="Reading bucket" v={bucket} />
              <Row k="Window" v={windowText} />
              <Row k="Readings needed for an index" v={`${needed} of ${params.windowReadings.toString()}`} />
              <Row k="Execution bounty" v={bounty} />
              <Row k="Reading bounty" v={readingBounty} />
              <Row k="Full readings pot" v={paidFor !== undefined && readingShare ? `${readingShare} (${paidFor.toString()} readings)` : "—"} />
              <Row k="Price of a request, at most" v={price} />
              <Row k="Price of a request now" v={<span data-testid="mechanics-price-now">{priceNow ?? "—"}</span>} />
            </dl>
          ) : null}
        </Card>
      </section>

      <Card title="No fees between positions">
        <p className="text-sm text-muted">
          Opening and closing cost nothing beyond the price of a request, which goes to whoever executes it and whoever takes
          the readings. Earlier versions charged an entry and an exit fee to pay
          the positions already there for trades made at an index that was about to move. The notice removes those trades, so the
          fees are gone. Apart from profit and loss on the index, {symbol} moves between accounts in four ways only.
        </p>
        <ul className="mt-3 grid list-disc gap-2 pl-5 text-sm text-muted">
          <li>
            <span className="text-fg">Funding,</span> from the heavier side to the lighter side.
          </li>
          <li>
            <span className="text-fg">The liquidation penalty,</span> {penalty} of a position's notional, from a position that is given
            notice or removed to whoever does it.
          </li>
          <li>
            <span className="text-fg">The execution bounty,</span> {bounty} for each request, from whoever made the request to whoever
            executes it. A position pays it twice: once to open and once to close.
          </li>
          <li>
            <span className="text-fg">The reading bounty,</span> {readingBounty} for each reading, from the readings pot to
            whoever makes the first call in a bucket. A request pays into the pot what it is short of full, {readingShare ?? "a fixed amount"} at
            most and nothing when it is full. Whoever funds the pot pays into it as well.
          </li>
        </ul>
        <p className="mt-3 text-sm text-muted">The contract keeps nothing, and nobody is paid for deploying or running it.</p>
      </Card>

      <Card title="Liquidation: notice below maintenance, removal below close-out">
        <p className="text-sm text-muted">
          A position is not removed because it is below its maintenance margin. If it were, letting a position fall below maintenance
          would be a way to leave without notice, open to any owner who chooses not to add margin, and the notice is what stops a trade
          on a move that is already under way. So liquidation gives notice as well. Only a position that has fallen much further is
          removed in the block that finds it so.
        </p>
        <ol className="mt-3 grid list-decimal gap-2 pl-5 text-sm text-muted">
          <li>
            Anyone may call liquidate on an open position whose equity is below its maintenance margin, {maintenance} of notional at
            the current index. The index and funding are brought up to the current block first. The call needs an index: with too
            few readings in the window it is refused.
          </li>
          <li>
            <span className="text-fg">Between maintenance and close-out, the call gives notice.</span> A penalty of {penalty} of
            notional is taken from the position and credited to the caller, or what the position holds above its close-out margin
            if that is less, so that giving notice never makes a position removable. The price of a request is taken from it too, for
            the request that will close it: the rule leaves room for the most that can be, {price}, and the position pays what a request costs then. The position stays open, keeps its exposure and its funding, and closes {notice} later at
            the index of that block, like any other close. Its profit and loss up to the notice become its margin.
          </li>
          <li>
            <span className="text-fg">Notice is given once.</span> A position that is already closing, because its owner asked or
            because somebody gave notice, cannot be given notice again. An owner who requests the close before anyone gives notice
            pays the price of a request and not the penalty.
          </li>
          <li>
            <span className="text-fg">Below close-out, the call removes the position.</span> When equity is below {closeout} of
            notional, the position is closed in the block that asks, at the current index, whether or not it was already closing. The
            caller receives the penalty out of what the position is paid; if the position has less than that left, the rest comes from
            its side's pot. A position with nothing left is therefore still worth removing while that pot holds anything, and the
            cost of leaving it there falls on its own side. What is left after the penalty goes to the owner. A close that was queued for it is skipped when it
            comes due.
          </li>
          <li>
            A position that could not pay for the request to close it is removed in the same way, whatever its ratio: there is no
            notice it could be given.
          </li>
          <li>
            Margin added before notice is given brings a position back above maintenance. After notice the position closes whatever
            is added; more margin only keeps it above close-out until then.
          </li>
          <li>A position that is waiting to open can be neither given notice nor removed.</li>
          <li>
            Penalties and proceeds are credited to margin balances inside the contract, never pushed to an address, so neither
            notice nor removal can be blocked by its recipient.
          </li>
        </ol>
      </Card>

      <Card title="Side pots: where losses go">
        <p className="text-sm text-muted">
          Each side has a pot: the margin its open positions posted, plus what the side has won, less what it has lost. Three rules keep
          the contract solvent without an insurance fund or an administrator.
        </p>
        <ol className="mt-3 grid list-decimal gap-2 pl-5 text-sm text-muted">
          <li>
            <span className="text-fg">A pot never goes negative.</span> A transfer from the losing side is capped at what its pot holds.
            If a side is wiped out, the winners are paid what was there and no more.
          </li>
          <li>
            <span className="text-fg">A side absorbs its own members' shortfalls.</span> If a position leaves with negative equity, the
            other side has already been paid from the pot, so the gap is spread pro rata over the positions that remain on the same side.
            Each side is a mutual. Removing a position while it still has equity is what keeps that gap at zero, and the close-out margin is
            the room there is to do it in.
          </li>
          <li>
            <span className="text-fg">A close pays at most the pot.</span> If a side's pot is short because another member is under water
            and not yet removed, a leaving position is paid what the pot holds and the unpaid part is credited to those who remain. The
            desk shows this as a position's value if closed now.
          </li>
        </ol>
        <p className="mt-3 text-sm text-muted">
          Everything the contract holds is owed to somebody. Its balance equals the margin balances of all accounts, plus the two pots,
          plus the margin of positions waiting to open, plus one bounty for each request in the queue, plus the readings pot.
        </p>
        {market ? (
          <p className="mt-3 font-mono text-xs text-muted">
            Long pot {formatCoin(market.longPot)} {symbol} · short pot {formatCoin(market.shortPot)} {symbol} · margin balances{" "}
            {formatCoin(market.totalMarginBalance)} {symbol} · waiting to open {formatCoin(market.pendingMargin)} {symbol}
            {params ? ` · bounties held ${formatCoin(market.queuedRequests * params.executionBounty, 6)} ${symbol}` : ""} · readings pot{" "}
            {formatCoin(market.readingPot, 6)} {symbol}
          </p>
        ) : null}
      </Card>

      <Card title="The era boundary">
        <p className="text-sm text-muted">
          The block reward falls by a fifth at each era boundary, and the index falls with it in a single block.
          {nextEra !== undefined && nextReward !== undefined && reward !== undefined
            ? ` On this chain the next step is at block ${nextEra.toLocaleString("en-US")}, from ${formatCoin(reward, 4)} to ${formatCoin(nextReward, 4)} ${symbol}${blockNumber !== undefined ? `, ${formatBlocksDuration(nextEra - blockNumber, blockTimeMs)} away` : ""}.`
            : ""}{" "}
          The step is known years ahead to the block, so it is not a risk anyone needs to hedge and not a move anyone
          should be paid for. The contract does not settle it: profit and loss across the boundary are measured on the
          change in difficulty alone, with the reward on both sides of the comparison taken at its new value. The index,
          notional and margin requirements all step down; no {symbol} moves between longs and shorts because of it. A
          miner's hedge therefore covers hashrate joining or leaving the network, and not the schedule.
        </p>
      </Card>

      <Card title="Why this needs no trust beyond the chain">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-muted">
              <tr>
                <th className="py-2 pr-4 font-medium">Piece</th>
                <th className="py-2 pr-4 font-medium">Source</th>
                <th className="py-2 font-medium">Trust</th>
              </tr>
            </thead>
            <tbody className="text-fg">
              {[
                ["Difficulty", "DIFFICULTY opcode, in the block of each reading", "Consensus; block producers move it, with hashrate and with timestamps"],
                ["Readings", "The first call in each bucket, by anyone, paid from a pot that requests top up and anyone can fund", "No keeper allowlist; unpaid once the pot is empty"],
                ["Subsidy", "ECIP-1017 schedule from block height", "Consensus"],
                ["Mark and funding", "Open interest held in the contract", "Contract storage"],
                ["Collateral", `Native ${symbol} held by the contract`, "No wrapper, no token"],
                ["Opening and closing", "Anyone executes a due request, for a bounty", "No keeper allowlist"],
                ["Liquidation", "Anyone gives notice or removes, for a penalty", "No keeper allowlist"],
                ["Parameters", "Fixed in the bytecode at deployment", "No owner, no upgrade"],
                ["Fees, uncles, fiat price", "Not used", "No oracle"],
              ].map(([piece, source, trust]) => (
                <tr key={piece} className="border-t border-line">
                  <td className="py-2 pr-4">{piece}</td>
                  <td className="py-2 pr-4 text-muted">{source}</td>
                  <td className="py-2">{trust}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Contract surface">
        <p className="text-sm text-muted">
          Every state-changing call first takes its bucket's reading of difficulty, if the bucket has none, and brings the index
          and funding forward to the current block. Every call except deposit and withdraw then executes up to two requests that
          are due and credits their bounties to the caller. The call that takes a reading is credited the reading bounty, while
          the pot holds one. With too few readings in the window there is no index: requestOpen,
          removeMargin and liquidate are refused, and nothing is executed. Payable calls credit what
          you send to your margin balance and then draw from it, so one transaction can fund and request a position. fundReadings
          is the exception: what is sent with it goes to the readings pot. A plain transfer to the contract is a deposit.
        </p>
        <h3 className="mt-4 text-xs uppercase tracking-wide text-muted">State-changing</h3>
        <pre className="mt-2 whitespace-pre-wrap break-words rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg">{surface(WRITE_ORDER)}</pre>
        <h3 className="mt-4 text-xs uppercase tracking-wide text-muted">Views</h3>
        <pre className="mt-2 whitespace-pre-wrap break-words rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg">{surface(VIEW_ORDER)}</pre>
        <p className="mt-3 text-sm text-muted">
          Sizes have 18 decimals (1e18 is one {unit}). Ratios have 18 decimals (1e18 is 100%). requestOpen takes margin plus the
          price of a request from the caller's balance and is rejected if margin is below {initial} of notional at the index of the block that
          mines it. requestClose takes the price of a request. That price is the execution bounty and what the readings pot is short of
          full: getMarket returns it as requestPrice for the current block, and REQUEST_PRICE is the most it can be. liquidate gives notice or removes, as described above, and returns what the caller
          was credited. poke takes the largest number of due requests to execute and returns the index
          and how many it executed; poke(0) takes a reading if the bucket has none, brings the market forward and executes
          nothing.
        </p>
      </Card>

      <Card title="Risk boundaries">
        <ul className="grid list-disc gap-2 pl-5 text-sm text-muted">
          <li>
            <span className="text-fg">Contract risk.</span> The code is immutable and has had no external audit. The two reviews of
            version 0.3.0 found no accounting or solvency defect, which does not show there is none. The index of version 0.4.0 is
            new code. A defect cannot be patched; it can only be abandoned for a new deployment.
          </li>
          <li>
            <span className="text-fg">You do not choose your index.</span> A position opens and closes at the index a notice after you
            ask, whatever it is. Between the request and its execution the index can move against you, and a request cannot be withdrawn.
          </li>
          <li>
            <span className="text-fg">Index definition.</span> Subsidy only, at the mean of the difficulties read through the window.
            Miners' actual revenue also includes fees and uncle rewards, so the hedge has a small basis. The index trails: what a
            miner earns today is hedged at an average over the window, not at today's difficulty.
          </li>
          <li>
            <span className="text-fg">Readings depend on callers.</span> The index is the mean of the readings that were taken. With
            few callers, whoever calls chooses which buckets are read and can lean the mean by about half a percent. With none,
            there is no index, and nothing can be opened, executed or liquidated until somebody calls. Once the index has stopped
            it stays stopped for most of a window. Readings are paid for out of what requests pay, so while any request is
            waiting somebody is paid to call. In a market with no requests the pot runs out unless somebody funds it, and its
            only reader can then stop the index when that suits its own position. A bounty is also only worth collecting while
            it is more than the gas the call costs.
          </li>
          <li>
            <span className="text-fg">Whoever makes the blocks can move the index.</span> A producer with a large share of the
            hashrate moves difficulty by how it stamps its blocks, at no cost, or by stopping, at a cost that can be small. A
            position it holds across the change is paid by the side facing it. The open interest limit is the most a side can lose
            that way, not a deterrent.
          </li>
          <li>
            <span className="text-fg">Counterparty depth.</span> Exposure is rationed by the lighter side. A hedge can be partly idle, and
            a counterparty closing reduces everyone's exposure on the other side.
          </li>
          <li>
            <span className="text-fg">Liquidation.</span> Below maintenance, the first caller takes {penalty} of your position's
            notional and the position closes a notice later, at an index you do not choose. Below close-out it is closed at once.
          </li>
          <li>
            <span className="text-fg">Mutualised losses.</span> A position between maintenance and close-out stays exposed for a
            notice. If one on your side goes under water before anyone removes it, the gap and the penalty for removing it are
            charged to your side, you included.
          </li>
          <li>
            <span className="text-fg">Predictable moves.</span> The window and the notice are what stop a trade on a move that is
            already under way, or on the time of day. A move that lasts longer than the notice is still partly visible when a
            request is made. The figures above come from replays on one month of ETC headers and on a model of the difficulty rule.
            Since September 2022 the most the index rose over a notice was 24%. The margin lines are not proof against a much larger move.
          </li>
          <li data-testid="weekly-limit">
            <span className="text-fg">The day of the week is not covered.</span> This is open. ETC has more hashrate at weekends, so the
            index is low around Monday and high in midweek. The calendar is known further ahead than any notice, and a position
            timed to it was paid 2% to 3% of its notional a week on the blocks of 2025 and 2026, by the side that held through the
            week. This version does not prevent it.
          </li>
          <li>
            <span className="text-fg">Late execution.</span> A request is executed when somebody sends a transaction after it is
            due, and only if there is an index then. If nobody else does, its owner decides when. The bounty is there so that
            somebody else does.
          </li>
          <li>
            <span className="text-fg">Testnet behaviour.</span> Mordor's hashrate is tiny and one machine can move its difficulty. This
            deployment tests function, not risk parameters.
          </li>
          <li>No oracle risk, no stablecoin risk and no governance risk: none of those exist in the design.</li>
        </ul>
      </Card>
    </div>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 rounded-2xl border border-line bg-surface p-5">
      <h2 className="text-base font-semibold">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}
