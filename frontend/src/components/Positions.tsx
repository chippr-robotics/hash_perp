import { useState } from "react";
import { explorerUrl, symbol } from "../config/chains";
import type { AppData } from "../hooks/useAppData";
import { REQUESTS_READ, type PositionView } from "../hooks/useHashPerp";
import { useTx } from "../hooks/useTx";
import { formatBlocksDuration, formatCoin, formatPercent, formatSignedCoin, formatSize, parseAmount, shorten } from "../lib/format";
import { REQUESTS_PER_CALL } from "../lib/gas";
import { POKE_REQUESTS, WAD, fundingPerInterval, liquidationMove, max, min, mulDivUp, notional, positionStatus, type PositionStatus } from "../lib/perp";
import { describeLiquidation } from "./Ticket";
import { Button, Card, Empty, Field, Mini, cn } from "./ui";

/** Equity over notional at the index now: the ratio the contract's margin rules are written in. */
const ratioOf = (v: PositionView): bigint => (v.notional === 0n ? 0n : (v.equity * WAD) / v.notional);

const blocks = (n: bigint): string => `${n.toLocaleString("en-US")} ${n === 1n ? "block" : "blocks"}`;

/** `Poke` as the page sends it: bring the market forward and execute up to eight due requests. */
const POKE_CALL = { functionName: "poke", args: [POKE_REQUESTS] } as const;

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
            ? ` A position is requested with margin of ${formatPercent(params.initialMarginRatio, 0)} of its notional (size × index) and opens ${blocks(params.noticeBlocks)} later. Once open, it can be liquidated when its equity is below ${formatPercent(params.maintenanceMarginRatio, 0)} of its notional at the current index.`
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
  const { market, params, unit, blockTimeMs } = data;
  const { send, busy } = useTx();
  const [amountText, setAmountText] = useState("");
  const p = view.position;
  const amount = parseAmount(amountText);
  const pnl = view.equity - p.margin;
  const ratio = ratioOf(view);
  const id = view.id;
  const status = positionStatus(p, market?.blockNumber ?? 0n);
  const pending = status.state === "pending";

  const maintenance = params?.maintenanceMarginRatio ?? 0n;
  const initial = params?.initialMarginRatio ?? 0n;
  const bounty = params?.executionBounty ?? 0n;
  // The bar runs from zero to twice the initial ratio, with a tick at maintenance.
  const scaleTop = initial > 0n ? initial * 2n : WAD;
  const fill = Number((max(0n, min(ratio, scaleTop)) * 1000n) / scaleTop) / 10;
  const tick = Number((maintenance * 1000n) / scaleTop) / 10;

  const sidePot = market ? (p.isLong ? market.longPot : market.shortPot) : 0n;
  const requiredInitial = market ? mulDivUp(notional(p.size, market.index), initial, WAD) : 0n;
  const removable = pending ? 0n : max(0n, min(min(p.margin, view.equity - requiredInitial), sidePot));
  const balance = data.marginBalance ?? 0n;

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
  const funding = market && params && !pending ? fundingPerInterval(p.isLong, p.size, market.longOpenInterest, market.shortOpenInterest, market.index, params) : 0n;

  const addProblem =
    data.blocked ??
    (amount === null ? "Enter an amount." : data.walletBalance !== undefined && max(0n, amount - balance) > data.walletBalance ? "Your wallet and margin balance do not cover that." : undefined);
  const removeProblem = data.blocked ?? (amount === null ? "Enter an amount." : amount > removable ? `At most ${formatCoin(removable)} ${symbol} can be removed.` : undefined);
  const bountyFromWallet = max(0n, bounty - balance);
  const closeProblem =
    data.blocked ?? (data.walletBalance !== undefined && bountyFromWallet > data.walletBalance ? `The execution bounty of ${formatCoin(bounty, 6)} ${symbol} is more than your margin balance and wallet hold.` : undefined);

  return (
    <li className="rounded-xl border border-line bg-bg-raise p-3" data-testid={`position-${id.toString()}`} data-state={status.state}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="font-medium">
          <span className={p.isLong ? "text-jade" : "text-copper"}>{p.isLong ? "Long" : "Short"}</span>{" "}
          <span className="font-mono">
            {formatSize(p.size)} {unit}
          </span>{" "}
          <span className="font-mono text-xs text-muted">#{id.toString()}</span>{" "}
          <span className="whitespace-nowrap rounded-full border border-line px-2 py-0.5 font-mono text-[11px] leading-none text-muted" data-testid="state">
            {status.state === "pending" ? "Waiting to open" : status.state === "closing" ? "Closing" : "Open"}
          </span>
        </div>
        {pending ? null : (
          <div className={cn("font-mono text-sm", pnl >= 0n ? "text-jade" : "text-copper")} data-testid="pnl">
            {formatSignedCoin(pnl)} {symbol}
          </div>
        )}
      </div>

      {pending ? null : (
        <div className="relative mt-3 h-1.5 rounded-full bg-surface-2" role="img" aria-label={`Margin ratio ${formatPercent(ratio, 0)}, maintenance ${formatPercent(maintenance, 0)}`}>
          <div className={cn("h-full rounded-full", view.liquidatable ? "bg-copper" : "bg-jade")} style={{ width: `${fill}%` }} />
          <div className="absolute -top-1 h-3.5 w-px bg-fg/70" style={{ left: `${tick}%` }} />
        </div>
      )}

      <Waiting status={status} view={view} data={data} />

      {pending ? (
        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 font-mono text-xs sm:grid-cols-4">
          <Mini k="Margin" v={`${formatCoin(p.margin)} ${symbol}`} />
          <Mini k="Notional now" v={`${formatCoin(view.notional)} ${symbol}`} />
          <Mini k="Ratio" v={`${formatPercent(ratio, 0)} / ${formatPercent(maintenance, 0)} maint.`} tone={ratio < maintenance ? "copper" : "neutral"} />
          <Mini k="Opens from block" v={p.activeFromBlock.toLocaleString("en-US")} />
        </dl>
      ) : (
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
          <Mini k="Value if closed now" v={<span data-testid="close-value">{`${formatCoin(view.closeValue)} ${symbol}`}</span>} />
        </dl>
      )}

      {view.liquidatable ? (
        <p className="mt-2 text-xs text-copper">
          Below maintenance. Anyone can liquidate this position now; add margin to bring it back above.
        </p>
      ) : null}
      {pending && ratio < maintenance ? (
        <p className="mt-2 text-xs text-copper">
          At the index now, this position would open below maintenance and could be liquidated at once. Add margin before it opens.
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
          hint={pending ? "Margin can be added while the position waits, but not removed." : `Removable now: ${formatCoin(removable)} ${symbol}`}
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
          {pending ? null : (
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
          )}
          {status.state === "active" ? (
            <Button
              variant="primary"
              disabled={busy || Boolean(closeProblem)}
              title={closeProblem ?? `Costs the execution bounty of ${formatCoin(bounty, 6)} ${symbol}`}
              onClick={() =>
                void send(`Request close of ${p.isLong ? "long" : "short"} #${id.toString()}`, {
                  functionName: "requestClose",
                  args: [id],
                  value: bountyFromWallet,
                })
              }
            >
              Request close
            </Button>
          ) : null}
        </div>
      </div>
      {status.state === "active" && params ? (
        <p className="mt-2 text-xs text-muted" data-testid="close-terms">
          Requesting a close costs the execution bounty of {formatCoin(bounty, 6)} {symbol} and cannot be withdrawn. The position closes{" "}
          {blocks(params.noticeBlocks)} later ({formatBlocksDuration(params.noticeBlocks, blockTimeMs)}) at the index of that block, and keeps its exposure until then.
        </p>
      ) : null}
    </li>
  );
}

/** What a position that is waiting on a request is waiting for, and the button that ends the wait once it is due. */
function Waiting({ status, view, data }: { status: PositionStatus; view: PositionView; data: AppData }) {
  const { send, busy } = useTx();
  if (status.state === "active") return null;
  const opening = status.state === "pending";
  const time = formatBlocksDuration(status.blocksLeft, data.blockTimeMs);

  return (
    <div className="mt-3 rounded-xl border border-line bg-surface px-3 py-2 text-xs" data-testid="waiting">
      {status.due ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-1 basis-56 text-fg">
            {opening
              ? "The notice has run out. This position opens in the next transaction that touches the market, at the index of that block."
              : `The notice has run out. This position closes in the next transaction that touches the market, at the index of that block. It would be paid ${formatCoin(view.closeValue)} ${symbol} now.`}
          </p>
          <Button
            variant="primary"
            className="min-h-9"
            disabled={busy || Boolean(data.blocked)}
            title={data.blocked ?? "Calls poke, which executes requests that are due, oldest first"}
            onClick={() => void send("Poke: execute due requests", POKE_CALL)}
          >
            {opening ? "Open it now" : "Close it now"}
          </Button>
        </div>
      ) : (
        <p className="text-fg">
          {opening ? "Opens" : "Closes"} in about {blocks(status.blocksLeft)} ({time}), at the index of that block.
          {opening
            ? " Until then its margin is held apart: it has no exposure and cannot be liquidated."
            : ` It would be paid ${formatCoin(view.closeValue)} ${symbol} if it closed now. It keeps its exposure until then, and can be liquidated if it falls below maintenance.`}
        </p>
      )}
    </div>
  );
}

function statusText(status: PositionStatus): string {
  if (status.state === "active") return "Open";
  const what = status.state === "pending" ? "Opening" : "Closing";
  return status.due ? `${what}, due` : `${what} in ${blocks(status.blocksLeft)}`;
}

/** Every position. Liquidation and the execution of requests are open to anyone, so this table is the keeper's view. */
export function AllPositions({ data }: { data: AppData }) {
  const { send, busy } = useTx();
  const { unit, params, market } = data;
  if (!data.live) return null;

  const now = market?.blockNumber ?? 0n;
  const withStatus = data.positions.map((view) => ({ view, status: positionStatus(view.position, now) }));
  // Positions that can be liquidated come first, weakest first; those waiting to open cannot be, and come last.
  const rows = [
    ...withStatus.filter((r) => r.status.state !== "pending").sort((a, b) => (ratioOf(a.view) < ratioOf(b.view) ? -1 : 1)),
    ...withStatus.filter((r) => r.status.state === "pending").sort((a, b) => (a.view.id < b.view.id ? -1 : 1)),
  ];
  const open = rows.filter((r) => r.status.state !== "pending").length;
  const liquidatable = rows.filter((r) => r.view.liquidatable).length;

  // `liquidate` executes up to two due requests before it acts. If one of them closes the position,
  // the position is gone and the call reverts.
  const closesFirst = new Set(
    data.requests
      .slice(0, Number(REQUESTS_PER_CALL))
      .filter((r) => r.isClose && r.executableFromBlock <= now)
      .map((r) => r.positionId),
  );

  const queued = market?.queuedRequests ?? 0n;
  const due = data.dueRequests;
  const dueText = BigInt(due) >= REQUESTS_READ ? `${due} or more` : due.toString();
  const bounty = params?.executionBounty ?? 0n;
  const next = market && queued > 0n && due === 0 ? max(0n, market.nextExecutableFromBlock - now) : undefined;

  return (
    <Card
      title="All positions"
      aside={
        <div className="flex flex-wrap items-center justify-end gap-3">
          <span className="font-mono text-xs text-muted" data-testid="queue">
            Queue: {queued.toString()} waiting, {dueText} due
          </span>
          <Button
            disabled={busy || Boolean(data.blocked)}
            title={data.blocked ?? `Bring the index and funding forward to the current block and execute up to ${POKE_REQUESTS.toString()} due requests`}
            onClick={() => void send(due > 0 ? "Poke: execute due requests" : "Poke: update index and funding", POKE_CALL)}
          >
            Poke
          </Button>
        </div>
      }
    >
      <p className="mb-3 text-sm text-muted" data-testid="queue-note">
        Requests to open and to close wait in one queue and are executed oldest first, once their notice has run out, by any transaction that touches the market.
        {params ? ` Whoever sends it is credited ${formatCoin(bounty, 6)} ${symbol} for each request it executes. Poke executes up to ${POKE_REQUESTS.toString()}` : ""}
        {params ? (due > 0 ? `, so it would earn ${formatCoin(min(BigInt(due), POKE_REQUESTS) * bounty, 6)} ${symbol} now.` : ".") : ""}
        {next !== undefined ? ` The oldest request is due in ${blocks(next)}.` : ""}
      </p>
      <p className="mb-3 text-sm text-muted">
        Anyone may liquidate an open position whose equity is below its maintenance margin
        {params
          ? ` and earns ${formatPercent(params.liquidationPenaltyRatio, 0)} of its notional at the current index`
          : ""}
        . Open positions are sorted by margin ratio, weakest first; positions waiting to open cannot be liquidated.
        {rows.length > 0 ? ` ${liquidatable} of ${open} open ${open === 1 ? "position" : "positions"} can be liquidated now.` : ""}
      </p>
      {rows.length === 0 ? (
        <Empty>{data.positionsLoaded ? "There are no positions." : "Reading positions…"}</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left font-mono text-xs">
            <thead className="text-muted">
              <tr>
                {["#", "Owner", "Side", "Status", `Size (${unit})`, `Exposed (${unit})`, `Equity (${symbol})`, "Ratio", ""].map((heading) => (
                  <th key={heading} scope="col" className="py-2 pr-3 font-normal uppercase tracking-wide">
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ view, status }) => {
                const p = view.position;
                const link = explorerUrl("address", p.owner);
                const own = data.account?.toLowerCase() === p.owner.toLowerCase();
                const pending = status.state === "pending";
                const closing = closesFirst.has(view.id);
                const why = closing ? "Its close is due and would be executed first. Use Poke." : view.liquidatable ? undefined : "Above maintenance margin";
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
                    <td className={cn("py-2 pr-3", status.state !== "active" && "text-muted")} data-testid="status">
                      {statusText(status)}
                    </td>
                    <td className="py-2 pr-3">{formatSize(p.size)}</td>
                    <td className="py-2 pr-3">{pending ? "—" : formatSize(view.effectiveSize)}</td>
                    <td className="py-2 pr-3">{formatCoin(view.equity)}</td>
                    <td className={cn("py-2 pr-3", view.liquidatable && "text-copper")}>{formatPercent(ratioOf(view), 0)}</td>
                    <td className="py-1 text-right">
                      {pending ? null : (
                        <Button
                          variant={view.liquidatable && !closing ? "copper" : "outline"}
                          className="min-h-9"
                          disabled={busy || !view.liquidatable || closing || Boolean(data.blocked)}
                          title={data.blocked ?? why}
                          onClick={() => void send(`Liquidate #${view.id.toString()}`, { functionName: "liquidate", args: [view.id] })}
                        >
                          Liquidate
                        </Button>
                      )}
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
