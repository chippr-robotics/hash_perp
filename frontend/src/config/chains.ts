import { defineChain, type Chain } from "viem";

export const mordor = defineChain({
  id: 63,
  name: "Mordor",
  nativeCurrency: { name: "Mordor Ether", symbol: "METC", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mordor.etccooperative.org"] } },
  blockExplorers: { default: { name: "Blockscout", url: "https://etc-mordor.blockscout.com" } },
  testnet: true,
});

/** A Hardhat node on this machine. Development and end-to-end tests only. */
export const local = defineChain({
  id: 31_337,
  name: "Hardhat",
  nativeCurrency: { name: "Test Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  testnet: true,
});

export const isLocal = import.meta.env.VITE_CHAIN === "local";

const base: Chain = isLocal ? local : mordor;
const rpcOverride: string | undefined = import.meta.env.VITE_RPC_URL || undefined;

/** The one chain this build talks to. */
export const chain: Chain = rpcOverride ? { ...base, rpcUrls: { default: { http: [rpcOverride] } } } : base;

export const symbol = chain.nativeCurrency.symbol;

/** Block explorer link for a transaction or address, when the chain has an explorer. */
export function explorerUrl(kind: "tx" | "address", value: string): string | undefined {
  const root = chain.blockExplorers?.default.url;
  return root ? `${root}/${kind}/${value}` : undefined;
}
