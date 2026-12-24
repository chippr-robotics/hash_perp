// Reviewer's check (not a finding): the ring against a brute-force reference, with difficulty 0,
// extreme difficulties, gaps around the window size, reverting calls and several calls per block.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { mine, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const { params, blockReward } = require("./helpers");

const ONE = 1n << 160n;
const rdiv = (a, b) => (a + b / 2n) / b;
const inv = (d) => (d === 0n ? 0n : rdiv(ONE, d));
const DEFAULT = 2_000_000_000_000_000n;

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SHAPES = [
  [1n, 1n, 1n],
  [1n, 2n, 1n],
  [1n, 2n, 2n],
  [2n, 3n, 2n],
  [3n, 5n, 3n],
  [1n, 7n, 7n],
  [2n, 32n, 24n],
  [1n, 256n, 3n],
  [1n, 256n, 200n],
  [5n, 4n, 1n],
];
const RUNS = Number(process.env.POC_RUNS || SHAPES.length);
const STEPS = Number(process.env.POC_STEPS || 140);

describe("HashPerp v0.4.0: the ring of readings against a brute-force reference", function () {
  this.timeout(3_600_000);
  for (let run = 0; run < RUNS; run++) {
    const [R, W, M] = SHAPES[run % SHAPES.length];
    it(`R=${R} W=${W} M=${M} seed ${run}`, async function () {
      const rand = rng(run * 7919 + 13);
      const int = (n) => Math.floor(rand() * n);
      const pick = (l) => l[int(l.length)];
      const [, alice] = await ethers.getSigners();
      await setBalance(alice.address, 10n ** 24n);
      const Factory = await ethers.getContractFactory("HashPerpHarness");
      const p = params({ readingBlocks: R, windowReadings: W, minReadings: M, noticeBlocks: R * W + 3n });
      const perp = await Factory.deploy(p);
      await perp.waitForDeployment();
      const latest = async () => BigInt(await ethers.provider.getBlockNumber());
      const bucketOf = (n) => n / R + 1n;
      const at = await latest();

      // Reference: every stored reading by bucket; the last bucket a (successful) call was made in.
      const ref = {
        readings: new Map([[bucketOf(at), inv(DEFAULT)]]),
        lastBucket: bucketOf(at),
        lastInverse: inv(DEFAULT),
        lastAccrual: at,
        lastIndex: rdiv(86400n * p.unitHashrate * blockReward(at, p.eraLength) * inv(DEFAULT), ONE),
      };
      const windowAt = (n, extra) => {
        const b = bucketOf(n);
        const v = [];
        for (const [k, x] of ref.readings) if (k <= b && k + W > b) v.push(x);
        if (extra !== undefined) v.push(extra);
        return v;
      };
      /** What a call at block n with difficulty d sees; `commit` stores it as a successful call does. */
      const see = (n, d, commit) => {
        const b = bucketOf(n);
        if (n === ref.lastAccrual) {
          const v = windowAt(n);
          return {
            count: BigInt(v.length),
            ready: BigInt(v.length) >= M,
            index: ref.lastIndex,
            sum: v.reduce((a, x) => a + x, 0n),
          };
        }
        let extra;
        if (b !== ref.lastBucket && d !== 0n) extra = inv(d);
        const v = windowAt(n, extra);
        const sum = v.reduce((a, x) => a + x, 0n);
        const ready = BigInt(v.length) >= M;
        let index = ref.lastIndex;
        let mean = ref.lastInverse;
        if (ready) {
          mean = rdiv(sum, BigInt(v.length));
          index = rdiv(86400n * p.unitHashrate * blockReward(n, p.eraLength) * mean, ONE);
        }
        if (commit) {
          if (b !== ref.lastBucket) {
            ref.lastBucket = b;
            if (extra !== undefined) ref.readings.set(b, extra);
          }
          if (ready) {
            ref.lastInverse = mean;
            ref.lastIndex = index;
            ref.lastAccrual = n;
          }
        }
        return { count: BigInt(v.length), ready, index, sum };
      };

      const DIFFS = [
        0n,
        0n,
        1n,
        2n,
        3n,
        1n << 64n,
        1n << 128n,
        (1n << 160n) - 1n,
        1n << 160n,
        1n << 161n,
        (1n << 161n) + 2n,
        1n << 200n,
        (1n << 256n) - 1n,
        DEFAULT,
        DEFAULT * 2n,
        DEFAULT / 3n,
        1_234_567_890_123_457n,
      ];
      let d = DEFAULT;
      const GAS = { gasLimit: 3_000_000n };

      async function check(tag) {
        const n = await latest();
        const w = await perp.window();
        // Stored window against the reference (the stored window is as of its own bucket).
        const stored = [];
        for (const [k, x] of ref.readings) if (k <= ref.lastBucket && k + W > ref.lastBucket) stored.push(x);
        expect(w.bucket, `${tag} bucket`).to.equal(ref.lastBucket);
        expect(w.count, `${tag} count`).to.equal(BigInt(stored.length));
        expect(w.sum, `${tag} sum`).to.equal(stored.reduce((a, x) => a + x, 0n));
        expect(await perp.lastInverse(), `${tag} lastInverse`).to.equal(ref.lastInverse);
        expect(await perp.lastIndex(), `${tag} lastIndex`).to.equal(ref.lastIndex);
        expect(await perp.lastAccrualBlock(), `${tag} lastAccrual`).to.equal(ref.lastAccrual);
        // Views at the latest block: what a call in it would see.
        const s = see(n, d, false);
        const m = await perp.getMarket();
        expect(m.readings, `${tag} view readings`).to.equal(s.count);
        expect(m.ready, `${tag} view ready`).to.equal(s.ready);
        expect(m.index, `${tag} view index`).to.equal(s.index);
        expect(await perp.getIndex(), `${tag} getIndex`).to.equal(s.index);
        const r = await perp.poke.staticCall(0);
        expect(r.index, `${tag} static poke index`).to.equal(s.index);
      }

      for (let step = 0; step < STEPS; step++) {
        // A gap: small, or around a multiple of the window.
        const kind = rand();
        let gap;
        if (kind < 0.35) gap = BigInt(int(Number(R) * 2 + 1));
        else if (kind < 0.7) gap = R * BigInt(Math.max(0, Number(W) - 2 + int(5)));
        else if (kind < 0.85) gap = R * BigInt(int(Number(W) + 2));
        else gap = R * W * 2n + BigInt(int(7));
        if (gap > 0n) await mine(gap);
        if (rand() < 0.6) {
          d = pick(DIFFS);
          await (await perp.setRawDifficulty(d)).wait();
        }
        await check(`step ${step} before`);

        const n = (await latest()) + 1n;
        const roll = rand();
        if (roll < 0.15) {
          // A call that needs an index: reverts without one and leaves nothing behind.
          const s = see(n, d, false);
          let reverted = null;
          try {
            await (await perp.connect(alice).liquidate(999n, GAS)).wait();
          } catch {
            reverted = true;
          }
          expect(reverted, "liquidate(unknown) always reverts").to.equal(true);
          void s;
        } else if (roll < 0.3) {
          // Two successful calls and one reverting one in the same block.
          await network.provider.send("evm_setAutomine", [false]);
          const txs = [];
          txs.push(await perp.connect(alice).deposit({ value: 1n, ...GAS }));
          txs.push(await perp.connect(alice).liquidate(999n, GAS));
          txs.push(await perp.connect(alice).poke(0, GAS));
          await network.provider.send("evm_setAutomine", [true]);
          await mine(1);
          const rs = [];
          for (const t of txs) rs.push(await ethers.provider.getTransactionReceipt(t.hash));
          expect(rs.map((r) => r.status)).to.deep.equal([1, 0, 1]);
          expect(new Set(rs.map((r) => r.blockNumber)).size).to.equal(1);
          see(n, d, true);
        } else {
          const call = pick([
            () => perp.connect(alice).poke(0, GAS),
            () => perp.connect(alice).poke(5, GAS),
            () => perp.connect(alice).deposit({ value: 1n, ...GAS }),
            () => perp.connect(alice).withdraw(1n, GAS),
          ]);
          let ok = true;
          try {
            await (await call()).wait();
          } catch {
            ok = false; // a withdrawal with no balance
          }
          if (ok) see(n, d, true);
        }
        await check(`step ${step} after`);
      }
    });
  }
});
