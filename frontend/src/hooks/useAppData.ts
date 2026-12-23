import { useConnection } from "wagmi";
import { chain } from "../config/chains";
import { FALLBACK } from "../config/contract";
import { unitLabel } from "../lib/hashprice";
import { dueRequests } from "../lib/perp";
import { useAccountBalances, useBlockRefresh, useDeployState, useMarket, useParams, usePositions, useRequests } from "./useHashPerp";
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
    blockTimeMs: headersQuery.data?.blockTimeMs || DEFAULT_BLOCK_TIME_MS,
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
