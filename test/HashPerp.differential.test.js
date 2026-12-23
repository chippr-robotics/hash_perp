const { expect } = require("chai");
const { ethers } = require("hardhat");
const { mine, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const { WAD, UNIT, DEFAULT_DIFFICULTY, MAX_UINT, deployPerp, paramsOf } = require("./helpers");
const { Model, ModelRevert } = require("./model");

// Differential test. Random actions run against the contract and against the independent model in
// test/model.js. After every step all stored state, every view and every revert reason must agree
// exactly, to the wei: the contract may not do anything the model does not predict.
//
//   HASHPERP_DIFFERENTIAL_RUNS   number of seeds (default 6)
//   HASHPERP_DIFFERENTIAL_STEPS  actions per seed (default 150)
//   HASHPERP_DIFFERENTIAL_SEED   first seed (default 1)
const RUNS = Number(process.env.HASHPERP_DIFFERENTIAL_RUNS || 6);
const STEPS = Number(process.env.HASHPERP_DIFFERENTIAL_STEPS || 150);
const FIRST_SEED = Number(process.env.HASHPERP_DIFFERENTIAL_SEED || 1);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const isLeveraged = (seed) => seed % 2 === 1;

/** Odd seeds: a leveraged shape that produces bad debt. Even seeds: the deployment shape, or a one-block average. */
function paramsFor(seed) {
  if (isLeveraged(seed)) {
    return {
      emaWindowBlocks: seed % 4 === 1 ? 1n : 5n,
      fundingIntervalBlocks: 10n,
      initialMarginRatio: WAD / 5n,
      maintenanceMarginRatio: WAD / 10n,
      liquidationPenaltyRatio: WAD / 50n,
      premiumScale: WAD / 2n,
      fundingK: 2n * WAD,
      fundingCap: WAD / 10n,
    };
  }
  return seed % 4 === 0
    ? { emaWindowBlocks: 1n, fundingIntervalBlocks: 100n, minNotional: 10n ** 12n }
    : { emaWindowBlocks: 270n, fundingIntervalBlocks: 270n };
}

describe("HashPerp against the model (differential)", function () {
  this.timeout(900_000);
  const totals = { capped: 0, shortfalls: 0, surpluses: 0, liquidations: 0 };

  after(function () {
    if (process.env.HASHPERP_DIFFERENTIAL_VERBOSE) console.log("      unusual paths:", JSON.stringify(totals));
    // With the default seeds the runs must reach liquidation, bad debt and an exhausted pot.
    if (RUNS >= 6 && FIRST_SEED === 1 && STEPS >= 150) {
      expect(totals.liquidations, "liquidations").to.be.gt(5);
      expect(totals.shortfalls, "mutualised shortfalls").to.be.gt(0);
      expect(totals.capped, "capped transfers").to.be.gt(0);
    }
  });

  for (let run = 0; run < RUNS; run++) {
    const seed = FIRST_SEED + run;

    it(`agrees with the model through ${STEPS} random actions (seed ${seed})`, async function () {
      const rand = mulberry32(seed * 7919);
      const int = (n) => Math.floor(rand() * n);
      const pick = (list) => list[int(list.length)];
      const scaled = (value, lo, hi) => (value * BigInt(Math.floor((lo + rand() * (hi - lo)) * 1e6))) / 1_000_000n;

      const actors = (await ethers.getSigners()).slice(1, 6);
      for (const a of actors) await setBalance(a.address, 10n ** 27n);
      const perp = await deployPerp(paramsFor(seed));
      const p = await paramsOf(perp);
      const address = await perp.getAddress();
      let difficulty = DEFAULT_DIFFICULTY;
      let model = new Model(p, BigInt(await ethers.provider.getBlockNumber()), difficulty);
      const counts = {};

      const latest = async () => BigInt(await ethers.provider.getBlockNumber());

      /** Runs one action on both sides and requires the same outcome. */
      async function both(name, apply, send) {
        const ctx = { block: (await latest()) + 1n, difficulty };
        const next = model.clone();
        let expected = null;
        try {
          apply(next, ctx);
        } catch (error) {
          if (!(error instanceof ModelRevert)) throw error;
          expected = error.reason;
        }

        let actual = null;
        try {
          await (await send()).wait();
        } catch (error) {
          const data = error.data ?? error.error?.data;
          const parsed = typeof data === "string" && data.length >= 10 ? perp.interface.parseError(data) : null;
          if (!parsed) throw new Error(`${name} failed without a custom error: ${error.message}`, { cause: error });
          actual = parsed.name;
        }

        expect(actual, `${name}: revert reason`).to.equal(expected);
        // A reverted call is rejected before it is mined, so nothing moves on either side.
        if (expected === null) model = next;
        const key = expected === null ? name : `${name}:${expected}`;
        counts[key] = (counts[key] || 0) + 1;
      }

      async function compare(where) {
        const block = await latest();
        // What the views should show: the stored state brought forward to the latest block.
        const now = model.clone();
        now.accrue(block, difficulty);

        const [ema, lastIndex, lastBlock, total, nextId, long, short, market, balance, views, balances] =
          await Promise.all([
            perp.emaDifficulty(),
            perp.lastIndex(),
            perp.lastAccrualBlock(),
            perp.totalMarginBalance(),
            perp.nextPositionId(),
            perp.longSide(),
            perp.shortSide(),
            perp.getMarket(),
            ethers.provider.getBalance(address),
            perp.getOpenPositions(0, 10_000),
            Promise.all(actors.map((a) => perp.marginBalance(a.address))),
          ]);

        // Stored state.
        expect(ema, `${where}: ema`).to.equal(model.ema);
        expect(lastIndex, `${where}: lastIndex`).to.equal(model.lastIndex);
        expect(lastBlock, `${where}: lastAccrualBlock`).to.equal(model.lastBlock);
        expect(total, `${where}: totalMarginBalance`).to.equal(model.total);
        expect(nextId, `${where}: nextPositionId`).to.equal(model.nextId);
        for (const [name, side, expected] of [
          ["long", long, model.long],
          ["short", short, model.short],
        ]) {
          expect(side.openInterest, `${where}: ${name} open interest`).to.equal(expected.oi);
          expect(side.pot, `${where}: ${name} pot`).to.equal(expected.pot);
          expect(side.acc, `${where}: ${name} accumulator`).to.equal(expected.acc);
        }
        actors.forEach((a, i) => {
          expect(balances[i], `${where}: margin balance ${i}`).to.equal(model.balances.get(a.address) ?? 0n);
        });
        expect(balance, `${where}: contract balance`).to.equal(model.total + model.long.pot + model.short.pot);

        // Views, as of the latest block.
        expect(market.blockNumber, `${where}: view block`).to.equal(block);
        expect(market.index, `${where}: view index`).to.equal(now.lastIndex);
        expect(market.emaDifficulty, `${where}: view ema`).to.equal(now.ema);
        expect(market.mark, `${where}: view mark`).to.equal(now.mark());
        expect(market.fundingRate, `${where}: view funding rate`).to.equal(now.fundingRate());
        expect(market.skew, `${where}: view skew`).to.equal(now.skew());
        expect(market.longPot, `${where}: view long pot`).to.equal(now.long.pot);
        expect(market.shortPot, `${where}: view short pot`).to.equal(now.short.pot);
        expect(market.longOpenInterest, `${where}: view long open interest`).to.equal(now.long.oi);
        expect(market.shortOpenInterest, `${where}: view short open interest`).to.equal(now.short.oi);
        expect(market.openPositionCount, `${where}: view position count`).to.equal(BigInt(now.openIds.length));

        // Positions, in the contract's enumeration order.
        expect(
          views.map((v) => v.id),
          `${where}: open position ids`,
        ).to.deep.equal(model.openIds);
        for (const v of views) {
          const stored = model.positions.get(v.id);
          const pos = now.positions.get(v.id);
          const tag = `${where}: position ${v.id}`;
          expect(v.position.owner, `${tag} owner`).to.equal(stored.owner);
          expect(v.position.isLong, `${tag} side`).to.equal(stored.isLong);
          expect(v.position.size, `${tag} size`).to.equal(stored.size);
          expect(v.position.margin, `${tag} margin`).to.equal(stored.margin);
          expect(v.position.entryAcc, `${tag} entry accumulator`).to.equal(stored.entryAcc);
          expect(v.position.entryNotional, `${tag} entry notional`).to.equal(stored.entryNotional);
          expect(v.equity, `${tag} equity`).to.equal(now.equity(pos));
          expect(v.closeValue, `${tag} close value`).to.equal(now.closeValue(pos));
          expect(v.maintenanceMargin, `${tag} maintenance`).to.equal(now.maintenance(pos));
          expect(v.effectiveSize, `${tag} effective size`).to.equal(now.effectiveSize(pos));
          expect(v.liquidatable, `${tag} liquidatable`).to.equal(now.equity(pos) < now.maintenance(pos));
        }
      }

      /** The index the next transaction will see, by the model. */
      async function nextIndex() {
        const peek = model.clone();
        peek.accrue((await latest()) + 1n, difficulty);
        return peek.lastIndex;
      }

      const randomId = () => {
        if (model.openIds.length === 0 || rand() < 0.05) return model.nextId + 3n; // sometimes unknown
        return pick(model.openIds);
      };

      for (let step = 0; step < STEPS; step++) {
        const who = pick(actors);
        const me = who.address;
        const roll = rand();

        if (roll < 0.22) {
          const index = await nextIndex();
          const isLong = rand() < 0.5;
          const size = rand() < 0.04 ? 10n ** 11n : scaled(UNIT, 0.001, 2);
          const notional = (size * index + WAD - 1n) / WAD;
          const required = (notional * p.initialMarginRatio + WAD - 1n) / WAD;
          // Below, at and above the requirement.
          const margin =
            rand() < 0.1 ? required - 1n : rand() < 0.2 ? required : scaled(required, 1, isLeveraged(seed) ? 1.5 : 3);
          const value = rand() < 0.7 ? margin : 0n;
          const band = rand();
          const [lo, hi] =
            band < 0.1
              ? [index, index]
              : band < 0.15
                ? [index + 1n, MAX_UINT]
                : band < 0.2
                  ? [0n, index - 1n]
                  : [0n, MAX_UINT];
          await both(
            "open",
            (m, ctx) => m.open(ctx, me, isLong, size, margin, lo, hi, value),
            () => perp.connect(who).openPosition(isLong, size, margin, lo, hi, { value }),
          );
        } else if (roll < 0.32) {
          const id = randomId();
          await both(
            "close",
            (m, ctx) => m.close(ctx, me, id),
            () => perp.connect(who).closePosition(id),
          );
        } else if (roll < 0.4) {
          // The owner closes, so positions do not only pile up.
          if (model.openIds.length === 0) continue;
          const id = pick(model.openIds);
          const owner = actors.find((a) => a.address === model.positions.get(id).owner);
          await both(
            "close",
            (m, ctx) => m.close(ctx, owner.address, id),
            () => perp.connect(owner).closePosition(id),
          );
        } else if (roll < 0.5) {
          // Usually aim at a position the model says is liquidatable, if there is one.
          const peek = model.clone();
          peek.accrue((await latest()) + 1n, difficulty);
          const weak = peek.openIds.filter(
            (i) => peek.equity(peek.positions.get(i)) < peek.maintenance(peek.positions.get(i)),
          );
          const id = weak.length > 0 && rand() < 0.7 ? pick(weak) : randomId();
          await both(
            "liquidate",
            (m, ctx) => m.liquidate(ctx, me, id),
            () => perp.connect(who).liquidate(id),
          );
        } else if (roll < 0.58) {
          const id = randomId();
          const amount = rand() < 0.05 ? 0n : scaled(WAD, 0.01, 50);
          const value = rand() < 0.5 ? amount : 0n;
          await both(
            "addMargin",
            (m, ctx) => m.addMargin(ctx, me, id, amount, value),
            () => perp.connect(who).addMargin(id, amount, { value }),
          );
        } else if (roll < 0.66) {
          const id = randomId();
          const pos = model.positions.get(id);
          const amount =
            rand() < 0.05 ? 0n : pos && rand() < 0.5 ? scaled(pos.margin, 0.01, 1.1) : scaled(WAD, 0.01, 50);
          const owner = pos && rand() < 0.8 ? actors.find((a) => a.address === pos.owner) : who;
          await both(
            "removeMargin",
            (m, ctx) => m.removeMargin(ctx, owner.address, id, amount),
            () => perp.connect(owner).removeMargin(id, amount),
          );
        } else if (roll < 0.72) {
          const value = rand() < 0.05 ? 0n : scaled(WAD, 0.1, 500);
          await both(
            "deposit",
            (m, ctx) => m.deposit(ctx, me, value),
            () => perp.connect(who).deposit({ value }),
          );
        } else if (roll < 0.78) {
          const held = model.balances.get(me) ?? 0n;
          const amount = rand() < 0.05 ? 0n : rand() < 0.3 ? held : rand() < 0.5 ? held + 1n : scaled(held, 0, 1);
          await both(
            "withdraw",
            (m, ctx) => m.withdraw(ctx, me, amount),
            () => perp.connect(who).withdraw(amount),
          );
        } else if (roll < 0.82) {
          await both(
            "poke",
            (m, ctx) => m.poke(ctx),
            () => perp.connect(who).poke(),
          );
        } else if (roll < 0.93) {
          // Mostly moderate moves; now and then a violent one, to reach liquidations and bad debt.
          const violent = rand() < (isLeveraged(seed) ? 0.35 : 0.15);
          difficulty = scaled(difficulty, violent ? 0.25 : 0.8, violent ? 4 : 1.25);
          if (difficulty < 10n ** 9n) difficulty = 10n ** 9n;
          await perp.setDifficulty(difficulty);
          counts.difficulty = (counts.difficulty || 0) + 1;
        } else {
          await mine(1 + int(Number(p.fundingIntervalBlocks) * 2));
          counts.mine = (counts.mine || 0) + 1;
        }

        await compare(`seed ${seed} step ${step}`);
      }

      for (const k of Object.keys(totals)) totals[k] += model.stats[k];
      if (process.env.HASHPERP_DIFFERENTIAL_VERBOSE) {
        console.log(`      seed ${seed}:`, JSON.stringify(counts), JSON.stringify(model.stats));
      }
      // The run has to have exercised the mechanism, not only bounced off its guards.
      expect(counts.open || 0, "positions opened").to.be.gt(5);
      expect((counts.close || 0) + (counts.liquidate || 0), "positions closed or liquidated").to.be.gt(2);
    });
  }
});
