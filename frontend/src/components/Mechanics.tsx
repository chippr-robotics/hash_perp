import type { ReactNode } from "react";
import type { AbiParameter } from "viem";
import { chain, symbol } from "../config/chains";
import { hashPerpAbi } from "../contracts/hashPerpAbi";
import type { AppData } from "../hooks/useAppData";
import { formatBlocksDuration, formatCoin, formatCompact, formatIndex, formatPercent, formatSize } from "../lib/format";
import { blockReward, era, nextEraBlock } from "../lib/hashprice";
import { WAD, sideScale } from "../lib/perp";

const WRITE_ORDER = ["deposit", "withdraw", "openPosition", "closePosition", "addMargin", "removeMargin", "liquidate", "poke"];
const VIEW_ORDER = [
  "getIndex",
  "getMark",
  "getFundingRate",
  "getMarket",
  "getParams",
  "getMarginBalance",
  "previewEntryFee",
  "getPosition",
  "previewEquity",
  "previewPosition",
  "openPositionCount",
  "getOpenPositions",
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
  const { params, market, headers, unit, unitHashrate, eraLength } = data;
  const blockTimeMs = headers?.blockTimeMs || 13_000n;

  const blockNumber = market?.blockNumber ?? headers?.latest.block;
  const reward = market?.blockReward ?? (blockNumber !== undefined ? blockReward(blockNumber, eraLength) : undefined);
  const spot = market?.spotDifficulty ?? headers?.latest.difficulty;
  const index = market?.index ?? headers?.latest.spot;
  const nextEra = blockNumber !== undefined ? nextEraBlock(blockNumber, eraLength) : undefined;
  const nextReward = nextEra !== undefined ? blockReward(nextEra, eraLength) : undefined;

  const pct = (wad: bigint | undefined, digits = 0): string => (wad === undefined ? "a ratio fixed at deployment" : formatPercent(wad, digits));
  const initial = pct(params?.initialMarginRatio);
  const maintenance = pct(params?.maintenanceMarginRatio);
  const penalty = pct(params?.liquidationPenaltyRatio);
  const fee = pct(params?.feeRatio, 2);
  // A fully exposed short opened at the minimum: equity falls and the requirement rises with the index.
  const shortRoom = params
    ? formatPercent(
        ((params.initialMarginRatio - params.maintenanceMarginRatio) * WAD) / (WAD + params.maintenanceMarginRatio),
        0,
      )
    : undefined;
  const interval = params
    ? `${params.fundingIntervalBlocks.toString()} blocks (${formatBlocksDuration(params.fundingIntervalBlocks, blockTimeMs)})`
    : "a fixed number of blocks";
  const window = params
    ? `${params.emaWindowBlocks.toString()} blocks (${formatBlocksDuration(params.emaWindowBlocks, blockTimeMs)})`
    : "a fixed number of blocks";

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

      <Card title="The index, from chain data only">
        <p className="text-sm text-muted">
          A hash wins a block with probability 1/difficulty, so one hash per second earns 86,400 × reward / difficulty
          per day. The target block time cancels out, so no block-time estimate is involved. The reward is the ECIP-1017
          schedule: 5 coins, multiplied by 4/5 every {eraLength.toLocaleString("en-US")} blocks on this chain.
          Difficulty is smoothed: each time anyone touches the contract, an exponential moving average closes 1 − (1 −
          1/window)<sup>blocks elapsed</sup> of its gap to the current block's difficulty, which is what a sample in
          every one of those blocks would have done. The window is {window}; touched in every block, the average closes
          63% of a gap in one window. One block's difficulty says little about a long gap, so a single call stands for
          at most {params ? params.emaSampleCapBlocks.toString() : "a fixed number of"} blocks however long the contract
          went untouched: whoever ends a quiet stretch cannot hand the average to the block of their choosing, and the
          average catches up over the calls that follow.
        </p>
        <pre className="mt-4 overflow-x-auto rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg">{`index = 86400 × unit × reward(height) / emaDifficulty

unit            = ${unitHashrate.toLocaleString("en-US")} H/s  (1 ${unit})
height          = ${blockNumber !== undefined ? blockNumber.toLocaleString("en-US") : "—"}  (era ${blockNumber !== undefined ? (era(blockNumber, eraLength) + 1n).toString() : "—"})
reward          = ${reward !== undefined ? formatCoin(reward, 6) : "—"} ${symbol}
spot difficulty = ${spot !== undefined ? `${spot.toLocaleString("en-US")}  (${formatCompact(spot)})` : "—"}
ema difficulty  = ${market ? `${market.emaDifficulty.toLocaleString("en-US")}  (${formatCompact(market.emaDifficulty)})` : "needs the contract"}
index           = ${index !== undefined ? formatIndex(index) : "—"} ${symbol} per ${unit} per day${market ? "" : "  (spot, from the latest header)"}`}</pre>
        <p className="mt-3 text-sm text-muted">
          Difficulty cannot jump. The protocol moves it by at most about a tenth of a percent per block upward and under five percent per
          block downward, so the index is rate-limited by consensus, and it is the same value for every transaction in a block.
        </p>
      </Card>

      <Card title="Matching: only the matched size is exposed">
        <p className="text-sm text-muted">
          There is no order book and no liquidity pool. Longs and shorts face each other directly. If longs total L and shorts total S,
          only min(L, S) carries index exposure. The lighter side is fully exposed. The heavier side is scaled down pro rata: every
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
     longs exposed ${formatPercent(sideScale(market.longOpenInterest, market.shortOpenInterest), 1)}, shorts exposed ${formatPercent(sideScale(market.shortOpenInterest, market.longOpenInterest), 1)}`
    : ""
}`}</pre>
        <p className="mt-3 text-sm text-muted">
          The cost of this design is that a hedge is only as large as the other side allows. A position on the heavier side is partly
          idle until counterparties arrive, and its exposure changes as others open and close. A position alone on its side of an empty
          market carries no exposure at all. The desk shows the exposed size before and after you trade.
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
            and the rate per unit of exposure never exceeds the cap. No funding moves while one side is empty.
            {market ? ` Right now the rate is ${formatPercent(market.fundingRate < 0n ? -market.fundingRate : market.fundingRate, 3)} per interval${market.fundingRate > 0n ? ", paid by longs" : market.fundingRate < 0n ? ", paid by shorts" : ""}.` : ""}
          </p>
        </Card>
        <Card title="Margin">
          <pre className="overflow-x-auto font-mono text-xs leading-relaxed text-fg">{`notional = size × index now
equity   = margin + pnl + funding + fees received
ratio    = equity / notional`}</pre>
          <p className="mt-3 text-sm text-muted">
            Opening takes {initial} of notional. Both ratios are measured against notional at the current index, on the
            full size, so a position's requirement follows what it is worth now and not what it was worth when it
            opened. Margin can be removed while equity stays at or above {initial}. A position can be liquidated when
            equity falls below {maintenance}.
            {shortRoom
              ? ` A fully exposed short opened at the minimum is liquidated after the index rises about ${shortRoom}. A fully exposed long opened at the minimum cannot be liquidated by a falling index: its requirement falls with it. A long that is only partly exposed can be, by a rising index, because its requirement grows faster than its equity.`
              : ""}
            {params
              ? ` The smallest position is ${formatCoin(params.minNotional)} ${symbol} of notional, and each side is limited to ${formatSize(params.maxOpenInterest)} ${unit}.`
              : ""}
          </p>
        </Card>
      </section>

      <Card title="Fees: paid for exposure, to whoever it is taken from">
        <pre className="overflow-x-auto font-mono text-xs leading-relaxed text-fg">{`fee on exposure e = ${fee} × e × index + e × lead

opening   to the other side:  e = what the order adds to the matched size
          to your own side:   e = the share of the match the order takes from the positions already there
closing   to the other side:  e = what the close removes from the matched size
          to your own side:   e = the rest of your exposure, which passes to them

lead      = how far this block's difficulty has already moved the index beyond its average,
            in the direction that favours the order: up for a long opening or a short closing,
            down for a short opening or a long closing. Otherwise zero.`}</pre>
        <p className="mt-3 text-sm text-muted">
          Whoever changes the match pays the positions it changes it for; the contract keeps nothing. The fee is charged
          on exposure and not on size. An order that neither adds to the match nor takes from anybody is free, so the
          first position in an empty market pays nothing, and so does a position that leaves without having been
          matched. A counterparty that arrives is paid by the positions it serves on the way in and pays them on the way
          out, so being there for a block round somebody else's order earns nothing. One case is open: when positions on
          opposite sides leave in the same block, an account that opened beside the first is paid by both.
        </p>
        <p className="mt-3 text-sm text-muted">
          The lead exists because the average lags. When difficulty has moved and the average has not caught up, part of
          the index's next move is public. An order that would gain from that part by opening, or escape it by closing,
          pays it up front to whoever would otherwise bear it. The lead measures this block's difficulty against the
          average. It does not see where difficulty itself is heading: after hashrate moves, difficulty follows over
          hours, and that is not charged. Both calls take a bound, maxFee for openPosition and minPaid for
          closePosition, because the fee is set by the block that mines them.
        </p>
      </Card>

      <Card title="Liquidation">
        <ol className="grid list-decimal gap-2 pl-5 text-sm text-muted">
          <li>Anyone may call liquidate on a position whose equity is below its maintenance margin. The index and funding are brought up to the current block first.</li>
          <li>The position is closed at the current index and is paid its equity, floored at zero.</li>
          <li>
            The caller receives a bounty of {penalty} of the position's notional at the current index. It comes out of
            what the position is paid; if the position has less than that left, the rest comes from its side's pot. A
            position with nothing left is therefore still worth removing, and the cost of leaving it there falls on its
            own side. What is left after the bounty pays the exit fee a close would have paid, so that being liquidated
            is not a cheaper way out, and the remainder goes to the owner.
          </li>
          <li>
            Bounties and proceeds are credited to margin balances inside the contract, never pushed to an address, so a
            liquidation cannot be blocked by its recipient.
          </li>
          <li>Bounties and proceeds are credited to margin balances inside the contract, never pushed to an address, so a liquidation cannot be blocked by its recipient.</li>
        </ol>
      </Card>

      <Card title="Side pots: where losses go">
        <p className="text-sm text-muted">
          Each side has a pot: the margin its positions posted, plus what the side has won, less what it has lost. Three rules keep the
          contract solvent without an insurance fund or an administrator.
        </p>
        <ol className="mt-3 grid list-decimal gap-2 pl-5 text-sm text-muted">
          <li>
            <span className="text-fg">A pot never goes negative.</span> A transfer from the losing side is capped at what its pot holds.
            If a side is wiped out, the winners are paid what was there and no more.
          </li>
          <li>
            <span className="text-fg">A side absorbs its own members' shortfalls.</span> If a position leaves with negative equity, the
            other side has already been paid from the pot, so the gap is spread pro rata over the positions that remain on the same side.
            Each side is a mutual. Liquidating promptly is what keeps that gap at zero.
          </li>
          <li>
            <span className="text-fg">A close pays at most the pot.</span> If a side's pot is short because another member is under water
            and not yet liquidated, a leaving position is paid what the pot holds and the unpaid part is credited to those who remain. The
            desk shows this as a position's close value.
          </li>
        </ol>
        {market ? (
          <p className="mt-3 font-mono text-xs text-muted">
            Long pot {formatCoin(market.longPot)} {symbol} · short pot {formatCoin(market.shortPot)} {symbol} · margin balances{" "}
            {formatCoin(market.totalMarginBalance)} {symbol}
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
                ["Liquidation", "Anyone, for a bounty", "No keeper allowlist"],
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
          Every state-changing call first brings the index and funding forward to the current block. Payable calls credit what you send
          to your margin balance and then draw from it, so one transaction can fund and open a position. A plain transfer to the contract
          is a deposit.
        </p>
        <h3 className="mt-4 text-xs uppercase tracking-wide text-muted">State-changing</h3>
        <pre className="mt-2 whitespace-pre-wrap break-words rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg">{surface(WRITE_ORDER)}</pre>
        <h3 className="mt-4 text-xs uppercase tracking-wide text-muted">Views</h3>
        <pre className="mt-2 whitespace-pre-wrap break-words rounded-xl bg-bg p-4 font-mono text-xs leading-relaxed text-fg">{surface(VIEW_ORDER)}</pre>
        <p className="mt-3 text-sm text-muted">
          Sizes have 18 decimals (1e18 is one {unit}). Ratios have 18 decimals (1e18 is 100%). For openPosition, the
          order is rejected unless minIndex ≤ index ≤ maxIndex and the fee is at most maxFee in the block that mines it;
          margin sized for maxIndex is always enough inside that range. closePosition is rejected if it would pay less
          than minPaid.
        </p>
      </Card>

      <Card title="Risk boundaries">
        <ul className="grid list-disc gap-2 pl-5 text-sm text-muted">
          <li>
            <span className="text-fg">Contract risk.</span> The code is immutable and, on this network, unaudited. A defect cannot be
            patched; it can only be abandoned for a new deployment.
          </li>
          <li>
            <span className="text-fg">Index definition.</span> Subsidy only, smoothed difficulty, fixed window. Miners' actual revenue
            also includes fees and uncle rewards, so the hedge has a small basis.
          </li>
          <li>
            <span className="text-fg">Counterparty depth.</span> Exposure is rationed by the lighter side. A hedge can be partly idle, and
            a counterparty closing reduces everyone's exposure on the other side.
          </li>
          <li>
            <span className="text-fg">Mutualised losses.</span> If liquidators are slow and a position on your side goes
            under water, the gap and the bounty for removing it are charged to your side, you included.
          </li>
          <li>
            <span className="text-fg">Predictable moves.</span> Difficulty lags hashrate and the average lags
            difficulty, so the index's next few hundred blocks are partly visible. The entry fee charges an order for
            the part the average has yet to show. It does not charge for what block times say about difficulty's own
            next move, and a position can still leave, free, ahead of a move against it.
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
