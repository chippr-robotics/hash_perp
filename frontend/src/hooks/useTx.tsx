import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { Address, Hash } from "viem";
import { useConfig, useConnection } from "wagmi";
import { simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { chain, symbol } from "../config/chains";
import { deployment } from "../config/contract";
import { hashPerpAbi } from "../contracts/hashPerpAbi";
import { describeError } from "../lib/errors";
import { STATE_KEY } from "./useHashPerp";

export type TxStatus = "confirm" | "pending" | "confirmed" | "failed";

export type TxEntry = {
  id: number;
  label: string;
  status: TxStatus;
  hash?: Hash;
  error?: string;
};

export type TxCall =
  | { functionName: "deposit"; args: readonly []; value: bigint }
  | { functionName: "withdraw"; args: readonly [bigint] }
  | { functionName: "openPosition"; args: readonly [boolean, bigint, bigint, bigint, bigint]; value: bigint }
  | { functionName: "closePosition"; args: readonly [bigint] }
  | { functionName: "addMargin"; args: readonly [bigint, bigint]; value: bigint }
  | { functionName: "removeMargin"; args: readonly [bigint, bigint] }
  | { functionName: "liquidate"; args: readonly [bigint] }
  | { functionName: "poke"; args: readonly [] };

type TxContextValue = {
  entries: TxEntry[];
  /** True while a transaction is waiting on the wallet or the chain. */
  busy: boolean;
  /** Simulates, sends and waits. Resolves true when the transaction is mined successfully. */
  send: (label: string, call: TxCall) => Promise<boolean>;
  dismiss: (id: number) => void;
};

const TxContext = createContext<TxContextValue | null>(null);

const KEEP = 4;

export function TxProvider({ children }: { children: ReactNode }) {
  const config = useConfig();
  const queryClient = useQueryClient();
  const { address: account } = useConnection();
  const [entries, setEntries] = useState<TxEntry[]>([]);
  const nextId = useRef(1);

  const update = useCallback((id: number, patch: Partial<TxEntry>) => {
    setEntries((list) => list.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));
  }, []);

  const send = useCallback(
    async (label: string, call: TxCall): Promise<boolean> => {
      const id = nextId.current++;
      setEntries((list) => [{ id, label, status: "confirm" as const }, ...list].slice(0, KEEP));
      try {
        // Simulating first surfaces the contract's own error instead of a wallet's gas-estimate failure.
        const { request } = await simulateContract(config, {
          abi: hashPerpAbi,
          address: deployment.address as Address,
          chainId: chain.id,
          account,
          ...call,
        } as Parameters<typeof simulateContract>[1]);
        const hash = await writeContract(config, request as Parameters<typeof writeContract>[1]);
        update(id, { status: "pending", hash });
        const receipt = await waitForTransactionReceipt(config, { hash, chainId: chain.id });
        const ok = receipt.status === "success";
        update(id, ok ? { status: "confirmed" } : { status: "failed", error: "The transaction was mined but reverted." });
        return ok;
      } catch (error) {
        update(id, { status: "failed", error: describeError(error, symbol) });
        return false;
      } finally {
        void queryClient.invalidateQueries({ queryKey: STATE_KEY });
        void queryClient.invalidateQueries({ queryKey: ["balance"] });
      }
    },
    [account, config, queryClient, update],
  );

  const dismiss = useCallback((id: number) => setEntries((list) => list.filter((entry) => entry.id !== id)), []);

  const value = useMemo<TxContextValue>(
    () => ({ entries, busy: entries.some((e) => e.status === "confirm" || e.status === "pending"), send, dismiss }),
    [entries, send, dismiss],
  );

  return <TxContext.Provider value={value}>{children}</TxContext.Provider>;
}

export function useTx(): TxContextValue {
  const value = useContext(TxContext);
  if (!value) throw new Error("useTx must be used inside TxProvider");
  return value;
}
