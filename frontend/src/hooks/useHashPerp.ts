import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { Address, ContractFunctionReturnType } from "viem";
import { useBalance, useBlockNumber, useBytecode, useConnection, usePublicClient } from "wagmi";
import { chain } from "../config/chains";
import { deployment } from "../config/contract";
import { hashPerpAbi } from "../contracts/hashPerpAbi";
import { bucketStart, windowState, type Params } from "../lib/perp";

export type Market = ContractFunctionReturnType<typeof hashPerpAbi, "view", "getMarket">;
export type PositionView = ContractFunctionReturnType<typeof hashPerpAbi, "view", "previewPosition">;
export type QueuedRequest = ContractFunctionReturnType<typeof hashPerpAbi, "view", "getRequests">[number];

/** Every query that reads contract state shares this prefix, so one invalidation refreshes them all. */
export const STATE_KEY = ["hashperp", chain.id, deployment.address ?? "none"] as const;

/** Where the deployment's parameters are cached. They are immutable, so they are read once. */
export const PARAMS_KEY = ["hashperp-params", chain.id, deployment.address] as const;
/** `maxRequestPrice` is the contract's `REQUEST_PRICE`: the most a request costs besides margin. */
export type ParamsData = { params: Params; minSize: bigint; maxRequestPrice: bigint };

/** A reading the contract reported: its bucket, who took it and what they were credited for it. */
export type ReadingLog = { bucket: bigint; reader: Address | undefined; paid: bigint };

const PAGE_SIZE = 100n;
/** Requests read from the front of the queue. Enough to count what is due; the total comes from the market. */
export const REQUESTS_READ = 100n;
const POLL_MS = 10_000;

export type DeployState = "checking" | "none" | "empty" | "live" | "unreachable";

/** Whether there is contract code at the configured address. */
export function useDeployState(): DeployState {
  const { data, isPending, isError } = useBytecode({
    address: deployment.address,
    chainId: chain.id,
    query: { enabled: Boolean(deployment.address), staleTime: 60_000 },
  });
  if (!deployment.address) return "none";
  if (isPending) return "checking";
  if (isError) return "unreachable";
  return data && data !== "0x" ? "live" : "empty";
}

/** Refetch contract state on every new block. Mount once. */
export function useBlockRefresh(): bigint | undefined {
  const queryClient = useQueryClient();
  const { data: blockNumber } = useBlockNumber({ chainId: chain.id, watch: true });
  useEffect(() => {
    if (blockNumber !== undefined) void queryClient.invalidateQueries({ queryKey: STATE_KEY });
  }, [blockNumber, queryClient]);
  return blockNumber;
}

/** Deployment parameters and constants. Immutable, so fetched once. */
export function useParams(enabled: boolean) {
  const client = usePublicClient({ chainId: chain.id });
  return useQuery({
    queryKey: PARAMS_KEY,
    enabled: enabled && Boolean(client),
    staleTime: Infinity,
    queryFn: async (): Promise<ParamsData> => {
      const address = deployment.address as Address;
      const [params, minSize, maxRequestPrice] = await Promise.all([
        client!.readContract({ abi: hashPerpAbi, address, functionName: "getParams" }),
        client!.readContract({ abi: hashPerpAbi, address, functionName: "MIN_SIZE" }),
        client!.readContract({ abi: hashPerpAbi, address, functionName: "REQUEST_PRICE" }),
      ]);
      return { params, minSize, maxRequestPrice };
    },
  });
}

/** Market state as of the latest block. */
export function useMarket(enabled: boolean) {
  const client = usePublicClient({ chainId: chain.id });
  return useQuery({
    queryKey: [...STATE_KEY, "market"],
    enabled: enabled && Boolean(client),
    refetchInterval: POLL_MS,
    queryFn: (): Promise<Market> =>
      client!.readContract({ abi: hashPerpAbi, address: deployment.address as Address, functionName: "getMarket" }),
  });
}

/**
 * The readings of the window's buckets, from the contract's DifficultyRead events. The market view
 * counts readings but does not say which buckets they are in, and that is what tells a caller
 * whether a call now would take one. An endpoint that will not serve the logs leaves this
 * undefined, and the page then says less.
 */
export function useReadings(enabled: boolean, params: Params | undefined, blockNumber: bigint | undefined) {
  const client = usePublicClient({ chainId: chain.id });
  return useQuery({
    queryKey: [...STATE_KEY, "readings", blockNumber?.toString()],
    enabled: enabled && Boolean(client) && Boolean(params) && blockNumber !== undefined,
    retry: 0,
    // Keep showing the last answer while the next block's is fetched.
    placeholderData: (previous: ReadingLog[] | undefined) => previous,
    queryFn: async (): Promise<ReadingLog[]> => {
      const oldest = windowState(blockNumber!, params!).bucket - params!.windowReadings + 1n;
      const windowStart = oldest > 1n ? bucketStart(oldest, params!.readingBlocks) : 0n;
      const deployedAt = deployment.deployedAtBlock ?? 0n;
      const logs = await client!.getContractEvents({
        abi: hashPerpAbi,
        address: deployment.address as Address,
        eventName: "DifficultyRead",
        fromBlock: windowStart > deployedAt ? windowStart : deployedAt,
        toBlock: "latest",
      });
      return logs.flatMap((log) =>
        log.args.bucket === undefined ? [] : [{ bucket: log.args.bucket, reader: log.args.reader, paid: log.args.paid ?? 0n }],
      );
    },
  });
}

/** The oldest requests waiting to be executed, oldest first: at most `REQUESTS_READ` of them. */
export function useRequests(enabled: boolean) {
  const client = usePublicClient({ chainId: chain.id });
  return useQuery({
    queryKey: [...STATE_KEY, "requests"],
    enabled: enabled && Boolean(client),
    refetchInterval: POLL_MS,
    queryFn: async (): Promise<QueuedRequest[]> => [
      ...(await client!.readContract({
        abi: hashPerpAbi,
        address: deployment.address as Address,
        functionName: "getRequests",
        args: [0n, REQUESTS_READ],
      })),
    ],
  });
}

/** Every position, waiting to open or open, read in pages. */
export function usePositions(enabled: boolean) {
  const client = usePublicClient({ chainId: chain.id });
  return useQuery({
    queryKey: [...STATE_KEY, "positions"],
    enabled: enabled && Boolean(client),
    refetchInterval: POLL_MS,
    queryFn: async (): Promise<PositionView[]> => {
      const address = deployment.address as Address;
      const all: PositionView[] = [];
      for (let offset = 0n; ; offset += PAGE_SIZE) {
        const page = await client!.readContract({
          abi: hashPerpAbi,
          address,
          functionName: "getPositions",
          args: [offset, PAGE_SIZE],
        });
        all.push(...page);
        if (BigInt(page.length) < PAGE_SIZE) break;
      }
      return all.sort((a, b) => (a.id < b.id ? -1 : 1));
    },
  });
}

/** The connected account's wallet balance and withdrawable margin balance. */
export function useAccountBalances(enabled: boolean) {
  const { address } = useConnection();
  const client = usePublicClient({ chainId: chain.id });
  const wallet = useBalance({ address, chainId: chain.id, query: { enabled: Boolean(address), refetchInterval: POLL_MS } });
  const margin = useQuery({
    queryKey: [...STATE_KEY, "margin", address],
    enabled: enabled && Boolean(client) && Boolean(address),
    refetchInterval: POLL_MS,
    queryFn: (): Promise<bigint> =>
      client!.readContract({
        abi: hashPerpAbi,
        address: deployment.address as Address,
        functionName: "getMarginBalance",
        args: [address as Address],
      }),
  });
  return { address, wallet: wallet.data?.value, margin: margin.data, refetchWallet: wallet.refetch };
}
