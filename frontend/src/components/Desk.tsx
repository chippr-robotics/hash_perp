import { chain, symbol } from "../config/chains";
import { deployment } from "../config/contract";
import type { AppData } from "../hooks/useAppData";
import { formatBlocksDuration, formatCoin, formatCompact, formatIndex, formatPercent } from "../lib/format";
import { blockReward, era, formatHashrate, networkHashrate } from "../lib/hashprice";
import { WAD } from "../lib/perp";
import { AccountCard } from "./AccountCard";
import { IndexChart } from "./IndexChart";
import { OpenInterest } from "./OpenInterest";
import { AllPositions, YourPositions } from "./Positions";
import { EdgeNotice, IndexNotice } from "./Readings";
import { Ticket } from "./Ticket";
import { Stat } from "./ui";

export function Desk({ data }: { data: AppData }) {
  return (
    <div className="grid min-w-0 gap-4">
      <DeploymentNotice data={data} />
      <IndexNotice data={data} />
      <EdgeNotice data={data} />
      <Stats data={data} />
      <IndexChart data={data} />
      {data.live ? (
        <>
          <div className="grid gap-4 lg:grid-cols-3">
            <div className="grid min-w-0 content-start gap-4 lg:col-span-1">
              <Ticket data={data} />
              <AccountCard data={data} />
            </div>
            <div className="grid min-w-0 content-start gap-4 lg:col-span-2">
              <OpenInterest data={data} />
              <YourPositions data={data} />
            </div>
          </div>
          <AllPositions data={data} />
        </>
      ) : null}
    </div>
  );
}

function DeploymentNotice({ data }: { data: AppData }) {
  if (data.live || data.deploy === "checking") return null;
  const text =
    data.deploy === "none"
      ? `HashPerp is not deployed on ${chain.name} yet. The network figures and chart below are live, because they need only block headers. Trading appears here once a deployment is recorded.`
      : data.deploy === "empty"
        ? `There is no contract at ${deployment.address} on ${chain.name} (taken from ${deployment.source}). The network figures and chart below are still live.`
        : `The ${chain.name} RPC endpoint did not answer, so the contract could not be checked. The page keeps retrying.`;
  return (
    <div role="status" className="min-w-0 break-words rounded-2xl border border-copper/60 bg-copper-dim/40 px-4 py-3 text-sm" data-testid="not-deployed">
      <p className="font-medium text-copper">Not deployed on this network yet</p>
      <p className="mt-1 text-fg">{text}</p>
      {data.deploy !== "unreachable" ? (
        <p className="mt-1 text-muted">
          To point this page at a specific contract, add <code className="whitespace-nowrap font-mono">?address=0x…</code> to the URL.
        </p>
      ) : null}
    </div>
  );
}

function Stats({ data }: { data: AppData }) {
  const { market, params, headers, unit, eraLength } = data;
  const latest = headers?.latest;

  const blockNumber = market?.blockNumber ?? latest?.block;
  const difficulty = market?.difficulty ?? latest?.difficulty;
  const reward = market?.blockReward ?? (blockNumber !== undefined ? blockReward(blockNumber, eraLength) : undefined);
  const blockTimeMs = headers?.blockTimeMs ?? 0n;
  const hashrate = difficulty !== undefined && blockTimeMs > 0n ? networkHashrate(difficulty, blockTimeMs) : undefined;

  const first = headers?.points.find((p) => p.spot > 0n);
  const windowChange = first && latest && latest.spot > 0n && first.block !== latest.block ? ((latest.spot - first.spot) * WAD) / first.spot : undefined;

  // A chain without proof of work reports zero difficulty in its headers: there is no hashprice to show.
  const headerOnly = !market;
  const noDifficulty = headerOnly && latest !== undefined && latest.difficulty === 0n;
  const index = market?.index ?? (noDifficulty ? undefined : latest?.spot);
  const premium = market && market.index > 0n ? ((market.mark - market.index) * WAD) / market.index : 0n;
  const rate = market?.fundingRate ?? 0n;

  const mine = data.account ? data.positions.filter((v) => v.position.owner.toLowerCase() === data.account!.toLowerCase()) : [];
  const equity = mine.reduce((sum, v) => sum + v.equity, 0n);
  const waiting = mine.filter((v) => !v.position.active).length;

  return (
    <section className="grid grid-cols-2 gap-3 lg:grid-cols-5" aria-label="Market summary">
      {market && params ? (
        // The contract's index: the mean of the window's readings. The figure at this block's
        // difficulty alone is beside it, for comparison; nothing is settled at it.
        <Stat
          label={market.ready ? "Hashprice index" : "Last index"}
          value={formatIndex(market.index)}
          unit={`${symbol} / ${unit} / day`}
          testId="index-value"
          info={
            market.ready
              ? `What one ${unit} of hashrate earns in a day, in ${symbol}. It is the mean of the difficulty readings in the contract's window, and every position is opened, closed and marked at it.`
              : `The last index there was. There is none now, because the window holds too few readings. Nothing is opened, executed or liquidated until there is one.`
          }
          hint={
            <>
              <span data-testid="index-readings">
                {market.ready
                  ? `mean of ${market.readings.toString()} of ${params.windowReadings.toString()} readings`
                  : `no index: ${market.readings.toString()} of ${params.minReadings.toString()} readings needed`}
              </span>
              <span className="block text-muted" data-testid="index-spot">
                this block alone {formatIndex(market.spotIndex)}
              </span>
            </>
          }
          tone={market.ready ? "neutral" : "copper"}
        />
      ) : (
        <Stat
          label={market ? "Hashprice index" : "Spot hashprice"}
          value={index !== undefined ? formatIndex(index) : "—"}
          unit={`${symbol} / ${unit} / day`}
          info={`What one ${unit} of hashrate earns in a day, in ${symbol}, at the latest block's own difficulty. It is computed in your browser from the block header.`}
          hint={noDifficulty ? "headers carry no difficulty" : windowChange !== undefined ? `${formatPercent(windowChange, 2, true)} over the chart` : undefined}
          tone={windowChange !== undefined && windowChange < 0n ? "copper" : "jade"}
        />
      )}
      <Stat
        label="Mark"
        value={market ? formatIndex(market.mark) : "—"}
        unit={market ? `${formatPercent(premium, 2, true)} vs index` : "needs the contract"}
        info={`The index moved toward the heavier side${params ? `, by at most ${formatPercent(params.premiumScale, 0)}` : ""}. It shows which way the market leans. Nothing is settled at the mark: positions open and close at the index.`}
        hint={market ? (rate > 0n ? "Longs are heavier" : rate < 0n ? "Shorts are heavier" : "Balanced") : undefined}
        tone={rate > 0n ? "jade" : rate < 0n ? "copper" : "neutral"}
      />
      <Stat
        label="Funding"
        value={market ? formatPercent(rate < 0n ? -rate : rate, 3) : "—"}
        unit={params ? `per ${params.fundingIntervalBlocks.toString()} blocks, ${formatBlocksDuration(params.fundingIntervalBlocks, data.blockTimeMs)}` : "needs the contract"}
        hint={market ? (rate > 0n ? "Longs pay shorts" : rate < 0n ? "Shorts pay longs" : "No funding due") : undefined}
        info="What the heavier side pays the lighter side each funding interval, on the part of each position that is matched. It is zero when the two sides are equal. The contract keeps none of it."
        tone={rate === 0n ? "neutral" : "copper"}
      />
      <Stat
        label="Network"
        value={hashrate !== undefined && !noDifficulty ? formatHashrate(hashrate) : "—"}
        unit={blockNumber !== undefined && reward !== undefined ? `Block ${blockNumber.toLocaleString("en-US")} · reward ${formatCoin(reward, 4)}` : "reading headers"}
        info="Network hashrate, estimated from the latest block's difficulty and the mean time between recent blocks. The index uses the block reward of the current era, which steps down at each era boundary."
        hint={
          difficulty !== undefined
            ? `Era ${blockNumber !== undefined ? (era(blockNumber, eraLength) + 1n).toString() : "—"} · difficulty ${formatCompact(difficulty)}`
            : undefined
        }
      />
      <Stat
        label="Your account"
        value={data.account && data.marginBalance !== undefined ? `${formatCoin(data.marginBalance + equity, 2)} ${symbol}` : "—"}
        unit={data.account ? (data.marginBalance !== undefined ? `${formatCoin(data.marginBalance, 2)} free` : data.live ? "reading" : "no contract") : "wallet not connected"}
        hint={data.account && data.live ? `${mine.length - waiting} open${waiting > 0 ? `, ${waiting} waiting to open` : ""}` : undefined}
        info="Your margin balance and the equity of your positions at the index now. Free is the margin balance: what you can withdraw or lock into a position."
        className="col-span-2 lg:col-span-1"
      />
    </section>
  );
}
