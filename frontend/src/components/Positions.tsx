import { useState } from "react";
import { explorerUrl, symbol } from "../config/chains";
import type { AppData } from "../hooks/useAppData";
import type { PositionView } from "../hooks/useHashPerp";
import { useTx } from "../hooks/useTx";
import { formatCoin, formatPercent, formatSignedCoin, formatSize, parseAmount, shorten } from "../lib/format";
import { hashprice } from "../lib/hashprice";
import { WAD, fundingPerInterval, liquidationMove, max, min, mulDivUp, notional } from "../lib/perp";
import { describeLiquidation } from "./Ticket";
import { Button, Card, Empty, Field, Mini, cn } from "./ui";

/** Equity over notional at the index now: the ratio the contract's margin rules are written in. */
const ratioOf = (v: PositionView): bigint => (v.notional === 0n ? 0n : (v.equity * WAD) / v.notional);
/** A close is rejected if it would pay this much less than the value shown. */
const CLOSE_TOLERANCE_BPS = 100n;
/** Warn before a close when the index is this far behind the block's difficulty, in the position's favour. */
const STALE_INDEX_WARNING = WAD / 100n;

export function YourPositions({ data }: { data: AppData }) {
  const { params, account } = data;
  const mine = account ? data.positions.filter((v) => v.position.owner.toLowerCase() === account.toLowerCase()) : [];

  return (
    <Card title="Your positions">
      {!data.live ? (
        <Empty>Positions appear here once the contract is deployed on this network.</Empty>
      ) : !account ? (
        <Empty>Connect a wallet to see and manage your positions.</Empty>
      ) : mine.length === 0 ? (
        <Empty>
          Nothing open. A miner typically shorts their hashrate; capital that wants mining revenue without machines goes long.
          {params
            ? ` Opening takes ${formatPercent(params.initialMarginRatio, 0)} of notional as margin plus an entry fee, and a position can be liquidated when its equity is below ${formatPercent(params.maintenanceMarginRatio, 0)} of its notional at the current index.`
            : ""}
        </Empty>
      ) : (
        <ul className="grid gap-3">
          {mine.map((view) => (
            <PositionCard key={view.id.toString()} view={view} data={data} />
          ))}
        </ul>
      )}
    </Card>
  );
}

function PositionCard({ view, data }: { view: PositionView; data: AppData }) {
  const { market, params, unit } = data;
  const { send, busy } = useTx();
  const [amountText, setAmountText] = useState("");
  const p = view.position;
  const amount = parseAmount(amountText);
  const pnl = view.equity - p.margin;
  const ratio = ratioOf(view);
  const id = view.id;

  const maintenance = params?.maintenanceMarginRatio ?? 0n;
  const initial = params?.initialMarginRatio ?? 0n;
  // The bar runs from zero to twice the initial ratio, with a tick at maintenance.
  const scaleTop = initial > 0n ? initial * 2n : WAD;
  const fill = Number((max(0n, min(ratio, scaleTop)) * 1000n) / scaleTop) / 10;
  const tick = Number((maintenance * 1000n) / scaleTop) / 10;

  const sidePot = market ? (p.isLong ? market.longPot : market.shortPot) : 0n;
  const requiredInitial = market ? mulDivUp(notional(p.size, market.index), initial, WAD) : 0n;
  const removable = max(0n, min(min(p.margin, view.equity - requiredInitial), sidePot));
  const balance = data.marginBalance ?? 0n;
  // What a close pays, after the exit fee, depends on the block that mines it.
  const closePays = view.closeValue - view.exitFee;
  const minPaid = (closePays * (10_000n - CLOSE_TOLERANCE_BPS)) / 10_000n;

  // Where this block's difficulty puts the index, against where the average has it. A close
  // settles at the average: what the average has not caught up with stays with the other side.
  const spotIndex =
    market && params && market.spotDifficulty > 0n
      ? hashprice(market.blockReward, market.spotDifficulty, params.unitHashrate)
      : undefined;
  const behind =
    market && spotIndex !== undefined && market.index > 0n
      ? ((p.isLong ? spotIndex - market.index : market.index - spotIndex) * WAD) / market.index
      : 0n;
  const leftBehind = view.effectiveSize > 0n && behind >= STALE_INDEX_WARNING ? behind : undefined;

  const liquidation = market
    ? describeLiquidation(
        liquidationMove({
          isLong: p.isLong,
          size: p.size,
          effectiveSize: view.effectiveSize,
          equity: view.equity,
          maintenanceRatio: maintenance,
          index: market.index,
        }),
      )
    : "—";
  const funding = market && params ? fundingPerInterval(p.isLong, p.size, market.longOpenInterest, market.shortOpenInterest, market.index, params) : 0n;

  const addProblem =
    data.blocked ??
    (amount === null ? "Enter an amount." : data.walletBalance !== undefined && max(0n, amount - balance) > data.walletBalance ? "Your wallet and margin balance do not cover that." : undefined);
  const removeProblem = data.blocked ?? (amount === null ? "Enter an amount." : amount > removable ? `At most ${formatCoin(removable)} ${symbol} can be removed.` : undefined);

  return (
    <li className="rounded-xl border border-line bg-bg-raise p-3" data-testid={`position-${id.toString()}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="font-medium">
          <span className={p.isLong ? "text-jade" : "text-copper"}>{p.isLong ? "Long" : "Short"}</span>{" "}
          <span className="font-mono">
            {formatSize(p.size)} {unit}
          </span>{" "}
          <span className="font-mono text-xs text-muted">#{id.toString()}</span>
        </div>
        <div className={cn("font-mono text-sm", pnl >= 0n ? "text-jade" : "text-copper")} data-testid="pnl">
          {formatSignedCoin(pnl)} {symbol}
        </div>
      </div>

      <div className="relative mt-3 h-1.5 rounded-full bg-surface-2" role="img" aria-label={`Margin ratio ${formatPercent(ratio, 0)}, maintenance ${formatPercent(maintenance, 0)}`}>
        <div className={cn("h-full rounded-full", view.liquidatable ? "bg-copper" : "bg-jade")} style={{ width: `${fill}%` }} />
        <div className="absolute -top-1 h-3.5 w-px bg-fg/70" style={{ left: `${tick}%` }} />
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 font-mono text-xs sm:grid-cols-4">
        <Mini
          k="Exposed"
          v={`${formatSize(view.effectiveSize)} ${unit}`}
          tone={view.effectiveSize < p.size ? "copper" : "neutral"}
        />
        <Mini k="Notional now" v={`${formatCoin(view.notional)} ${symbol}`} />
        <Mini k="Margin" v={`${formatCoin(p.margin)} ${symbol}`} />
        <Mini k="Equity" v={`${formatCoin(view.equity)} ${symbol}`} />
        <Mini k="Ratio" v={`${formatPercent(ratio, 0)} / ${formatPercent(maintenance, 0)} maint.`} tone={view.liquidatable ? "copper" : "neutral"} />
        <Mini k="Liquidation index" v={liquidation} />
        <Mini
          k="Funding / interval"
          v={`${formatSignedCoin(funding, 6)} ${symbol}`}
          tone={funding > 0n ? "jade" : funding < 0n ? "copper" : "neutral"}
        />
        <Mini k="Close pays" v={`${formatCoin(closePays)} ${symbol}`} />
      </dl>

      {view.liquidatable ? (
        <p className="mt-2 text-xs text-copper">
          Below maintenance. Anyone can liquidate this position; add margin or close it.
        </p>
      ) : null}
      {leftBehind !== undefined ? (
        <p className="mt-2 text-xs text-copper" data-testid="index-behind">
          The index is {formatPercent(leftBehind, 1)} behind this block's difficulty, in this position's favour. A close
          settles at the index: closing now leaves that with the other side. The index catches up as the contract is
          touched.
        </p>
      ) : null}
      {view.exitFee > 0n ? (
        <p className="mt-2 text-xs text-muted" data-testid="exit-fee">
          Closing now costs an exit fee of {formatCoin(view.exitFee, 6)} {symbol}, paid to the positions that stay, for
          the exposure they lose or take on.
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-end gap-2">
        <Field
          id={`margin-${id.toString()}`}
          label="Margin amount"
          suffix={symbol}
          placeholder="0.0"
          value={amountText}
          onChange={(e) => setAmountText(e.target.value)}
          className="min-w-0 flex-1 basis-40"
          hint={`Removable now: ${formatCoin(removable)} ${symbol}`}
        />
        <div className="flex flex-wrap gap-2 sm:pb-5">
          <Button
            disabled={busy || Boolean(addProblem)}
            title={addProblem}
            onClick={() => {
              if (amount === null) return;
              void send(`Add ${formatCoin(amount)} ${symbol} margin to #${id.toString()}`, { functionName: "addMargin", args: [id, amount], value: max(0n, amount - balance) }).then(
                (ok) => ok && setAmountText(""),
              );
            }}
          >
            Add
          </Button>
          <Button
            disabled={busy || Boolean(removeProblem)}
            title={removeProblem}
            onClick={() => {
              if (amount === null) return;
              void send(`Remove ${formatCoin(amount)} ${symbol} margin from #${id.toString()}`, { functionName: "removeMargin", args: [id, amount] }).then((ok) => ok && setAmountText(""));
            }}
          >
            Remove
          </Button>
          <Button
            variant="primary"
            disabled={busy || Boolean(data.blocked)}
            title={data.blocked ?? `Rejected if it would pay less than ${formatCoin(minPaid)} ${symbol}`}
            onClick={() =>
              void send(`Close ${p.isLong ? "long" : "short"} #${id.toString()}`, {
                functionName: "closePosition",
                args: [id, minPaid],
              })
            }
          >
            Close
          </Button>
        </div>
      </div>
    </li>
  );
}

/** Every open position. Liquidation is permissionless, so this table is the keeper's view. */
export function AllPositions({ data }: { data: AppData }) {
  const { send, busy } = useTx();
  const { unit, params } = data;
  if (!data.live) return null;

  const rows = [...data.positions].sort((a, b) => (ratioOf(a) < ratioOf(b) ? -1 : 1));
  const liquidatable = rows.filter((v) => v.liquidatable).length;

  return (
    <Card
      title="All open positions"
      aside={
        <Button disabled={busy || Boolean(data.blocked)} title={data.blocked ?? "Bring the index and funding forward to the current block"} onClick={() => void send("Poke: update index and funding", { functionName: "poke", args: [] })}>
          Poke
        </Button>
      }
    >
      <p className="mb-3 text-sm text-muted">
        Anyone may liquidate a position whose equity is below its maintenance margin
        {params
          ? ` and earns ${formatPercent(params.liquidationPenaltyRatio, 0)} of its notional at the current index`
          : ""}
        . Sorted by margin ratio, weakest first.
        {rows.length > 0 ? ` ${liquidatable} of ${rows.length} can be liquidated now.` : ""}
      </p>
      {rows.length === 0 ? (
        <Empty>{data.positionsLoaded ? "No positions are open." : "Reading positions…"}</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left font-mono text-xs">
            <thead className="text-muted">
              <tr>
                {["#", "Owner", "Side", `Size (${unit})`, `Exposed (${unit})`, `Equity (${symbol})`, "Ratio", ""].map((heading) => (
                  <th key={heading} scope="col" className="py-2 pr-3 font-normal uppercase tracking-wide">
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((view) => {
                const p = view.position;
                const link = explorerUrl("address", p.owner);
                const own = data.account?.toLowerCase() === p.owner.toLowerCase();
                return (
                  <tr key={view.id.toString()} className="border-t border-line" data-testid={`row-${view.id.toString()}`}>
                    <td className="py-2 pr-3">{view.id.toString()}</td>
                    <td className="py-2 pr-3">
                      {link ? (
                        <a href={link} target="_blank" rel="noreferrer" className="underline decoration-line underline-offset-2">
                          {shorten(p.owner)}
                        </a>
                      ) : (
                        shorten(p.owner)
                      )}
                      {own ? <span className="ml-1 text-muted">(you)</span> : null}
                    </td>
                    <td className={cn("py-2 pr-3", p.isLong ? "text-jade" : "text-copper")}>{p.isLong ? "Long" : "Short"}</td>
                    <td className="py-2 pr-3">{formatSize(p.size)}</td>
                    <td className="py-2 pr-3">{formatSize(view.effectiveSize)}</td>
                    <td className="py-2 pr-3">{formatCoin(view.equity)}</td>
                    <td className={cn("py-2 pr-3", view.liquidatable && "text-copper")}>{formatPercent(ratioOf(view), 0)}</td>
                    <td className="py-1 text-right">
                      <Button
                        variant={view.liquidatable ? "copper" : "outline"}
                        className="min-h-9"
                        disabled={busy || !view.liquidatable || Boolean(data.blocked)}
                        title={data.blocked ?? (view.liquidatable ? undefined : "Above maintenance margin")}
                        onClick={() => void send(`Liquidate #${view.id.toString()}`, { functionName: "liquidate", args: [view.id] })}
                      >
                        Liquidate
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
