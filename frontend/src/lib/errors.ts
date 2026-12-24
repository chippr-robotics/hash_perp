import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from "viem";
import { formatBlocksDuration, formatCoin } from "./format";

type Args = readonly unknown[] | undefined;
const coin = (value: unknown): string => (typeof value === "bigint" ? formatCoin(value, 6) : "?");
const count = (value: unknown): string => (typeof value === "bigint" ? value.toLocaleString("en-US") : "?");

/** What a message can say about this deployment. Both are optional: a message does without them. */
export type ErrorContext = {
  /** Blocks in a bucket of readings, from the contract's parameters. */
  readingBlocks?: bigint;
  /** Mean block time, for turning blocks into a duration. */
  blockTimeMs?: bigint;
};

/** How often a reading can be taken, from the deployment's own bucket length. */
function bucketText(context: ErrorContext): string {
  const blocks = context.readingBlocks;
  if (blocks === undefined) return "one call in each bucket of blocks";
  const length = `${blocks.toLocaleString("en-US")} ${blocks === 1n ? "block" : "blocks"}`;
  const time = context.blockTimeMs ? ` (${formatBlocksDuration(blocks, context.blockTimeMs)})` : "";
  return `one call in each bucket of ${length}${time}`;
}

const MESSAGES: Record<string, (args: Args, symbol: string, context: ErrorContext) => string> = {
  ZeroAmount: () => "The amount must be greater than zero.",
  InsufficientBalance: (a, s) => `Not enough balance: ${coin(a?.[0])} ${s} available, ${coin(a?.[1])} ${s} needed.`,
  TransferFailed: () => "The withdrawal could not be delivered to your address.",
  IndexUnavailable: () => "The index is zero, so positions cannot be requested.",
  IndexNotReady: (a, _s, c) => `There is no index right now: it needs ${count(a?.[1])} readings and has ${count(a?.[0])}. Anyone can take one: ${bucketText(c)}.`,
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

/** The sentence for one of the contract's own errors, or undefined when the page has none for it. */
export function describeRevert(name: string, args: Args, symbol: string, context: ErrorContext = {}): string | undefined {
  return MESSAGES[name]?.(args, symbol, context);
}

/** Turn a failed simulation or transaction into one plain sentence. */
export function describeError(error: unknown, symbol: string, context: ErrorContext = {}): string {
  if (error instanceof BaseError) {
    if (error.walk((e) => e instanceof UserRejectedRequestError)) return "You rejected the request in your wallet.";
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      const name = reverted.data?.errorName;
      const known = name ? describeRevert(name, reverted.data?.args, symbol, context) : undefined;
      if (known) return known;
      return reverted.reason ? `The contract rejected the call: ${reverted.reason}.` : `The contract rejected the call (${name ?? "no reason given"}).`;
    }
    return error.shortMessage;
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}
