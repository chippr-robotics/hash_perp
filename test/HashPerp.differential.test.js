const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { mine, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  deployPerp,
  paramsOf,
  hashprice,
  blockReward,
  requestPrice,
} = require("./helpers");
const { Model, ModelRevert } = require("./model");

// Differential test. Random actions run against the contract and against the independent model in
// test/model.js. After every step all stored state, every view and every revert reason must agree
// exactly, to the wei: the contract may not do anything the model does not predict. About one step
// in five is a burst: several actions mined in one block, in order, so that what one transaction
// leaves behind is what the next one in the same block finds.
//
// The whole of it runs twice: once as a market on a chain, and once over fewer seeds with larger
// windows and with difficulty as small and as large as a word holds, zero included.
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

const EXTREMES = [0n, 0n, 0n, 1n, 1n << 64n, 1n << 128n, 1n << 161n, (1n << 161n) + 2n, 1n << 200n, (1n << 256n) - 1n];

/**
 * Odd seeds: a leveraged shape that produces bad debt. Even seeds: the deployment shape. Every
 * third seed crosses an era boundary part way through, and the notice, the index's window, the
 * bounty and the open-interest limit vary with the seed.
 */
function paramsFor(seed, block, extreme) {
  const shape = extreme ? seed % 6 : seed % 4;
  const common = {
    // A notice of one block, a few, and more than most gaps between actions.
    noticeBlocks: [1n, 3n, 12n, 40n, 64n, 70n][shape],
    // The index of one block; a mean of three blocks that needs one; of five buckets of two
    // blocks that needs three; of eight buckets of four that needs three. After a long gap the
    // last two have no index until enough calls have been made. The extreme runs add the
    // deployment's 24 of 32 and a window of 64.
    readingBlocks: [1n, 1n, 2n, 4n, 2n, 1n][shape],
    windowReadings: [1n, 3n, 5n, 8n, 32n, 64n][shape],
    minReadings: [1n, 1n, 3n, 3n, 24n, 2n][shape],
    executionBounty: [10n ** 15n, 0n, 10n ** 13n][seed % 3],
    // Readings paid for, mostly; one seed in five as v0.4.0 was first written, unpaid.
    readingBounty: [10n ** 12n, 0n, 10n ** 11n, 3n * 10n ** 12n, 10n ** 10n][seed % 5],
    maxOpenInterest: seed % 5 === 0 ? 6n * UNIT : 10n ** 30n,
    ...(seed % 3 === 0 ? { eraLength: block + 90n } : {}),
  };
  if (isLeveraged(seed)) {
    return {
      ...common,
      fundingIntervalBlocks: 10n,
      initialMarginRatio: WAD / 5n,
      maintenanceMarginRatio: WAD / 10n,
      // Just under maintenance (with the long notice, so that positions are removed while their
      // close waits), at the penalty, and between: a liquidation gives notice in some runs and
      // removes in others.
      closeoutMarginRatio: seed % 8 === 3 ? WAD / 10n - 1n : seed % 8 === 1 ? WAD / 25n : WAD / 50n,
      liquidationPenaltyRatio: WAD / 50n,
      premiumScale: WAD / 2n,
      fundingK: 2n * WAD,
      fundingCap: WAD / 10n,
    };
  }
  return seed % 4 === 0
    ? { ...common, fundingIntervalBlocks: 100n, minNotional: 10n ** 12n }
    : { ...common, fundingIntervalBlocks: 270n };
}

function suite(title, extreme) {
  const runs = extreme ? Math.max(2, Math.ceil(RUNS / 2)) : RUNS;

  describe(title, function () {
    this.timeout(900_000);
    const totals = {
      readings: 0,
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
      eras: 0,
      bursts: 0,
      burstReverts: 0,
    };

    after(function () {
      if (process.env.HASHPERP_DIFFERENTIAL_VERBOSE) console.log("      unusual paths:", JSON.stringify(totals));
      // With the default seeds the runs must reach liquidation, bad debt and an exhausted pot.
      if (!extreme && RUNS >= 6 && FIRST_SEED === 1 && STEPS >= 150) {
        expect(totals.liquidations, "positions removed below their close-out margin").to.be.gt(5);
        expect(totals.notices, "positions given notice below maintenance").to.be.gt(5);
        expect(totals.shortfalls, "mutualised shortfalls").to.be.gt(0);
        expect(totals.capped, "capped transfers").to.be.gt(0);
        expect(totals.topUps, "bounties topped up from a pot").to.be.gt(0);
        expect(totals.activations, "positions made active").to.be.gt(50);
        expect(totals.closes, "closes executed").to.be.gt(20);
        expect(totals.bursts, "blocks with several actions").to.be.gt(50);
        expect(totals.burstReverts, "reverts inside such a block").to.be.gt(5);
        expect(totals.eras, "runs that crossed an era boundary").to.be.gt(0);
        expect(totals.readings, "readings taken").to.be.gt(200);
        expect(totals.paidReadings, "readings paid for").to.be.gt(50);
        expect(totals.fills, "requests that paid for part of a full pot").to.be.gt(20);
        expect(totals.notReady, "calls that found too few readings for an index").to.be.gt(20);
      }
      // A position removed while its close waited needs a longer run: the pipeline's, not the default.
      if (!extreme && RUNS >= 12 && FIRST_SEED === 1 && STEPS >= 200) {
        expect(totals.staleCloses, "closes of positions removed while they waited").to.be.gt(0);
        expect(totals.shortNotices, "notices that paid less than the penalty").to.be.gt(0);
      }
    });

    for (let run = 0; run < runs; run++) {
      const seed = FIRST_SEED + run;

      it(`agrees with the model through ${STEPS} random actions (seed ${seed})`, async function () {
        const rand = mulberry32(seed * 104729);
        const int = (n) => Math.floor(rand() * n);
        const pick = (list) => list[int(list.length)];
        const scaled = (value, lo, hi) => (value * BigInt(Math.floor((lo + rand() * (hi - lo)) * 1e6))) / 1_000_000n;

        const actors = (await ethers.getSigners()).slice(1, 6);
        for (const a of actors) await setBalance(a.address, 10n ** 27n);
        const perp = await deployPerp(paramsFor(seed, BigInt(await ethers.provider.getBlockNumber()), extreme));
        const p = await paramsOf(perp);
        const price = requestPrice(p);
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
          const now = model.view(block, difficulty);

          const [
            stored,
            lastIndex,
            lastBlock,
            total,
            nextId,
            nextRequest,
            pendingMargin,
            readingPot,
            long,
            short,
            market,
            balance,
            views,
            requests,
            balances,
          ] = await Promise.all([
            perp.lastInverse(),
            perp.lastIndex(),
            perp.lastAccrualBlock(),
            perp.totalMarginBalance(),
            perp.nextPositionId(),
            perp.nextRequest(),
            perp.pendingMargin(),
            perp.readingPot(),
            perp.longSide(),
            perp.shortSide(),
            perp.getMarket(),
            ethers.provider.getBalance(address),
            perp.getPositions(0, 10_000),
            perp.getRequests(0, 10_000),
            Promise.all(actors.map((a) => perp.marginBalance(a.address))),
          ]);

          // Stored state.
          expect(stored, `${where}: mean of the readings`).to.equal(model.inverse);
          expect(lastIndex, `${where}: lastIndex`).to.equal(model.lastIndex);
          expect(lastBlock, `${where}: lastAccrualBlock`).to.equal(model.lastBlock);
          expect(total, `${where}: totalMarginBalance`).to.equal(model.total);
          expect(nextId, `${where}: nextPositionId`).to.equal(model.nextId);
          expect(nextRequest, `${where}: nextRequest`).to.equal(model.executed);
          expect(pendingMargin, `${where}: pendingMargin`).to.equal(model.pendingMargin);
          expect(readingPot, `${where}: readingPot`).to.equal(model.readingPot);
          for (const [name, side, expected] of [
            ["long", long, model.long],
            ["short", short, model.short],
          ]) {
            expect(side.openInterest, `${where}: ${name} open interest`).to.equal(expected.oi);
            expect(side.pending, `${where}: ${name} pending`).to.equal(expected.pending);
            expect(side.pot, `${where}: ${name} pot`).to.equal(expected.pot);
            expect(side.acc, `${where}: ${name} accumulator`).to.equal(expected.acc);
          }
          actors.forEach((a, i) => {
            expect(balances[i], `${where}: margin balance ${i}`).to.equal(model.balances.get(a.address) ?? 0n);
          });
          // Everything the contract holds is owed to somebody, and the reverse.
          expect(balance, `${where}: contract balance`).to.equal(model.liabilities());

          // The queue, oldest first.
          expect(
            requests.map((r) => [r.positionId, r.executableFromBlock, r.isClose]),
            `${where}: queued requests`,
          ).to.deep.equal(model.requests.map((r) => [r.id, r.from, r.isClose]));

          // Views, as of the latest block.
          expect(market.blockNumber, `${where}: view block`).to.equal(block);
          expect(market.index, `${where}: view index`).to.equal(now.lastIndex);
          expect(market.difficulty, `${where}: view difficulty`).to.equal(difficulty);
          expect(market.spotIndex, `${where}: view index at this block alone`).to.equal(
            hashprice(blockReward(block, p.eraLength), difficulty, p.unitHashrate),
          );
          expect(market.readings, `${where}: view readings`).to.equal(BigInt(now.window(block).length));
          expect(market.ready, `${where}: view ready`).to.equal(now.ready(block));
          expect(market.mark, `${where}: view mark`).to.equal(now.mark());
          expect(market.fundingRate, `${where}: view funding rate`).to.equal(now.fundingRate());
          expect(market.skew, `${where}: view skew`).to.equal(now.skew());
          expect(market.longPot, `${where}: view long pot`).to.equal(now.long.pot);
          expect(market.shortPot, `${where}: view short pot`).to.equal(now.short.pot);
          expect(market.longOpenInterest, `${where}: view long open interest`).to.equal(now.long.oi);
          expect(market.shortOpenInterest, `${where}: view short open interest`).to.equal(now.short.oi);
          expect(market.longPending, `${where}: view long pending`).to.equal(now.long.pending);
          expect(market.shortPending, `${where}: view short pending`).to.equal(now.short.pending);
          expect(market.pendingMargin, `${where}: view pending margin`).to.equal(now.pendingMargin);
          expect(market.readingPot, `${where}: view readings pot`).to.equal(now.readingPot);
          expect(market.readingDue, `${where}: view reading due`).to.equal(now.readingDue);
          expect(market.requestPrice, `${where}: view price of a request`).to.equal(now.requestPrice());
          expect(market.positionCount, `${where}: view position count`).to.equal(BigInt(now.ids.length));
          expect(market.queuedRequests, `${where}: view queue length`).to.equal(BigInt(now.requests.length));
          expect(market.dueRequests, `${where}: view requests due`).to.equal(now.due(block));
          expect(market.nextExecutableFromBlock, `${where}: view next due block`).to.equal(now.requests[0]?.from ?? 0n);

          // Positions, in the contract's enumeration order.
          expect(
            views.map((v) => v.id),
            `${where}: position ids`,
          ).to.deep.equal(model.ids);
          for (const [slot, v] of views.entries()) {
            const pos = now.positions.get(v.id);
            const tag = `${where}: position ${v.id}`;
            expect(v.position.owner, `${tag} owner`).to.equal(pos.owner);
            expect(v.position.isLong, `${tag} side`).to.equal(pos.isLong);
            expect(v.position.active, `${tag} active`).to.equal(pos.active);
            expect(v.position.listIndex, `${tag} list index`).to.equal(BigInt(slot));
            expect(v.position.size, `${tag} size`).to.equal(pos.size);
            expect(v.position.margin, `${tag} margin`).to.equal(pos.margin);
            expect(v.position.entryAcc, `${tag} entry accumulator`).to.equal(pos.entryAcc);
            expect(v.position.activeFromBlock, `${tag} active from`).to.equal(pos.activeFrom);
            expect(v.position.closeFromBlock, `${tag} close from`).to.equal(pos.closeFrom);
            expect(v.equity, `${tag} equity`).to.equal(now.equity(pos));
            expect(v.notional, `${tag} notional`).to.equal(now.notional(pos));
            expect(v.closeValue, `${tag} close value`).to.equal(now.closeValue(pos));
            expect(v.maintenanceMargin, `${tag} maintenance`).to.equal(now.maintenance(pos));
            expect(v.effectiveSize, `${tag} effective size`).to.equal(now.effectiveSize(pos));
            expect(v.liquidatable, `${tag} liquidatable`).to.equal(now.liquidatable(pos));
            expect(v.closeout, `${tag} closeout`).to.equal(now.closeout(pos));
          }
        }

        /** The index the next transaction will see, by the model. */
        async function nextIndex() {
          const peek = model.clone();
          peek.accrue((await latest()) + 1n, difficulty);
          return peek.lastIndex;
        }

        const randomId = () => {
          if (model.ids.length === 0 || rand() < 0.05) return model.nextId + 3n; // sometimes unknown
          return pick(model.ids);
        };

        /** A call in the next bucket of the index's window, which takes its reading. */
        async function read(who) {
          const next = (await latest()) + 1n;
          const wait = p.readingBlocks - (next % p.readingBlocks);
          if (wait < p.readingBlocks) await mine(wait);
          await both(
            "poke",
            (m, ctx) => m.poke(ctx, who.address, 1n),
            (o = {}) => perp.connect(who).poke(1n, o),
          );
        }

        /** One random action. Inside a burst only the contract's own actions are drawn. */
        async function act() {
          const who = pick(actors);
          const me = who.address;
          const roll = pending ? rand() * 0.82 : rand();

          // With too few readings for an index most actions would only be refused. Usually someone
          // takes a reading first; sometimes not, so that the refusals are compared as well.
          if (!pending && rand() < 0.75) {
            const peek = model.clone();
            if (!peek.accrue((await latest()) + 1n, difficulty)) return read(who);
            // A mean moves a little at a time, and a position spends few blocks between its
            // maintenance and close-out margins: when one is there, notice is often given.
            const band = peek.ids.filter((i) => {
              const pos = peek.positions.get(i);
              return peek.liquidatable(pos) && !peek.closeout(pos);
            });
            if (band.length > 0 && rand() < 0.5) {
              const id = pick(band);
              return both(
                "liquidate",
                (m, ctx) => m.liquidate(ctx, me, id),
                (o = {}) => perp.connect(who).liquidate(id, o),
              );
            }
          }

          if (roll < 0.22) {
            const index = await nextIndex();
            const isLong = rand() < 0.5;
            const size = rand() < 0.04 ? 10n ** 11n : scaled(UNIT, 0.001, 2);
            const notional = (size * index + WAD - 1n) / WAD;
            const required = (notional * p.initialMarginRatio + WAD - 1n) / WAD;
            // Below, at and above the requirement.
            let margin =
              rand() < 0.1 ? required - 1n : rand() < 0.2 ? required : scaled(required, 1, isLeveraged(seed) ? 1.3 : 3);
            if (margin < 0n) margin = 0n;
            // The price of the request is due on top of the margin: sometimes sent, sometimes left
            // to the balance. Where the index is beyond any balance, nothing is sent.
            const funding = rand();
            const value = margin > 10n ** 23n ? 0n : funding < 0.6 ? margin + price : funding < 0.8 ? margin : 0n;
            await both(
              "requestOpen",
              (m, ctx) => m.requestOpen(ctx, me, isLong, size, margin, value),
              (o) => perp.connect(who).requestOpen(isLong, size, margin, { value, ...o }),
            );
          } else if (roll < 0.27) {
            // Anyone asks to close any position, known or not.
            const id = randomId();
            const value = rand() < 0.5 ? price : 0n;
            await both(
              "requestClose",
              (m, ctx) => m.requestClose(ctx, me, id, value),
              (o) => perp.connect(who).requestClose(id, { value, ...o }),
            );
          } else if (roll < 0.4) {
            // The owner asks to close, so positions do not only pile up.
            if (model.ids.length === 0) return;
            const id = pick(model.ids);
            const owner = actors.find((a) => a.address === model.positions.get(id).owner);
            const value = rand() < 0.7 ? price : 0n;
            await both(
              "requestClose",
              (m, ctx) => m.requestClose(ctx, owner.address, id, value),
              (o) => perp.connect(owner).requestClose(id, { value, ...o }),
            );
          } else if (roll < 0.5) {
            // Usually aim at a position the model says will be liquidatable, if there is one.
            const peek = model.clone();
            peek.touch({ block: (await latest()) + 1n, difficulty }, me);
            const weak = peek.ids.filter((i) => peek.liquidatable(peek.positions.get(i)));
            // And among those, more often than not at one that would be given notice.
            const band = weak.filter((i) => !peek.closeout(peek.positions.get(i)));
            const aim = band.length > 0 && rand() < 0.6 ? band : weak;
            const id = aim.length > 0 && rand() < 0.7 ? pick(aim) : randomId();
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
          } else if (roll < 0.68) {
            // Any amount, so that the pot can end on part of a bounty. It draws as a deposit does.
            const value = rand() < 0.05 ? 0n : BigInt(1 + Math.floor(rand() * 1e15));
            await both(
              "fundReadings",
              (m, ctx) => m.fundReadings(ctx, me, value),
              (o) => perp.connect(who).fundReadings({ value, ...o }),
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
            // None, a few, or more than the queue can hold.
            const max = pick([0n, 1n, 1n, 3n, 50n]);
            await both(
              "poke",
              (m, ctx) => m.poke(ctx, me, max),
              (o = {}) => perp.connect(who).poke(max, o),
            );
          } else if (roll < 0.93) {
            // Mostly moderate moves; now and then a violent one, to reach liquidations and bad debt.
            // A third of the rest are small, so that positions come to rest between their
            // maintenance and close-out margins and near each of them.
            const violent = rand() < (isLeveraged(seed) ? 0.45 : 0.15);
            const small = !violent && rand() < 0.5;
            difficulty = small
              ? scaled(difficulty, 0.97, 1.03)
              : scaled(difficulty, violent ? 0.25 : 0.8, violent ? 4 : 1.25);
            if (difficulty < 10n ** 9n) difficulty = 10n ** 9n;
            if (extreme) {
              // Now and then nothing at all, one, or the far end of a word; and from far out,
              // usually back to where a chain is.
              if (difficulty >= 1n << 256n) difficulty = (1n << 256n) - 1n;
              const x = rand();
              if (x < 0.18) difficulty = pick(EXTREMES);
              else if (x < 0.5 && (difficulty < 10n ** 12n || difficulty > 10n ** 19n)) difficulty = DEFAULT_DIFFICULTY;
              await perp.setRawDifficulty(difficulty);
            } else {
              await perp.setDifficulty(difficulty);
            }
            counts.difficulty = (counts.difficulty || 0) + 1;
            // Half the time difficulty then stays there until the whole window has read it, so
            // that the mean makes the move too.
            if (p.windowReadings > 1n && rand() < 0.5) {
              for (let i = 0n; i < p.windowReadings; i++) await read(pick(actors));
            }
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
        // The run has to have exercised the mechanism, not only bounced off its guards. At the
        // extremes most of what is asked for is refused, and that is what is compared.
        if (extreme) return;
        expect(model.stats.activations, "positions made active").to.be.gt(5);
        expect(
          model.stats.closes + model.stats.liquidations + model.stats.notices,
          "positions closed or liquidated",
        ).to.be.gt(2);
      });
    }
  });
}

suite("HashPerp against the model (differential)", false);
suite("HashPerp against the model at extreme difficulty, zero included", true);
