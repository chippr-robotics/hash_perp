// An independent model of HashPerp in plain BigInt arithmetic, written from docs/mechanism.md.
// test/HashPerp.differential.test.js runs random actions against the contract and this model and
// requires every stored value, every view and every revert reason to agree exactly.

const WAD = 10n ** 18n;
const ACC = 10n ** 36n;
const MIN_SIZE = 10n ** 12n;
/** Requests any call that touches the market executes before it acts. */
const REQUESTS_PER_CALL = 2n;
const INVERSE_ONE = 1n << 160n;
const roundDiv = (a, b) => (a + b / 2n) / b;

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
    // The reading of each bucket that has one, and the last bucket a call was made in.
    this.readings = new Map([[this.bucketOf(deployBlock), roundDiv(INVERSE_ONE, difficulty)]]);
    this.lastBucket = this.bucketOf(deployBlock);
    this.inverse = roundDiv(INVERSE_ONE, difficulty);
    this.lastBlock = deployBlock;
    this.lastIndex = this.indexOf(deployBlock, this.inverse);
    this.long = { oi: 0n, pending: 0n, pot: 0n, acc: 0n };
    this.short = { oi: 0n, pending: 0n, pot: 0n, acc: 0n };
    this.positions = new Map();
    this.ids = [];
    this.nextId = 1n;
    // Requests not yet executed, oldest first.
    this.requests = [];
    // How many requests have been executed: where the oldest one waiting stands in the list of all.
    this.executed = 0n;
    this.pendingMargin = 0n;
    // What requests have paid for readings and no reading has yet been paid from.
    this.readingPot = 0n;
    this.balances = new Map();
    this.total = 0n;
    // How often the unusual paths ran, so a test can require that they did.
    this.stats = {
      readings: 1,
      paidReadings: 0,
      partReadings: 0,
      fills: 0,
      notReady: 0,
      capped: 0,
      shortfalls: 0,
      surpluses: 0,
      liquidations: 0,
      notices: 0,
      shortNotices: 0,
      topUps: 0,
      activations: 0,
      closes: 0,
      staleCloses: 0,
    };
  }

  clone() {
    const copy = Object.create(Model.prototype);
    Object.assign(copy, this, {
      long: { ...this.long },
      short: { ...this.short },
      positions: new Map([...this.positions].map(([id, pos]) => [id, { ...pos }])),
      ids: [...this.ids],
      requests: this.requests.map((r) => ({ ...r })),
      readings: new Map(this.readings),
      balances: new Map(this.balances),
      stats: { ...this.stats },
    });
    return copy;
  }

  bucketOf(blockNumber) {
    return blockNumber / this.p.readingBlocks;
  }

  /** The index at a block's reward and a mean of inverse difficulties. */
  indexOf(blockNumber, inverse) {
    return roundDiv(86_400n * this.p.unitHashrate * blockReward(blockNumber, this.p.eraLength) * inverse, INVERSE_ONE);
  }

  /** The readings of the window that ends with the bucket of `blockNumber`. */
  window(blockNumber) {
    const bucket = this.bucketOf(blockNumber);
    const values = [];
    for (let b = bucket; b > bucket - this.p.windowReadings && b >= 0n; b--) {
      if (this.readings.has(b)) values.push(this.readings.get(b));
    }
    return values;
  }

  /** The most a request costs besides margin: its execution, and the readings of its notice and a window. */
  price() {
    return this.p.executionBounty + this.readingFee();
  }

  /** What a request has to leave in the readings pot. */
  readingFee() {
    return this.p.readingBounty * (this.p.noticeBlocks / this.p.readingBlocks + this.p.windowReadings);
  }

  /** Fills the pot to that, and returns what a request pays in all: the fill and its execution. */
  payForRequest() {
    const full = this.readingFee();
    const fee = this.readingPot < full ? full - this.readingPot : 0n;
    this.readingPot += fee;
    if (fee > 0n && fee < full) this.stats.fills++;
    return this.p.executionBounty + fee;
  }

  /** What a request made now would pay, after the reading its own call would take. */
  requestPrice() {
    const left = this.readingPot - this.readingDue;
    const full = this.readingFee();
    return this.p.executionBounty + (left < full ? full - left : 0n);
  }

  /**
   * The first call in a bucket reads the block's difficulty, if it has one, and `who` is paid
   * for it from the readings pot while the pot holds anything. Without `who` nobody is paid:
   * that is a view, which records in `readingDue` what a caller would be.
   */
  read(blockNumber, difficulty, who) {
    this.readingDue = 0n;
    const bucket = this.bucketOf(blockNumber);
    if (bucket === this.lastBucket) return;
    this.lastBucket = bucket;
    if (difficulty === 0n) return;
    this.readings.set(bucket, roundDiv(INVERSE_ONE, difficulty));
    this.stats.readings++;
    const paid = min(this.p.readingBounty, this.readingPot);
    this.readingDue = paid;
    if (who !== undefined && paid !== 0n) {
      this.readingPot -= paid;
      this.credit(who, paid);
      this.stats.paidReadings++;
      if (paid < this.p.readingBounty) this.stats.partReadings++;
    }
    // Nothing older than the window is looked at again.
    for (const b of this.readings.keys()) if (b <= bucket - this.p.windowReadings) this.readings.delete(b);
  }

  ready(blockNumber) {
    return BigInt(this.window(blockNumber).length) >= this.p.minReadings;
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

  /**
   * Takes a reading if one is due and brings the market forward to `blockNumber`, where the
   * chain's difficulty is `difficulty`. Returns false, and leaves the market where it was, if the
   * window holds too few readings for an index.
   */
  accrue(blockNumber, difficulty, who) {
    const elapsed = blockNumber - this.lastBlock;
    this.readingDue = 0n;
    if (elapsed === 0n) return this.ready(blockNumber);

    this.read(blockNumber, difficulty, who);
    const values = this.window(blockNumber);
    if (BigInt(values.length) < this.p.minReadings) {
      this.stats.notReady++;
      return false;
    }
    const before = this.inverse;
    this.inverse = roundDiv(
      values.reduce((a, b) => a + b, 0n),
      BigInt(values.length),
    );
    const index = this.indexOf(blockNumber, this.inverse);
    // The earlier index at this block's reward: a change of era between the two moves nothing.
    const previous = this.indexOf(blockNumber, before);
    this.lastIndex = index;
    this.lastBlock = blockNumber;
    this.settleAccrual(elapsed, index, previous);
    return true;
  }

  settleAccrual(elapsed, index, previous) {
    const matched = min(this.long.oi, this.short.oi);
    if (matched === 0n) return;
    // Positive: shorts pay longs.
    let owed = index >= previous ? (matched * (index - previous)) / WAD : -((matched * (previous - index)) / WAD);
    // Funding for the blocks since the last accrual, at the index they began with.
    const rate = this.fundingRate();
    const funding = (r) => (matched * r * elapsed * previous) / (WAD * WAD * this.p.fundingIntervalBlocks);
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

  /**
   * Executes up to `max` requests that are due at `blockNumber`, oldest first, and credits `who`
   * their bounties. Returns how many.
   */
  advance(blockNumber, who, max) {
    let executed = 0n;
    while (executed < max && this.requests.length !== 0 && this.requests[0].from <= blockNumber) {
      const request = this.requests.shift();
      executed++;
      const pos = this.positions.get(request.id);
      if (request.isClose) {
        // A position liquidated while it waited is gone already.
        if (!pos) {
          this.stats.staleCloses++;
          continue;
        }
        const { paid } = this.settle(request.id, pos);
        this.credit(pos.owner, paid);
        this.stats.closes++;
      } else {
        const side = this.side(pos.isLong);
        side.pending -= pos.size;
        side.oi += pos.size;
        side.pot += pos.margin;
        this.pendingMargin -= pos.margin;
        pos.entryAcc = side.acc;
        pos.active = true;
        this.stats.activations++;
      }
    }
    this.executed += executed;
    if (executed !== 0n) this.credit(who, executed * this.p.executionBounty);
    return executed;
  }

  /** How many queued requests are due at `blockNumber`. */
  due(blockNumber) {
    return BigInt(this.requests.filter((r) => r.from <= blockNumber).length);
  }

  /** Accrual and the requests any call executes before it acts. */
  touch(ctx, who, needsIndex = false) {
    if (!this.accrue(ctx.block, ctx.difficulty, who)) {
      if (needsIndex) revert("IndexNotReady");
      return;
    }
    this.advance(ctx.block, who, REQUESTS_PER_CALL);
  }

  side(isLong) {
    return isLong ? this.long : this.short;
  }

  equity(pos) {
    if (!pos.active) return pos.margin;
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
    if (!pos.active) return 0n;
    return (pos.size * min(this.long.oi, this.short.oi)) / this.side(pos.isLong).oi;
  }

  closeValue(pos) {
    if (!pos.active) return pos.margin;
    const equity = this.equity(pos);
    return equity <= 0n ? 0n : min(equity, this.side(pos.isLong).pot);
  }

  /** Whether a position below maintenance is removed at once, and not given notice. */
  closeout(pos) {
    if (!pos.active || this.equity(pos) >= this.maintenance(pos)) return false;
    const line = (this.notional(pos) * this.p.closeoutMarginRatio) / WAD;
    // A closing position has paid for its request. One that is not has to pay for it out of
    // what it would be paid, and still be at the line afterwards, or there is no notice to give.
    if (pos.closeFrom !== 0n) return this.equity(pos) < line;
    const price = this.price();
    return this.equity(pos) - price < line || this.closeValue(pos) < price;
  }

  /**
   * The market as the contract's views report it at a block: brought forward if there is an
   * index, and otherwise where it was, with the last index restated at that block's reward.
   */
  view(blockNumber, difficulty) {
    const copy = this.clone();
    copy.hasIndex = copy.accrue(blockNumber, difficulty);
    if (!copy.hasIndex) copy.lastIndex = copy.indexOf(blockNumber, copy.inverse);
    return copy;
  }

  /**
   * Whether `liquidate` would succeed: notice can be given once, removal whenever it is due, and
   * neither without an index.
   */
  liquidatable(pos) {
    if (this.hasIndex === false) return false;
    if (!pos.active || this.equity(pos) >= this.maintenance(pos)) return false;
    return this.closeout(pos) || pos.closeFrom === 0n;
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

  /** Everything the contract holds for somebody: what its balance must equal. */
  liabilities() {
    return (
      this.total +
      this.long.pot +
      this.short.pot +
      this.pendingMargin +
      this.readingPot +
      BigInt(this.requests.length) * this.p.executionBounty
    );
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
    const slot = this.ids.indexOf(id);
    const last = this.ids.pop();
    if (last !== id) this.ids[slot] = last;
    this.positions.delete(id);
    return { equity, paid };
  }

  // --- Actions. Each takes the block the transaction is mined in and that block's difficulty. ---

  poke(ctx, who, max) {
    if (!this.accrue(ctx.block, ctx.difficulty, who)) return 0n;
    return this.advance(ctx.block, who, max);
  }

  deposit(ctx, who, value) {
    if (value === 0n) revert("ZeroAmount");
    this.accrue(ctx.block, ctx.difficulty, who);
    this.credit(who, value);
  }

  /** Anyone may add to the pot. The call takes a reading like any other, and is paid before it pays. */
  fundReadings(ctx, who, value) {
    if (value === 0n) revert("ZeroAmount");
    this.accrue(ctx.block, ctx.difficulty, who);
    this.readingPot += value;
  }

  withdraw(ctx, who, amount) {
    if (amount === 0n) revert("ZeroAmount");
    this.accrue(ctx.block, ctx.difficulty, who);
    this.debit(who, amount);
  }

  requestOpen(ctx, who, isLong, size, margin, value) {
    this.credit(who, value);
    this.touch(ctx, who, true);
    const index = this.lastIndex;
    if (index === 0n) revert("IndexUnavailable");
    if (size < MIN_SIZE) revert("SizeTooSmall");
    const side = this.side(isLong);
    if (side.oi + side.pending + size > this.p.maxOpenInterest) revert("OpenInterestCap");
    const notional = ceilDiv(size * index, WAD);
    if (notional < this.p.minNotional) revert("NotionalTooSmall");
    if (margin < ceilDiv(notional * this.p.initialMarginRatio, WAD)) revert("InsufficientMargin");

    this.debit(who, margin + this.payForRequest());
    side.pending += size;
    this.pendingMargin += margin;
    const id = this.nextId++;
    const from = ctx.block + this.p.noticeBlocks;
    this.positions.set(id, {
      owner: who,
      isLong,
      active: false,
      size,
      margin,
      entryAcc: 0n,
      activeFrom: from,
      closeFrom: 0n,
    });
    this.ids.push(id);
    this.requests.push({ id, from, isClose: false });
    return id;
  }

  requestClose(ctx, who, id, value) {
    this.credit(who, value);
    this.touch(ctx, who);
    const pos = this.position(id);
    if (pos.owner !== who) revert("NotPositionOwner");
    if (!pos.active) revert("NotActive");
    if (pos.closeFrom !== 0n) revert("CloseAlreadyRequested");
    this.debit(who, this.payForRequest());
    pos.closeFrom = ctx.block + this.p.noticeBlocks;
    this.requests.push({ id, from: pos.closeFrom, isClose: true });
  }

  addMargin(ctx, who, id, amount, value) {
    this.credit(who, value);
    if (amount === 0n) revert("ZeroAmount");
    this.touch(ctx, who);
    const pos = this.position(id);
    if (pos.owner !== who) revert("NotPositionOwner");
    this.debit(who, amount);
    pos.margin += amount;
    if (pos.active) this.side(pos.isLong).pot += amount;
    else this.pendingMargin += amount;
  }

  removeMargin(ctx, who, id, amount) {
    if (amount === 0n) revert("ZeroAmount");
    this.touch(ctx, who, true);
    const pos = this.position(id);
    if (pos.owner !== who) revert("NotPositionOwner");
    if (!pos.active) revert("NotActive");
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
    this.touch(ctx, who, true);
    const pos = this.position(id);
    if (!pos.active) revert("NotActive");
    if (this.equity(pos) >= this.maintenance(pos)) revert("NotLiquidatable");
    const penalty = (this.notional(pos) * this.p.liquidationPenaltyRatio) / WAD;
    const side = this.side(pos.isLong);
    if (!this.closeout(pos)) {
      // Notice is given for the position; it pays the liquidator and the price of the request.
      if (pos.closeFrom !== 0n) revert("CloseAlreadyRequested");
      const equity = this.equity(pos);
      // The penalty, or less: not more than the position would be paid after its request, and
      // not so much that it is left below its close-out margin.
      const line = (this.notional(pos) * this.p.closeoutMarginRatio) / WAD;
      const payable = this.closeValue(pos) - this.price();
      const aboveLine = equity - this.price() - line;
      const bounty = min(penalty, min(payable, aboveLine));
      if (bounty < penalty) this.stats.shortNotices++;
      const price = this.payForRequest();
      pos.margin = equity - bounty - price;
      pos.entryAcc = side.acc;
      side.pot -= bounty + price;
      pos.closeFrom = ctx.block + this.p.noticeBlocks;
      this.requests.push({ id, from: pos.closeFrom, isClose: true });
      this.stats.notices++;
      this.credit(who, bounty);
      return;
    }
    const { paid } = this.settle(id, pos);
    const fromPosition = min(paid, penalty);
    // What the position cannot pay of the bounty comes from its side's pot.
    const topUp = min(penalty - fromPosition, side.pot);
    if (topUp !== 0n) {
      side.pot -= topUp;
      if (side.oi !== 0n) side.acc -= ceilDiv(topUp * ACC, side.oi);
      this.stats.topUps++;
    }
    this.stats.liquidations++;
    this.credit(who, fromPosition + topUp);
    this.credit(pos.owner, paid - fromPosition);
  }
}

module.exports = { Model, ModelRevert, MIN_SIZE, REQUESTS_PER_CALL, INVERSE_ONE };
