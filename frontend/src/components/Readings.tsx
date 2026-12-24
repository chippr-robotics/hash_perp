import { useState } from "react";
import { symbol } from "../config/chains";
import type { AppData } from "../hooks/useAppData";
import { useTx } from "../hooks/useTx";
import { formatBlocksDuration, formatCoin, formatIndex, parseAmount, shorten } from "../lib/format";
import { windowBlocks } from "../lib/perp";
import { Button, Caret, Disclosure, Fact, Field, cn } from "./ui";

/** A reading as the page takes one: `poke(0)` brings the market forward and executes nothing. */
const READ_CALL = { functionName: "poke", args: [0n] } as const;

const blocks = (n: bigint): string => `${n.toLocaleString("en-US")} ${n === 1n ? "block" : "blocks"}`;

/** What a call in the next block would do for the window: take this bucket's reading, or nothing. */
export function bucketNote(data: AppData): string {
  const w = data.readingWindow;
  if (!w || w.hasReading === undefined) return "";
  const held = w.held ?? 0;
  if (!w.hasReading) return `This bucket has no reading yet: the next call to the contract takes it, and the window then holds ${held + 1}.`;
  return `This bucket has its reading, and the window holds ${held}. The next can be taken from block ${w.nextBucketBlock.toLocaleString("en-US")}, ${blocks(w.blocksUntilNextBucket)} from now (${formatBlocksDuration(w.blocksUntilNextBucket, data.blockTimeMs)}).`;
}

const buckets = (n: bigint): string => `${n.toString()} ${n === 1n ? "bucket" : "buckets"}`;

/**
 * What the readings pot holds, how far it goes and what a full one is. Every request tops it up to
 * full, anyone can add to it, and each reading takes one bounty from it.
 */
export function potRule(data: AppData): string {
  const { market, params } = data;
  if (!market || !params) return "";
  if (params.readingBounty === 0n) return "Nothing is paid for a reading in this market.";
  const bounty = `${formatCoin(params.readingBounty, 6)} ${symbol}`;
  const full = data.fullPot ?? 0n;
  const fullText = `${formatCoin(full, 6)} ${symbol}, ${(full / params.readingBounty).toLocaleString("en-US")} readings`;
  return `Whoever takes a reading is credited ${bounty} from the readings pot. Every request tops the pot up to ${fullText}, and anyone can add to it.`;
}

/** What the pot holds now and how far that goes. This is state, and stays in view. */
export function potState(data: AppData): string {
  const { market, params } = data;
  if (!market || !params) return "";
  if (params.readingBounty === 0n) return "Nothing is paid for a reading in this market.";
  const full = data.fullPot ?? 0n;
  if (market.readingPot === 0n) return "It is empty: readings are unpaid until the next request, or until somebody funds it.";
  const more = market.readingPot / params.readingBounty;
  return `It holds ${formatCoin(market.readingPot, 6)} ${symbol}${
    more > 0n ? `, enough for ${more.toLocaleString("en-US")} more ${more === 1n ? "reading" : "readings"}` : ", less than one reading's bounty"
  }${market.readingPot >= full ? ", so a request now pays nothing into it" : ""}.`;
}

/** What taking this bucket's reading pays, for the line beside the button. */
export function paysNote(data: AppData): string {
  const { params } = data;
  const pays = data.readingPays;
  if (!params || pays === undefined) return "";
  if (params.readingBounty === 0n) return "Nothing is paid for one.";
  if (data.readingWindow?.hasReading) return "";
  if (pays === 0n) return "The readings pot is empty, so nothing is paid for it until a request fills the pot or somebody funds it.";
  return `Whoever takes it is credited ${formatCoin(pays, 6)} ${symbol} from the readings pot.`;
}

/** How many readings the window can lose before there is no index. Empty while there is none. */
export function spareNote(data: AppData): string {
  const spare = data.outlook?.spare;
  if (spare === undefined || !data.market?.ready) return "";
  if (spare <= 0n) return "The window has no reading to spare.";
  return `The window can lose ${spare.toString()} more ${spare === 1n ? "reading" : "readings"} before the index stops.`;
}

/**
 * Shown on the desk while there is an index and this bucket decides whether there still is one a
 * bucket from now. A bucket nobody called in cannot be read later, so the index would then be gone
 * until enough unread buckets have left the window, whatever is done in between.
 */
export function EdgeNotice({ data }: { data: AppData }) {
  const { market, params, outlook, blockTimeMs } = data;
  if (!market || !params || !market.ready || !outlook?.edge) return null;
  const { edge, blocksLeftInBucket } = outlook;
  const gone = edge.buckets * params.readingBlocks;
  return (
    <div role="status" className="min-w-0 break-words rounded-2xl border border-copper/60 bg-copper-dim/40 px-4 py-3 text-sm" data-testid="index-edge">
      <p className="font-medium text-copper">The index stops unless this bucket is read</p>
      <p className="mt-1 text-fg">
        The bucket has <span data-testid="edge-blocks-left">{blocks(blocksLeftInBucket)}</span> left ({formatBlocksDuration(blocksLeftInBucket, blockTimeMs)}). If nobody
        calls the contract in that time, there is no index for {edge.exact ? "the next" : "up to"}{" "}
        <span data-testid="edge-buckets">{buckets(edge.buckets)}</span>, {blocks(gone)} ({formatBlocksDuration(gone, blockTimeMs)}). In that time nothing can be
        opened, executed or liquidated.
      </p>
      <Disclosure name="edge" title="Why this bucket decides it">
        <p className="text-fg" data-testid="edge-why">
          The window holds only just the {params.minReadings.toString()} readings an index needs, counting the one this bucket has not had yet. If the bucket
          passes unread, the index is gone whatever is done afterwards: a bucket that went unread cannot be read later, and it counts against the window
          until it leaves it.
        </p>
      </Disclosure>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <TakeReading data={data} variant="copper" />
        <ReadingStrip data={data} />
        <p className="min-w-0 flex-1 basis-64 text-muted" data-testid="edge-pays">
          Anyone can take the reading, and any call to the contract in this bucket takes it. {paysNote(data)}
        </p>
      </div>
    </div>
  );
}

/** Which buckets of the window have a reading, oldest on the left. The last is the bucket a call now would be in. */
export function ReadingStrip({ data, className }: { data: AppData; className?: string }) {
  const cells = data.readingWindow?.cells;
  if (!cells || !data.readingWindow) return null;
  const taken = cells.filter(Boolean).length;
  const first = data.readingWindow.bucket - BigInt(cells.length) + 1n;
  const logs = new Map((data.readingLogs ?? []).map((r) => [r.bucket.toString(), r]));
  // Hovering a cell says which bucket it is, who took its reading and what they were paid.
  const about = (i: number, read: boolean): string => {
    const bucket = first + BigInt(i);
    const log = logs.get(bucket.toString());
    if (!read || !log) return `Bucket ${bucket.toString()}: ${i === cells.length - 1 ? "no reading yet" : "no reading"}`;
    const by = log.reader && !/^0x0+$/i.test(log.reader) ? shorten(log.reader) : "the deployment";
    return `Bucket ${bucket.toString()}: read by ${by}, paid ${formatCoin(log.paid, 6)} ${symbol}`;
  };
  return (
    <div
      className={cn("flex flex-wrap gap-0.5", className)}
      role="img"
      aria-label={`${taken} of the window's ${cells.length} buckets have a reading`}
      data-testid="reading-strip"
      data-taken={taken}
    >
      {cells.map((read, i) => (
        <i
          key={i}
          title={about(i, read)}
          className={cn("inline-block h-3 w-1.5 rounded-sm border", read ? "border-jade bg-jade" : i === cells.length - 1 ? "border-copper bg-transparent" : "border-line bg-surface-2")}
        />
      ))}
    </div>
  );
}

/**
 * Adds to the readings pot with `fundReadings`. For whoever wants the index kept up when no request
 * is paying for it. Open from the start where that matters now: no index, or a pot that cannot pay
 * for a reading.
 */
export function FundReadings({ data, id, open: openAtFirst = false, className }: { data: AppData; id: string; open?: boolean; className?: string }) {
  const { send, busy } = useTx();
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<boolean | undefined>(undefined);
  const { market, params } = data;
  if (!market || !params || params.readingBounty === 0n) return null;
  const open = chosen ?? openAtFirst;
  const amount = parseAmount(text);
  // Enough for the readings an index needs where there is none, and for a window of them otherwise.
  const count = market.ready ? params.windowReadings : params.minReadings;
  const suggested = count * params.readingBounty;
  const problem =
    data.blocked ?? (amount === null ? "Enter an amount." : data.walletBalance !== undefined && amount > data.walletBalance ? "Your wallet holds less than that." : undefined);
  return (
    <div className={cn("min-w-0 text-sm", className)} data-testid="fund-readings">
      <button
        type="button"
        className="group flex min-h-9 w-full items-center gap-2 rounded-lg py-1.5 text-left text-sm text-fg hover:text-jade"
        aria-expanded={open}
        aria-controls={`${id}-form`}
        data-testid="fund-toggle"
        data-disclosure="fund"
        onClick={() => setChosen(!open)}
      >
        <Caret open={open} />
        <span className="underline decoration-line decoration-dotted underline-offset-4 group-hover:decoration-jade">Fund the readings pot</span>
      </button>
      {open ? (
        <form
          id={`${id}-form`}
          className="min-w-0 pb-1 pl-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (problem || amount === null) return;
            void send(`Fund the readings pot with ${formatCoin(amount, 6)} ${symbol}`, { functionName: "fundReadings", args: [], value: amount }).then(
              (ok) => ok && setText(""),
            );
          }}
        >
          <p className="text-muted" data-testid="fund-note">
            Anyone can add to the readings pot. It pays for readings when no request does, and it is the only way to pay for the readings that bring a lapsed
            index back. What you add comes from your wallet and is not returned.
          </p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <Field id={id} label="Add to the pot" suffix={symbol} placeholder="0.0" value={text} onChange={(e) => setText(e.target.value)} className="min-w-0 flex-1 basis-40" />
            <Button type="submit" disabled={busy || Boolean(problem)} title={problem} data-testid="fund-submit">
              Fund the pot
            </Button>
          </div>
          <button
            type="button"
            className="mt-2 text-xs text-muted underline decoration-line underline-offset-2 hover:text-fg"
            data-testid="fund-suggest"
            onClick={() => setText(formatCoin(suggested, 18).replace(/,/g, "").replace(/\.?0+$/, ""))}
          >
            {count.toString()} readings, {market.ready ? "one window" : "what an index needs"}: {formatCoin(suggested, 6)} {symbol}
          </button>
        </form>
      ) : null}
    </div>
  );
}

/** Sends `poke(0)`. Offered only while the bucket has no reading: a second call in a bucket takes none. */
export function TakeReading({ data, variant = "outline", className }: { data: AppData; variant?: "outline" | "copper"; className?: string }) {
  const { send, busy } = useTx();
  const w = data.readingWindow;
  // Nothing is paid once the bucket has its reading, and nothing while the pot is empty.
  const pays = w?.hasReading ? 0n : (data.readingPays ?? 0n);
  const why = data.blocked ?? (w?.hasReading ? `This bucket has its reading. The next can be taken from block ${w.nextBucketBlock.toLocaleString("en-US")}.` : undefined);
  return (
    <Button
      variant={variant}
      className={className}
      disabled={busy || Boolean(why)}
      title={
        why ??
        `Calls poke(0): takes this bucket's reading of difficulty and executes nothing${pays ? `. Your margin balance is credited ${formatCoin(pays, 6)} ${symbol} from the readings pot` : ""}`
      }
      data-testid="take-reading"
      data-pays={pays.toString()}
      onClick={() => void send("Take a reading", READ_CALL)}
    >
      Take a reading{pays ? ` · pays ${formatCoin(pays, 6)}` : ""}
    </Button>
  );
}

/** Shown on the desk while the window holds too few readings for there to be an index. */
export function IndexNotice({ data }: { data: AppData }) {
  const { market, params, blockTimeMs } = data;
  if (!market || !params || market.ready) return null;
  const span = windowBlocks(params);
  const note = bucketNote(data);
  const wait = data.outlook?.wait;
  return (
    <div role="status" className="min-w-0 break-words rounded-2xl border border-copper/60 bg-copper-dim/40 px-4 py-3 text-sm" data-testid="index-not-ready">
      <p className="font-medium text-copper">No index right now</p>
      <p className="mt-1 text-fg" data-testid="not-ready-consequence">
        Until there is one, positions cannot be requested, requests that are due are not executed, margin cannot be removed, and no position can be given notice or
        removed. Requests to close, added margin, deposits and withdrawals still work.
      </p>
      <dl className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-2">
        <Fact k="Readings in the window" tone="copper">
          <span data-testid="not-ready-readings">{market.readings.toString()}</span> of the {params.minReadings.toString()} an index needs
        </Fact>
        <Fact k="Last index" info="Nothing accrues while there is no index. The figures below use the last index there was.">
          {formatIndex(market.index)}
        </Fact>
        {wait ? (
          <Fact k="Index again" testId="not-ready-wait">
            {wait.buckets === 0n
              ? "A reading in this bucket is enough for there to be an index again."
              : `With a call in this bucket and in every one after it, there can be an index again ${wait.exact ? "in" : "in up to"} ${buckets(wait.buckets)}: from block ${wait.fromBlock.toLocaleString("en-US")}, ${blocks(wait.blocks)} from now (${formatBlocksDuration(wait.blocks, blockTimeMs)}). No call or payment makes it sooner.`}
          </Fact>
        ) : null}
        {params.readingBounty > 0n ? (
          <Fact k="Readings pot" testId="not-ready-pot-state" tone={market.readingPot >= params.readingBounty ? "neutral" : "copper"}>
            {market.readingPot >= params.readingBounty
              ? `It holds ${formatCoin(market.readingPot, 6)} ${symbol}, enough for ${(market.readingPot / params.readingBounty).toLocaleString("en-US")} readings.`
              : "It cannot pay for a reading. Anyone who wants the index back can fund it below."}
          </Fact>
        ) : null}
      </dl>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <TakeReading data={data} variant="copper" />
        <ReadingStrip data={data} />
        <p className="min-w-0 flex-1 basis-64 text-muted" data-testid="not-ready-bucket">
          {note} {paysNote(data)}
        </p>
      </div>
      <Disclosure name="no-index" title="Why there is no index, and what brings it back" className="mt-2">
        <p className="text-fg" data-testid="not-ready-why">
          The index is the mean of the difficulty readings taken in the last {params.windowReadings.toString()} buckets of {blocks(params.readingBlocks)}:{" "}
          {blocks(span)}, {formatBlocksDuration(span, blockTimeMs)}. There is none unless that window holds at least {params.minReadings.toString()} readings. As
          of this block the contract counts {market.readings.toString()}.
        </p>
        <p className="text-fg">
          Nothing accrues meanwhile; the figures below use the last index there was, {formatIndex(market.index)}. A bucket that went unread cannot be read
          later, and it counts against the window until it leaves it. Anyone can take a reading: the first call in a bucket of {blocks(params.readingBlocks)}{" "}
          takes it.
        </p>
        {params.readingBounty > 0n ? (
          <p className="text-fg" data-testid="not-ready-pot">
            Nothing can be requested without an index, so no request can pay for the readings that bring it back.{" "}
            {market.readingPot >= params.readingBounty
              ? `The readings pot holds ${formatCoin(market.readingPot, 6)} ${symbol}, enough for ${(market.readingPot / params.readingBounty).toLocaleString("en-US")} of them.`
              : "The readings pot cannot pay for one."}{" "}
            Anyone who wants the index back can pay for them by funding the pot.
          </p>
        ) : null}
      </Disclosure>
      <FundReadings data={data} id="fund-notice" open />
    </div>
  );
}
