const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { setBalance, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  deployPerp,
  open,
  request,
  settleQueue,
  initialMargin,
  meanHashprice,
  indexAt,
  requestPrice,
  blockReward,
  paramsOf,
  balanceOf,
  eventsOf,
  mine,
} = require("./helpers");

// Randomised stateful test. Each run drives one market with a seeded sequence of every action an
// outsider can take, plus difficulty moves and gaps in time, and checks the accounting after each
// step. A failure prints the seed and step; rerun with HASHPERP_INVARIANT_SEED=<seed>.
//
//   HASHPERP_INVARIANT_RUNS   number of seeds (default 6)
//   HASHPERP_INVARIANT_STEPS  actions per seed (default 120)
//   HASHPERP_INVARIANT_SEED   first seed (default 1)
const RUNS = Number(process.env.HASHPERP_INVARIANT_RUNS || 6);
const STEPS = Number(process.env.HASHPERP_INVARIANT_STEPS || 120);
const FIRST_SEED = Number(process.env.HASHPERP_INVARIANT_SEED || 1);

// Reverts an action is allowed to hit. Anything else, a panic above all, fails the run.
const EXPECTED_ERRORS = new Set([
  "InsufficientBalance",
  "InsufficientMargin",
  "CloseAlreadyRequested",
  "IndexUnavailable",
  "IndexNotReady",
  "NotActive",
  "NotionalTooSmall",
  "NotLiquidatable",
  "OpenInterestCap",
  "SidePotTooSmall",
  "SizeTooSmall",
  // A call executes the requests that are due before it acts, and one of them may be the close of
  // the position the call was aimed at.
  "UnknownPosition",
  "ZeroAmount",
]);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Parameter sets: the conservative deployment shape and a leveraged one that produces bad debt. */
function paramsFor(seed, rand, block) {
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const leveraged = seed % 2 === 0;
  const noticeBlocks = pick([1n, 4n, 30n, 300n]);
  // The index's window: blocks in a bucket, buckets, and readings needed. One block, or one
  // that fits inside the notice.
  const [readingBlocks, windowReadings, minReadings] = pick(
    [
      [1n, 1n, 1n],
      [1n, 4n, 2n],
      [3n, 8n, 3n],
      [10n, 12n, 6n],
      [60n, 5n, 2n],
    ].filter(([blocks, readings]) => blocks * readings <= noticeBlocks),
  );
  return {
    readingBlocks,
    windowReadings,
    minReadings,
    // Every third seed crosses an era boundary part way through.
    ...(seed % 3 === 0 ? { eraLength: block + 400n } : {}),
    maxOpenInterest: pick([10n ** 30n, 10n ** 30n, 500n * UNIT]),
    noticeBlocks,
    executionBounty: pick([0n, 10n ** 14n, 10n ** 16n]),
    // Readings paid for in two runs of three.
    readingBounty: [10n ** 13n, 0n, 10n ** 12n][seed % 3],
    fundingIntervalBlocks: pick([1n, 20n, 270n]),
    initialMarginRatio: leveraged ? WAD / 5n : (WAD * 150n) / 100n,
    maintenanceMarginRatio: leveraged ? WAD / 10n : (WAD * 85n) / 100n,
    closeoutMarginRatio: leveraged ? pick([WAD / 25n, WAD / 50n, WAD / 10n - 1n]) : pick([WAD / 4n, WAD / 20n]),
    liquidationPenaltyRatio: leveraged ? WAD / 50n : WAD / 20n,
    premiumScale: pick([0n, WAD / 10n, WAD / 2n]),
    fundingK: pick([0n, WAD / 8n, 2n * WAD]),
    fundingCap: pick([WAD / 100n, WAD / 10n]),
    minNotional: 10n ** 12n,
  };
}

describe("HashPerp invariants (randomised)", function () {
  this.timeout(600_000);

  // The runs must actually have traded, or they proved nothing. Counted over all of them: a seed
  // whose difficulty runs away under a low open interest limit has most of its requests refused.
  let requested = 0;
  // Steps that ended with an index, and without one.
  let ready = 0;
  let notReady = 0;
  // Readings taken inside some request's notice, and paid for.
  let covered = 0;
  after(function () {
    expect(covered, "readings paid for inside a notice").to.be.gt(RUNS * 3);
    expect(requested, "positions requested").to.be.gt(RUNS * 10);
    expect(ready, "steps with an index").to.be.gt((RUNS * STEPS) / 4);
    if (RUNS >= 6 && FIRST_SEED === 1) expect(notReady, "steps without an index").to.be.gt(10);
  });

  for (let run = 0; run < RUNS; run++) {
    const seed = FIRST_SEED + run;

    it(`holds its accounting through ${STEPS} random actions (seed ${seed})`, async function () {
      const rand = mulberry32(seed);
      const int = (n) => Math.floor(rand() * n);
      const pick = (list) => list[int(list.length)];
      const amount = (maxEther) => BigInt(Math.floor(rand() * maxEther * 1e6) + 1) * 10n ** 12n;

      const signers = (await ethers.getSigners()).slice(0, 6);
      for (const s of signers) await setBalance(s.address, 10n ** 27n);
      const perp = await deployPerp(paramsFor(seed, rand, BigInt(await ethers.provider.getBlockNumber())));
      const p = await paramsOf(perp);
      const price = requestPrice(p);
      // What each request pays for readings; the pot as the events make it; and the last block
      // any request so far falls due in.
      const fee = price - p.executionBounty;
      let pot = 0n;
      let lastDue = 0n;
      const address = await perp.getAddress();
      let difficulty = DEFAULT_DIFFICULTY;
      let worstDust = 0n;
      const counts = {};
      // Every reading the contract has reported, by bucket, and the last block looked at.
      const readings = new Map();
      let scanned = Number(perp.deploymentTransaction().blockNumber) - 1;

      async function attempt(name, send) {
        try {
          await (await send()).wait();
          counts[name] = (counts[name] || 0) + 1;
        } catch (error) {
          const data = error.data ?? error.error?.data;
          const parsed = typeof data === "string" && data.length >= 10 ? perp.interface.parseError(data) : null;
          if (!parsed || !EXPECTED_ERRORS.has(parsed.name)) {
            throw new Error(`${name} reverted unexpectedly: ${parsed ? parsed.name : error.message}`, { cause: error });
          }
          counts[`${name}:${parsed.name}`] = (counts[`${name}:${parsed.name}`] || 0) + 1;
        }
      }

      async function positions() {
        const count = Number(await perp.positionCount());
        return count === 0 ? [] : perp.getPositions(0, count);
      }

      const actions = {
        async deposit() {
          const who = pick(signers);
          await attempt("deposit", () => perp.connect(who).deposit({ value: amount(50) }));
        },
        async fund() {
          // Any amount, so that the pot can end on part of a bounty.
          const value = BigInt(1 + Math.floor(rand() * 3e13));
          await attempt("fund", () => perp.connect(pick(signers)).fundReadings({ value }));
        },
        async withdraw() {
          const who = pick(signers);
          const balance = await perp.marginBalance(who.address);
          const value = rand() < 0.2 ? balance + 1n : (balance * BigInt(int(101))) / 100n;
          await attempt("withdraw", () => perp.connect(who).withdraw(value));
        },
        async request() {
          const who = pick(signers);
          const isLong = rand() < 0.5;
          // Sized by notional, 0.01 to 20 coins, so that a collapsed difficulty cannot price a
          // position beyond what the accounts hold.
          const index = await perp.getIndex();
          const notional = (WAD * BigInt(int(2000) + 1)) / 100n;
          const size = index === 0n ? UNIT : (notional * WAD) / index;
          // From slightly too little to four times the requirement.
          const required = initialMargin(size, index, p);
          const margin = (required * BigInt(98 + int(300))) / 100n;
          // Usually with the price of the request; sometimes without, which fails unless the
          // balance has it.
          const value = margin + (rand() < 0.9 ? price : 0n);
          await attempt("request", () => perp.connect(who).requestOpen(isLong, size, margin, { value }));
        },
        async requestClose() {
          const all = await positions();
          if (all.length === 0) return;
          // Any position: one that is waiting, or already closing, is refused.
          const view = pick(all);
          const owner = signers.find((s) => s.address === view.position.owner);
          await attempt("requestClose", () => perp.connect(owner).requestClose(view.id, { value: price }));
        },
        async addMargin() {
          const all = await positions();
          if (all.length === 0) return;
          const view = pick(all);
          const owner = signers.find((s) => s.address === view.position.owner);
          const value = amount(5);
          await attempt("addMargin", () => perp.connect(owner).addMargin(view.id, value, { value }));
        },
        async removeMargin() {
          const all = await positions();
          if (all.length === 0) return;
          const view = pick(all);
          const owner = signers.find((s) => s.address === view.position.owner);
          const value = (view.position.margin * BigInt(int(60) + 1)) / 100n;
          await attempt("removeMargin", () => perp.connect(owner).removeMargin(view.id, value));
        },
        async liquidate() {
          const all = await positions();
          if (all.length === 0) return;
          // Prefer positions the view says are liquidatable; sometimes try a healthy one.
          const weak = all.filter((v) => v.liquidatable);
          const view = weak.length > 0 && rand() < 0.9 ? pick(weak) : pick(all);
          await attempt("liquidate", () => perp.connect(pick(signers)).liquidate(view.id));
        },
        async moveDifficulty() {
          // Mostly small steps, sometimes a shock in either direction.
          const shock = rand() < 0.15;
          const factor = shock ? pick([10, 25, 50, 200, 400, 1000]) : 80 + int(45);
          difficulty = (difficulty * BigInt(factor)) / 100n;
          if (difficulty < 10n ** 9n) difficulty = 10n ** 9n;
          if (difficulty > 10n ** 22n) difficulty = 10n ** 22n;
          await (await perp.setDifficulty(difficulty)).wait();
        },
        async wait() {
          await mine(pick([1, 3, 30, 300, 3000]));
        },
        async read() {
          // A call in each of the next few buckets, so that the index has its readings.
          for (let i = 0; i < 1 + int(Number(p.windowReadings)); i++) {
            const next = BigInt(await ethers.provider.getBlockNumber()) + 1n;
            const wait = p.readingBlocks - (next % p.readingBlocks);
            if (wait < p.readingBlocks) await mine(wait);
            await (await perp.connect(pick(signers)).poke(0)).wait();
          }
        },
        async poke() {
          // Never allowed to revert, however many requests it is asked to execute.
          const receipt = await (await perp.connect(pick(signers)).poke(pick([0, 1, 2, 5, 200]))).wait();
          counts.poke = (counts.poke || 0) + 1;
          counts.executed = (counts.executed || 0) + eventsOf(perp, receipt, "RequestExecuted").length;
        },
      };
      const weighted = [
        ["deposit", 4],
        ["fund", 2],
        ["withdraw", 4],
        ["request", 22],
        ["requestClose", 12],
        ["addMargin", 5],
        ["removeMargin", 7],
        ["liquidate", 14],
        ["moveDifficulty", 16],
        ["wait", 10],
        ["read", 14],
        ["poke", 10],
      ].flatMap(([name, weight]) => Array(weight).fill(name));

      async function check(step, name) {
        const where = `seed ${seed} step ${step} after ${name}`;
        const [market, long, short, held, all, queue, block] = await Promise.all([
          perp.getMarket(),
          perp.longSide(),
          perp.shortSide(),
          balanceOf(address),
          positions(),
          perp.getRequests(0, 100_000),
          ethers.provider.getBlockNumber(),
        ]);

        // 1. Every wei the contract holds is a margin balance, in a pot, the margin of a position
        //    that is waiting, the bounty of a request that is waiting, or held to pay for
        //    readings. Checked against storage
        //    and against the view's pending accrual, which only moves wei between the pots.
        expect(held, `${where}: balance != balances + pots + pending margin + bounties (stored)`).to.equal(
          market.totalMarginBalance +
            long.pot +
            short.pot +
            market.pendingMargin +
            market.readingPot +
            BigInt(queue.length) * p.executionBounty,
        );
        expect(market.longPot + market.shortPot, `${where}: accrual created or destroyed wei`).to.equal(
          long.pot + short.pot,
        );

        // 1b. The index is the mean of the readings the contract's own events record for the
        //     buckets of the window, with the one a call in this block would add; and there is
        //     an index exactly when there are enough of them.
        //
        // 1c. The readings pot, from the events alone: every request ever queued filled it to
        //     the readings of a notice and a window, whoever funded it added to it, and every
        //     reading took a bounty from it, or what was left. A reading taken while a request was still waiting out its
        //     notice was paid in full.
        for (const log of await perp.queryFilter("*", scanned + 1, block)) {
          const name = log.fragment?.name;
          if (name === "PositionRequested" || name === "CloseRequested") {
            if (pot < fee) pot = fee;
            const due = name === "PositionRequested" ? log.args.activeFromBlock : log.args.closeFromBlock;
            if (due > lastDue) lastDue = due;
          }
          if (name === "ReadingsFunded") pot += log.args.amount;
          if (name !== "DifficultyRead") continue;
          readings.set(log.args.bucket, log.args.difficulty);
          const paid = pot < p.readingBounty ? pot : p.readingBounty;
          expect(log.args.paid, `${where}: reading of bucket ${log.args.bucket} paid`).to.equal(paid);
          if (lastDue >= BigInt(log.blockNumber)) {
            expect(paid, `${where}: a reading inside a notice was not paid in full`).to.equal(p.readingBounty);
            if (paid > 0n) covered++;
          }
          pot -= paid;
        }
        scanned = block;
        expect(market.readingPot, `${where}: readings pot`).to.equal(pot);
        expect(await perp.readingPot(), `${where}: readings pot (stored)`).to.equal(pot);
        expect(market.readingDue, `${where}: reading due`).to.equal(
          readings.has(BigInt(block) / p.readingBlocks + 1n) ? 0n : pot < p.readingBounty ? pot : p.readingBounty,
        );
        const bucket = BigInt(block) / p.readingBlocks + 1n;
        const inWindow = [...readings].filter(([b]) => b <= bucket && b + p.windowReadings > bucket).map(([, d]) => d);
        if (!readings.has(bucket)) inWindow.push(market.difficulty);
        expect(market.readings, `${where}: readings in the window`).to.equal(BigInt(inWindow.length));
        expect(market.ready, `${where}: ready`).to.equal(BigInt(inWindow.length) >= p.minReadings);
        if (market.ready) {
          expect(market.index, `${where}: index is not the mean of the readings`).to.equal(
            meanHashprice(blockReward(BigInt(block), p.eraLength), inWindow, p.unitHashrate),
          );
          ready++;
        } else {
          // The last index there was, at this block's reward.
          expect(market.index, `${where}: index moved without readings`).to.equal(
            indexAt(blockReward(BigInt(block), p.eraLength), await perp.lastInverse(), p.unitHashrate),
          );
          notReady++;
        }

        // 2. The total of margin balances matches the accounts.
        let balances = 0n;
        for (const s of signers) balances += await perp.marginBalance(s.address);
        expect(balances, `${where}: totalMarginBalance drift`).to.equal(market.totalMarginBalance);

        // 3. Open interest, what is waiting and the position list agree with the positions.
        expect(all.length, `${where}: position count`).to.equal(Number(market.positionCount));
        expect(new Set(all.map((v) => v.id)).size, `${where}: duplicate id in the list`).to.equal(all.length);
        const sum = {
          long: { size: 0n, equity: 0n, pending: 0n },
          short: { size: 0n, equity: 0n, pending: 0n },
        };
        let pendingMargin = 0n;
        const byId = new Map();
        all.forEach((v, i) => {
          byId.set(v.id, v);
          expect(v.position.listIndex, `${where}: listIndex`).to.equal(BigInt(i));
          const side = v.position.isLong ? sum.long : sum.short;
          expect(v.notional, `${where}: notional`).to.equal((v.position.size * market.index) / WAD);
          expect(v.maintenanceMargin, `${where}: maintenance`).to.equal((v.notional * p.maintenanceMarginRatio) / WAD);
          if (!v.position.active) {
            // Waiting: worth its margin, exposed to nothing, not to be liquidated or closed.
            side.pending += v.position.size;
            pendingMargin += v.position.margin;
            expect(v.equity, `${where}: waiting equity`).to.equal(v.position.margin);
            expect(v.closeValue, `${where}: waiting close value`).to.equal(v.position.margin);
            expect(v.effectiveSize, `${where}: waiting effective size`).to.equal(0n);
            expect(v.liquidatable, `${where}: waiting liquidatable`).to.equal(false);
            expect(v.position.closeFromBlock, `${where}: waiting with a close requested`).to.equal(0n);
            return;
          }
          side.size += v.position.size;
          side.equity += v.equity;
          const pot = v.position.isLong ? market.longPot : market.shortPot;
          // 4. No position can be paid more than its side holds, and never a negative amount.
          expect(v.closeValue, `${where}: closeValue above pot`).to.be.lte(pot);
          expect(v.closeValue, `${where}: closeValue above equity`).to.be.lte(v.equity > 0n ? v.equity : 0n);
          expect(v.effectiveSize, `${where}: effective size above size`).to.be.lte(v.position.size);
          // 6. Margin is measured at the index now, and the view agrees with itself.
          // Below maintenance a position is removed at once if it is below the close-out margin.
          // One that is not closing yet is also removed if it cannot pay for the request that
          // would close it, out of what it would be paid, and still be at that margin. Any
          // other is given notice, once.
          const below = v.equity < v.maintenanceMargin;
          const line = (v.notional * p.closeoutMarginRatio) / WAD;
          const closing = v.position.closeFromBlock !== 0n;
          const cannotPay = v.closeValue < price || v.equity - price < line;
          const closeout = below && (v.equity < line || (!closing && cannotPay));
          expect(v.closeout, `${where}: closeout`).to.equal(closeout);
          // And nothing is, while there is no index.
          expect(v.liquidatable, `${where}: liquidatable`).to.equal(
            market.ready && below && (closeout || v.position.closeFromBlock === 0n),
          );
        });
        expect(sum.long.size, `${where}: long open interest`).to.equal(market.longOpenInterest);
        expect(sum.short.size, `${where}: short open interest`).to.equal(market.shortOpenInterest);
        expect(sum.long.pending, `${where}: long pending`).to.equal(market.longPending);
        expect(sum.short.pending, `${where}: short pending`).to.equal(market.shortPending);
        expect(pendingMargin, `${where}: pending margin`).to.equal(market.pendingMargin);
        expect(market.longOpenInterest + market.longPending, `${where}: long cap`).to.be.lte(p.maxOpenInterest);
        expect(market.shortOpenInterest + market.shortPending, `${where}: short cap`).to.be.lte(p.maxOpenInterest);

        // 7. The queue is in the order the requests fall due, which is the order they were made
        //    in. Each position that is waiting has exactly one request to make it active, each
        //    closing position exactly one to close it, and nothing else is queued but the closes
        //    of positions liquidated meanwhile.
        expect(market.queuedRequests, `${where}: queue length`).to.equal(BigInt(queue.length));
        expect(market.dueRequests, `${where}: requests due`).to.equal(
          BigInt(queue.filter((r) => r.executableFromBlock <= BigInt(block)).length),
        );
        expect(market.nextExecutableFromBlock, `${where}: next due`).to.equal(
          queue.length === 0 ? 0n : queue[0].executableFromBlock,
        );
        const opening = new Set();
        const closing = new Set();
        queue.forEach((r, i) => {
          if (i > 0) {
            expect(r.executableFromBlock, `${where}: queue order`).to.be.gte(queue[i - 1].executableFromBlock);
          }
          expect(r.executableFromBlock, `${where}: due later than a notice from now`).to.be.lte(
            BigInt(block) + p.noticeBlocks,
          );
          const v = byId.get(r.positionId);
          const seen = r.isClose ? closing : opening;
          expect(seen.has(r.positionId), `${where}: request queued twice`).to.equal(false);
          seen.add(r.positionId);
          if (!r.isClose) {
            expect(v?.position.active, `${where}: queued to open but not waiting`).to.equal(false);
            expect(v.position.activeFromBlock, `${where}: active from`).to.equal(r.executableFromBlock);
          } else if (v) {
            expect(v.position.active, `${where}: queued to close but not active`).to.equal(true);
            expect(v.position.closeFromBlock, `${where}: close from`).to.equal(r.executableFromBlock);
          }
        });
        for (const v of all) {
          expect(opening.has(v.id), `${where}: waiting without a request`).to.equal(!v.position.active);
          expect(closing.has(v.id), `${where}: close flag without a request`).to.equal(
            v.position.closeFromBlock !== 0n,
          );
        }

        // 5. A side's positions are together worth no more than its pot, and the gap is dust.
        for (const [label, side, pot] of [
          ["long", sum.long, market.longPot],
          ["short", sum.short, market.shortPot],
        ]) {
          expect(side.equity, `${where}: ${label} equity exceeds pot`).to.be.lte(pot);
          if (side.size > 0n && pot - side.equity > worstDust) worstDust = pot - side.equity;
        }
      }

      await check(0, "deploy");
      for (let step = 1; step <= STEPS; step++) {
        const name = pick(weighted);
        await actions[name]();
        await check(step, name);
      }

      // Wind down: everything can be closed and every balance withdrawn in full.
      await settleQueue(perp, signers[0]);
      for (const view of await positions()) {
        const owner = signers.find((s) => s.address === view.position.owner);
        await (await perp.connect(owner).requestClose(view.id, { value: price })).wait();
      }
      await settleQueue(perp, signers[0]);
      expect(await perp.positionCount()).to.equal(0);
      expect(await perp.queuedRequests()).to.equal(0);
      expect(await perp.pendingMargin()).to.equal(0);
      const potBefore = await perp.readingPot();
      for (const s of signers) {
        const balance = await perp.marginBalance(s.address);
        if (balance > 0n) await (await perp.connect(s).withdraw(balance)).wait();
      }
      const [long, short] = [await perp.longSide(), await perp.shortSide()];
      // A withdrawal that is the first call in its bucket is paid for the reading like any other
      // call, after its balance was read here: that, and nothing else, is still in a balance.
      expect(await perp.totalMarginBalance()).to.equal(potBefore - (await perp.readingPot()));
      expect(long.openInterest + short.openInterest + long.pending + short.pending).to.equal(0);
      // What stays behind is rounding dust in the pots, wei and not coins, and what requests
      // paid for readings nobody has yet taken.
      const residue = await balanceOf(address);
      expect(residue).to.equal(long.pot + short.pot + potBefore);
      expect(residue - potBefore, `seed ${seed}: residue is more than dust`).to.be.lt(10n ** 6n);
      expect(worstDust, `seed ${seed}: pot exceeded position equity by more than dust`).to.be.lt(10n ** 6n);

      if (process.env.HASHPERP_INVARIANT_VERBOSE) {
        console.log(`      seed ${seed}: residue ${residue} wei, worst gap ${worstDust} wei`, counts);
      }
      requested += counts.request || 0;
    });
  }
});

// Nothing takes effect before its notice has run out. So whatever an account does during one
// notice, in whatever order, beside whatever it already holds, it ends that notice with exactly
// what it would have had by doing nothing, less the bounties its requests cost: its exposure to
// the index over those blocks was settled before the first of them.
describe("HashPerp: nothing an account does changes its exposure within the notice (randomised)", function () {
  this.timeout(600_000);
  const COUNT = RUNS * 2;
  let paidRuns = 0;
  let movedRuns = 0;

  after(function () {
    // The runs must have made requests and seen the index move, or they showed nothing.
    if (COUNT < 12) return;
    expect(paidRuns, "runs in which the account paid for a request").to.be.gt(COUNT / 3);
    expect(movedRuns, "runs in which the account's positions gained or lost").to.be.gt(COUNT / 2);
  });

  for (let run = 0; run < COUNT; run++) {
    const seed = FIRST_SEED + run;
    it(`leaves an account what it would have had by doing nothing (seed ${seed})`, async function () {
      const rand = mulberry32(seed * 7919);
      const int = (n) => Math.floor(rand() * n);
      const pick = (list) => list[int(list.length)];
      const sized = (lo, hi) => (UNIT * BigInt(Math.floor((lo + rand() * (hi - lo)) * 1e6))) / 1_000_000n;

      const signers = (await ethers.getSigners()).slice(0, 7);
      for (const s of signers) await setBalance(s.address, 10n ** 27n);
      const [attacker, keeper, ...others] = signers;
      const notice = pick([3n, 8n, 20n]);
      const perp = await deployPerp({
        noticeBlocks: notice,
        executionBounty: pick([0n, 10n ** 15n, 10n ** 16n]),
        fundingIntervalBlocks: pick([20n, 6600n]),
        fundingK: pick([0n, WAD / 8n, 2n * WAD]),
      });
      const p = await paramsOf(perp);

      // A market of other people's positions with the account's own among them, some of them
      // closing and some still waiting when the notice under test begins.
      const positions = 3 + int(5);
      for (let i = 0; i < positions; i++) {
        const own = rand() < 0.4;
        const index = await perp.getIndex();
        const size = sized(0.05, 5);
        const margin = ((size * index) / WAD) * 6n;
        await open(perp, own ? attacker : pick(others), rand() < 0.5, size, { margin, executor: keeper });
      }
      for (const v of await perp.getPositions(0, 1000)) {
        if (rand() < 0.25) {
          const owner = signers.find((s) => s.address === v.position.owner);
          await (await perp.connect(owner).requestClose(v.id, { value: p.executionBounty })).wait();
        }
      }
      for (let i = int(3); i > 0; i--) {
        const index = await perp.getIndex();
        const size = sized(0.05, 5);
        await request(perp, rand() < 0.4 ? attacker : pick(others), rand() < 0.5, size, {
          margin: ((size * index) / WAD) * 6n,
        });
      }
      await (await perp.connect(attacker).deposit({ value: 10n ** 22n })).wait();

      // What the account has: its balance, its positions and the margin of those still waiting.
      const wealth = async () => {
        let total = await perp.marginBalance(attacker.address);
        for (const v of await perp.getPositions(0, 1000)) {
          if (v.position.owner === attacker.address) total += v.equity;
        }
        return total;
      };
      const GAS = { gasLimit: 3_000_000n };
      /** One block: difficulty moves, the keeper executes whatever is due, then `sends`. */
      const block = async (difficulty, sends) => {
        await network.provider.send("evm_setAutomine", [false]);
        const txs = [];
        try {
          txs.push([true, await perp.setDifficulty(difficulty, GAS)]);
          txs.push([true, await perp.connect(keeper).poke(100, GAS)]);
          for (const [mustSucceed, send] of sends) txs.push([mustSucceed, await send()]);
        } finally {
          await network.provider.send("evm_setAutomine", [true]);
        }
        await network.provider.send("evm_mine", []);
        let requests = 0n;
        for (const [mustSucceed, tx] of txs) {
          const receipt = await ethers.provider.getTransactionReceipt(tx.hash);
          if (mustSucceed) expect(receipt.status, `seed ${seed}: a transaction of the block failed`).to.equal(1);
          for (const name of ["PositionRequested", "CloseRequested"]) {
            requests += BigInt(eventsOf(perp, receipt, name).filter((e) => e.args.owner === attacker.address).length);
          }
        }
        return requests;
      };

      // The difficulty of each block of the notice, the same in both runs.
      const path = [];
      let difficulty = DEFAULT_DIFFICULTY;
      for (let i = 0n; i < notice; i++) {
        difficulty = (difficulty * BigInt(940 + int(121))) / 1000n;
        path.push(difficulty);
      }

      // Doing nothing.
      const snapshot = await takeSnapshot();
      const before = await wealth();
      for (const d of path) await block(d, []);
      const idle = await wealth();
      await snapshot.restore();

      // The same blocks with the account doing what it likes in each of them.
      let made = 0n;
      let withdrawn = 0n;
      const closable = (await perp.getPositions(0, 1000))
        .filter((v) => v.position.owner === attacker.address && v.position.active && v.position.closeFromBlock === 0n)
        .map((v) => v.id);
      const own = (await perp.getPositions(0, 1000)).filter((v) => v.position.owner === attacker.address);
      const index = await perp.getIndex();
      for (const d of path) {
        const sends = [];
        for (let i = int(4); i > 0; i--) {
          const roll = rand();
          if (roll < 0.35) {
            const size = sized(0.05, 8);
            const margin = ((size * index) / WAD) * 6n;
            const isLong = rand() < 0.5;
            sends.push([true, () => perp.connect(attacker).requestOpen(isLong, size, margin, GAS)]);
          } else if (roll < 0.55 && closable.length > 0) {
            const id = closable.splice(int(closable.length), 1)[0];
            sends.push([true, () => perp.connect(attacker).requestClose(id, GAS)]);
          } else if (roll < 0.7 && own.length > 0) {
            const id = pick(own).id;
            // A position of the account's own may have closed during the notice.
            sends.push([false, () => perp.connect(attacker).addMargin(id, sized(0.01, 3), GAS)]);
          } else if (roll < 0.8 && own.length > 0) {
            const view = pick(own);
            sends.push([false, () => perp.connect(attacker).removeMargin(view.id, view.position.margin / 20n, GAS)]);
          } else if (roll < 0.9) {
            sends.push([true, () => perp.connect(attacker).poke(int(5), GAS)]);
          } else {
            const out = sized(0.01, 1);
            const back = sized(0.01, 1);
            withdrawn += out - back;
            sends.push([true, () => perp.connect(attacker).withdraw(out, GAS)]);
            sends.push([true, () => perp.connect(attacker).deposit({ value: back, ...GAS })]);
          }
        }
        made += await block(d, sends);
      }
      const busy = await wealth();
      if (made > 0n && p.executionBounty > 0n) paidRuns++;
      if (idle !== before) movedRuns++;
      // The keeper executes every request in both runs, so the account earns no bounty. What it
      // took out of the contract and put back is counted with what it has.
      expect(
        busy + withdrawn,
        `seed ${seed}: the account ended ${busy + withdrawn - idle} wei away from doing nothing`,
      ).to.equal(idle - made * p.executionBounty);
    });
  }
});
