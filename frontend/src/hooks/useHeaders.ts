import { useQuery } from "@tanstack/react-query";
import type { Address, PublicClient } from "viem";
import { usePublicClient } from "wagmi";
import { chain } from "../config/chains";
import { deployment } from "../config/contract";
import { hashPerpAbi } from "../contracts/hashPerpAbi";
import { blockReward, hashprice } from "../lib/hashprice";

export type HeaderPoint = {
  block: bigint;
  /** Seconds since the epoch. */
  timestamp: bigint;
  difficulty: bigint;
  /** Hashprice at the block's own difficulty, in wei per unit per day. */
  spot: bigint;
  /** The contract's index and mark at that block, where the RPC serves historical state. */
  index?: bigint;
  mark?: bigint;
};

export type HeaderHistory = {
  points: HeaderPoint[];
  latest: HeaderPoint;
  /** Mean block time over the sampled window, in milliseconds. Zero when only one block exists. */
  blockTimeMs: bigint;
  hasContractHistory: boolean;
};

/** Every header query shares this prefix. */
export const HEADERS_KEY = ["headers", chain.id] as const;

const SAMPLES = 48n;
/** About a day of 13.5-second blocks. */
const WINDOW_BLOCKS = 6_400n;
const CONCURRENCY = 8;
const REFRESH_MS = 120_000;

async function inChunks<T, R>(items: T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(work))));
  }
  return out;
}

async function contractAt(client: PublicClient, address: Address, blockNumber: bigint) {
  try {
    return await client.readContract({ abi: hashPerpAbi, address, functionName: "getMarket", blockNumber });
  } catch {
    // Before the deployment block, or a node that keeps no historical state.
    return undefined;
  }
}

async function loadHistory(
  client: PublicClient,
  eraLength: bigint,
  unitHashrate: bigint,
  contract: Address | undefined,
): Promise<HeaderHistory> {
  const tip = await client.getBlockNumber();
  const span = tip < WINDOW_BLOCKS ? tip : WINDOW_BLOCKS;
  const step = span / SAMPLES > 0n ? span / SAMPLES : 1n;
  const numbers: bigint[] = [];
  for (let n = tip; n > 0n && numbers.length <= Number(SAMPLES); n -= step) numbers.unshift(n);
  if (numbers.length === 0) numbers.push(tip);

  // If the node cannot answer the oldest sample from historical state, do not ask for the rest.
  const probe = contract ? await contractAt(client, contract, numbers[numbers.length > 1 ? numbers.length - 2 : 0]!) : undefined;
  const withHistory = Boolean(contract && probe);

  const points = await inChunks(numbers, CONCURRENCY, async (blockNumber): Promise<HeaderPoint> => {
    const [block, market] = await Promise.all([
      client.getBlock({ blockNumber }),
      withHistory ? contractAt(client, contract!, blockNumber) : Promise.resolve(undefined),
    ]);
    // A development chain reports zero header difficulty; the test contract carries its own.
    const difficulty = block.difficulty > 0n ? block.difficulty : (market?.difficulty ?? 0n);
    return {
      block: blockNumber,
      timestamp: block.timestamp,
      difficulty,
      spot: hashprice(blockReward(blockNumber, eraLength), difficulty, unitHashrate),
      index: market?.index,
      mark: market?.mark,
    };
  });

  const first = points[0]!;
  const latest = points[points.length - 1]!;
  const blocks = latest.block - first.block;
  const blockTimeMs = blocks > 0n ? ((latest.timestamp - first.timestamp) * 1000n) / blocks : 0n;
  return { points, latest, blockTimeMs, hasContractHistory: points.some((p) => p.index !== undefined) };
}

/**
 * Samples block headers over roughly the last day. Needs no contract: the spot hashprice is a pure
 * function of each header's height and difficulty.
 */
export function useHeaders(eraLength: bigint, unitHashrate: bigint, contractLive: boolean) {
  const client = usePublicClient({ chainId: chain.id });
  const contract = contractLive ? deployment.address : undefined;
  return useQuery({
    queryKey: [...HEADERS_KEY, eraLength.toString(), unitHashrate.toString(), contract ?? "none"],
    enabled: Boolean(client),
    refetchInterval: REFRESH_MS,
    staleTime: REFRESH_MS / 2,
    retry: 1,
    queryFn: () => loadHistory(client as PublicClient, eraLength, unitHashrate, contract),
  });
}
