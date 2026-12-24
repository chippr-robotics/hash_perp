import { useState } from "react";
import { symbol } from "../config/chains";
import type { AppData } from "../hooks/useAppData";
import { useTx } from "../hooks/useTx";
import { formatBlocksDuration, formatCoin, formatIndex, formatPercent, formatSize, parseAmount } from "../lib/format";
import { WAD, marginLineIndex, maxRequestPrice, min, mulDivUp, notional, readingsPaidFor, requiredMargin, type LiquidationMove } from "../lib/perp";
import { Accordion, Button, Card, Disclosure, Field, InfoTip, Row, cn } from "./ui";

const SIZE_PRESETS = ["0.5", "1", "5", "25", "100"];
/**
 * The contract checks margin against the index of the block that mines the request. The ticket
 * sizes margin for an index this far above the one shown, so a small rise before then does not
 * reject the request. The whole of it is the position's own margin.
 */
const HEADROOM_BPS = 100n;

/** Where a position crosses a margin line: the index and the move to it, or why there is none. */
export function describeLiquidation(move: LiquidationMove, below = "Below it now"): string {
  switch (move.kind) {
    case "none":
      return "None above zero";
    case "now":
      return below;
    case "move":
      return `${formatIndex(move.index)} (${formatPercent(move.changeWad, 1, true)})`;
  }
}

export function Ticket({ data }: { data: AppData }) {
  const { market, params, minSize, unit, blockTimeMs } = data;
  const { send, busy } = useTx();
  const [isLong, setIsLong] = useState(false);
  const [sizeText, setSizeText] = useState("1");
  const [multipleChoice, setMultipleChoice] = useState(0);

  if (!market || !params || minSize === undefined) {
    return (
      <Card title="Request a position">
        <p className="text-sm text-muted">{data.deploy === "checking" ? "Looking for the contract…" : "The order ticket appears once the contract is deployed on this network."}</p>
      </Card>
    );
  }

  const minMultiple = Number(mulDivUp(params.initialMarginRatio, 100n, WAD));
  const maxMultiple = Math.max(400, minMultiple + 100);
  const multiple = Math.min(maxMultiple, Math.max(minMultiple, multipleChoice));

  const index = market.index;
  const size = parseAmount(sizeText);
  const notionalNow = size === null ? 0n : notional(size, index);
  const required = size === null ? 0n : requiredMargin(size, index, params.initialMarginRatio);
  const margin =
    size === null ? 0n : mulDivUp(notional(size, mulDivUp(index, 10_000n + HEADROOM_BPS, 10_000n)), BigInt(multiple) * (WAD / 100n), WAD);
  // What the request costs besides margin: its execution, and what the readings pot is short of
  // the readings of a notice and of one window more. That changes with the pot: a reading taken
  // before the transaction is mined raises it, and another request lowers it. So the transaction
  // is funded for the most a request can cost, and what is not used stays in the margin balance.
  const bounty = params.executionBounty;
  const most = data.maxRequestPrice ?? maxRequestPrice(params);
  const price = min(data.requestPrice ?? most, most);
  const topUp = price - bounty;
  const readings = readingsPaidFor(params);
  const balance = data.marginBalance ?? 0n;
  const fromBalance = min(margin + most, balance);
  const fromWallet = margin + most - fromBalance;

  // The limit counts positions that are waiting to open as well as those that are open.
  const sideTotal = isLong ? market.longOpenInterest + market.longPending : market.shortOpenInterest + market.shortPending;
  const room = params.maxOpenInterest > sideTotal ? params.maxOpenInterest - sideTotal : 0n;

  const notice = params.noticeBlocks;
  const noticeTime = formatBlocksDuration(notice, blockTimeMs);
  // The request is mined in the block after the latest at the earliest, and the notice counts from there.
  const opensAt = market.blockNumber + 1n + notice;
  // A requested position has exactly its margin when it opens, so these are where it would open
  // below maintenance, and below close-out.
  const maintenanceAt = size === null ? undefined : marginLineIndex(size, margin, params.maintenanceMarginRatio);
  const closeoutAt = size === null ? undefined : marginLineIndex(size, margin, params.closeoutMarginRatio);
  const lineText = (at: bigint | undefined): string =>
    size === null || at === undefined || index === 0n ? "—" : `${formatIndex(at)} (${formatPercent(((at - index) * WAD) / index, 0, true)})`;

  const problem =
    data.blocked ??
    data.noIndex ??
    (index === 0n
      ? "The index is zero."
      : size === null
        ? "Enter a size."
        : size < minSize
          ? `The smallest position is ${formatSize(minSize, 6)} ${unit}.`
          : notionalNow < params.minNotional
            ? `Notional must be at least ${formatCoin(params.minNotional)} ${symbol}.`
            : size > room
              ? `The ${isLong ? "long" : "short"} side is limited to ${formatSize(params.maxOpenInterest)} ${unit}, counting positions waiting to open; ${formatSize(room)} ${unit} more can be requested.`
              : data.walletBalance !== undefined && fromWallet > data.walletBalance
                ? `You need ${formatCoin(fromWallet)} ${symbol} more than your margin balance, and your wallet holds less.`
                : undefined);

  const note = isLong
    ? "A long receives the floating hashprice. It gains when the index rises: hashrate leaves the network, so difficulty falls."
    : "A miner shorts to lock in hashprice. If hashrate joins and the index falls, the short gains and offsets weaker mining revenue.";

  function submit() {
    if (problem || size === null) return;
    void send(`Request ${isLong ? "long" : "short"} ${formatSize(size)} ${unit}`, {
      functionName: "requestOpen",
      args: [isLong, size, margin],
      value: fromWallet,
    });
  }

  return (
    <Card title="Request a position">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="text-sm text-muted" data-testid="ticket-side">
          {isLong ? "A long gains when the index rises." : "A short gains when the index falls."}
          <InfoTip label={isLong ? "Long hashprice" : "Short hashprice"}>{note}</InfoTip>
        </p>

        <div className="mt-3 grid grid-cols-2 gap-2" role="radiogroup" aria-label="Side">
          {([false, true] as const).map((long) => (
            <button
              key={long ? "long" : "short"}
              type="button"
              role="radio"
              aria-checked={isLong === long}
              onClick={() => setIsLong(long)}
              className={cn(
                "min-h-11 rounded-xl border px-3 py-2 text-sm font-medium",
                isLong === long && !long && "border-copper bg-copper-dim text-copper",
                isLong === long && long && "border-jade bg-jade-dim text-jade",
                isLong !== long && "border-line bg-bg-raise text-muted",
              )}
            >
              {long ? "Long hashprice" : "Short hashprice"}
            </button>
          ))}
        </div>

        <Field id="size" label={`Size (${unit})`} suffix={unit} value={sizeText} onChange={(e) => setSizeText(e.target.value)} className="mt-4" />
        <div className="mt-2 flex flex-wrap gap-2">
          {SIZE_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => setSizeText(preset)}
              className={cn("min-h-9 rounded-full border px-3 font-mono text-sm", sizeText === preset ? "border-jade bg-jade-dim text-jade" : "border-line text-muted")}
            >
              {preset}
            </button>
          ))}
        </div>

        <div className="mt-4 flex items-center justify-between text-xs uppercase tracking-wide text-muted">
          <span>
            <label htmlFor="multiple">Collateral</label>
            <InfoTip label="Collateral">
              The margin you lock, as a multiple of the position's notional. The contract requires at least {formatPercent(params.initialMarginRatio, 0)} of notional. More
              margin moves both lines it can be given notice or removed at further away.
            </InfoTip>
          </span>
          <span className="font-mono normal-case text-fg">{(multiple / 100).toFixed(2)}× notional</span>
        </div>
        <input
          id="multiple"
          type="range"
          min={minMultiple}
          max={maxMultiple}
          step={1}
          value={multiple}
          onChange={(e) => setMultipleChoice(Number(e.target.value))}
          className="mt-3 w-full accent-jade"
        />

        <dl className="mt-4 grid gap-2 font-mono text-sm">
          <Row
            k={market.ready ? "Index now" : "Last index"}
            v={<span data-testid="ticket-index">{formatIndex(index)}</span>}
            info={`${symbol} earned per ${unit} per day: the mean of the readings in the contract's window. The position does not open at this figure. It opens at the index of the block that executes the request.`}
          />
          <Row k="Notional at the index now" v={`${formatCoin(notionalNow)} ${symbol}`} info="Size × index. What the position is worth in a day of mining revenue, and what the margin lines are a share of." />
          <Row
            k="Required margin now"
            v={`${formatCoin(required)} ${symbol}`}
            info={`${formatPercent(params.initialMarginRatio, 0)} of notional at the index now. The contract checks it at the index of the block that mines your request.`}
          />
          <Row
            k="Margin to lock"
            v={<span data-testid="ticket-margin">{`${formatCoin(margin)} ${symbol}`}</span>}
            info="The margin this request locks: the collateral multiple you chose, sized for an index 1% above the one shown. All of it is the position's own margin."
          />
          <Row
            k="Price of the request now"
            v={<span data-testid="ticket-price" data-wei={price.toString()}>{`${formatCoin(price, 6)} ${symbol}`}</span>}
            info="What a request made in the next block pays besides its margin: the two parts below. It is not returned."
          />
          <Row
            k="· execution bounty"
            v={<span data-testid="ticket-bounty">{`${formatCoin(bounty, 6)} ${symbol}`}</span>}
            info="Paid to whoever sends the transaction that opens the position once the notice has run out. Any transaction that touches the market does that, yours included."
          />
          <Row
            k={topUp === 0n ? "· readings pot is full" : "· to fill the readings pot"}
            v={<span data-testid="ticket-readings">{`${formatCoin(topUp, 6)} ${symbol}`}</span>}
            info={
              topUp === 0n
                ? "The pot that pays for the index's readings is full: earlier requests have paid for them, and this one pays the execution bounty alone."
                : "What the readings pot is short of full. The pot pays whoever takes the index's readings, and every request tops it up."
            }
          />
          <Row
            k="Price at most"
            v={<span data-testid="ticket-price-max">{`${formatCoin(most, 6)} ${symbol}`}</span>}
            info="The most the request can cost, when the pot is empty. A reading taken before your transaction is mined raises the price by one bounty. The transaction covers this much, and what is not used stays in your margin balance."
          />
          <Row
            k="From margin balance"
            v={<span data-testid="ticket-from-balance">{`${formatCoin(fromBalance)} ${symbol}`}</span>}
            info="The part of the margin and the price at most that your margin balance covers."
          />
          <Row
            k="From wallet"
            v={<span data-testid="ticket-from-wallet">{`${formatCoin(fromWallet)} ${symbol}`}</span>}
            info="The rest, sent from your wallet with the transaction."
          />
          <Row
            k="Notice"
            v={<span data-testid="ticket-notice">{`${notice.toLocaleString("en-US")} blocks, ${noticeTime}`}</span>}
            info="How long after the request is mined the position opens. Every open and close waits this long, so nobody can act on what the index is about to do."
          />
          <Row
            k="Opens from about block"
            v={<span data-testid="ticket-opens">{opensAt.toLocaleString("en-US")}</span>}
            info="The first block the request can be executed in, if it is mined in the next block. It opens in the first transaction that touches the market from then on."
          />
          <Row
            k="Opens below maintenance above"
            v={<span data-testid="ticket-maintenance">{lineText(maintenanceAt)}</span>}
            info={`If the index is above this when the position opens, its margin is below ${formatPercent(params.maintenanceMarginRatio, 0)} of notional and anyone can give notice for it.`}
          />
          <Row
            k="Opens below close-out above"
            v={<span data-testid="ticket-closeout">{lineText(closeoutAt)}</span>}
            info={`If the index is above this when the position opens, its margin is below ${formatPercent(params.closeoutMarginRatio, 0)} of notional and anyone can remove it at once.`}
          />
        </dl>
        <p className="mt-3 rounded-xl border border-copper/60 bg-copper-dim/40 px-3 py-2 text-xs text-fg" data-testid="ticket-binding">
          This request is binding. It cannot be withdrawn or changed. The position opens {notice.toLocaleString("en-US")} blocks after the request is mined ({noticeTime}), at the
          index of the block that executes it, whatever that index is. It is not the index shown above.
        </p>
        <Accordion className="mt-3">
          <Disclosure name="ticket-margin" title="How margin is sized">
            <p className="text-xs" data-testid="ticket-margin-note">
              Notional is size × index, and the index is the mean of the window's readings. The contract requires margin of {formatPercent(params.initialMarginRatio, 0)} of notional at the index of the block that mines your
              request. The ticket sizes margin for an index 1% above the one shown, so a small rise before then does not reject it.
            </p>
          </Disclosure>
          <Disclosure name="ticket-price" title="What the price of a request pays for">
            <p className="text-xs" data-testid="ticket-price-note">
              The execution bounty is paid to whoever sends the transaction that opens the position once the notice has run out. Any transaction that touches the market
              does that, yours included. The rest of the price fills the readings pot, which pays whoever takes the index's readings: a request leaves it
              holding {readings.toString()} readings of {formatCoin(params.readingBounty, 6)} {symbol}, one for each of the{" "}
              {(params.noticeBlocks / params.readingBlocks).toString()} buckets of the notice and the {params.windowReadings.toString()} of one window more.{" "}
              {topUp === 0n
                ? "The pot is full now: earlier requests have paid for the readings, and this one pays the execution bounty alone."
                : "A request pays what has been paid out of the pot since the last one, so the first request after a quiet stretch pays the most."}{" "}
              Neither part is returned. The price can change before your transaction is mined: a reading taken in between raises it by one bounty, and another
              request lowers it. The amounts from your balance and wallet above cover the most it can be, {formatCoin(most, 6)} {symbol}, and what is not used
              stays in your margin balance.
            </p>
          </Disclosure>
          <Disclosure name="ticket-after" title="What happens after you request">
            <p className="text-xs" data-testid="ticket-after-note">
              Until the position opens, its margin is held apart: it has no exposure, pays and receives nothing, and nobody can give notice for it or remove it. You
              can add margin while you wait, but not remove it. How much of the position is exposed, and the funding it pays or receives, depend on both sides of the
              market when it opens and change as others open and close.
            </p>
          </Disclosure>
          <Disclosure name="ticket-liquidation" title="Where this margin stops covering the position">
            <p className="text-xs" data-testid="ticket-liquidation">
              The last two figures in the list are where this margin stops covering the position. If the index is above the first when the position opens, its margin
              is below {formatPercent(params.maintenanceMarginRatio, 0)} of notional, the maintenance margin. Anyone can then give notice for it: a penalty of{" "}
              {formatPercent(params.liquidationPenaltyRatio, 0)} of notional is taken from it, and it closes {notice.toLocaleString("en-US")} blocks later at the index of
              that block, exposed until then. If the index is above the second, its margin is below {formatPercent(params.closeoutMarginRatio, 0)} of notional, the
              close-out margin, and anyone can remove it at once for the same penalty.
            </p>
          </Disclosure>
        </Accordion>

        {problem ? (
          <p className="mt-3 text-sm text-copper" data-testid="ticket-problem">
            {problem}
          </p>
        ) : null}

        <Button type="submit" variant={isLong ? "jade" : "copper"} disabled={busy || Boolean(problem)} className="mt-4 min-h-12 w-full">
          {isLong ? "Request long" : "Request short"}
        </Button>
      </form>
    </Card>
  );
}
