const { expect } = require("chai");
const { ethers } = require("hardhat");
const { setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  MAX_UINT,
  deployPerp,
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
  "IndexOutOfRange",
  "IndexUnavailable",
  "NotionalTooSmall",
  "NotLiquidatable",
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
function paramsFor(seed, rand) {
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const leveraged = seed % 2 === 0;
  return {
    emaWindowBlocks: pick([1n, 10n, 270n]),
    fundingIntervalBlocks: pick([1n, 20n, 270n]),
    initialMarginRatio: leveraged ? WAD / 5n : (WAD * 150n) / 100n,
    maintenanceMarginRatio: leveraged ? WAD / 10n : (WAD * 115n) / 100n,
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
      const perp = await deployPerp(paramsFor(seed, rand));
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
          await attempt("open", () =>
            perp.connect(who).openPosition(isLong, size, margin, min, max, { value: margin }),
          );
        },
        async close() {
          const open = await openPositions();
          if (open.length === 0) return;
          const view = pick(open);
          const owner = signers.find((s) => s.address === view.position.owner);
          await attempt("close", () => perp.connect(owner).closePosition(view.id));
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
          expect(v.effectiveSize, `${where}: effective size above size`).to.be.lte(v.position.size);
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
        await (await perp.connect(owner).closePosition(view.id)).wait();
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
