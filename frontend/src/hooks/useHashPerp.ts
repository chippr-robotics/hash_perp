import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { Address, ContractFunctionReturnType } from "viem";
import { useBalance, useBlockNumber, useBytecode, useConnection, usePublicClient } from "wagmi";
import { chain } from "../config/chains";
import { deployment } from "../config/contract";
import { hashPerpAbi } from "../contracts/hashPerpAbi";
import type { Params } from "../lib/perp";

export type Market = ContractFunctionReturnType<typeof hashPerpAbi, "view", "getMarket">;
export type PositionView = ContractFunctionReturnType<typeof hashPerpAbi, "view", "previewPosition">;

/** Every query that reads contract state shares this prefix, so one invalidation refreshes them all. */
export const STATE_KEY = ["hashperp", chain.id, deployment.address ?? "none"] as const;

const PAGE_SIZE = 100n;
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
    queryKey: ["hashperp-params", chain.id, deployment.address],
    enabled: enabled && Boolean(client),
    staleTime: Infinity,
    queryFn: async (): Promise<{ params: Params; minSize: bigint }> => {
      const address = deployment.address as Address;
      const [params, minSize] = await Promise.all([
        client!.readContract({ abi: hashPerpAbi, address, functionName: "getParams" }),
        client!.readContract({ abi: hashPerpAbi, address, functionName: "MIN_SIZE" }),
      ]);
      return { params, minSize };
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
 * What opening `size` on a side would cost on top of margin in the latest block. The contract
 * works it out from the index, this block's difficulty and which side is heavier, so it is asked
 * rather than mirrored.
 */
export function useEntryFee(isLong: boolean, size: bigint | null, enabled: boolean) {
  const client = usePublicClient({ chainId: chain.id });
  return useQuery({
    queryKey: [...STATE_KEY, "entry-fee", isLong, size?.toString()],
    enabled: enabled && Boolean(client) && size !== null && size > 0n,
    refetchInterval: POLL_MS,
    placeholderData: (previous) => previous,
    queryFn: async (): Promise<bigint> => {
      const [toLongs, toShorts] = await client!.readContract({
        abi: hashPerpAbi,
        address: deployment.address as Address,
        functionName: "previewEntryFee",
        args: [isLong, size as bigint],
      });
      return toLongs + toShorts;
    },
  });
}

/** Every open position, read in pages. */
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
          functionName: "getOpenPositions",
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
