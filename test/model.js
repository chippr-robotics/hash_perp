// An independent model of HashPerp in plain BigInt arithmetic, written from docs/mechanism.md.
// test/HashPerp.differential.test.js runs random actions against the contract and this model and
// requires every stored value, every view and every revert reason to agree exactly.

const WAD = 10n ** 18n;
const ACC = 10n ** 36n;
const MIN_SIZE = 10n ** 12n;

const min = (a, b) => (a < b ? a : b);
const floorDiv = (a, b) => a / b;
const ceilDiv = (a, b) => (a % b === 0n ? a / b : a / b + 1n);

class ModelRevert extends Error {
  constructor(name) {
    super(name);
    this.reason = name;
  }
}
const revert = (name) => {
  throw new ModelRevert(name);
};

function blockReward(blockNumber, eraLength) {
  const era = blockNumber === 0n ? 0n : (blockNumber - 1n) / eraLength;
  return era > 110n ? 0n : (5n * WAD * 4n ** era) / 5n ** era;
}

class Model {
  constructor(params, deployBlock, difficulty) {
    this.p = params;
    this.ema = difficulty;
    this.lastBlock = deployBlock;
    this.lastIndex = this.indexOf(deployBlock, difficulty);
    this.long = { oi: 0n, pot: 0n, acc: 0n };
    this.short = { oi: 0n, pot: 0n, acc: 0n };
    this.positions = new Map();
    this.openIds = [];
    this.nextId = 1n;
    this.balances = new Map();
    this.total = 0n;
    // How often the unusual paths ran, so a test can require that they did.
    this.stats = {
      capped: 0,
      shortfalls: 0,
      surpluses: 0,
      liquidations: 0,
      topUps: 0,
      fees: 0,
      splitFees: 0,
      exitFees: 0,
      exitFeesToOwn: 0,
    };
  }

  clone() {
    const copy = Object.create(Model.prototype);
    Object.assign(copy, this, {
      long: { ...this.long },
      short: { ...this.short },
      positions: new Map([...this.positions].map(([id, pos]) => [id, { ...pos }])),
      openIds: [...this.openIds],
      balances: new Map(this.balances),
      stats: { ...this.stats },
    });
    return copy;
  }

  indexOf(blockNumber, ema) {
    return ema === 0n ? 0n : (86_400n * this.p.unitHashrate * blockReward(blockNumber, this.p.eraLength)) / ema;
  }

  skew() {
    const total = this.long.oi + this.short.oi;
    if (total === 0n) return 0n;
    return this.long.oi >= this.short.oi
      ? ((this.long.oi - this.short.oi) * WAD) / total
      : -(((this.short.oi - this.long.oi) * WAD) / total);
  }

  fundingRate() {
    const skew = this.skew();
    const magnitude = skew < 0n ? -skew : skew;
    const premium = (magnitude * this.p.premiumScale) / WAD;
    const rate = min((premium * this.p.fundingK) / WAD, this.p.fundingCap);
    return skew >= 0n ? rate : -rate;
  }

  mark() {
    const skew = this.skew();
    const magnitude = skew < 0n ? -skew : skew;
    const premium = (this.lastIndex * ((magnitude * this.p.premiumScale) / WAD)) / WAD;
    return skew >= 0n ? this.lastIndex + premium : this.lastIndex - premium;
  }

  /** (1 - 1/window)^n at 18 decimals, by repeated squaring with truncation at each step. */
  decay(n) {
    let base = WAD - WAD / this.p.emaWindowBlocks;
    let result = WAD;
    while (n !== 0n && result !== 0n) {
      if (n & 1n) result = (result * base) / WAD;
      base = (base * base) / WAD;
      n >>= 1n;
    }
    return result;
  }

  /** Brings the market forward to `blockNumber`, where the chain's difficulty is `difficulty`. */
  accrue(blockNumber, difficulty) {
    const elapsed = blockNumber - this.lastBlock;
    if (elapsed === 0n) return;

    const previousEma = this.ema;
    if (difficulty !== 0n) {
      // One sample stands for at most the capped number of blocks.
      const cap = this.p.emaSampleCapBlocks;
      const weight = WAD - this.decay(elapsed < cap ? elapsed : cap);
      this.ema =
        difficulty >= this.ema
          ? this.ema + ((difficulty - this.ema) * weight) / WAD
          : this.ema - ((this.ema - difficulty) * weight) / WAD;
    }
    const index = this.indexOf(blockNumber, this.ema);
    // The earlier index at this block's reward: a change of era between the two moves nothing.
    const previous = this.indexOf(blockNumber, previousEma);
    this.lastIndex = index;
    this.lastBlock = blockNumber;

    const matched = min(this.long.oi, this.short.oi);
    if (matched === 0n) return;

    // Positive: shorts pay longs.
    let owed = index >= previous ? (matched * (index - previous)) / WAD : -((matched * (previous - index)) / WAD);
    const rate = this.fundingRate();
    const funding = (r) => (matched * r * elapsed * index) / (WAD * WAD * this.p.fundingIntervalBlocks);
    if (rate > 0n) owed -= funding(rate);
    else if (rate < 0n) owed += funding(-rate);
    if (owed === 0n) return;

    const [winner, loser] = owed > 0n ? [this.long, this.short] : [this.short, this.long];
    const due = owed > 0n ? owed : -owed;
    const amount = min(due, loser.pot);
    if (amount < due) this.stats.capped++;
    if (amount === 0n) return;
    loser.pot -= amount;
    winner.pot += amount;
    loser.acc -= ceilDiv(amount * ACC, loser.oi);
    winner.acc += floorDiv(amount * ACC, winner.oi);
  }

  side(isLong) {
    return isLong ? this.long : this.short;
  }

  equity(pos) {
    const delta = this.side(pos.isLong).acc - pos.entryAcc;
    const pnl = delta >= 0n ? (pos.size * delta) / ACC : -ceilDiv(pos.size * -delta, ACC);
    return pos.margin + pnl;
  }

  /** Notional at the index as of the last accrual, rounded down. */
  notional(pos) {
    return (pos.size * this.lastIndex) / WAD;
  }

  maintenance(pos) {
    return (this.notional(pos) * this.p.maintenanceMarginRatio) / WAD;
  }

  effectiveSize(pos) {
    return (pos.size * min(this.long.oi, this.short.oi)) / this.side(pos.isLong).oi;
  }

  closeValue(pos) {
    const equity = this.equity(pos);
    return equity <= 0n ? 0n : min(equity, this.side(pos.isLong).pot);
  }

  credit(account, amount) {
    this.balances.set(account, (this.balances.get(account) ?? 0n) + amount);
    this.total += amount;
  }

  debit(account, amount) {
    const balance = this.balances.get(account) ?? 0n;
    if (amount > balance) revert("InsufficientBalance");
    this.balances.set(account, balance - amount);
    this.total -= amount;
  }

  position(id) {
    const pos = this.positions.get(id);
    if (!pos) revert("UnknownPosition");
    return pos;
  }

  settle(id, pos) {
    const side = this.side(pos.isLong);
    const equity = this.equity(pos);
    const paid = equity <= 0n ? 0n : min(equity, side.pot);
    side.oi -= pos.size;
    side.pot -= paid;
    const residual = equity - paid;
    if (residual !== 0n && side.oi !== 0n) {
      side.acc += residual > 0n ? floorDiv(residual * ACC, side.oi) : -ceilDiv(-residual * ACC, side.oi);
      if (residual > 0n) this.stats.surpluses++;
      else this.stats.shortfalls++;
    }
    // Swap-remove, as the contract's enumeration does.
    const slot = this.openIds.indexOf(id);
    const last = this.openIds.pop();
    if (last !== id) this.openIds[slot] = last;
    this.positions.delete(id);
    return { equity, paid };
  }

  // --- Actions. Each takes the block the transaction is mined in and that block's difficulty. ---

  poke(ctx) {
    this.accrue(ctx.block, ctx.difficulty);
  }

  deposit(ctx, who, value) {
    if (value === 0n) revert("ZeroAmount");
    this.accrue(ctx.block, ctx.difficulty);
    this.credit(who, value);
  }

  withdraw(ctx, who, amount) {
    if (amount === 0n) revert("ZeroAmount");
    this.accrue(ctx.block, ctx.difficulty);
    this.debit(who, amount);
  }

  /**
   * How far `difficulty`, this block's, has already moved the index beyond its average: the rise
   * still to come when `rising`, the fall still to come when not.
   */
  lead(rising, difficulty) {
    if (difficulty === 0n) return 0n;
    const index = this.lastIndex;
    const spot = (86_400n * this.p.unitHashrate * blockReward(this.lastBlock, this.p.eraLength)) / difficulty;
    if (rising) return spot > index ? spot - index : 0n;
    return index > spot ? index - spot : 0n;
  }

  /** The flat fee and the lead on `exposure` units of matched size. */
  feeOn(exposure, lead) {
    return ceilDiv(ceilDiv(exposure * this.lastIndex, WAD) * this.p.feeRatio, WAD) + ceilDiv(exposure * lead, WAD);
  }

  /**
   * The fee to open `size` at the index as of the last accrual, in a block whose difficulty is
   * `difficulty`, by the side that receives it. Charged on exposure: what the entry adds to the
   * match is paid for to the other side, what it takes from the share of the positions already on
   * its own side is paid for to them.
   */
  entryFee(isLong, size, difficulty) {
    const own = this.side(isLong).oi;
    const opposite = this.side(!isLong).oi;
    const before = min(own, opposite);
    const after = min(own + size, opposite);
    const given = after - before;
    // Those already there held the whole match and keep their share of it by size.
    const kept = own === 0n ? 0n : (after * own) / (own + size);
    const taken = before - kept;

    const lead = this.lead(isLong, difficulty);
    const toOpposite = this.feeOn(given, lead);
    const toOwn = this.feeOn(taken, lead);
    const [toLongs, toShorts] = isLong ? [toOwn, toOpposite] : [toOpposite, toOwn];
    return { fee: toLongs + toShorts, toLongs, toShorts };
  }

  /**
   * The fee for an open position to leave, before it is capped at what the position is paid.
   * What the exit removes from the match is paid for to the other side; the rest of the
   * position's exposure passes to its own side, and is paid for to them.
   */
  exitFee(pos, difficulty) {
    const own = this.side(pos.isLong).oi;
    const opposite = this.side(!pos.isLong).oi;
    const matched = min(own, opposite);
    const removed = matched - min(own - pos.size, opposite);
    const exposed = (pos.size * matched) / own;
    // Leaving escapes the move the other way: a long the fall, a short the rise.
    const lead = this.lead(!pos.isLong, difficulty);
    const toOpposite = this.feeOn(removed, lead);
    const toOwn = exposed > removed ? this.feeOn(exposed - removed, lead) : 0n;
    return { toOpposite, toOwn };
  }

  /** What `closePosition` would take from the close value in a block of this difficulty. */
  exitFeeCharged(pos, difficulty) {
    const { toOpposite, toOwn } = this.exitFee(pos, difficulty);
    const worth = this.closeValue(pos);
    return toOpposite + toOwn < worth ? toOpposite + toOwn : worth;
  }

  open(ctx, who, isLong, size, margin, minIndex, maxIndex, maxFee, value) {
    this.credit(who, value);
    this.accrue(ctx.block, ctx.difficulty);
    const index = this.lastIndex;
    if (index === 0n) revert("IndexUnavailable");
    if (index < minIndex || index > maxIndex) revert("IndexOutOfRange");
    if (size < MIN_SIZE) revert("SizeTooSmall");
    const side = this.side(isLong);
    if (side.oi + size > this.p.maxOpenInterest) revert("OpenInterestCap");
    const notional = ceilDiv(size * index, WAD);
    if (notional < this.p.minNotional) revert("NotionalTooSmall");
    if (margin < ceilDiv(notional * this.p.initialMarginRatio, WAD)) revert("InsufficientMargin");

    const { fee, toLongs, toShorts } = this.entryFee(isLong, size, ctx.difficulty);
    if (fee > maxFee) revert("FeeAboveMaximum");
    this.debit(who, margin + fee);
    for (const [beneficiary, amount] of [
      [this.long, toLongs],
      [this.short, toShorts],
    ]) {
      if (amount === 0n) continue;
      beneficiary.pot += amount;
      beneficiary.acc += floorDiv(amount * ACC, beneficiary.oi);
    }
    if (fee !== 0n) this.stats.fees++;
    if (toLongs !== 0n && toShorts !== 0n) this.stats.splitFees++;
    side.oi += size;
    side.pot += margin;
    const id = this.nextId++;
    this.positions.set(id, { owner: who, isLong, size, margin, entryAcc: side.acc, entryNotional: notional });
    this.openIds.push(id);
    return id;
  }

  close(ctx, who, id, minPaid = 0n) {
    this.accrue(ctx.block, ctx.difficulty);
    const pos = this.position(id);
    if (pos.owner !== who) revert("NotPositionOwner");
    const { paid } = this.exit(id, pos, ctx.difficulty, 0n);
    if (paid < minPaid) revert("PaidBelowMinimum");
    this.credit(who, paid);
  }

  /**
   * Removes a position from its side. `bounty` comes out of what it is paid first, then the exit
   * fee, which goes to the positions that remain.
   */
  exit(id, pos, difficulty, bounty) {
    const fee = this.exitFee(pos, difficulty);
    let { paid } = this.settle(id, pos);
    const fromPosition = min(bounty, paid);
    paid -= fromPosition;
    const toOpposite = min(fee.toOpposite, paid);
    paid -= toOpposite;
    const toOwn = min(fee.toOwn, paid);
    paid -= toOwn;
    for (const [beneficiary, amount] of [
      [this.side(!pos.isLong), toOpposite],
      [this.side(pos.isLong), toOwn],
    ]) {
      if (amount === 0n) continue;
      beneficiary.pot += amount;
      beneficiary.acc += floorDiv(amount * ACC, beneficiary.oi);
    }
    if (toOpposite + toOwn !== 0n) this.stats.exitFees++;
    if (toOwn !== 0n) this.stats.exitFeesToOwn++;
    return { fromPosition, paid };
  }

  addMargin(ctx, who, id, amount, value) {
    this.credit(who, value);
    if (amount === 0n) revert("ZeroAmount");
    this.accrue(ctx.block, ctx.difficulty);
    const pos = this.position(id);
    if (pos.owner !== who) revert("NotPositionOwner");
    this.debit(who, amount);
    pos.margin += amount;
    this.side(pos.isLong).pot += amount;
  }

  removeMargin(ctx, who, id, amount) {
    if (amount === 0n) revert("ZeroAmount");
    this.accrue(ctx.block, ctx.difficulty);
    const pos = this.position(id);
    if (pos.owner !== who) revert("NotPositionOwner");
    if (amount > pos.margin) revert("InsufficientBalance");
    const side = this.side(pos.isLong);
    const required = ceilDiv(ceilDiv(pos.size * this.lastIndex, WAD) * this.p.initialMarginRatio, WAD);
    if (this.equity(pos) - amount < required) revert("InsufficientMargin");
    if (amount > side.pot) revert("SidePotTooSmall");
    pos.margin -= amount;
    side.pot -= amount;
    this.credit(who, amount);
  }

  liquidate(ctx, who, id) {
    this.accrue(ctx.block, ctx.difficulty);
    const pos = this.position(id);
    if (this.equity(pos) >= this.maintenance(pos)) revert("NotLiquidatable");
    const penalty = (this.notional(pos) * this.p.liquidationPenaltyRatio) / WAD;
    const side = this.side(pos.isLong);
    // The bounty first, then the exit fee a close would pay, then the owner.
    const { fromPosition, paid } = this.exit(id, pos, ctx.difficulty, penalty);
    // What the position cannot pay of the bounty comes from its side's pot.
    const topUp = min(penalty - fromPosition, side.pot);
    if (topUp !== 0n) {
      side.pot -= topUp;
      if (side.oi !== 0n) side.acc -= ceilDiv(topUp * ACC, side.oi);
      this.stats.topUps++;
    }
    const bounty = fromPosition + topUp;
    this.stats.liquidations++;
    this.credit(who, bounty);
    this.credit(pos.owner, paid);
  }
}

module.exports = { Model, ModelRevert, MIN_SIZE };
