import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from "viem";
import { formatCoin } from "./format";

type Args = readonly unknown[] | undefined;
const coin = (value: unknown): string => (typeof value === "bigint" ? formatCoin(value, 6) : "?");

const MESSAGES: Record<string, (args: Args, symbol: string) => string> = {
  ZeroAmount: () => "The amount must be greater than zero.",
  InsufficientBalance: (a, s) => `Not enough balance: ${coin(a?.[0])} ${s} available, ${coin(a?.[1])} ${s} needed.`,
  TransferFailed: () => "The withdrawal could not be delivered to your address.",
  IndexUnavailable: () => "The index is zero, so positions cannot be requested.",
  SizeTooSmall: () => "The size is below the contract minimum.",
  NotionalTooSmall: (a, s) => `The position is too small: notional ${coin(a?.[0])} ${s}, minimum ${coin(a?.[1])} ${s}.`,
  OpenInterestCap: () => "That would take this side over its open interest limit, counting positions that are waiting to open.",
  InsufficientMargin: (a, s) => `Margin too low: ${coin(a?.[0])} ${s} against ${coin(a?.[1])} ${s} required at the index now.`,
  UnknownPosition: () => "That position is not open. It was closed or removed, or its close is due and this call would execute it first.",
  NotActive: () => "That position has not opened yet. It is still waiting out its notice.",
  CloseAlreadyRequested: () => "That position is already closing: its owner requested a close, or notice was given for it. It closes when that notice runs out.",
  NotPositionOwner: () => "Only the position's owner can do that.",
  NotLiquidatable: (a, s) => `The position is not below its maintenance margin: equity ${coin(a?.[0])} ${s} against ${coin(a?.[1])} ${s}. Nothing can be done to it.`,
  SidePotTooSmall: (a, s) => `This side's pot holds ${coin(a?.[0])} ${s}, less than the ${coin(a?.[1])} ${s} requested.`,
  ReentrancyGuardReentrantCall: () => "Re-entrant call rejected.",
};

/** Turn a failed simulation or transaction into one plain sentence. */
export function describeError(error: unknown, symbol: string): string {
  if (error instanceof BaseError) {
    if (error.walk((e) => e instanceof UserRejectedRequestError)) return "You rejected the request in your wallet.";
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      const name = reverted.data?.errorName;
      const known = name ? MESSAGES[name] : undefined;
      if (known) return known(reverted.data?.args, symbol);
      return reverted.reason ? `The contract rejected the call: ${reverted.reason}.` : `The contract rejected the call (${name ?? "no reason given"}).`;
    }
    return error.shortMessage;
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}
