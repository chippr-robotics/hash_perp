// Mutation testing for the production contracts: changes one operator or deletes one statement at
// a time and checks that the test suite notices. A mutant the tests still pass on is a gap in the
// tests (or an equivalent mutant, which has to be argued, see docs/security.md).
//
//   node scripts/audit/mutation.js                 run every mutant, print survivors, exit 1 if any
//   node scripts/audit/mutation.js --list          print the mutants and exit
//   node scripts/audit/mutation.js --shard 2/4     run the second quarter (for parallel workers)
//   node scripts/audit/mutation.js --only 17,42    run these mutant ids
//
// It edits the contract in place and restores it when done. Run it in a clean checkout, never
// alongside other test runs in the same directory.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..", "..");
const FILES = ["contracts/HashPerp.sol", "contracts/libraries/Hashprice.sol"];
const ACCEPTED = path.join(__dirname, "mutation-accepted.json");

/** Token replacements, each applied to one occurrence at a time. */
const OPERATORS = [
  [/ \+ /g, " - "],
  [/ - /g, " + "],
  [/ \* /g, " / "],
  [/ \/ /g, " * "],
  [/ \+= /g, " -= "],
  [/ -= /g, " += "],
  [/ >= /g, " > "],
  [/ > /g, " >= "],
  [/ <= /g, " < "],
  [/ < /g, " <= "],
  [/ == /g, " != "],
  [/ != /g, " == "],
  [/ && /g, " || "],
  [/ \|\| /g, " && "],
  [/, Math\.Rounding\.Ceil\)/g, ")"],
  [/Math\.min\(/g, "Math.max("],
  [/\btrue\b/g, "false"],
  [/\bfalse\b/g, "true"],
  [/ nonReentrant/g, ""],
];

/** Whole single-line statements that can be deleted and still compile. */
const DELETABLE = [
  /^\s*if \(.*\) revert .*;$/,
  /^\s*_credit\(.*\);$/,
  /^\s*_debit\(.*\);$/,
  /^\s*_payFee\(.*\);$/,
  /^\s*[\w.[\]]+ (\+=|-=|=) .*;$/,
];

function isCode(line) {
  const t = line.trim();
  return (
    t !== "" &&
    !t.startsWith("//") &&
    !t.startsWith("*") &&
    !t.startsWith("/*") &&
    !t.startsWith("pragma") &&
    !t.startsWith("import") &&
    !t.startsWith("emit ") &&
    !t.startsWith("event ") &&
    !t.startsWith("error ")
  );
}

function generate() {
  const mutants = [];
  for (const file of FILES) {
    const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!isCode(line)) return;
      // Leave a trailing comment alone.
      const cut = line.indexOf("//");
      const code = cut === -1 ? line : line.slice(0, cut);
      const tail = cut === -1 ? "" : line.slice(cut);
      for (const [pattern, replacement] of OPERATORS) {
        for (const match of code.matchAll(pattern)) {
          const mutated = code.slice(0, match.index) + replacement + code.slice(match.index + match[0].length) + tail;
          mutants.push({ file, line: i + 1, original: line.trim(), mutated: mutated.trim(), text: mutated });
        }
      }
      if (DELETABLE.some((pattern) => pattern.test(code.trimEnd()))) {
        mutants.push({ file, line: i + 1, original: line.trim(), mutated: "(statement deleted)", text: "" });
      }
    });
  }
  return mutants.map((m, id) => ({ id, ...m }));
}

/** Identifies a mutant by what it changes, so accepted mutants survive unrelated edits. */
const key = (m) => `${m.file} | ${m.original} | ${m.mutated}`;

/** The behavioural tests. A mutant must be caught by what the contract does, not by what it costs. */
function testFiles() {
  const dir = path.join(root, "test");
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".test.js") && name !== "HashPerp.gas.test.js")
    .map((name) => path.join("test", name));
}

function run(mutant) {
  const file = path.join(root, mutant.file);
  const source = fs.readFileSync(file, "utf8");
  const lines = source.split("\n");
  lines[mutant.line - 1] = mutant.text;
  fs.writeFileSync(file, lines.join("\n"));
  try {
    const compile = spawnSync("npx", ["hardhat", "compile", "--quiet"], { cwd: root, encoding: "utf8" });
    if (compile.status !== 0) return "invalid";
    const test = spawnSync("npx", ["hardhat", "test", "--no-compile", "--bail", ...testFiles()], {
      cwd: root,
      encoding: "utf8",
      timeout: 300_000,
      env: {
        ...process.env,
        HASHPERP_INVARIANT_RUNS: process.env.HASHPERP_INVARIANT_RUNS ?? "3",
        HASHPERP_DIFFERENTIAL_RUNS: process.env.HASHPERP_DIFFERENTIAL_RUNS ?? "3",
      },
    });
    return test.status === 0 ? "survived" : "killed";
  } finally {
    fs.writeFileSync(file, source);
  }
}

function main() {
  const args = process.argv.slice(2);
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  let mutants = generate();
  if (args.includes("--list")) {
    for (const m of mutants) console.log(`${m.id}\t${m.file}:${m.line}\t${m.original}  =>  ${m.mutated}`);
    console.log(`${mutants.length} mutants`);
    return;
  }
  const only = option("--only");
  if (only) mutants = mutants.filter((m) => only.split(",").map(Number).includes(m.id));
  const shard = option("--shard");
  if (shard) {
    const [k, n] = shard.split("/").map(Number);
    mutants = mutants.filter((m) => m.id % n === k - 1);
  }
  const accepted = new Set(fs.existsSync(ACCEPTED) ? Object.keys(JSON.parse(fs.readFileSync(ACCEPTED, "utf8"))) : []);

  const tally = { killed: 0, survived: 0, invalid: 0, accepted: 0 };
  const survivors = [];
  for (const mutant of mutants) {
    if (accepted.has(key(mutant))) {
      tally.accepted++;
      continue;
    }
    const outcome = run(mutant);
    tally[outcome]++;
    if (outcome === "survived") survivors.push(mutant);
    console.log(
      `${outcome.padEnd(8)} #${mutant.id} ${mutant.file}:${mutant.line}  ${mutant.original}  =>  ${mutant.mutated}`,
    );
  }
  // Leave the artifacts matching the restored source.
  spawnSync("npx", ["hardhat", "compile", "--quiet"], { cwd: root });

  const scored = tally.killed + tally.survived;
  console.log(`\n${JSON.stringify(tally)}`);
  console.log(
    `Mutation score: ${scored === 0 ? "n/a" : ((tally.killed / scored) * 100).toFixed(1) + "%"} of ${scored}`,
  );
  const out = option("--out");
  if (out)
    fs.writeFileSync(out, JSON.stringify({ tally, survivors: survivors.map((m) => ({ ...m, key: key(m) })) }, null, 2));
  if (survivors.length > 0) {
    console.log("\nSurvivors:");
    for (const m of survivors) console.log(`  #${m.id} ${m.file}:${m.line}\n      ${m.original}\n   => ${m.mutated}`);
    process.exitCode = 1;
  }
}

main();
