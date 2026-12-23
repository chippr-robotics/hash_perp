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

/** Margin, in percent, for everything else that can change between the estimate and the block. */
export const GAS_MARGIN_PERCENT = 20n;

/** The gas limit to send with a transaction whose estimate was `estimate`. Unused gas is not charged. */
export function gasLimit(estimate: bigint): bigint {
  return (estimate * (100n + GAS_MARGIN_PERCENT)) / 100n + ACCRUAL_GAS_RESERVE;
}
