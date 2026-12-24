import { symbol } from "../config/chains";
import type { AppData } from "../hooks/useAppData";
import { formatCoin, formatPercent, formatSize } from "../lib/format";
import { WAD, max, min, sideScale } from "../lib/perp";
import { Card, Disclosure, Row } from "./ui";

/**
 * The mechanism in one card: how much of each side is matched, and so how much carries exposure.
 * Open interest counts open positions only; what has been requested and is waiting out its notice
 * is shown beside it.
 */
export function OpenInterest({ data }: { data: AppData }) {
  const { market, unit } = data;
  if (!market) return null;

  const long = market.longOpenInterest;
  const short = market.shortOpenInterest;
  const matched = min(long, short);
  const widest = max(long, short);
  const longScale = sideScale(long, short);
  const shortScale = sideScale(short, long);

  const longPending = market.longPending;
  const shortPending = market.shortPending;
  const waiting =
    longPending + shortPending === 0n
      ? ""
      : ` Waiting out their notice, and not yet counted: ${formatSize(longPending)} ${unit} long and ${formatSize(shortPending)} ${unit} short.`;

  // The state in a few words, for the line that stays in view; the sentence that explains it is folded below.
  const state =
    long === 0n && short === 0n
      ? "no positions open"
      : short === 0n
        ? "no shorts open"
        : long === 0n
          ? "no longs open"
          : long === short
            ? "fully matched"
            : long > short
              ? `longs heavier, scaled to ${formatPercent(longScale, 1)}`
              : `shorts heavier, scaled to ${formatPercent(shortScale, 1)}`;

  let summary: string;
  if (long === 0n && short === 0n) {
    summary = waiting === "" ? "No positions are open. The first position carries no exposure until someone takes the other side." : "No positions are open yet.";
  } else if (short === 0n) {
    summary = "No shorts are open, so longs carry no index exposure and no funding moves. A short would be fully matched.";
  } else if (long === 0n) {
    summary = "No longs are open, so shorts carry no index exposure and no funding moves. A long would be fully matched.";
  } else if (long === short) {
    summary = "Both sides are fully matched. Every unit carries full index exposure and no funding is due.";
  } else if (long > short) {
    summary = `Longs are the heavier side and are scaled to ${formatPercent(longScale, 1)}: each long unit carries that share of the index move and pays funding on that share. Shorts are fully matched and receive it.`;
  } else {
    summary = `Shorts are the heavier side and are scaled to ${formatPercent(shortScale, 1)}: each short unit carries that share of the index move and pays funding on that share. Longs are fully matched and receive it.`;
  }
  summary += waiting;

  return (
    <Card title="Open interest and matching">
      <div className="grid gap-3">
        <Bar label="Long" tone="jade" openInterest={long} matched={matched} widest={widest} scale={longScale} unit={unit} />
        <Bar label="Short" tone="copper" openInterest={short} matched={matched} widest={widest} scale={shortScale} unit={unit} />
      </div>
      <dl className="mt-3 grid gap-1 font-mono text-sm">
        <Row k="Matched" v={`${formatSize(matched)} ${unit}`} info="The smaller of the two sides. Only matched size carries exposure to the index: the heavier side is scaled down to it." />
        <Row
          k="Skew"
          v={formatPercent(market.skew, 1, true)}
          info="How far the two sides are apart, as a share of both: positive when longs are heavier. It sets the mark and the funding the heavier side pays."
        />
        <Row
          k="Long waiting to open"
          v={<span data-testid="long-pending">{`${formatSize(longPending)} ${unit}`}</span>}
          info="Long size that has been requested and is waiting out its notice. It is on neither side and carries no exposure until it opens."
        />
        <Row
          k="Short waiting to open"
          v={<span data-testid="short-pending">{`${formatSize(shortPending)} ${unit}`}</span>}
          info="Short size that has been requested and is waiting out its notice. It is on neither side and carries no exposure until it opens."
        />
        <Row k="Margin waiting to open" v={`${formatCoin(market.pendingMargin)} ${symbol}`} info="The margin of positions that are waiting to open. It is held apart and joins its side's pot when the position opens." />
        <Row
          k="Long pot"
          v={`${formatCoin(market.longPot)} ${symbol}`}
          info="What the contract holds for all longs: their margin and what they have gained or lost. A long is paid out of it, and a loss a long cannot cover is charged to it."
        />
        <Row
          k="Short pot"
          v={`${formatCoin(market.shortPot)} ${symbol}`}
          info="What the contract holds for all shorts: their margin and what they have gained or lost. A short is paid out of it, and a loss a short cannot cover is charged to it."
        />
      </dl>
      <Disclosure name="matching" title="What matching means now" summary={<span data-testid="oi-state">{state}</span>} className="mt-2">
        <p data-testid="oi-summary">{summary}</p>
      </Disclosure>
    </Card>
  );
}

function Bar({ label, tone, openInterest, matched, widest, scale, unit }: { label: string; tone: "jade" | "copper"; openInterest: bigint; matched: bigint; widest: bigint; scale: bigint; unit: string }) {
  const pct = (part: bigint): number => (widest === 0n ? 0 : Number((part * 10_000n) / widest) / 100);
  const full = pct(openInterest);
  const solid = pct(matched);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className={tone === "jade" ? "text-jade" : "text-copper"}>{label}</span>
        <span className="font-mono text-xs text-muted">
          {formatSize(openInterest)} {unit} · {openInterest === 0n ? "none open" : scale === WAD ? "fully matched" : `${formatPercent(scale, 1)} matched`}
        </span>
      </div>
      <div className="relative mt-1 h-3 overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
        <div className={`absolute inset-y-0 left-0 ${tone === "jade" ? "bg-jade/30" : "bg-copper/30"}`} style={{ width: `${full}%` }} />
        <div className={`absolute inset-y-0 left-0 ${tone === "jade" ? "bg-jade" : "bg-copper"}`} style={{ width: `${solid}%` }} />
      </div>
    </div>
  );
}
