import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from "viem";
import { formatCoin } from "./format";

type Args = readonly unknown[] | undefined;
const coin = (value: unknown): string => (typeof value === "bigint" ? formatCoin(value, 6) : "?");

const MESSAGES: Record<string, (args: Args, symbol: string) => string> = {
  ZeroAmount: () => "The amount must be greater than zero.",
  InsufficientBalance: (a, s) => `Not enough balance: ${coin(a?.[0])} ${s} available, ${coin(a?.[1])} ${s} needed.`,
  TransferFailed: () => "The withdrawal could not be delivered to your address.",
  IndexUnavailable: () => "The index is zero, so positions cannot be opened.",
  IndexOutOfRange: () => "The index moved outside your accepted range before the transaction was mined. Try again.",
  SizeTooSmall: () => "The size is below the contract minimum.",
  NotionalTooSmall: (a, s) => `The position is too small: notional ${coin(a?.[0])} ${s}, minimum ${coin(a?.[1])} ${s}.`,
  OpenInterestCap: () => "That would take this side over its open interest limit.",
  FeeAboveMaximum: (a, s) =>
    `The entry fee rose to ${coin(a?.[0])} ${s}, above your limit of ${coin(a?.[1])} ${s}, before the transaction was mined. Try again.`,
  PaidBelowMinimum: (a, s) =>
    `Closing would pay ${coin(a?.[0])} ${s}, below the ${coin(a?.[1])} ${s} shown when you asked. Check the close value and try again.`,
  InsufficientMargin: (a, s) => `Margin too low: ${coin(a?.[0])} ${s} against ${coin(a?.[1])} ${s} required.`,
  UnknownPosition: () => "That position is no longer open.",
  NotPositionOwner: () => "Only the position's owner can do that.",
  NotLiquidatable: () => "The position is above its maintenance margin and cannot be liquidated.",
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
