import { Fragment, useState } from "react";
import { explorerUrl, symbol } from "../config/chains";
import type { AppData } from "../hooks/useAppData";
import { REQUESTS_READ, type PositionView } from "../hooks/useHashPerp";
import { useTx } from "../hooks/useTx";
import { formatBlocksDuration, formatCoin, formatPercent, formatSignedCoin, formatSize, parseAmount, shorten } from "../lib/format";
import { REQUESTS_PER_CALL } from "../lib/gas";
import {
  POKE_REQUESTS,
  WAD,
  fundingPerInterval,
  liquidationMove,
  liquidationOutcome,
  max,
  min,
  mulDivUp,
  notional,
  positionStatus,
  type LiquidationOutcome,
  type Params,
  type PositionStatus,
  windowBlocks,
} from "../lib/perp";
import { FundReadings, ReadingStrip, TakeReading, bucketNote, potRule, potState, spareNote } from "./Readings";
import { describeLiquidation } from "./Ticket";
import { Accordion, Button, Card, Disclosure, Empty, Fact, Field, InfoTip, Mini, cn } from "./ui";

/** Equity over notional at the index now: the ratio the contract's margin rules are written in. */
const ratioOf = (v: PositionView): bigint => (v.notional === 0n ? 0n : (v.equity * WAD) / v.notional);

const blocks = (n: bigint): string => `${n.toLocaleString("en-US")} ${n === 1n ? "block" : "blocks"}`;

/**
 * Where an open position stands against its two margin lines, as the contract reports it.
 * `notice`: below maintenance, and `liquidate` would give notice for it. `closing`: below
 * maintenance and already closing, so `liquidate` would do nothing. `remove`: below close-out, and
 * `liquidate` would remove it.
 */
type Standing = "pending" | "above" | "notice" | "closing" | "remove";

function standingOf(view: PositionView): Standing {
  if (!view.position.active) return "pending";
  if (view.closeout) return "remove";
  if (view.liquidatable) return "notice";
  return view.equity < view.maintenanceMargin ? "closing" : "above";
}

/** What `liquidate` would pay, for the amounts in the page's text. The contract decides what it does. */
function outcomeOf(view: PositionView, data: AppData): LiquidationOutcome | undefined {
  const { market, params } = data;
  if (!market || !params) return undefined;
  const p = view.position;
  return liquidationOutcome(
    { active: p.active, closeFromBlock: p.closeFromBlock, equity: view.equity, closeValue: view.closeValue, notional: view.notional },
    p.isLong ? market.longPot : market.shortPot,
    params,
    data.requestPrice,
  );
}

const linesText = (params: Params | undefined): string =>
  params ? `${formatPercent(params.maintenanceMarginRatio, 0)} / ${formatPercent(params.closeoutMarginRatio, 0)}` : "—";

/** What each figure on a position is, for the icon beside it. */
const TIPS = {
  exposed: "The part of the position that is matched by the other side. Only this part gains and loses with the index and pays or receives funding.",
  notional: "Size × index now. The margin lines are a share of it.",
  margin: "What the position holds as margin: what was locked, plus what was added, less what was removed. Gains and losses are not in it until they are settled.",
  marginPending: "What the position holds as margin. It is held apart until the position opens, and can be added to but not removed.",
  equity: "Margin plus what the position has gained or lost at the index now. It is what the margin lines are measured on.",
  ratio: "Equity as a share of notional at the index now. Below the first line anyone can give notice for the position, and below the second anyone can remove it.",
  ratioPending: "Margin as a share of notional at the index now. It is what the position would open with if it opened at this index.",
  lines: "The maintenance margin and the close-out margin, as shares of notional. Below maintenance anyone can give notice for the position. Below close-out anyone can remove it at once.",
  maintenanceAt: "The index at which equity would equal the maintenance margin, with the exposure the position has now and no funding.",
  closeoutAt: "The index at which equity would equal the close-out margin, with the exposure the position has now and no funding.",
  funding: "What the position pays or receives each funding interval at the skew and index now. Positive is received.",
  closeValue: "What your margin balance would be credited if the position closed at the index now. A close is executed a notice later, at the index of that block.",
  opensFrom: "The first block the request can be executed in. The position opens in the first transaction that touches the market from then on.",
} as const;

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
        <>
          <Empty>Nothing open.</Empty>
          <Disclosure name="positions-empty" title="How a position works" className="mt-1">
            <p data-testid="positions-empty-note">
              A miner typically shorts their hashrate; capital that wants mining revenue without machines goes long.
              {params
                ? ` A position is requested with margin of ${formatPercent(params.initialMarginRatio, 0)} of its notional (size × index) and opens ${blocks(params.noticeBlocks)} later. Once open, anyone can give notice for it when its equity is below ${formatPercent(params.maintenanceMarginRatio, 0)} of its notional at the current index, and remove it at once below ${formatPercent(params.closeoutMarginRatio, 0)}.`
                : ""}
            </p>
          </Disclosure>
        </>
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
  const closeout = params?.closeoutMarginRatio ?? 0n;
  const initial = params?.initialMarginRatio ?? 0n;
  // What a request to close costs now: its execution and what the readings pot is short of full.
  // The transaction is funded for the most it can cost; what is not used stays in the balance.
  const mostPrice = data.maxRequestPrice ?? 0n;
  const price = min(data.requestPrice ?? mostPrice, mostPrice);
  const forReadings = price - min(price, params?.executionBounty ?? 0n);
  // The bar runs from zero to twice the initial ratio, with a tick at maintenance and one at close-out.
  const scaleTop = initial > 0n ? initial * 2n : WAD;
  const fill = Number((max(0n, min(ratio, scaleTop)) * 1000n) / scaleTop) / 10;
  const ticks = [maintenance, closeout].map((line) => Number((line * 1000n) / scaleTop) / 10);
  const standing = standingOf(view);
  const outcome = outcomeOf(view, data);

  const sidePot = market ? (p.isLong ? market.longPot : market.shortPot) : 0n;
  const requiredInitial = market ? mulDivUp(notional(p.size, market.index), initial, WAD) : 0n;
  const removable = pending ? 0n : max(0n, min(min(p.margin, view.equity - requiredInitial), sidePot));
  const balance = data.marginBalance ?? 0n;

  // Where the index would take it to each line, with its exposure as it is now and no funding.
  const lineAt = (lineRatio: bigint, below: string): string =>
    market
      ? describeLiquidation(
          liquidationMove({ isLong: p.isLong, size: p.size, effectiveSize: view.effectiveSize, equity: view.equity, ratio: lineRatio, index: market.index }),
          below,
        )
      : "—";
  const funding = market && params && !pending ? fundingPerInterval(p.isLong, p.size, market.longOpenInterest, market.shortOpenInterest, market.index, params) : 0n;

  const addProblem =
    data.blocked ??
    (amount === null ? "Enter an amount." : data.walletBalance !== undefined && max(0n, amount - balance) > data.walletBalance ? "Your wallet and margin balance do not cover that." : undefined);
  const removeProblem = data.blocked ?? data.noIndex ?? (amount === null ? "Enter an amount." : amount > removable ? `At most ${formatCoin(removable)} ${symbol} can be removed.` : undefined);
  const priceFromWallet = max(0n, mostPrice - balance);
  const closeProblem =
    data.blocked ??
    (data.walletBalance !== undefined && priceFromWallet > data.walletBalance
      ? `The request can cost up to ${formatCoin(mostPrice, 6)} ${symbol}, more than your margin balance and wallet hold.`
      : undefined);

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
        <div
          className="relative mt-3 h-1.5 rounded-full bg-surface-2"
          role="img"
          aria-label={`Margin ratio ${formatPercent(ratio, 0)}, maintenance ${formatPercent(maintenance, 0)}, close-out ${formatPercent(closeout, 0)}`}
        >
          <div className={cn("h-full rounded-full", standing === "above" ? "bg-jade" : "bg-copper")} style={{ width: `${fill}%` }} />
          {ticks.map((left, i) => (
            <div key={i} className="absolute -top-1 h-3.5 w-px bg-fg/70" style={{ left: `${left}%` }} />
          ))}
        </div>
      )}

      <Waiting status={status} view={view} data={data} />

      {pending ? (
        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 font-mono text-xs sm:grid-cols-4">
          <Mini k="Margin" v={`${formatCoin(p.margin)} ${symbol}`} info={TIPS.marginPending} />
          <Mini k="Notional now" v={`${formatCoin(view.notional)} ${symbol}`} info={TIPS.notional} />
          <Mini k="Ratio" v={formatPercent(ratio, 0)} tone={ratio < maintenance ? "copper" : "neutral"} info={TIPS.ratioPending} />
          <Mini k="Maint. / close-out" v={linesText(params)} info={TIPS.lines} />
          <Mini k="Opens from block" v={p.activeFromBlock.toLocaleString("en-US")} info={TIPS.opensFrom} />
        </dl>
      ) : (
        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 font-mono text-xs sm:grid-cols-4">
          <Mini
            k="Exposed"
            v={`${formatSize(view.effectiveSize)} ${unit}`}
            tone={view.effectiveSize < p.size ? "copper" : "neutral"}
            info={TIPS.exposed}
          />
          <Mini k="Notional now" v={`${formatCoin(view.notional)} ${symbol}`} info={TIPS.notional} />
          <Mini k="Margin" v={`${formatCoin(p.margin)} ${symbol}`} info={TIPS.margin} />
          <Mini k="Equity" v={`${formatCoin(view.equity)} ${symbol}`} info={TIPS.equity} />
          <Mini k="Ratio" v={<span data-testid="ratio">{formatPercent(ratio, 0)}</span>} tone={standing === "above" ? "neutral" : "copper"} info={TIPS.ratio} />
          <Mini k="Maint. / close-out" v={<span data-testid="lines">{linesText(params)}</span>} info={TIPS.lines} />
          <Mini k="Maintenance at index" v={lineAt(maintenance, "Below it now")} info={TIPS.maintenanceAt} />
          <Mini k="Close-out at index" v={lineAt(closeout, "Below it now")} info={TIPS.closeoutAt} />
          <Mini
            k="Funding / interval"
            v={`${formatSignedCoin(funding, 6)} ${symbol}`}
            tone={funding > 0n ? "jade" : funding < 0n ? "copper" : "neutral"}
            info={TIPS.funding}
          />
          <Mini k="Value if closed now" v={<span data-testid="close-value">{`${formatCoin(view.closeValue)} ${symbol}`}</span>} info={TIPS.closeValue} />
        </dl>
      )}

      {standing === "notice" && params ? (
        <p className="mt-2 text-xs text-copper" data-testid="margin-warning">
          Below maintenance. Anyone can give notice for this position now.
          {outcome?.kind === "notice"
            ? ` That takes ${formatCoin(outcome.bounty)} ${symbol} from it for whoever does it, and ${formatCoin(price, 6)} ${symbol} for the request to close it.`
            : ""}{" "}
          It then closes {blocks(params.noticeBlocks)} later at the index of that block, and keeps its exposure until then. Adding margin first brings it back
          above maintenance.
        </p>
      ) : null}
      {standing === "closing" ? (
        <p className="mt-2 text-xs text-copper" data-testid="margin-warning">
          Below maintenance, and already closing. Notice is given once, so nothing more can be done to it unless its equity falls below{" "}
          {formatPercent(closeout, 0)} of its notional, the close-out margin. It is then removed at once.
        </p>
      ) : null}
      {standing === "remove" ? (
        <p className="mt-2 text-xs text-copper" data-testid="margin-warning">
          Below the close-out margin of {formatPercent(closeout, 0)} of notional. Anyone can remove this position now, at the index of the block that does it.
          {outcome?.kind === "remove" ? ` They would be paid ${formatCoin(outcome.bounty)} ${symbol} and you would be credited ${formatCoin(outcome.returned)} ${symbol}.` : ""}{" "}
          Adding margin first brings it back above.
        </p>
      ) : null}
      {pending && ratio < maintenance ? (
        <p className="mt-2 text-xs text-copper" data-testid="margin-warning">
          {ratio < closeout
            ? "At the index now, this position would open below the close-out margin and could be removed at once."
            : "At the index now, this position would open below maintenance, and anyone could give notice for it at once."}{" "}
          Add margin before it opens.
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
          hint={
            pending
              ? "Margin can be added while the position waits, but not removed."
              : data.noIndex
                ? "Margin can be added, but not removed while there is no index."
                : `Removable now: ${formatCoin(removable)} ${symbol}`
          }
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
              title={closeProblem ?? `Costs ${formatCoin(price, 6)} ${symbol} now, and ${formatCoin(mostPrice, 6)} ${symbol} at most: the price of a request`}
              onClick={() =>
                void send(`Request close of ${p.isLong ? "long" : "short"} #${id.toString()}`, {
                  functionName: "requestClose",
                  args: [id],
                  value: priceFromWallet,
                })
              }
            >
              Request close
            </Button>
          ) : null}
        </div>
      </div>
      {status.state === "active" && params ? (
        <p className="mt-2 text-xs text-fg" data-testid="close-cost">
          A close costs <span data-testid="close-price" data-wei={price.toString()}>{formatCoin(price, 6)}</span> {symbol} now
          {params.readingBounty > 0n ? `, ${formatCoin(mostPrice, 6)} at most` : ""}, and takes {blocks(params.noticeBlocks)} (
          {formatBlocksDuration(params.noticeBlocks, blockTimeMs)}). It cannot be withdrawn.
        </p>
      ) : null}
      {status.state === "active" && params ? (
        <Disclosure name="close-terms" title="What requesting a close does">
        <p className="text-xs" data-testid="close-terms">
          Requesting a close costs {formatCoin(price, 6)} {symbol} now
          {params.readingBounty > 0n
            ? forReadings > 0n
              ? `: ${formatCoin(params.executionBounty, 6)} for whoever executes it and ${formatCoin(forReadings, 6)} to fill the readings pot`
              : `, the execution bounty: the readings pot is full, so earlier requests have paid for the readings`
            : ", the execution bounty"}
          .{" "}
          {params.readingBounty > 0n
            ? `It can cost up to ${formatCoin(mostPrice, 6)} ${symbol} if readings are paid from the pot before the request is mined. The transaction covers that, and what is not used stays in your margin balance. `
            : ""}
          It cannot be withdrawn. The position closes{" "}
          {blocks(params.noticeBlocks)} later ({formatBlocksDuration(params.noticeBlocks, blockTimeMs)}) at the index of that block, and keeps its exposure until then.
        </p>
        </Disclosure>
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
            {data.noIndex ? " Nothing is executed while there is no index: the window needs more readings first." : ""}
          </p>
          <Button
            variant="primary"
            className="min-h-9"
            disabled={busy || Boolean(data.blocked) || Boolean(data.noIndex)}
            title={data.blocked ?? data.noIndex ?? "Calls poke, which executes requests that are due, oldest first"}
            onClick={() => void send("Poke: execute due requests", POKE_CALL)}
          >
            {opening ? "Open it now" : "Close it now"}
          </Button>
        </div>
      ) : (
        <p className="text-fg">
          {opening ? "Opens" : "Closes"} in about {blocks(status.blocksLeft)} ({time}), at the index of that block.
          {opening ? <InfoTip label="Waiting to open">Until then its margin is held apart: it has no exposure, and nobody can give notice for it or remove it.</InfoTip> : null}
          {opening
            ? ""
            : ` It would be paid ${formatCoin(view.closeValue)} ${symbol} if it closed now. It keeps its exposure until then${data.params ? `, and anyone can remove it before then if its equity falls below ${formatPercent(data.params.closeoutMarginRatio, 0)} of its notional` : ""}.`}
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

/** What the action offered for a position below maintenance does, in one sentence with its amounts. */
function actionNote(args: {
  standing: Standing;
  outcome: LiquidationOutcome | undefined;
  view: PositionView;
  params: Params;
  now: bigint;
  dueFirst: boolean;
}): string {
  const { standing, outcome, view, params, now, dueFirst } = args;
  const p = view.position;
  const maintenance = formatPercent(params.maintenanceMarginRatio, 0);
  const closeout = formatPercent(params.closeoutMarginRatio, 0);
  if (dueFirst) return "Its close is due, and the next transaction that touches the market executes it before anything else. Use Poke.";
  if (standing === "notice") {
    const credited = outcome?.kind === "notice" ? `${formatCoin(outcome.bounty)} ${symbol}` : `${formatPercent(params.liquidationPenaltyRatio, 0)} of its notional`;
    return `Below maintenance (${maintenance} of notional). Giving notice credits you ${credited}, taken from the position. It is not removed: it stays open and exposed, and closes from about block ${(now + 1n + params.noticeBlocks).toLocaleString("en-US")}, ${blocks(params.noticeBlocks)} after the notice is mined.`;
  }
  if (standing === "closing") {
    return `Below maintenance (${maintenance} of notional) and already closing, from block ${p.closeFromBlock.toLocaleString("en-US")}. Notice is given once, so there is nothing to do unless its equity falls below ${closeout} of notional. It can then be removed at once.`;
  }
  const paid =
    outcome?.kind === "remove"
      ? ` It credits you ${formatCoin(outcome.bounty)} ${symbol}${outcome.fromPot > 0n ? `, ${formatCoin(outcome.fromPot)} of it from the ${p.isLong ? "long" : "short"} pot because the position cannot pay it,` : ""} and its owner ${formatCoin(outcome.returned)} ${symbol}.`
      : "";
  return `Below close-out (${closeout} of notional). Removing it closes it in the block that mines the transaction, at that block's index.${paid}`;
}

/** Every position. Notice, removal and the execution of requests are open to anyone, so this table is the keeper's view. */
export function AllPositions({ data }: { data: AppData }) {
  const { send, busy } = useTx();
  const { unit, params, market } = data;
  if (!data.live) return null;

  const now = market?.blockNumber ?? 0n;
  const withStatus = data.positions.map((view) => ({ view, status: positionStatus(view.position, now) }));
  // Open positions come first, weakest first; those waiting to open cannot be touched, and come last.
  const rows = [
    ...withStatus.filter((r) => r.status.state !== "pending").sort((a, b) => (ratioOf(a.view) < ratioOf(b.view) ? -1 : 1)),
    ...withStatus.filter((r) => r.status.state === "pending").sort((a, b) => (a.view.id < b.view.id ? -1 : 1)),
  ];
  const open = rows.filter((r) => r.status.state !== "pending").length;
  const forNotice = rows.filter((r) => standingOf(r.view) === "notice").length;
  const forRemoval = rows.filter((r) => standingOf(r.view) === "remove").length;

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
          <TakeReading data={data} />
          <Button
            disabled={busy || Boolean(data.blocked) || Boolean(data.noIndex)}
            title={data.blocked ?? data.noIndex ?? `Bring the index and funding forward to the current block and execute up to ${POKE_REQUESTS.toString()} due requests`}
            onClick={() => void send(due > 0 ? "Poke: execute due requests" : "Poke: update index and funding", POKE_CALL)}
          >
            Poke
          </Button>
        </div>
      }
    >
      <div data-testid="readings-note">
        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
          <Fact
            k="Requests"
            testId="queue-state"
            info="Requests to open and to close wait in one queue and are executed oldest first, once their notice has run out, by any transaction that touches the market."
          >
            {queued === 0n
              ? "None waiting."
              : due > 0
                ? `${dueText} due now. Poke would earn ${formatCoin(min(BigInt(due), POKE_REQUESTS) * bounty, 6)} ${symbol}.`
                : `${queued.toString()} waiting.${next !== undefined ? ` The oldest is due in ${blocks(next)}.` : ""}`}
          </Fact>
          {market && params ? (
            <>
              <Fact
                k="Readings in the window"
                tone={market.ready ? "neutral" : "copper"}
                info="The index is the mean of the readings in the window. The first call in a bucket takes its reading, whatever else the call does."
              >
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span data-testid="readings-count">
                    {market.readings.toString()} of {params.windowReadings.toString()}, {params.minReadings.toString()} needed
                  </span>
                  <ReadingStrip data={data} />
                </span>
                {spareNote(data) ? (
                  <span className="block" data-testid="readings-spare">
                    {spareNote(data)}
                  </span>
                ) : null}
              </Fact>
              {bucketNote(data) ? (
                <Fact k="This bucket" testId="readings-bucket">
                  {bucketNote(data)}
                </Fact>
              ) : null}
              <Fact
                k="Readings pot"
                testId="readings-pot"
                tone={params.readingBounty > 0n && market.readingPot < params.readingBounty ? "copper" : "neutral"}
                info="The pot pays whoever takes a reading. Every request tops it up, and anyone can add to it."
              >
                {potState(data)}
              </Fact>
            </>
          ) : null}
          {rows.length > 0 ? (
            <Fact
              k="Below their margin lines"
              testId="liquidation-count"
              tone={forNotice + forRemoval > 0 ? "copper" : "neutral"}
              info="Anyone may give notice for an open position below its maintenance margin, and remove one below its close-out margin. Whoever does is credited a penalty taken from the position."
            >
              Of {open} open {open === 1 ? "position" : "positions"}, {forNotice} can be given notice and {forRemoval} removed now.
            </Fact>
          ) : null}
        </dl>
        {/* While there is no index the notice at the top of the desk carries the form. */}
        {market && params ? <FundReadings data={data} id="fund-pot" open={market.ready && market.readingPot < params.readingBounty} className="mt-2" /> : null}
      </div>
      <Accordion className="my-3">
        <Disclosure name="queue" title="Queue and execution">
          <p data-testid="queue-note">
            Requests to open and to close wait in one queue and are executed oldest first, once their notice has run out, by any transaction that touches the market.
            {params ? ` Whoever sends it is credited ${formatCoin(bounty, 6)} ${symbol} for each request it executes. Poke executes up to ${POKE_REQUESTS.toString()}` : ""}
            {params ? (due > 0 ? `, so it would earn ${formatCoin(min(BigInt(due), POKE_REQUESTS) * bounty, 6)} ${symbol} now.` : ".") : ""}
            {next !== undefined ? ` The oldest request is due in ${blocks(next)}.` : ""}
          </p>
        </Disclosure>
        {market && params ? (
          <Disclosure name="readings" title="Index and readings">
            <p data-testid="readings-rule">
              The index is the mean of the readings in a window of {params.windowReadings.toString()} buckets of {blocks(params.readingBlocks)} (
              {formatBlocksDuration(windowBlocks(params), data.blockTimeMs)}). As of this block the contract counts{" "}
              {market.readings.toString()} readings in it, and at least {params.minReadings.toString()} are needed for anything to be opened, executed or liquidated. The first call in a bucket takes
              its reading, whatever else the call does. <span data-testid="readings-pot-rule">{potRule(data)}</span>
            </p>
          </Disclosure>
        ) : null}
        <Disclosure name="liquidation" title="Liquidation">
          <p data-testid="liquidation-note">
            Anyone may give notice for an open position whose equity is below its maintenance margin
            {params ? `, ${formatPercent(params.maintenanceMarginRatio, 0)} of its notional at the current index` : ""}. Whoever does is credited a penalty
            {params ? ` of ${formatPercent(params.liquidationPenaltyRatio, 0)} of that notional,` : ""} taken from the position, and the position closes
            {params ? ` ${blocks(params.noticeBlocks)}` : " a notice"} later, exposed until then. A position below the close-out margin
            {params ? ` of ${formatPercent(params.closeoutMarginRatio, 0)}` : ""} is removed at once instead, for the same penalty. Open positions are sorted by
            margin ratio, weakest first; positions waiting to open cannot be touched.
          </p>
        </Disclosure>
      </Accordion>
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
                const standing = standingOf(view);
                const pending = standing === "pending";
                const below = standing === "notice" || standing === "closing" || standing === "remove";
                const dueFirst = closesFirst.has(view.id);
                const actionable = (standing === "notice" || standing === "remove") && !dueFirst;
                const removal = standing === "remove";
                const why = dueFirst ? "Its close is due and would be executed first. Use Poke." : standing === "above" ? "At or above its maintenance margin" : undefined;
                const key = view.id.toString();
                return (
                  <Fragment key={key}>
                    <tr className="border-t border-line" data-testid={`row-${key}`} data-standing={standing}>
                      <td className="py-2 pr-3">{key}</td>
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
                      <td className={cn("py-2 pr-3", below && "text-copper")}>{formatPercent(ratioOf(view), 0)}</td>
                      <td className="py-1 text-right">
                        {pending ? null : standing === "closing" ? (
                          <span className="text-muted" data-testid="no-action">
                            No action
                          </span>
                        ) : (
                          <Button
                            variant={actionable ? "copper" : "outline"}
                            className="min-h-9 whitespace-nowrap"
                            disabled={busy || !actionable || Boolean(data.blocked) || Boolean(data.noIndex)}
                            title={data.blocked ?? data.noIndex ?? why}
                            onClick={() =>
                              void send(removal ? `Remove position #${key}` : `Give notice for #${key}`, { functionName: "liquidate", args: [view.id] })
                            }
                          >
                            {removal ? "Remove position" : "Give notice"}
                          </Button>
                        )}
                      </td>
                    </tr>
                    {below && params ? (
                      <tr data-testid={`note-${key}`}>
                        <td colSpan={9} className="max-w-0 pb-3 font-sans text-xs text-muted">
                          {actionNote({ standing, outcome: outcomeOf(view, data), view, params, now, dueFirst })}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
