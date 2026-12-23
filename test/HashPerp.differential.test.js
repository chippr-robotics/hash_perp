const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { mine, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const { WAD, UNIT, DEFAULT_DIFFICULTY, MAX_UINT, deployPerp, paramsOf } = require("./helpers");
const { Model, ModelRevert } = require("./model");

// Differential test. Random actions run against the contract and against the independent model in
// test/model.js. After every step all stored state, every view and every revert reason must agree
// exactly, to the wei: the contract may not do anything the model does not predict. About one step
// in five is a burst: several actions mined in one block, in order, so that what one transaction
// leaves behind is what the next one in the same block finds.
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

/**
 * Odd seeds: a leveraged shape that produces bad debt. Even seeds: the deployment shape, or a
 * one-block average. Every third seed crosses an era boundary part way through, and the fee and
 * the open-interest limit vary with the seed.
 */
function paramsFor(seed, block) {
  const common = {
    feeRatio: [0n, WAD / 100n, WAD / 20n][seed % 3],
    // What one sample of difficulty may stand for: a block or two, a few, or any gap at all.
    emaSampleCapBlocks: [2n ** 32n, 2n, 8n, 1n][seed % 4],
    maxOpenInterest: seed % 5 === 0 ? 6n * UNIT : 10n ** 30n,
    ...(seed % 3 === 0 ? { eraLength: block + 90n } : {}),
  };
  if (isLeveraged(seed)) {
    return {
      ...common,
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
    ? { ...common, emaWindowBlocks: 1n, fundingIntervalBlocks: 100n, minNotional: 10n ** 12n }
    : { ...common, emaWindowBlocks: 270n, fundingIntervalBlocks: 270n };
}

describe("HashPerp against the model (differential)", function () {
  this.timeout(900_000);
  const totals = {
    capped: 0,
    shortfalls: 0,
    surpluses: 0,
    liquidations: 0,
    topUps: 0,
    fees: 0,
    splitFees: 0,
    exitFees: 0,
    exitFeesToOwn: 0,
    eras: 0,
    bursts: 0,
    burstReverts: 0,
  };

  after(function () {
    if (process.env.HASHPERP_DIFFERENTIAL_VERBOSE) console.log("      unusual paths:", JSON.stringify(totals));
    // With the default seeds the runs must reach liquidation, bad debt and an exhausted pot.
    if (RUNS >= 6 && FIRST_SEED === 1 && STEPS >= 150) {
      expect(totals.liquidations, "liquidations").to.be.gt(5);
      expect(totals.shortfalls, "mutualised shortfalls").to.be.gt(0);
      expect(totals.capped, "capped transfers").to.be.gt(0);
      expect(totals.topUps, "bounties topped up from a pot").to.be.gt(0);
      expect(totals.fees, "entry fees").to.be.gt(20);
      expect(totals.splitFees, "entry fees split between the sides").to.be.gt(0);
      expect(totals.exitFees, "exit fees").to.be.gt(20);
      expect(totals.exitFeesToOwn, "exit fees paid to the leaver's own side").to.be.gt(0);
      expect(totals.bursts, "blocks with several actions").to.be.gt(50);
      expect(totals.burstReverts, "reverts inside such a block").to.be.gt(5);
      expect(totals.eras, "runs that crossed an era boundary").to.be.gt(0);
    }
  });

  for (let run = 0; run < RUNS; run++) {
    const seed = FIRST_SEED + run;

    it(`agrees with the model through ${STEPS} random actions (seed ${seed})`, async function () {
      const rand = mulberry32(seed * 104729);
      const int = (n) => Math.floor(rand() * n);
      const pick = (list) => list[int(list.length)];
      const scaled = (value, lo, hi) => (value * BigInt(Math.floor((lo + rand() * (hi - lo)) * 1e6))) / 1_000_000n;

      const actors = (await ethers.getSigners()).slice(1, 6);
      for (const a of actors) await setBalance(a.address, 10n ** 27n);
      const perp = await deployPerp(paramsFor(seed, BigInt(await ethers.provider.getBlockNumber())));
      const p = await paramsOf(perp);
      const address = await perp.getAddress();
      let difficulty = DEFAULT_DIFFICULTY;
      let model = new Model(p, BigInt(await ethers.provider.getBlockNumber()), difficulty);
      const counts = {};

      const latest = async () => BigInt(await ethers.provider.getBlockNumber());

      // Inside a burst: the actions sent so far, to be mined together.
      let pending = null;

      /** Runs one action on both sides and requires the same outcome. */
      async function both(name, apply, send) {
        const ctx = { block: (await latest()) + 1n, difficulty };
        if (pending) {
          // Not mined yet: the model moves on at once, so the next action in the block is chosen
          // and predicted against what this one leaves behind.
          const next = model.clone();
          let expected = null;
          try {
            apply(next, ctx);
            model = next;
          } catch (error) {
            if (!(error instanceof ModelRevert)) throw error;
            expected = error.reason;
          }
          pending.push({ name, expected, tx: await send({ gasLimit: 1_500_000n }) });
          return;
        }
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

        // The fee quote, for a size on each side.
        for (const isLong of [true, false]) {
          const quote = await perp.previewEntryFee(isLong, UNIT / 3n);
          const expected = now.entryFee(isLong, UNIT / 3n, difficulty);
          expect(quote.toLongs, `${where}: fee quoted to longs`).to.equal(expected.toLongs);
          expect(quote.toShorts, `${where}: fee quoted to shorts`).to.equal(expected.toShorts);
        }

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
          expect(v.notional, `${tag} notional`).to.equal(now.notional(pos));
          expect(v.closeValue, `${tag} close value`).to.equal(now.closeValue(pos));
          expect(v.exitFee, `${tag} exit fee`).to.equal(now.exitFeeCharged(pos, difficulty));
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

      /** One random action. Inside a burst only the contract's own actions are drawn. */
      async function act() {
        const who = pick(actors);
        const me = who.address;
        const roll = pending ? rand() * 0.82 : rand();

        if (roll < 0.22) {
          const index = await nextIndex();
          const isLong = rand() < 0.5;
          const size = rand() < 0.04 ? 10n ** 11n : scaled(UNIT, 0.001, 2);
          const notional = (size * index + WAD - 1n) / WAD;
          const required = (notional * p.initialMarginRatio + WAD - 1n) / WAD;
          // Below, at and above the requirement.
          const margin =
            rand() < 0.1 ? required - 1n : rand() < 0.2 ? required : scaled(required, 1, isLeveraged(seed) ? 1.3 : 3);
          // The fee is due on top of the margin: sometimes sent, sometimes left to the balance.
          const quote = model.clone();
          quote.accrue((await latest()) + 1n, difficulty);
          const { fee } = quote.entryFee(isLong, size, difficulty);
          const funding = rand();
          const value = funding < 0.6 ? margin + fee : funding < 0.8 ? margin : 0n;
          // At, just under and well above what the model says the fee will be.
          const cap = rand();
          const maxFee = cap < 0.1 && fee > 0n ? fee - 1n : cap < 0.4 ? fee : MAX_UINT;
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
            (m, ctx) => m.open(ctx, me, isLong, size, margin, lo, hi, maxFee, value),
            (o) => perp.connect(who).openPosition(isLong, size, margin, lo, hi, maxFee, { value, ...o }),
          );
        } else if (roll < 0.32) {
          const id = randomId();
          await both(
            "close",
            (m, ctx) => m.close(ctx, me, id),
            (o = {}) => perp.connect(who).closePosition(id, 0, o),
          );
        } else if (roll < 0.4) {
          // The owner closes, so positions do not only pile up.
          if (model.openIds.length === 0) return;
          const id = pick(model.openIds);
          const owner = actors.find((a) => a.address === model.positions.get(id).owner);
          // With a minimum at, above or well below what the model says the close will pay.
          const peek = model.clone();
          peek.accrue((await latest()) + 1n, difficulty);
          const leaving = peek.positions.get(id);
          const worth = peek.closeValue(leaving) - peek.exitFeeCharged(leaving, difficulty);
          const bound = rand();
          const minPaid = bound < 0.15 ? worth + 1n : bound < 0.5 ? worth : 0n;
          await both(
            "close",
            (m, ctx) => m.close(ctx, owner.address, id, minPaid),
            (o = {}) => perp.connect(owner).closePosition(id, minPaid, o),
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
            (o = {}) => perp.connect(who).liquidate(id, o),
          );
        } else if (roll < 0.58) {
          const id = randomId();
          const amount = rand() < 0.05 ? 0n : scaled(WAD, 0.01, 50);
          const value = rand() < 0.5 ? amount : 0n;
          await both(
            "addMargin",
            (m, ctx) => m.addMargin(ctx, me, id, amount, value),
            (o) => perp.connect(who).addMargin(id, amount, { value, ...o }),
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
            (o = {}) => perp.connect(owner).removeMargin(id, amount, o),
          );
        } else if (roll < 0.72) {
          const value = rand() < 0.05 ? 0n : scaled(WAD, 0.1, 500);
          await both(
            "deposit",
            (m, ctx) => m.deposit(ctx, me, value),
            (o) => perp.connect(who).deposit({ value, ...o }),
          );
        } else if (roll < 0.78) {
          const held = model.balances.get(me) ?? 0n;
          const amount = rand() < 0.05 ? 0n : rand() < 0.3 ? held : rand() < 0.5 ? held + 1n : scaled(held, 0, 1);
          await both(
            "withdraw",
            (m, ctx) => m.withdraw(ctx, me, amount),
            (o = {}) => perp.connect(who).withdraw(amount, o),
          );
        } else if (roll < 0.82) {
          await both(
            "poke",
            (m, ctx) => m.poke(ctx),
            (o = {}) => perp.connect(who).poke(o),
          );
        } else if (roll < 0.93) {
          // Mostly moderate moves; now and then a violent one, to reach liquidations and bad debt.
          const violent = rand() < (isLeveraged(seed) ? 0.45 : 0.15);
          difficulty = scaled(difficulty, violent ? 0.25 : 0.8, violent ? 4 : 1.25);
          if (difficulty < 10n ** 9n) difficulty = 10n ** 9n;
          await perp.setDifficulty(difficulty);
          counts.difficulty = (counts.difficulty || 0) + 1;
        } else {
          await mine(1 + int(Number(p.fundingIntervalBlocks) * 2));
          counts.mine = (counts.mine || 0) + 1;
        }
      }

      /** Several actions in one block. Each must end as the model says: mined, or reverted. */
      async function burst() {
        await network.provider.send("evm_setAutomine", [false]);
        pending = [];
        let sent;
        try {
          const actions = 2 + int(3);
          for (let i = 0; i < actions; i++) await act();
        } finally {
          sent = pending;
          pending = null;
          await network.provider.send("evm_setAutomine", [true]);
        }
        await mine(1);
        for (const [i, { name, expected, tx }] of sent.entries()) {
          const receipt = await ethers.provider.getTransactionReceipt(tx.hash);
          const tag = `burst action ${i} (${name}, model: ${expected ?? "ok"})`;
          expect(BigInt(receipt.blockNumber), `${tag}: block`).to.equal(await latest());
          expect(receipt.index, `${tag}: order in the block`).to.equal(i);
          expect(receipt.status, `${tag}: status`).to.equal(expected === null ? 1 : 0);
          const key = expected === null ? name : `${name}:${expected}`;
          counts[key] = (counts[key] || 0) + 1;
          if (expected !== null) totals.burstReverts++;
        }
        if (sent.length > 1) totals.bursts++;
      }

      for (let step = 0; step < STEPS; step++) {
        if (rand() < 0.2) await burst();
        else await act();
        await compare(`seed ${seed} step ${step}`);
      }

      for (const k of Object.keys(model.stats)) totals[k] += model.stats[k];
      if ((await latest()) > p.eraLength) totals.eras++;
      if (process.env.HASHPERP_DIFFERENTIAL_VERBOSE) {
        console.log(`      seed ${seed}:`, JSON.stringify(counts), JSON.stringify(model.stats));
      }
      // The run has to have exercised the mechanism, not only bounced off its guards.
      expect(counts.open || 0, "positions opened").to.be.gt(5);
      expect((counts.close || 0) + (counts.liquidate || 0), "positions closed or liquidated").to.be.gt(2);
    });
  }
});
