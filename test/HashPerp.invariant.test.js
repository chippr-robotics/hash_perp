const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { setBalance, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  MAX_UINT,
  deployPerp,
  open,
  initialMargin,
  paramsOf,
  balanceOf,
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
  "FeeAboveMaximum",
  "IndexOutOfRange",
  "IndexUnavailable",
  "NotionalTooSmall",
  "NotLiquidatable",
  "OpenInterestCap",
  "SidePotTooSmall",
  "SizeTooSmall",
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
  return {
    // Every third seed crosses an era boundary part way through.
    ...(seed % 3 === 0 ? { eraLength: block + 400n } : {}),
    feeRatio: pick([0n, WAD / 100n, WAD / 10n]),
    maxOpenInterest: pick([10n ** 30n, 10n ** 30n, 500n * UNIT]),
    emaWindowBlocks: pick([1n, 10n, 270n]),
    emaSampleCapBlocks: pick([1n, 4n, 32n, 2n ** 32n]),
    fundingIntervalBlocks: pick([1n, 20n, 270n]),
    initialMarginRatio: leveraged ? WAD / 5n : (WAD * 150n) / 100n,
    maintenanceMarginRatio: leveraged ? WAD / 10n : (WAD * 85n) / 100n,
    liquidationPenaltyRatio: leveraged ? WAD / 50n : WAD / 20n,
    premiumScale: pick([0n, WAD / 10n, WAD / 2n]),
    fundingK: pick([0n, WAD / 8n, 2n * WAD]),
    fundingCap: pick([WAD / 100n, WAD / 10n]),
    minNotional: 10n ** 12n,
  };
}

describe("HashPerp invariants (randomised)", function () {
  this.timeout(600_000);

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
      const address = await perp.getAddress();
      let difficulty = DEFAULT_DIFFICULTY;
      let worstDust = 0n;
      const counts = {};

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

      async function openPositions() {
        const count = Number(await perp.openPositionCount());
        return count === 0 ? [] : perp.getOpenPositions(0, count);
      }

      const actions = {
        async deposit() {
          const who = pick(signers);
          await attempt("deposit", () => perp.connect(who).deposit({ value: amount(50) }));
        },
        async withdraw() {
          const who = pick(signers);
          const balance = await perp.marginBalance(who.address);
          const value = rand() < 0.2 ? balance + 1n : (balance * BigInt(int(101))) / 100n;
          await attempt("withdraw", () => perp.connect(who).withdraw(value));
        },
        async open() {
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
          // Occasionally a band that the next block may or may not fall inside.
          const [min, max] = rand() < 0.1 ? [index, index] : [0n, MAX_UINT];
          // Usually with the quoted fee and some room on top; sometimes with neither, which fails
          // unless the balance has it or the fee came in at the quote.
          const [toLongs, toShorts] = await perp.previewEntryFee(isLong, size);
          const quote = toLongs + toShorts;
          const generous = rand() < 0.9;
          const value = margin + (generous ? quote * 2n : 0n);
          const maxFee = generous ? MAX_UINT : quote;
          await attempt("open", () =>
            perp.connect(who).openPosition(isLong, size, margin, min, max, maxFee, { value }),
          );
        },
        async close() {
          const open = await openPositions();
          if (open.length === 0) return;
          const view = pick(open);
          const owner = signers.find((s) => s.address === view.position.owner);
          await attempt("close", () => perp.connect(owner).closePosition(view.id, 0));
        },
        async addMargin() {
          const open = await openPositions();
          if (open.length === 0) return;
          const view = pick(open);
          const owner = signers.find((s) => s.address === view.position.owner);
          const value = amount(5);
          await attempt("addMargin", () => perp.connect(owner).addMargin(view.id, value, { value }));
        },
        async removeMargin() {
          const open = await openPositions();
          if (open.length === 0) return;
          const view = pick(open);
          const owner = signers.find((s) => s.address === view.position.owner);
          const value = (view.position.margin * BigInt(int(60) + 1)) / 100n;
          await attempt("removeMargin", () => perp.connect(owner).removeMargin(view.id, value));
        },
        async liquidate() {
          const open = await openPositions();
          if (open.length === 0) return;
          // Prefer positions the view says are liquidatable; sometimes try a healthy one.
          const weak = open.filter((v) => v.liquidatable);
          const view = weak.length > 0 && rand() < 0.9 ? pick(weak) : pick(open);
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
        async poke() {
          // Never allowed to revert.
          await (await perp.poke()).wait();
          counts.poke = (counts.poke || 0) + 1;
        },
      };
      const weighted = [
        ["deposit", 4],
        ["withdraw", 4],
        ["open", 22],
        ["close", 10],
        ["addMargin", 5],
        ["removeMargin", 7],
        ["liquidate", 14],
        ["moveDifficulty", 16],
        ["wait", 10],
        ["poke", 8],
      ].flatMap(([name, weight]) => Array(weight).fill(name));

      async function check(step, name) {
        const where = `seed ${seed} step ${step} after ${name}`;
        const [market, long, short, held, open] = await Promise.all([
          perp.getMarket(),
          perp.longSide(),
          perp.shortSide(),
          balanceOf(address),
          openPositions(),
        ]);

        // 1. Every wei the contract holds is a margin balance or in a pot. Checked against storage
        //    and against the view's pending accrual, which only moves wei between the pots.
        expect(held, `${where}: balance != balances + pots (stored)`).to.equal(
          market.totalMarginBalance + long.pot + short.pot,
        );
        expect(market.longPot + market.shortPot, `${where}: accrual created or destroyed wei`).to.equal(
          long.pot + short.pot,
        );

        // 2. The total of margin balances matches the accounts.
        let balances = 0n;
        for (const s of signers) balances += await perp.marginBalance(s.address);
        expect(balances, `${where}: totalMarginBalance drift`).to.equal(market.totalMarginBalance);

        // 3. Open interest and the open list agree with the positions.
        expect(open.length, `${where}: open count`).to.equal(Number(market.openPositionCount));
        expect(new Set(open.map((v) => v.id)).size, `${where}: duplicate id in open list`).to.equal(open.length);
        const sum = { long: { size: 0n, equity: 0n }, short: { size: 0n, equity: 0n } };
        open.forEach((v, i) => {
          expect(v.position.listIndex, `${where}: listIndex`).to.equal(BigInt(i));
          const side = v.position.isLong ? sum.long : sum.short;
          side.size += v.position.size;
          side.equity += v.equity;
          const pot = v.position.isLong ? market.longPot : market.shortPot;
          // 4. No position can be paid more than its side holds, and never a negative amount.
          expect(v.closeValue, `${where}: closeValue above pot`).to.be.lte(pot);
          expect(v.closeValue, `${where}: closeValue above equity`).to.be.lte(v.equity > 0n ? v.equity : 0n);
          expect(v.exitFee, `${where}: exit fee above closeValue`).to.be.lte(v.closeValue);
          if (v.effectiveSize === 0n) expect(v.exitFee, `${where}: exit fee without exposure`).to.equal(0n);
          expect(v.effectiveSize, `${where}: effective size above size`).to.be.lte(v.position.size);
          // 6. Margin is measured at the index now, and the view agrees with itself.
          expect(v.notional, `${where}: notional`).to.equal((v.position.size * market.index) / WAD);
          expect(v.maintenanceMargin, `${where}: maintenance`).to.equal((v.notional * p.maintenanceMarginRatio) / WAD);
          expect(v.liquidatable, `${where}: liquidatable`).to.equal(v.equity < v.maintenanceMargin);
        });
        expect(sum.long.size, `${where}: long open interest`).to.equal(market.longOpenInterest);
        expect(sum.short.size, `${where}: short open interest`).to.equal(market.shortOpenInterest);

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
      await (await perp.poke()).wait();
      for (const view of await openPositions()) {
        const owner = signers.find((s) => s.address === view.position.owner);
        await (await perp.connect(owner).closePosition(view.id, 0)).wait();
      }
      expect(await perp.openPositionCount()).to.equal(0);
      for (const s of signers) {
        const balance = await perp.marginBalance(s.address);
        if (balance > 0n) await (await perp.connect(s).withdraw(balance)).wait();
      }
      const [long, short] = [await perp.longSide(), await perp.shortSide()];
      expect(await perp.totalMarginBalance()).to.equal(0);
      expect(long.openInterest + short.openInterest).to.equal(0);
      // What stays behind is rounding dust in the pots: wei, not coins.
      const residue = await balanceOf(address);
      expect(residue).to.equal(long.pot + short.pot);
      expect(residue, `seed ${seed}: residue is more than dust`).to.be.lt(10n ** 6n);
      expect(worstDust, `seed ${seed}: pot exceeded position equity by more than dust`).to.be.lt(10n ** 6n);

      if (process.env.HASHPERP_INVARIANT_VERBOSE) {
        console.log(`      seed ${seed}: residue ${residue} wei, worst gap ${worstDust} wei`, counts);
      }
      // The run must actually have traded and liquidated, or it proved nothing.
      expect(counts.open || 0, `seed ${seed}: no position was opened`).to.be.gt(5);
    });
  }
});

// Fees are paid for exposure, to whoever gives it up or takes it on. So nothing an account does
// inside one block, where nothing is carried, can leave it better off: whatever it opens and
// closes, in whatever order, beside whatever it already holds, it ends the block with no more
// than if it had done nothing.
describe("HashPerp: nothing to gain inside a block (randomised)", function () {
  this.timeout(600_000);
  const COUNT = RUNS * 2;
  let losses = 0;
  let leads = 0;

  after(function () {
    // The runs must have paid fees and met a lead, or they showed nothing.
    if (COUNT < 12) return;
    expect(losses, "runs in which the account paid a fee").to.be.gt(COUNT / 2);
    expect(leads, "runs with a lead in the block").to.be.gt(COUNT / 2);
  });

  for (let run = 0; run < COUNT; run++) {
    const seed = FIRST_SEED + run;
    it(`leaves an account no better off for what it does in one block (seed ${seed})`, async function () {
      const rand = mulberry32(seed * 7919);
      const int = (n) => Math.floor(rand() * n);
      const pick = (list) => list[int(list.length)];
      const sized = (lo, hi) => (UNIT * BigInt(Math.floor((lo + rand() * (hi - lo)) * 1e6))) / 1_000_000n;

      const signers = (await ethers.getSigners()).slice(0, 7);
      for (const s of signers) await setBalance(s.address, 10n ** 27n);
      const [attacker, keeper, ...others] = signers;
      const perp = await deployPerp({
        feeRatio: pick([WAD / 200n, WAD / 100n, WAD / 20n]),
        emaWindowBlocks: pick([20n, 270n]),
        emaSampleCapBlocks: pick([1n, 8n, 2n ** 32n]),
        fundingIntervalBlocks: pick([20n, 6600n]),
        fundingK: pick([0n, WAD / 8n]),
      });

      // A market of other people's positions, the account's own among them, and a difficulty
      // that has left the average behind in one direction or the other.
      const held = [];
      const positions = 3 + int(5);
      for (let i = 0; i < positions; i++) {
        const own = rand() < 0.3;
        const index = await perp.getIndex();
        const size = sized(0.05, 5);
        const margin = ((size * index) / WAD) * 4n;
        const opened = await open(perp, own ? attacker : pick(others), rand() < 0.5, size, { margin });
        if (own) held.push(opened.id);
        if (rand() < 0.3) await perp.setDifficulty((DEFAULT_DIFFICULTY * BigInt(70 + int(70))) / 100n);
      }
      for (let i = int(4); i > 0; i--) await (await perp.connect(keeper).poke()).wait();
      const moved = (DEFAULT_DIFFICULTY * BigInt(60 + int(90))) / 100n;
      await perp.setDifficulty(moved);
      await (await perp.connect(attacker).deposit({ value: 10n ** 24n })).wait();

      const wealth = async () => {
        let total = await perp.marginBalance(attacker.address);
        for (const v of await perp.getOpenPositions(0, 1000)) {
          if (v.position.owner === attacker.address && v.equity > 0n) total += v.equity;
        }
        return total;
      };
      const inOneBlock = async (sends) => {
        await network.provider.send("evm_setAutomine", [false]);
        const txs = [];
        try {
          for (const send of sends) txs.push(await send());
        } finally {
          await network.provider.send("evm_setAutomine", [true]);
        }
        await network.provider.send("evm_mine", []);
        for (const tx of txs) {
          const receipt = await ethers.provider.getTransactionReceipt(tx.hash);
          expect(receipt.status, `seed ${seed}: a transaction of the block failed`).to.equal(1);
        }
      };
      const GAS = { gasLimit: 1_500_000n };
      const touch = () => perp.connect(keeper).poke(GAS);

      // The block with nothing in it but the keeper's call.
      const snapshot = await takeSnapshot();
      await inOneBlock([touch]);
      const idle = await wealth();
      const market = await perp.getMarket();
      if (market.emaDifficulty !== moved) leads++;
      await snapshot.restore();

      // The same block with the account's calls behind the keeper's.
      let nextId = await perp.nextPositionId();
      const closable = [...held];
      const sends = [touch];
      const actions = 2 + int(5);
      for (let i = 0; i < actions; i++) {
        if (closable.length > 0 && rand() < 0.45) {
          const id = closable.splice(int(closable.length), 1)[0];
          sends.push(() => perp.connect(attacker).closePosition(id, 0, GAS));
        } else {
          const size = sized(0.05, 8);
          const margin = (size * market.index * 4n) / WAD;
          const isLong = rand() < 0.5;
          sends.push(() => perp.connect(attacker).openPosition(isLong, size, margin, 0, MAX_UINT, MAX_UINT, GAS));
          closable.push(nextId++);
        }
      }
      await inOneBlock(sends);
      const busy = await wealth();

      // A wei or two of rounding a position, in the pots' favour and not always in the account's.
      expect(busy, `seed ${seed}: the account gained ${busy - idle} wei inside a block`).to.be.lte(idle + 20n);
      if (busy < idle - 1000n) losses++;
    });
  }
});
