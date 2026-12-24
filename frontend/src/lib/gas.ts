// Gas limits for transactions to HashPerp.
//
// A node estimates gas by running the call against the latest block. Every state-changing function
// first brings the market forward to the current block, and does that work only once per block. So
// when somebody else has already used the contract in the latest block, the estimate leaves that
// work out, and the transaction, mined a block later, has to do it: it runs out of gas at the
// estimated limit. The limit therefore always includes room for a full accrual, and for the
// reading of difficulty that the first call in a bucket takes.

/**
 * Gas a full accrual can add: seven storage writes, up to four of them from zero, the index
 * arithmetic and one event. Measured at 45,000 in a running market and 71,000–91,000 for the first
 * transfer of a new one; the contract test `test/HashPerp.gas.test.js` bounds it at 130,000.
 */
export const ACCRUAL_GAS_RESERVE = 150_000n;

/**
 * Gas a reading can add. The first call in a bucket of blocks reads the block's difficulty into the
 * window, and first drops the readings whose buckets have left it. An estimate made in one bucket
 * leaves that out when the transaction is mined in the next. Where the readings pot holds a bounty
 * the call is also credited one: the pot, the caller's margin balance and the total of balances are
 * written, the balance from zero for an account that has none. Measured with `poke(0)` on a local
 * node, added to a call that takes no reading: 15,000 one bucket on and 85,000 after ETC's window
 * has stood unread for 31 of its 32 buckets when nothing is paid (the contract test
 * `test/HashPerp.gas.test.js` measures these); 64,000 and 117,000 when the reading is paid to an
 * account with no margin balance.
 */
export const READING_GAS_RESERVE = 150_000n;

/**
 * Requests a call to the market executes before it acts, when they are due: `REQUESTS_PER_CALL` in
 * the contract. `deposit`, `withdraw` and `fundReadings` execute none; `poke` executes as many as it
 * is asked to.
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

/**
 * Margin, in percent, for everything else that can change between the estimate and the block. A
 * request tops the readings pot up, so one estimated against a full pot and mined after a reading
 * has been paid from it writes the pot where the estimate only read it: 2,900 gas, inside this.
 */
export const GAS_MARGIN_PERCENT = 20n;

/**
 * The gas limit to send with a transaction whose estimate was `estimate` and which can execute up
 * to `requests` queued requests. Unused gas is not charged.
 */
export function gasLimit(estimate: bigint, requests: bigint = REQUESTS_PER_CALL): bigint {
  return (estimate * (100n + GAS_MARGIN_PERCENT)) / 100n + ACCRUAL_GAS_RESERVE + READING_GAS_RESERVE + requests * REQUEST_GAS_RESERVE;
}

/** How many queued requests a call to `functionName` can execute. */
export function requestsExecutedBy(functionName: string, args: readonly unknown[]): bigint {
  if (functionName === "deposit" || functionName === "withdraw" || functionName === "fundReadings") return 0n;
  if (functionName === "poke") return typeof args[0] === "bigint" ? args[0] : 0n;
  return REQUESTS_PER_CALL;
}
