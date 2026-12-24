import { useConnection } from "wagmi";
import { chain } from "../config/chains";
import { FALLBACK } from "../config/contract";
import { unitLabel } from "../lib/hashprice";
import { formatBlocksDuration } from "../lib/format";
import { dueRequests, fullPot, maxRequestPrice, readingPays, requestPriceAt, windowOutlook, windowState } from "../lib/perp";
import { useAccountBalances, useBlockRefresh, useDeployState, useMarket, useParams, usePositions, useReadings, useRequests } from "./useHashPerp";
import { useHeaders } from "./useHeaders";

/** ETC's block time at equilibrium, used until headers have been sampled. */
const DEFAULT_BLOCK_TIME_MS = 13_000n;

/** Everything the page reads, gathered once at the top so the tabs share one set of queries. */
export function useAppData() {
  const deploy = useDeployState();
  const live = deploy === "live";
  useBlockRefresh();

  const paramsQuery = useParams(live);
  const marketQuery = useMarket(live);
  const positionsQuery = usePositions(live);
  const requestsQuery = useRequests(live);
  const balances = useAccountBalances(live);

  const params = paramsQuery.data?.params;
  const eraLength = params?.eraLength ?? FALLBACK.eraLength;
  const unitHashrate = params?.unitHashrate ?? FALLBACK.unitHashrate;
  const headersQuery = useHeaders(eraLength, unitHashrate, live);

  const market = marketQuery.data;
  const requests = requestsQuery.data ?? [];
  const blockTimeMs = headersQuery.data?.blockTimeMs || DEFAULT_BLOCK_TIME_MS;

  const readingLogs = useReadings(live, params, market?.blockNumber).data;
  const readingWindow =
    market && params
      ? windowState(
          market.blockNumber,
          params,
          readingLogs?.map((r) => r.bucket),
        )
      : undefined;
  const outlook = market && params && readingWindow ? windowOutlook(market.blockNumber, params, market, readingWindow) : undefined;
  // The contract refuses to open, execute, remove margin or liquidate while the window holds too
  // few readings. One sentence says so wherever one of those is offered.
  const noIndex =
    market && params && !market.ready
      ? `There is no index right now: the window has ${market.readings.toString()} of the ${params.minReadings.toString()} readings it needs. Anyone can take one: one call in each bucket of ${params.readingBlocks.toLocaleString("en-US")} ${params.readingBlocks === 1n ? "block" : "blocks"} (${formatBlocksDuration(params.readingBlocks, blockTimeMs)}).`
      : undefined;

  // What a call in the next block is credited for its bucket's reading, and what a request made
  // in it then pays: the pot is topped up after the request's own reading has been paid.
  const pays = market && params ? readingPays(market, params, readingWindow?.hasReading) : undefined;
  const requestPrice = market ? (params && pays !== undefined ? requestPriceAt(market.readingPot, pays, params) : market.requestPrice) : undefined;

  const connection = useConnection();
  const connected = connection.status === "connected";
  const wrongNetwork = connected && connection.chainId !== chain.id;

  return {
    deploy,
    live,
    params,
    minSize: paramsQuery.data?.minSize,
    market,
    positions: positionsQuery.data ?? [],
    positionsLoaded: positionsQuery.isSuccess,
    /** The front of the request queue, oldest first. */
    requests,
    /** How many of those the next call that touches the market could execute. */
    dueRequests: market ? dueRequests(requests, market.blockNumber) : 0,
    headers: headersQuery.data,
    /** Mean block time observed over the chart's window, or ETC's target where there is none yet. */
    blockTimeMs,
    /**
     * What a request sent now costs besides margin: the execution bounty and what the readings pot
     * is short of full. It changes with the pot, so a transaction is funded for the most it can be.
     */
    requestPrice,
    /**
     * The most a request can cost: the execution bounty and a full pot. The contract's own
     * figure; the same sum from the parameters until that has been read.
     */
    maxRequestPrice: paramsQuery.data?.maxRequestPrice ?? (params ? maxRequestPrice(params) : undefined),
    /** What every request leaves in the readings pot. */
    fullPot: params ? fullPot(params) : undefined,
    /** The window of readings as a transaction sent now would find it. */
    readingWindow,
    /** The readings the contract reported for the window's buckets: who took each and what they were paid. Undefined when the logs are not served. */
    readingLogs,
    /** What a call in the next block would be credited for taking its bucket's reading. */
    readingPays: pays,
    /** What that window means from here on: readings to spare, and how long an index would be or is gone. */
    outlook,
    /**
     * Why nothing that needs an index can be done right now, or undefined when there is one.
     * Requests to close, added margin, deposits and withdrawals do not need one.
     */
    noIndex,
    headersError: headersQuery.isError,
    headersLoading: headersQuery.isPending,
    eraLength,
    unitHashrate,
    unit: unitLabel(unitHashrate),
    account: connected ? connection.address : undefined,
    walletBalance: balances.wallet,
    marginBalance: balances.margin,
    connected,
    wrongNetwork,
    /** Why a transaction cannot be sent right now, or undefined when it can. */
    blocked: !live
      ? "The contract is not deployed on this network yet."
      : !connected
        ? "Connect a wallet first."
        : wrongNetwork
          ? `Switch your wallet to ${chain.name}.`
          : undefined,
  };
}

export type AppData = ReturnType<typeof useAppData>;
