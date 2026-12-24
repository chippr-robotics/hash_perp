import { formatUnits } from "viem";
import { Area, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { symbol } from "../config/chains";
import type { AppData } from "../hooks/useAppData";
import { Card, Disclosure, Empty } from "./ui";

type ChartRow = { t: number; block: number; spot: number; index?: number; mark?: number };

const toNumber = (wei: bigint): number => Number(formatUnits(wei, 18));

function digitsFor(value: number): number {
  return value >= 100 ? 1 : value >= 1 ? 3 : value >= 0.01 ? 4 : 6;
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

/** Axis and tooltip numbers: fixed decimals for ordinary values, compact notation for very large ones. */
function formatValue(value: number, digits: number): string {
  return Math.abs(value) >= 10_000 ? compact.format(value) : value.toFixed(digits);
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function IndexChart({ data }: { data: AppData }) {
  const { headers, market, unit } = data;

  const rows: ChartRow[] = (headers?.points ?? [])
    .filter((p) => p.spot > 0n)
    .map((p) => ({
      t: Number(p.timestamp) * 1000,
      block: Number(p.block),
      spot: toNumber(p.spot),
      index: p.index !== undefined ? toNumber(p.index) : undefined,
      mark: p.mark !== undefined ? toNumber(p.mark) : undefined,
    }));

  // The contract is read every block; the headers every couple of minutes. Extend the series to now.
  const last = rows[rows.length - 1];
  if (market && last && Number(market.blockNumber) > last.block) {
    rows.push({
      // Estimated from the mean block time; the header for this block has not been sampled yet.
      t: last.t + Math.max(1, (Number(market.blockNumber) - last.block) * Number(headers?.blockTimeMs || 13_000n)),
      block: Number(market.blockNumber),
      spot: toNumber(market.spotIndex),
      index: toNumber(market.index),
      mark: toNumber(market.mark),
    });
  }

  const history = Boolean(headers?.hasContractHistory);
  const digits = digitsFor(rows[rows.length - 1]?.spot ?? 1);
  const span = rows.length > 1 ? rows[rows.length - 1]!.block - rows[0]!.block : 0;

  return (
    <Card
      title="Hashprice"
      aside={
        <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-muted">
          <Legend swatch="bg-jade/40" label="One block, from headers" />
          {market ? <Legend swatch="bg-jade" label="Index: mean of readings" /> : null}
          {market ? <Legend swatch="bg-copper" label="Mark" /> : null}
        </div>
      }
    >
      <Disclosure name="chart" title="What this chart shows" summary={span > 0 ? `last ${span.toLocaleString("en-US")} blocks` : undefined} className="mb-2">
        <p data-testid="chart-note">
          {symbol} earned per {unit} per day at each block's own difficulty, computed in your browser from the block's height and difficulty.
          {span > 0 ? ` Last ${span.toLocaleString("en-US")} blocks.` : ""}
          {market ? " The contract's index is the mean of the readings in its window, so it moves more slowly than the one-block figure." : ""}
        </p>
      </Disclosure>
      {data.headersError ? (
        <Empty>The RPC endpoint did not return block headers. The chart will retry.</Empty>
      ) : rows.length < 2 ? (
        <Empty>
          {data.headersLoading
            ? "Reading block headers…"
            : headers && headers.points.every((p) => p.difficulty === 0n)
              ? "This chain's headers carry no proof-of-work difficulty, so there is no hashprice to chart."
              : "Not enough blocks to draw a history yet."}
        </Empty>
      ) : (
        <div className="h-56 w-full min-w-0" role="img" aria-label={`Spot hashprice over the last ${span} blocks`}>
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <XAxis
                dataKey="t"
                type="number"
                scale="time"
                domain={["dataMin", "dataMax"]}
                tickFormatter={clock}
                tick={{ fill: "var(--color-muted)", fontSize: 11 }}
                axisLine={{ stroke: "var(--color-line)" }}
                tickLine={false}
                minTickGap={40}
              />
              <YAxis
                domain={["auto", "auto"]}
                tickFormatter={(v: number) => formatValue(v, digits)}
                tick={{ fill: "var(--color-muted)", fontSize: 11 }}
                axisLine={false}
                tickLine={false}
                width={64}
              />
              <Tooltip
                content={({ active, payload }) => {
                  const row = active ? (payload?.[0]?.payload as ChartRow | undefined) : undefined;
                  if (!row) return null;
                  return (
                    <div className="rounded-xl border border-line bg-bg px-3 py-2 font-mono text-xs text-fg">
                      <div className="text-muted">
                        Block {row.block.toLocaleString("en-US")} · {clock(row.t)}
                      </div>
                      <div>One block {formatValue(row.spot, digits + 1)}</div>
                      {row.index !== undefined ? <div>Index {formatValue(row.index, digits + 1)}</div> : null}
                      {row.mark !== undefined ? <div>Mark {formatValue(row.mark, digits + 1)}</div> : null}
                    </div>
                  );
                }}
              />
              <Area type="monotone" dataKey="spot" stroke="var(--color-jade)" strokeOpacity={0.45} fill="var(--color-jade-dim)" strokeWidth={1} isAnimationActive={false} />
              {history ? <Line type="monotone" dataKey="index" stroke="var(--color-jade)" dot={false} strokeWidth={2} connectNulls isAnimationActive={false} /> : null}
              {history ? <Line type="monotone" dataKey="mark" stroke="var(--color-copper)" dot={false} strokeWidth={1.5} connectNulls isAnimationActive={false} /> : null}
              {!history && market ? <ReferenceLine y={toNumber(market.index)} stroke="var(--color-jade)" strokeWidth={2} ifOverflow="extendDomain" /> : null}
              {!history && market ? <ReferenceLine y={toNumber(market.mark)} stroke="var(--color-copper)" strokeDasharray="4 3" ifOverflow="extendDomain" /> : null}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
      {market && !history && rows.length >= 2 ? (
        <p className="mt-2 text-xs text-muted">This RPC endpoint keeps no historical contract state, so the index and mark are drawn at their current values.</p>
      ) : null}
    </Card>
  );
}

function Legend({ swatch, label }: { swatch: string; label: string }) {
  return (
    <span className="flex items-center gap-2">
      <i className={`inline-block h-2 w-2 rounded-full ${swatch}`} /> {label}
    </span>
  );
}
