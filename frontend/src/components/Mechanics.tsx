import type { ReactNode } from "react";
import type { AbiParameter } from "viem";
import { chain, symbol } from "../config/chains";
import { hashPerpAbi } from "../contracts/hashPerpAbi";
import type { AppData } from "../hooks/useAppData";
import { formatBlocksDuration, formatCoin, formatCompact, formatIndex, formatPercent, formatSize } from "../lib/format";
import { blockReward, era, nextEraBlock } from "../lib/hashprice";
import { WAD, sideScale } from "../lib/perp";
import { Row } from "./ui";

/** Where the reviews of the contract, their findings and what was done about each are written up. */
const SECURITY_DOC = "https://github.com/chippr-robotics/hash_perp/blob/main/docs/security.md";

const WRITE_ORDER = ["deposit", "withdraw", "requestOpen", "requestClose", "addMargin", "removeMargin", "liquidate", "poke"];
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

/**
 * From scripts/research/assumptions.js, a model of ETC's difficulty rule: a fifth of the hashrate
 * leaves, and somebody who has seen it asks to trade 100 blocks later. The index move still to come
 * when a notice of that many blocks has run out.
 */
const MOVE_LEFT_AFTER_NOTICE: ReadonlyArray<readonly [blocks: number, left: string]> = [
  [0, "20.6%"],
  [270, "16.7%"],
  [1_640, "6.0%"],
  [3_300, "1.8%"],
  [6_600, "0.2%"],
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
          This page describes version 0.3 of the contract. It differs from earlier versions in four ways: the index is the block's own
          difficulty with no averaging, every open and close is requested and executed after a notice, liquidation gives notice as well
          and removes a position only below a lower close-out margin, and there are no fees between positions.
        </p>
        <p className="mt-3 max-w-3xl text-muted" data-testid="review-status">
          Independent adversarial reviews of version 0.3.0 were run. They found no accounting or solvency defect. One finding of
          medium severity, that liquidation could be used to leave a position without notice, led to the liquidation rule described
          below. That rule closes it for falls of hashrate up to about a third; a larger and faster fall still closes positions out
          while the index is moving. The reviews, their other findings, what was done about each and what remains open are in{" "}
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
            share of revenue on ETC, and leaving them out keeps the index a pure function of chain state. Electricity, pool fees, hardware
            and downtime are also outside the contract. So is any {symbol} price in another currency: nothing here is quoted in dollars.
          </p>
        </Card>
      </section>

      <Card title="The index: this block's difficulty, and nothing else">
        <p className="text-sm text-muted">
          A hash wins a block with probability 1/difficulty, so one hash per second earns 86,400 × reward / difficulty
          per day. The target block time cancels out, so no block-time estimate is involved. The reward is the ECIP-1017
          schedule: 5 coins, multiplied by 4/5 every {eraLength.toLocaleString("en-US")} blocks on this chain.
          Difficulty is the value in the header of the block that runs the transaction. It is not averaged.
        </p>
        <pre className="mt-4 overflow-x-auto rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg">{`index = 86400 × unit × reward(height) / difficulty

unit       = ${unitHashrate.toLocaleString("en-US")} H/s  (1 ${unit})
height     = ${blockNumber !== undefined ? blockNumber.toLocaleString("en-US") : "—"}  (era ${blockNumber !== undefined ? (era(blockNumber, eraLength) + 1n).toString() : "—"})
reward     = ${reward !== undefined ? formatCoin(reward, 6) : "—"} ${symbol}
difficulty = ${difficulty !== undefined ? `${difficulty.toLocaleString("en-US")}  (${formatCompact(difficulty)})` : "—"}
index      = ${index !== undefined ? formatIndex(index) : "—"} ${symbol} per ${unit} per day${market ? "" : "  (from the latest header)"}`}</pre>
        <p className="mt-3 text-sm text-muted">
          No averaging is needed because ETC's difficulty rule already limits how far one block can move it. Each block's difficulty
          is its parent's, changed by a whole number of steps of 1/2048: at most two steps up, about 0.1%, and one step fewer for
          every 9 seconds the block took to arrive. The largest fall is 99 steps, 4.8%, and needs about 15 minutes without a block.
          A block producer can shift its own timestamp by a few seconds, which is worth one or two steps. So one block cannot put the
          index far from where the last one left it, and the index is never out of date: it is the same value for every transaction
          in a block, whether or not anyone touched the contract in the blocks before.
        </p>
      </Card>

      <Card title="Notice: nothing opens or closes at the index it was asked at">
        <p className="text-sm text-muted">
          Difficulty follows hashrate, but slowly. When hashrate leaves the network, blocks slow down at once and difficulty then
          falls a little with every block for hours. Anyone watching block times knows which way the index is going before it gets
          there. If a position could be opened or closed at the index of the block that asks, that knowledge would be paid for by
          whoever is on the other side.
        </p>
        <p className="mt-3 text-sm text-muted">
          So nothing is opened or closed when it is asked for. A position is requested, and opens after a notice of {notice} at the
          index of the block that executes the request. A close is requested in the same way and happens a notice later. The notice
          is fixed at deployment and is the same for everyone.
        </p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full max-w-xl text-left font-mono text-xs">
            <thead className="text-muted">
              <tr>
                <th scope="col" className="py-2 pr-4 font-normal uppercase tracking-wide">
                  Notice (blocks)
                </th>
                <th scope="col" className="py-2 font-normal uppercase tracking-wide">
                  Index move still to come when it runs out
                </th>
              </tr>
            </thead>
            <tbody className="text-fg">
              {MOVE_LEFT_AFTER_NOTICE.map(([noticeBlocks, left]) => (
                <tr key={noticeBlocks} className="border-t border-line">
                  <td className="py-2 pr-4">{noticeBlocks.toLocaleString("en-US")}</td>
                  <td className="py-2">{left}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-sm text-muted">
          The table comes from a model of the difficulty rule; a month of ETC headers agrees with the model's rule and its noise,
          and also shows a daily cycle in hashrate that no notice hides (docs/security.md). In the model, a fifth of the hashrate
          leaves, which
          will raise the index by 22.3% in the end, and somebody who has seen it asks to go long 100 blocks later. With no notice
          they would collect the 20.6% still to come. After a notice of 6,600 blocks, about a day, 0.2% is left.
          {params
            ? ` This deployment's notice is ${params.noticeBlocks.toLocaleString("en-US")} blocks${params.noticeBlocks < 3_300n ? ", which is short: it is set for testing and leaves most of such a move to whoever asks first" : ""}.`
            : ""}
        </p>
        <ol className="mt-3 grid list-decimal gap-2 pl-5 text-sm text-muted">
          <li>
            <span className="text-fg">A request is binding.</span> It cannot be withdrawn or changed. Margin for the position and a
            bounty of {bounty} are taken when it is made. The margin must be at least {initial} of notional, which is size × index, at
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
            <span className="text-fg">Anyone executes them, for the bounty.</span> Every call that touches the market first executes up
            to two requests that are due, and poke executes as many as its caller asks for. Whoever sends the transaction is credited
            the bounty of each request it executes. The requester does not have to come back, and does not choose the block.
          </li>
        </ol>
        {market ? (
          <p className="mt-3 font-mono text-xs text-muted">
            {market.queuedRequests.toString()} {market.queuedRequests === 1n ? "request is" : "requests are"} waiting
            {market.queuedRequests > 0n ? `, the oldest executable from block ${market.nextExecutableFromBlock.toLocaleString("en-US")}` : ""} · block{" "}
            {market.blockNumber.toLocaleString("en-US")}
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
              <Row k="Execution bounty" v={bounty} />
            </dl>
          ) : null}
        </Card>
      </section>

      <Card title="No fees between positions">
        <p className="text-sm text-muted">
          Opening and closing cost nothing beyond the execution bounty. Earlier versions charged an entry and an exit fee to pay
          the positions already there for trades made at an index that was about to move. The notice removes those trades, so the
          fees are gone. Apart from profit and loss on the index, {symbol} moves between accounts in three ways only.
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
            the current index. The index and funding are brought up to the current block first.
          </li>
          <li>
            <span className="text-fg">Between maintenance and close-out, the call gives notice.</span> A penalty of {penalty} of
            notional is taken from the position and credited to the caller, or what the position holds above its close-out margin
            if that is less, so that giving notice never makes a position removable. The execution bounty of {bounty} is taken from it too, for
            the request that will close it. The position stays open, keeps its exposure and its funding, and closes {notice} later at
            the index of that block, like any other close. Its profit and loss up to the notice become its margin.
          </li>
          <li>
            <span className="text-fg">Notice is given once.</span> A position that is already closing, because its owner asked or
            because somebody gave notice, cannot be given notice again. An owner who requests the close before anyone gives notice
            pays the execution bounty and not the penalty.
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
          plus the margin of positions waiting to open, plus one bounty for each request in the queue.
        </p>
        {market ? (
          <p className="mt-3 font-mono text-xs text-muted">
            Long pot {formatCoin(market.longPot)} {symbol} · short pot {formatCoin(market.shortPot)} {symbol} · margin balances{" "}
            {formatCoin(market.totalMarginBalance)} {symbol} · waiting to open {formatCoin(market.pendingMargin)} {symbol}
            {params ? ` · bounties held ${formatCoin(market.queuedRequests * params.executionBounty, 6)} ${symbol}` : ""}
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
                ["Difficulty", "DIFFICULTY opcode, current block", "Consensus"],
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
          Every state-changing call first brings the index and funding forward to the current block. Every call except deposit and
          withdraw then executes up to two requests that are due and credits their bounties to the caller. Payable calls credit what
          you send to your margin balance and then draw from it, so one transaction can fund and request a position. A plain transfer
          to the contract is a deposit.
        </p>
        <h3 className="mt-4 text-xs uppercase tracking-wide text-muted">State-changing</h3>
        <pre className="mt-2 whitespace-pre-wrap break-words rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg">{surface(WRITE_ORDER)}</pre>
        <h3 className="mt-4 text-xs uppercase tracking-wide text-muted">Views</h3>
        <pre className="mt-2 whitespace-pre-wrap break-words rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg">{surface(VIEW_ORDER)}</pre>
        <p className="mt-3 text-sm text-muted">
          Sizes have 18 decimals (1e18 is one {unit}). Ratios have 18 decimals (1e18 is 100%). requestOpen takes margin plus the
          bounty from the caller's balance and is rejected if margin is below {initial} of notional at the index of the block that
          mines it. requestClose takes the bounty. liquidate gives notice or removes, as described above, and returns what the caller
          was credited. poke takes the largest number of due requests to execute and returns the index
          and how many it executed; poke(0) only brings the market forward.
        </p>
      </Card>

      <Card title="Risk boundaries">
        <ul className="grid list-disc gap-2 pl-5 text-sm text-muted">
          <li>
            <span className="text-fg">Contract risk.</span> The code is immutable and has had no external audit. The two reviews of
            version 0.3.0 found no accounting or solvency defect, which does not show there is none. A defect cannot be patched; it
            can only be abandoned for a new deployment.
          </li>
          <li>
            <span className="text-fg">You do not choose your index.</span> A position opens and closes at the index a notice after you
            ask, whatever it is. Between the request and its execution the index can move against you, and a request cannot be withdrawn.
          </li>
          <li>
            <span className="text-fg">Index definition.</span> Subsidy only, at the block's own difficulty. Miners' actual revenue
            also includes fees and uncle rewards, so the hedge has a small basis. A single block's difficulty is noisy: at constant
            hashrate it wanders by about 2% around its level in the model.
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
            <span className="text-fg">Predictable moves.</span> The notice is what stops a trade on a move that is already under
            way. A move that lasts longer than the notice is still partly visible when a request is made. The figures above come from
            a model and have not yet been checked against chain data.
          </li>
          <li>
            <span className="text-fg">Late execution.</span> A request is executed when somebody sends a transaction after it is
            due. If nobody else does, its owner decides when. The bounty is there so that somebody else does.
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
