// Gas limits for transactions to HashPerp.
//
// A node estimates gas by running the call against the latest block. Every state-changing function
// first brings the market forward to the current block, and does that work only once per block. So
// when somebody else has already used the contract in the latest block, the estimate leaves that
// work out, and the transaction, mined a block later, has to do it: it runs out of gas at the
// estimated limit. The limit therefore always includes room for a full accrual.

/**
 * Gas a full accrual can add: seven storage writes, up to four of them from zero, the index
 * arithmetic and one event. Measured at 45,000 in a running market and 71,000–91,000 for the first
 * transfer of a new one; the contract test `test/HashPerp.gas.test.js` bounds it at 130,000.
 */
export const ACCRUAL_GAS_RESERVE = 150_000n;

/**
 * Requests a call to the market executes before it acts, when they are due: `REQUESTS_PER_CALL` in
 * the contract. `deposit` and `withdraw` execute none; `poke` executes as many as it is asked to.
 */
export const REQUESTS_PER_CALL = 2n;

/**
 * Gas one queued request can add. A request that is not yet due when the node estimates can be due
 * in the block that mines the transaction, and the transaction then opens or closes that position
 * before it does its own work. Measured through eth_estimateGas, so before refunds: 119,000 for the
 * first position ever opened when the caller has no balance yet, 58,000–69,000 otherwise, opening
 * or closing; two together came to at most 185,000.
 */
export const REQUEST_GAS_RESERVE = 110_000n;

/** Margin, in percent, for everything else that can change between the estimate and the block. */
export const GAS_MARGIN_PERCENT = 20n;

/**
 * The gas limit to send with a transaction whose estimate was `estimate` and which can execute up
 * to `requests` queued requests. Unused gas is not charged.
 */
export function gasLimit(estimate: bigint, requests: bigint = REQUESTS_PER_CALL): bigint {
  return (estimate * (100n + GAS_MARGIN_PERCENT)) / 100n + ACCRUAL_GAS_RESERVE + requests * REQUEST_GAS_RESERVE;
}

/** How many queued requests a call to `functionName` can execute. */
export function requestsExecutedBy(functionName: string, args: readonly unknown[]): bigint {
  if (functionName === "deposit" || functionName === "withdraw") return 0n;
  if (functionName === "poke") return typeof args[0] === "bigint" ? args[0] : 0n;
  return REQUESTS_PER_CALL;
}
