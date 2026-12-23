// A model of ETC's difficulty rule (EIP-100 as activated by Atlantis, no difficulty bomb):
//
//   difficulty = parent + parent / 2048 * max((parentHasUncles ? 2 : 1) - (timestamp - parentTimestamp) / 9, -99)
//
// Block intervals are exponential with mean difficulty / hashrate. Nothing here talks to a chain:
// it is a model, and its outputs are to be read as such.
"use strict";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const UNCLE_RATE = 0.05;

/** Mean block interval at which difficulty neither rises nor falls on average. */
function equilibriumBlockTime(uncleRate = UNCLE_RATE) {
  const q = (1 + uncleRate) / (2 + uncleRate);
  return -9 / Math.log(q);
}

/** Expected relative change of difficulty in one block when the mean interval is `t` seconds. */
function expectedStep(t, uncleRate = UNCLE_RATE) {
  const q = Math.exp(-9 / t);
  // E[floor(dt / 9)] = q / (1 - q) for an exponential interval. The -99 floor is unreachable here.
  return (1 + uncleRate - q / (1 - q)) / 2048;
}

/** One random block: the relative change of difficulty and the interval in seconds. */
function randomStep(t, rand, uncleRate = UNCLE_RATE) {
  const dt = -t * Math.log(1 - rand());
  const adj = Math.max((rand() < uncleRate ? 2 : 1) - Math.floor(dt / 9), -99);
  return { change: adj / 2048, dt };
}

/**
 * The expected path of difficulty, as a multiple of where it starts, after hashrate changes by
 * `hashrateFactor` at block 0 with difficulty at its old equilibrium.
 */
function expectedPath(hashrateFactor, blocks, uncleRate = UNCLE_RATE) {
  const t0 = equilibriumBlockTime(uncleRate);
  const path = [1];
  let d = 1;
  for (let i = 0; i < blocks; i++) {
    d *= 1 + expectedStep((t0 * d) / hashrateFactor, uncleRate);
    path.push(d);
  }
  return path;
}

module.exports = { mulberry32, UNCLE_RATE, equilibriumBlockTime, expectedStep, randomStep, expectedPath };
