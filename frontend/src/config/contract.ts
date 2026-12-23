import { getAddress, isAddress, type Address } from "viem";
import committed from "../contracts/deployments.json";
import { chain, isLocal } from "./chains";

type Deployment = { network?: string; address: string | null; deployedAtBlock: number | null };
type Deployments = Record<string, Deployment | undefined>;

// Written by scripts/dev/deploy-local.js and not committed, so it may be absent.
const localFiles = import.meta.glob<{ default: Deployments }>("../contracts/deployments.local.json", { eager: true });
const localDeployments: Deployments = Object.values(localFiles)[0]?.default ?? {};

function checksummed(value: string | null | undefined): Address | undefined {
  return value && isAddress(value, { strict: false }) ? getAddress(value) : undefined;
}

function resolve(): { address: Address | undefined; deployedAtBlock: bigint | undefined; source: string } {
  const fromQuery = checksummed(new URLSearchParams(window.location.search).get("address"));
  if (fromQuery) return { address: fromQuery, deployedAtBlock: undefined, source: "the address in the page URL" };

  const fromEnv = checksummed(import.meta.env.VITE_HASHPERP_ADDRESS);
  if (fromEnv) return { address: fromEnv, deployedAtBlock: undefined, source: "VITE_HASHPERP_ADDRESS" };

  const record = (isLocal ? localDeployments : (committed as Deployments))[String(chain.id)];
  const address = checksummed(record?.address);
  return {
    address,
    deployedAtBlock: address && record?.deployedAtBlock != null ? BigInt(record.deployedAtBlock) : undefined,
    source: isLocal ? "deployments.local.json" : "deployments.json",
  };
}

/** Where this page looks for HashPerp. Fixed for the life of the page. */
export const deployment = resolve();

/** Used for the header-only panels while no contract is deployed. Mordor's values. */
export const FALLBACK = {
  eraLength: 2_000_000n,
  unitHashrate: 1_000_000n,
} as const;
