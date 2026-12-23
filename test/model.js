// An independent model of HashPerp in plain BigInt arithmetic, written from docs/mechanism.md.
// test/HashPerp.differential.test.js runs random actions against the contract and this model and
// requires every stored value, every view and every revert reason to agree exactly.

const WAD = 10n ** 18n;
const ACC = 10n ** 36n;
const MIN_SIZE = 10n ** 12n;
const MAX_OPEN_INTEREST = 10n ** 30n;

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
    this.stats = { capped: 0, shortfalls: 0, surpluses: 0, liquidations: 0 };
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

  /** Brings the market forward to `blockNumber`, where the chain's difficulty is `difficulty`. */
  accrue(blockNumber, difficulty) {
    const elapsed = blockNumber - this.lastBlock;
    if (elapsed === 0n) return;

    if (difficulty !== 0n) {
      const weight = min(elapsed, this.p.emaWindowBlocks);
      this.ema =
        difficulty >= this.ema
          ? this.ema + ((difficulty - this.ema) * weight) / this.p.emaWindowBlocks
          : this.ema - ((this.ema - difficulty) * weight) / this.p.emaWindowBlocks;
    }
    const index = this.indexOf(blockNumber, this.ema);
    const previous = this.lastIndex;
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

  maintenance(pos) {
    return (pos.entryNotional * this.p.maintenanceMarginRatio) / WAD;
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

  open(ctx, who, isLong, size, margin, minIndex, maxIndex, value) {
    this.credit(who, value);
    this.accrue(ctx.block, ctx.difficulty);
    const index = this.lastIndex;
    if (index === 0n) revert("IndexUnavailable");
    if (index < minIndex || index > maxIndex) revert("IndexOutOfRange");
    if (size < MIN_SIZE) revert("SizeTooSmall");
    const side = this.side(isLong);
    if (side.oi + size > MAX_OPEN_INTEREST) revert("OpenInterestCap");
    const notional = ceilDiv(size * index, WAD);
    if (notional < this.p.minNotional) revert("NotionalTooSmall");
    if (margin < ceilDiv(notional * this.p.initialMarginRatio, WAD)) revert("InsufficientMargin");
    this.debit(who, margin);
    side.oi += size;
    side.pot += margin;
    const id = this.nextId++;
    this.positions.set(id, { owner: who, isLong, size, margin, entryAcc: side.acc, entryNotional: notional });
    this.openIds.push(id);
    return id;
  }

  close(ctx, who, id) {
    this.accrue(ctx.block, ctx.difficulty);
    const pos = this.position(id);
    if (pos.owner !== who) revert("NotPositionOwner");
    const { paid } = this.settle(id, pos);
    this.credit(who, paid);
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
    const required = ceilDiv(pos.entryNotional * this.p.initialMarginRatio, WAD);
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
    const penalty = (pos.entryNotional * this.p.liquidationPenaltyRatio) / WAD;
    const { paid } = this.settle(id, pos);
    const bounty = min(paid, penalty);
    this.stats.liquidations++;
    this.credit(who, bounty);
    this.credit(pos.owner, paid - bounty);
  }
}

module.exports = { Model, ModelRevert, MIN_SIZE, MAX_OPEN_INTEREST };
