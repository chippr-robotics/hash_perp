// Fails when contract coverage drops below the floor. Reads the summary `hardhat coverage` writes.
const fs = require("node:fs");
const path = require("node:path");

const FLOOR = { lines: 100, statements: 100, functions: 100, branches: 98 };

const file = path.resolve(__dirname, "..", "..", "coverage", "coverage-summary.json");
if (!fs.existsSync(file)) {
  console.error("coverage/coverage-summary.json not found. Run `npx hardhat coverage` first.");
  process.exit(1);
}
const { total } = JSON.parse(fs.readFileSync(file, "utf8"));
let failed = false;
for (const [metric, floor] of Object.entries(FLOOR)) {
  const actual = total[metric].pct;
  const ok = actual >= floor;
  console.log(`${ok ? "ok  " : "FAIL"} ${metric.padEnd(10)} ${String(actual).padStart(6)}%  (floor ${floor}%)`);
  if (!ok) failed = true;
}
process.exit(failed ? 1 : 0);
