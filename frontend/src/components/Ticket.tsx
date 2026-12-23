import { useState } from "react";
import { symbol } from "../config/chains";
import type { AppData } from "../hooks/useAppData";
import { useTx } from "../hooks/useTx";
import { formatBlocksDuration, formatCoin, formatIndex, formatPercent, formatSignedCoin, formatSize, parseAmount } from "../lib/format";
import { WAD, effectiveSize, fundingPerInterval, liquidationMove, min, mulDivUp, notional, type LiquidationMove } from "../lib/perp";
import { Button, Card, Field, Row, cn } from "./ui";

const SIZE_PRESETS = ["0.5", "1", "5", "25", "100"];
/** The index may move this far, either way, between the preview and the block that mines the order. */
const TOLERANCE_BPS = 100n;

export function describeLiquidation(move: LiquidationMove): string {
  switch (move.kind) {
    case "unexposed":
      return "No exposure while unmatched";
    case "none":
      return "None above zero";
    case "now":
      return "Below maintenance now";
    case "move":
      return `${formatIndex(move.index)} (${formatPercent(move.changeWad, 1, true)})`;
  }
}

export function Ticket({ data }: { data: AppData }) {
  const { market, params, minSize, unit } = data;
  const { send, busy } = useTx();
  const [isLong, setIsLong] = useState(false);
  const [sizeText, setSizeText] = useState("1");
  const [multipleChoice, setMultipleChoice] = useState(0);

  if (!market || !params || minSize === undefined) {
    return (
      <Card title="Open a position">
        <p className="text-sm text-muted">{data.deploy === "checking" ? "Looking for the contract…" : "The order ticket appears once the contract is deployed on this network."}</p>
      </Card>
    );
  }

  const minMultiple = Number(mulDivUp(params.initialMarginRatio, 100n, WAD));
  const maxMultiple = Math.max(400, minMultiple + 100);
  const multiple = Math.min(maxMultiple, Math.max(minMultiple, multipleChoice));

  const index = market.index;
  const size = parseAmount(sizeText);
  const minIndex = (index * (10_000n - TOLERANCE_BPS)) / 10_000n;
  const maxIndex = mulDivUp(index, 10_000n + TOLERANCE_BPS, 10_000n);
  const entryNotional = size === null ? 0n : notional(size, index);
  // Margin is sized against the top of the accepted range, so the order cannot fail for margin
  // wherever the index lands inside it.
  const margin = size === null ? 0n : mulDivUp(notional(size, maxIndex), BigInt(multiple) * (WAD / 100n), WAD);
  const balance = data.marginBalance ?? 0n;
  const fromBalance = min(margin, balance);
  const fromWallet = margin - fromBalance;

  const longAfter = market.longOpenInterest + (isLong && size ? size : 0n);
  const shortAfter = market.shortOpenInterest + (!isLong && size ? size : 0n);
  const sideAfter = isLong ? longAfter : shortAfter;
  const otherAfter = isLong ? shortAfter : longAfter;
  const effective = size === null ? 0n : effectiveSize(size, sideAfter, otherAfter);
  const funding = size === null ? 0n : fundingPerInterval(isLong, size, longAfter, shortAfter, index, params);
  const liquidation = liquidationMove({
    isLong,
    effectiveSize: effective,
    equity: margin,
    maintenanceMargin: (entryNotional * params.maintenanceMarginRatio) / WAD,
    index,
  });

  const problem =
    data.blocked ??
    (index === 0n
      ? "The index is zero."
      : size === null
        ? "Enter a size."
        : size < minSize
          ? `The smallest position is ${formatSize(minSize, 6)} ${unit}.`
          : entryNotional < params.minNotional
            ? `Notional must be at least ${formatCoin(params.minNotional)} ${symbol}.`
            : data.walletBalance !== undefined && fromWallet > data.walletBalance
              ? `You need ${formatCoin(fromWallet)} ${symbol} more than your margin balance, and your wallet holds less.`
              : undefined);

  const note = isLong
    ? "A long receives the floating hashprice. It gains when the index rises: hashrate leaves the network, so difficulty falls."
    : "A miner shorts to lock in today's hashprice. If hashrate joins and the index falls, the short gains and offsets weaker mining revenue.";

  function submit() {
    if (problem || size === null) return;
    void send(`Open ${isLong ? "long" : "short"} ${formatSize(size)} ${unit}`, {
      functionName: "openPosition",
      args: [isLong, size, margin, minIndex, maxIndex],
      value: fromWallet,
    });
  }

  return (
    <Card title="Open a position">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="text-sm text-muted">{note}</p>

        <div className="mt-4 grid grid-cols-2 gap-2" role="radiogroup" aria-label="Side">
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

        <label className="mt-4 flex items-center justify-between text-xs uppercase tracking-wide text-muted" htmlFor="multiple">
          Collateral
          <span className="font-mono normal-case text-fg">{(multiple / 100).toFixed(2)}× notional</span>
        </label>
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
        <p className="mt-1 text-xs text-muted">
          The contract requires {formatPercent(params.initialMarginRatio, 0)} of notional at the index of the block that mines your order. The ticket sizes margin for
          the top of the range it accepts, 1% above the index shown.
        </p>

        <dl className="mt-4 grid gap-2 font-mono text-sm">
          <Row k="Entry index" v={formatIndex(index)} />
          <Row k="Entry notional" v={`${formatCoin(entryNotional)} ${symbol}`} />
          <Row k="Margin to lock" v={`${formatCoin(margin)} ${symbol}`} />
          <Row k="From margin balance" v={`${formatCoin(fromBalance)} ${symbol}`} />
          <Row k="From wallet" v={`${formatCoin(fromWallet)} ${symbol}`} />
          <Row
            k="Exposed after this order"
            v={size === null ? "—" : `${formatSize(effective)} of ${formatSize(size)} ${unit}`}
            tone={size !== null && effective < size ? "copper" : "neutral"}
          />
          <Row k="Liquidation index" v={size === null ? "—" : describeLiquidation(liquidation)} />
          <Row
            k={`Funding / ${params.fundingIntervalBlocks.toString()} blocks`}
            v={`${formatSignedCoin(funding, 6)} ${symbol}`}
            tone={funding > 0n ? "jade" : funding < 0n ? "copper" : "neutral"}
          />
        </dl>
        <p className="mt-2 text-xs text-muted">
          Exposure and funding change as others open and close. A funding interval is {formatBlocksDuration(params.fundingIntervalBlocks, data.headers?.blockTimeMs || 13_000n)}. Your order is rejected if the index moves more than 1%
          either way before it is mined.
        </p>

        {problem ? (
          <p className="mt-3 text-sm text-copper" data-testid="ticket-problem">
            {problem}
          </p>
        ) : null}

        <Button type="submit" variant={isLong ? "jade" : "copper"} disabled={busy || Boolean(problem)} className="mt-4 min-h-12 w-full">
          {isLong ? "Open long" : "Open short"}
        </Button>
      </form>
    </Card>
  );
}
