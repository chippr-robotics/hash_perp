// End-to-end smoke test against a local stack. See ../README.md for how to start one.
//
//   node e2e/smoke.mjs
//
// It drives the page in Chromium with a stand-in injected wallet that forwards every request to the
// Hardhat node, which signs for its own unlocked accounts. A second account acts over plain
// JSON-RPC as the counterparty. Environment:
//
//   APP_URL    page to test                 (default http://127.0.0.1:5173/)
//   RPC_URL    Hardhat node                 (default http://127.0.0.1:8545)
//   SHOTS_DIR  write screenshots here       (default: none)
import { mkdirSync, readFileSync } from "node:fs";
import { chromium } from "playwright";
import { decodeFunctionResult, encodeFunctionData, parseAbi, parseEther, toFunctionSelector } from "viem";

const APP_URL = process.env.APP_URL ?? "http://127.0.0.1:5173/";
const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const SHOTS_DIR = process.env.SHOTS_DIR;

const deploymentFile = new URL("../src/contracts/deployments.local.json", import.meta.url);
const PERP = JSON.parse(readFileSync(deploymentFile, "utf8"))["31337"].address;

const abi = parseAbi([
  "function requestOpen(bool isLong, uint256 size, uint256 margin) payable returns (uint256)",
  "function setDifficulty(uint256 difficulty)",
  "function poke(uint256 maxRequests) returns (uint256, uint256)",
  "function marginBalance(address account) view returns (uint256)",
  "function readingPot() view returns (uint256)",
  "function fundReadings() payable",
  // The harness's view of one slot of the window: which bucket's reading it holds, and the reading.
  "function reading(uint256 slot) view returns ((uint64 bucket, uint192 inverse))",
]);

// deploy-local.js leaves the index at 2 coins per unit per day with this difficulty, and deploys
// with a notice of this many blocks, a window of four buckets of two blocks of which two must have
// a reading, and Mordor's other parameters: an execution bounty of 0.001, a reading bounty of
// 0.00002, maintenance at 85% of notional, close-out at 25% and a liquidation penalty of 5%. A
// request tops the readings pot up to a reading for each bucket of its notice and of one window
// more, 4 + 4 here, so a full pot is 8 × 0.00002 and the most a request costs is 0.001 + that.
const BASE_DIFFICULTY = 216_000_000n;
const NOTICE_BLOCKS = 8;
const READING_BLOCKS = 2n;
const WINDOW_READINGS = 4n;
const BOUNTY = parseEther("0.001");
const READING_BOUNTY = parseEther("0.00002");
const FULL_POT = 8n * READING_BOUNTY;
const REQUEST_PRICE = BOUNTY + FULL_POT;
// The contract's fixed point for one over difficulty, and what turns it into an index on this
// chain: 86,400 seconds × a unit of 1,000 H/s × the era-0 reward of 5 coins.
const INVERSE_ONE = 1n << 160n;
const INDEX_PER_INVERSE = 86_400n * 1_000n * parseEther("5");
// Mirror ACCRUAL_GAS_RESERVE, READING_GAS_RESERVE, REQUEST_GAS_RESERVE and REQUESTS_PER_CALL in
// src/lib/gas.ts. On this chain every estimate already includes accrual, the reading and the
// requests that are due, so a correct limit exceeds the gas used by at least the reserves.
const ACCRUAL_GAS_RESERVE = 150_000n;
const READING_GAS_RESERVE = 150_000n;
const REQUEST_GAS_RESERVE = 110_000n;
const REQUESTS_PER_CALL = 2n;
const NO_REQUESTS = ["function deposit()", "function withdraw(uint256)", "function fundReadings()"].map((signature) => toFunctionSelector(signature));
const POKE = toFunctionSelector("function poke(uint256)");

let rpcId = 0;
async function rpc(method, params = []) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

async function sendAs(from, functionName, args, value = 0n) {
  const hash = await rpc("eth_sendTransaction", [
    { from, to: PERP, data: encodeFunctionData({ abi, functionName, args }), value: `0x${value.toString(16)}` },
  ]);
  const receipt = await rpc("eth_getTransactionReceipt", [hash]);
  if (receipt?.status !== "0x1") throw new Error(`${functionName} from ${from} reverted`);
}

async function readAs(functionName, args) {
  const data = await rpc("eth_call", [{ to: PERP, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]);
  return decodeFunctionResult({ abi, functionName, data });
}

const blockNumber = async () => BigInt(await rpc("eth_blockNumber"));

/** The harness difficulty at which one block's index is `coinsPerUnit`. Rounded down, so the index is not below it. */
const difficultyFor = (coinsPerUnit) => (BASE_DIFFICULTY * 2_000n) / BigInt(Math.round(coinsPerUnit * 1000));

/**
 * One block with a call to the contract in it: `poke(0)`, which takes the bucket's reading if it
 * has none and executes nothing. It stands for a keeper. Every block the test makes is one of
 * these unless it says otherwise, so no bucket goes without a reading and the window stays full;
 * the blocks are also made one at a time, which the chart needs: Hardhat keeps no queryable state
 * for blocks made in bulk by hardhat_mine.
 */
const keeperBlock = (from) => sendAs(from, "poke", [0n]);

/** Let a notice run out, with a reading taken in every bucket on the way. Nothing is executed. */
async function mineNotice(from) {
  for (let i = 0; i < NOTICE_BLOCKS; i++) await keeperBlock(from);
}

/**
 * Move the index to `coinsPerUnit` and leave it there. The index is the mean of the window's
 * readings, so the difficulty is set and a whole window of readings taken at it: after eight
 * blocks with a call in each, every bucket in the window began after the difficulty changed.
 */
async function moveIndexTo(coinsPerUnit, from) {
  await sendAs(from, "setDifficulty", [difficultyFor(coinsPerUnit)]);
  for (let i = 0n; i < READING_BLOCKS * WINDOW_READINGS; i++) await keeperBlock(from);
}

/**
 * Put the index at `coinsPerUnit` with one reading, for the length of one bucket. A whole window
 * of readings takes as long as this chain's notice, which is too long for a step that has to
 * happen while a notice is running. So the next reading is taken at the difficulty that brings
 * the mean of the window to the target, worked out from the readings the window will still hold.
 * The reading is taken in the first block of a bucket, and the page's next transaction is mined in
 * the second, at the same index. `settleIndexAt` then leaves the difficulty at the target's own.
 */
async function stepIndexTo(coinsPerUnit, from) {
  // The difficulty is set in the next block and the reading taken in the one after.
  while (((await blockNumber()) + 2n) % READING_BLOCKS !== 0n) await keeperBlock(from);
  const bucket = ((await blockNumber()) + 2n) / READING_BLOCKS + 1n;
  let sum = 0n;
  let count = 0n;
  for (let slot = 0n; slot < WINDOW_READINGS; slot++) {
    const held = await readAs("reading", [slot]);
    if (held.bucket !== 0n && held.bucket + WINDOW_READINGS > bucket) {
      sum += held.inverse;
      count += 1n;
    }
  }
  // Rounded so that the index is not below the target: the mean up, the difficulty down.
  const target = (parseEther(String(coinsPerUnit)) * INVERSE_ONE - 1n) / INDEX_PER_INVERSE + 1n;
  const reading = target * (count + 1n) - sum;
  if (reading <= 0n) throw new Error(`no reading brings the mean of ${count + 1n} to ${coinsPerUnit}`);
  await sendAs(from, "setDifficulty", [INVERSE_ONE / reading]);
  await keeperBlock(from);
}

/** After `stepIndexTo`: later readings are taken at the target's own difficulty, and the mean settles there as the window turns over. */
const settleIndexAt = (coinsPerUnit, from) => sendAs(from, "setDifficulty", [difficultyFor(coinsPerUnit)]);

/**
 * Nobody calls the contract for a whole window: every reading in it goes out of date. It stops
 * with the next block the first of a bucket, so that a reading taken then leaves the bucket's
 * second block to show that one call in a bucket is all that counts.
 */
async function emptyWindow() {
  for (let i = 0n; i < READING_BLOCKS * WINDOW_READINGS; i++) await rpc("evm_mine");
  while (((await blockNumber()) + 1n) % READING_BLOCKS !== 0n) await rpc("evm_mine");
}

/**
 * The stand-in wallet. Runs in the page before any script. Like a real wallet it reveals no account
 * until the page asks to connect, and remembers the grant across reloads.
 */
function injectWallet({ rpcUrl, account }) {
  let id = 0;
  const GRANT = "test-wallet-granted";
  const provider = {
    async request({ method, params }) {
      if (method === "eth_requestAccounts") {
        localStorage.setItem(GRANT, "1");
        return [account];
      }
      if (method === "eth_accounts") return localStorage.getItem(GRANT) ? [account] : [];
      if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
      if (method === "wallet_requestPermissions" || method === "wallet_getPermissions") return [{ parentCapability: "eth_accounts" }];
      if (method === "wallet_revokePermissions") {
        localStorage.removeItem(GRANT);
        return null;
      }
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: params ?? [] }),
      });
      const body = await response.json();
      if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code, data: body.error.data });
      // Let the test see what the page asked the wallet to send.
      if (method === "eth_sendTransaction") await window.recordTransaction?.({ ...params[0], hash: body.result });
      return body.result;
    },
    on() {},
    removeListener() {},
  };
  window.ethereum = provider;
  const detail = Object.freeze({
    info: {
      uuid: "7d4f8f0e-2f0c-4e0a-9d55-6c1b2a3e4f50",
      name: "Test Wallet",
      icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%233dcc8a'/%3E%3C/svg%3E",
      rdns: "dev.hashperp.testwallet",
    },
    provider,
  });
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
}

const steps = [];
function ok(message) {
  steps.push(message);
  console.log(`  ok  ${message}`);
}

/** Wait for the transaction whose label contains `label` to confirm; fail with its message if it fails. */
async function confirmed(page, label) {
  const entry = page.locator("[data-tx-status]", { hasText: label }).first();
  await entry.waitFor({ timeout: 30_000 });
  const deadline = Date.now() + 45_000;
  for (;;) {
    const status = await entry.getAttribute("data-tx-status");
    if (status === "confirmed") break;
    if (status === "failed") throw new Error(`"${label}" failed: ${await entry.innerText()}`);
    if (Date.now() > deadline) throw new Error(`"${label}" did not confirm (status ${status})`);
    await page.waitForTimeout(200);
  }
  await entry.getByRole("button", { name: "Dismiss" }).click();
}

async function waitForText(locator, pattern, what) {
  const deadline = Date.now() + 30_000;
  let text;
  for (;;) {
    text = (await locator.first().innerText().catch(() => "")) ?? "";
    if (pattern.test(text)) return text;
    if (Date.now() > deadline) throw new Error(`${what}: expected ${pattern}, saw "${text}"`);
    await locator.page().waitForTimeout(300);
  }
}

/**
 * Opens the folded explanations of that name inside `scope`, as a reader would: by pressing the
 * caret. What a closed one holds is not in the page.
 */
async function unfold(scope, name) {
  await scope.locator(`[data-disclosure="${name}"]`).first().waitFor({ timeout: 30_000 });
  const closed = scope.locator(`[data-disclosure="${name}"][aria-expanded="false"]`);
  for (let n = await closed.count(); n > 0; n = await closed.count()) await closed.first().click();
}

/** The element with that test id, once the explanation that holds it has been opened. */
async function behind(scope, name, testId) {
  await unfold(scope, name);
  return scope.getByTestId(testId);
}

/** The explanations the page folds away. The form that funds the pot opens by itself when the pot cannot pay, so it is counted apart. */
const FOLDED = '[data-disclosure]:not([data-disclosure="fund"])';

/** Opens every folded explanation on the page, and the form that funds the pot if asked. */
async function unfoldAll(page, { fund = false } = {}) {
  const closed = page.locator(`${fund ? "[data-disclosure]" : FOLDED}[aria-expanded="false"]`);
  for (let n = await closed.count(); n > 0; n = await closed.count()) await closed.first().click();
}

/** Closes every explanation again, as the page is when it loads. */
async function foldAll(page) {
  const open = page.locator(`${FOLDED}[aria-expanded="true"]`);
  for (let n = await open.count(); n > 0; n = await open.count()) await open.first().click();
}

/** How far the page is wider than the window. */
const overflowOf = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** Wait until a button can be pressed. */
async function waitForEnabled(button, what) {
  const deadline = Date.now() + 30_000;
  while (await button.isDisabled()) {
    if (Date.now() > deadline) throw new Error(what);
    await button.page().waitForTimeout(300);
  }
}

/** Wait until an attribute of the element has the value. */
async function waitForAttribute(locator, name, value, what) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const seen = await locator.first().getAttribute(name).catch(() => null);
    if (seen === value) return;
    if (Date.now() > deadline) throw new Error(`${what}: expected ${name}="${value}", saw "${seen}"`);
    await locator.page().waitForTimeout(300);
  }
}

/** Wait until the element shows text other than `before`. */
async function waitForChange(locator, before, what) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const text = (await locator.first().innerText().catch(() => "")) ?? "";
    if (text !== "" && text !== before) return text;
    if (Date.now() > deadline) throw new Error(`${what}: still "${before}"`);
    await locator.page().waitForTimeout(300);
  }
}

async function shot(page, name) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${SHOTS_DIR}/${name}.png`, fullPage: true });
}

async function main() {
  const accounts = await rpc("eth_accounts");
  const [operator, trader, counterparty] = accounts;
  const snapshot = await rpc("evm_snapshot");

  const browser = await chromium.launch();
  const errors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: SHOTS_DIR ? 2 : 1 });
    const sent = [];
    await context.exposeFunction("recordTransaction", (tx) => void sent.push(tx));
    await context.addInitScript(injectWallet, { rpcUrl: RPC_URL, account: trader });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });

    // Connect through the EIP-6963 menu.
    await page.goto(APP_URL);
    await page.getByRole("button", { name: "Connect wallet" }).click();
    await page.getByRole("menuitem", { name: "Test Wallet" }).click();
    await page.getByRole("button", { name: /^0x7099…79C8$/i }).waitFor();
    ok("connects an EIP-6963 wallet and shows the address");

    // The desk shows figures, state and actions. What explains them is folded behind a caret and
    // is not in the page until it is asked for. The warning that a request is binding is not folded.
    await page.getByTestId("ticket-binding").waitFor({ timeout: 30_000 });
    await page.locator('[data-disclosure="readings"]').waitFor({ timeout: 30_000 });
    const folded = await page.locator(FOLDED).count();
    if (folded < 10) throw new Error(`the desk folds only ${folded} explanations`);
    const openAtLoad = await page.locator(`${FOLDED}[aria-expanded="true"]`).count();
    if (openAtLoad) throw new Error(`${openAtLoad} explanations are open when the desk loads`);
    for (const id of ["chart-note", "ticket-price-note", "ticket-liquidation", "oi-summary", "queue-note", "liquidation-note"]) {
      if (await page.getByTestId(id).count()) throw new Error(`"${id}" is in the page although its caret is closed`);
    }
    if (!(await page.getByTestId("ticket-binding").isVisible())) throw new Error("the binding warning is not in view");
    const chartCaret = page.locator('[data-disclosure="chart"]');
    await chartCaret.click();
    await waitForText(page.getByTestId("chart-note"), /computed in your browser from the block's height and difficulty/, "what the chart shows, once opened");
    await waitForAttribute(chartCaret, "aria-expanded", "true", "the caret after a press");
    const panel = await chartCaret.getAttribute("aria-controls");
    if (!panel || !(await page.locator(`[id="${panel}"]`).count())) throw new Error("the caret does not name the panel it opens");
    // The keyboard does the same: Enter closes it, Space opens it again.
    await chartCaret.focus();
    await page.keyboard.press("Enter");
    await waitForAttribute(chartCaret, "aria-expanded", "false", "the caret after Enter");
    if (await page.getByTestId("chart-note").count()) throw new Error("the chart's explanation is still in the page after it was closed");
    await page.keyboard.press("Space");
    await waitForAttribute(chartCaret, "aria-expanded", "true", "the caret after Space");
    await page.keyboard.press("Enter");
    ok(`folds ${folded} explanations behind carets: closed on load, opened by a press and by the keyboard, with the binding warning in view throughout`);

    // What one figure is comes from the icon beside it: on focus and on hover, and gone on Escape.
    const noticeTip = page.getByRole("button", { name: "About: Notice", exact: true });
    if (await page.getByRole("tooltip").count()) throw new Error("a tip is open before anyone asked for it");
    await noticeTip.focus();
    const tip = page.getByRole("tooltip");
    await waitForText(tip, /How long after the request is mined the position opens\./, "the tip on the notice");
    if ((await noticeTip.getAttribute("aria-describedby")) !== (await tip.getAttribute("id"))) throw new Error("the icon does not name its tip");
    await waitForAttribute(noticeTip, "aria-expanded", "true", "the icon with its tip open");
    const tipBox = await tip.boundingBox();
    if (!tipBox || tipBox.x < 0 || tipBox.x + tipBox.width > 1280) throw new Error("the tip is not inside the window");
    if (SHOTS_DIR) {
      mkdirSync(SHOTS_DIR, { recursive: true });
      const at = await noticeTip.boundingBox();
      await page.screenshot({ path: `${SHOTS_DIR}/infotip-desktop.png`, clip: { x: Math.max(0, at.x - 330), y: Math.max(0, at.y - 150), width: 520, height: 300 } });
    }
    await page.keyboard.press("Escape");
    if (await page.getByRole("tooltip").count()) throw new Error("Escape did not close the tip");
    const size = await noticeTip.boundingBox();
    if (size.width < 24 || size.height < 24) throw new Error(`the icon is ${size.width} by ${size.height}px, too small to press`);
    const markTip = page.getByRole("button", { name: "About: Mark", exact: true });
    await markTip.hover();
    await waitForText(page.getByRole("tooltip"), /Nothing is settled at the mark/, "the tip on the mark, on hover");
    await page.mouse.move(640, 5);
    if (await page.getByRole("tooltip").count()) throw new Error("the tip stayed after the pointer left");
    // A press keeps it open until the next press.
    await markTip.click();
    await page.mouse.move(640, 5);
    await page.getByRole("tooltip").waitFor();
    await markTip.click();
    if (await page.getByRole("tooltip").count()) throw new Error("a second press did not close the tip");
    await page.evaluate(() => document.activeElement?.blur?.());
    ok("explains a figure from its info icon: opens on focus, on hover and on a press, inside the window, and closes on Escape");

    await waitForText(await behind(page, "matching", "oi-summary"), /No positions are open/, "empty market summary");
    await waitForText(page.getByTestId("queue"), /Queue: 0 waiting, 0 due/, "empty queue");
    ok("reads the market and the request queue from the contract");

    // The index is the mean of the window's readings. deploy-local.js left a reading in each of its
    // four buckets, all at the same difficulty, so the mean and this block's own figure agree.
    await waitForText(page.getByTestId("index-value"), /^2\.0000$/, "the index");
    await waitForText(page.getByTestId("index-readings"), /^mean of 4 of 4 readings$/, "readings behind the index");
    await waitForText(page.getByTestId("index-spot"), /^this block alone 2\.0000$/, "the one-block figure beside the index");
    await waitForAttribute(page.getByTestId("readings-note").getByTestId("reading-strip"), "data-taken", "4", "buckets with a reading");
    if (await page.getByTestId("index-not-ready").count()) throw new Error("the page says there is no index when the window is full");
    // Four readings where two are needed: two can be lost, and nothing is about to be.
    await waitForText(page.getByTestId("readings-spare"), /^The window can lose 2 more readings before the index stops\.$/, "readings to spare with a full window");
    if (await page.getByTestId("index-edge").count()) throw new Error("the page warns that the index is about to stop when the window is full");
    ok("shows the index as the mean of the window's readings, with the one-block figure beside it");

    // Nobody has made a request yet, so the readings pot is empty and a reading pays nothing.
    // What the pot holds is in view; the rule it follows is one press away.
    await waitForText(page.getByTestId("readings-pot"), /^It is empty: readings are unpaid until the next request, or until somebody funds it\.$/, "the empty readings pot");
    await waitForText(
      await behind(page, "readings", "readings-pot-rule"),
      /^Whoever takes a reading is credited 0\.000020 \S+ from the readings pot\. Every request tops the pot up to 0\.000160 \S+, 8 readings, and anyone can add to it\.$/,
      "what the readings pot pays and who fills it",
    );
    // With the pot able to pay for nothing, the form that funds it is open under the positions.
    await waitForText(page.getByTestId("readings-note").getByTestId("fund-note"), /It pays for readings when no request does, and it is the only way to pay for the readings that bring a lapsed\s+index back\. What you add comes from your wallet and is not returned\./, "what funding the pot is for");
    await waitForAttribute(page.getByTestId("take-reading"), "data-pays", "0", "what a reading pays with the pot empty");
    if (!/^Take a reading$/.test(await page.getByTestId("take-reading").innerText())) throw new Error("the button offers pay for a reading while the pot is empty");
    ok("says readings are unpaid while the readings pot is empty");

    // Deposit.
    await page.getByLabel("Deposit").fill("100");
    await page.getByRole("button", { name: "Deposit", exact: true }).click();
    await confirmed(page, "Deposit 100");
    await waitForText(page.getByTestId("margin-balance"), /^100\.0000/, "margin balance after deposit");
    ok("deposits 100 into the margin balance");

    // Request a long of 5 units. Index 2, so notional 10; the ticket locks 150% of notional at an
    // index 1% above the one shown, 15.15, and the request also costs its price: the bounty of
    // 0.001 for whoever executes it and, the pot being empty, all of a full pot: 0.00016 for eight
    // readings, the most a request can cost.
    await page.getByRole("radio", { name: "Long hashprice" }).click();
    await page.getByLabel(/^Size/).fill("5");
    await waitForText(page.getByTestId("ticket-index"), /^2\.0000$/, "index on the ticket");
    await waitForText(page.getByTestId("ticket-margin"), /^15\.1500/, "margin on the ticket");
    await waitForText(page.getByTestId("ticket-price"), /^0\.001160/, "price of the request on the ticket");
    await waitForText(page.getByTestId("ticket-bounty"), /^0\.001000/, "bounty on the ticket");
    await waitForText(page.getByTestId("ticket-readings"), /^0\.000160/, "what the request pays into the readings pot");
    await page.getByText("· to fill the readings pot").waitFor();
    await waitForText(page.getByTestId("ticket-price-max"), /^0\.001160/, "the most the request can cost");
    await waitForText(
      await behind(page, "ticket-price", "ticket-price-note"),
      /The rest of the price fills the readings pot, which pays whoever takes the index's readings: a request leaves it\s+holding 8 readings of 0\.000020 \S+, one for each of the\s+4 buckets of the notice and the 4 of one window more\.\s+A request pays what has been paid out of the pot since the last one.*cover the most it can be, 0\.001160 \S+, and what is not used\s+stays in your margin balance\./s,
      "what the readings part of the price is for",
    );
    await waitForText(page.getByTestId("ticket-notice"), /^8 blocks, /, "notice on the ticket");
    // 15.15 covers 85% of 5 units up to an index of 15.15 / 4.25, and 25% up to 15.15 / 1.25.
    await waitForText(page.getByTestId("ticket-maintenance"), /^3\.5647 \(\+78%\)$/, "index at which the position would open below maintenance");
    await waitForText(page.getByTestId("ticket-closeout"), /^12\.1200 \(\+506%\)$/, "index at which the position would open below close-out");
    await waitForText(
      await behind(page, "ticket-liquidation", "ticket-liquidation"),
      /below 85% of notional, the maintenance margin\. Anyone can then give notice for it: a penalty of\s+5% of notional .* closes 8 blocks later .* below 25% of notional, the\s+close-out margin, and anyone can remove it at once/,
      "the liquidation terms on the ticket",
    );
    await waitForText(page.getByTestId("ticket-binding"), /This request is binding\. It cannot be withdrawn/, "the binding warning");
    ok("states the margin, the price of the request now, its two parts and the most it can be, the notice, both margin lines and that a request is binding");
    await shot(page, "ticket-pot-empty-desktop");

    const shownPrice = BigInt(await page.getByTestId("ticket-price").getAttribute("data-wei"));
    if (shownPrice !== REQUEST_PRICE) throw new Error(`with the pot empty the ticket prices the request at ${shownPrice} wei, not the most it can cost`);
    const balanceBeforeRequest = await readAs("marginBalance", [trader]);
    await page.getByRole("button", { name: "Request long" }).click();
    await confirmed(page, "Request long 5");
    // The pot was empty, so the reading the request's own call took was not paid: what left the
    // balance is the margin and the price, to the wei.
    const debited = balanceBeforeRequest - (await readAs("marginBalance", [trader]));
    if (debited !== parseEther("15.15") + shownPrice) throw new Error(`the request took ${debited} wei; the ticket showed margin of 15.15 and a price of ${shownPrice} wei`);
    if ((await readAs("readingPot", [])) !== FULL_POT) throw new Error("the request did not leave the readings pot full");
    ok("is debited the margin and exactly the price the ticket showed, and leaves the readings pot full");
    const mine = page.locator('[data-testid^="position-"]').first();
    await mine.waitFor();
    await waitForText(mine.getByTestId("state"), /Waiting to open/, "state of the requested position");
    await waitForText(mine.getByTestId("waiting"), /Opens in about [1-8] blocks?/, "countdown of the requested position");
    // 100 less the margin of 15.15 and the price of 0.00116. The pot was empty when the request took
    // its bucket's reading, so nothing was paid for that.
    await waitForText(page.getByTestId("margin-balance"), /^84\.8488/, "margin balance after the request");
    await waitForText(page.getByTestId("long-pending"), /^5 kH\/s/, "long size waiting to open");
    await waitForText(await behind(page, "matching", "oi-summary"), /No positions are open yet\..*5 kH\/s long and 0 kH\/s short/, "summary with a request waiting");
    await waitForText(page.getByTestId("queue"), /Queue: 1 waiting, 0 due/, "queue with one request waiting");
    const longRow = page.getByTestId("row-1");
    await waitForText(longRow.getByTestId("status"), /Opening in [1-8] blocks?/, "status of the requested position in the table");
    if (await longRow.getByRole("button").count()) throw new Error("a position waiting to open offers an action in the table");
    if (await mine.getByRole("button", { name: "Remove", exact: true }).count()) throw new Error("a position waiting to open offers Remove");
    if (await mine.getByRole("button", { name: "Request close" }).count()) throw new Error("a position waiting to open offers Request close");
    ok("requests a long: margin and the price of the request leave the balance, and the position waits on no side");
    await shot(page, "desk-pending-desktop");
    // The desk as it loads, with everything folded, and with everything open.
    await foldAll(page);
    await shot(page, "desk-collapsed-desktop");
    const collapsedHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    await unfoldAll(page);
    const openHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    if (openHeight <= collapsedHeight) throw new Error("opening every explanation did not lengthen the page");
    if ((await overflowOf(page)) > 0) throw new Error("the desk overflows horizontally with every explanation open");
    await shot(page, "desk-open-desktop");
    console.log(`  desk height at 1280px: ${collapsedHeight}px folded, ${openHeight}px with every explanation open`);

    // The request put eight readings' worth into the pot. In a bucket nobody has called in yet,
    // the page offers the reading with what it pays, and taking it credits the bounty.
    await waitForText(page.getByTestId("readings-pot"), /It holds 0\.000160 \S+, enough for 8 more readings, so a request now pays nothing into it\.$/, "the readings pot after a request");
    if (await page.getByTestId("readings-note").getByTestId("fund-note").count()) throw new Error("the form that funds the pot is open although the pot is full");
    while (((await blockNumber()) + 1n) % READING_BLOCKS !== 0n) await rpc("evm_mine");
    const paidReading = page.getByTestId("take-reading");
    await waitForAttribute(paidReading, "data-pays", READING_BOUNTY.toString(), "what a reading pays with the pot funded");
    await waitForText(paidReading, /^Take a reading · pays 0\.000020$/, "the pay on the button");
    await waitForEnabled(paidReading, "Take a reading stayed disabled in an unread bucket with the pot funded");
    await shot(page, "desk-reading-paid-desktop");
    const balanceBeforeReading = await readAs("marginBalance", [trader]);
    await paidReading.click();
    await confirmed(page, "Take a reading");
    const credited = (await readAs("marginBalance", [trader])) - balanceBeforeReading;
    if (credited !== READING_BOUNTY) throw new Error(`taking a reading with the pot funded credited ${credited} wei, not the bounty of ${READING_BOUNTY}`);
    if ((await readAs("readingPot", [])) !== 7n * READING_BOUNTY) throw new Error("the reading bounty did not come out of the readings pot");
    await waitForText(page.getByTestId("readings-pot"), /It holds 0\.000140 \S+, enough for 7 more readings\.$/, "the readings pot after a paid reading");
    await waitForText(page.getByTestId("margin-balance"), /^84\.8489/, "margin balance after the paid reading");
    await waitForAttribute(paidReading, "data-pays", "0", "what a second call in the bucket pays");
    await page.getByTestId("readings-note").locator('[data-testid="reading-strip"] i[title*="read by 0x7099…79C8, paid 0.000020" i]').last().waitFor({ state: "attached" });
    ok("offers a reading with what it pays once a request has filled the pot, and taking it raises the margin balance by the reading bounty");

    // The notice runs out, with a keeper taking the readings meanwhile. The request is due, and the
    // page's own poke executes it and is paid the bounty.
    await mineNotice(operator);
    await waitForText(mine.getByTestId("waiting"), /The notice has run out\. This position opens in the next transaction/, "the due notice");
    await waitForText(page.getByTestId("queue"), /Queue: 1 waiting, 1 due/, "queue with one request due");
    await waitForText(page.getByTestId("queue-state"), /^1 due now\. Poke would earn 0\.001000 \S+\.$/, "bounty offered for the due request");
    await waitForText(await behind(page, "queue", "queue-note"), /it would earn 0\.001000/, "bounty offered for the due request, in the explanation");
    await shot(page, "desk-due-desktop");
    await mine.getByRole("button", { name: "Open it now" }).click();
    await confirmed(page, "Poke: execute due requests");
    await waitForText(mine.getByTestId("state"), /^Open$/, "state after the request is executed");
    await waitForText(await behind(page, "matching", "oi-summary"), /No shorts are open/, "summary with a lone long");
    // The execution bounty of 0.001, and a reading bounty too where the call was the first in its bucket.
    await waitForText(page.getByTestId("margin-balance"), /^84\.8499/, "margin balance after the bounty");
    await waitForText(page.getByTestId("queue"), /Queue: 0 waiting, 0 due/, "queue after execution");
    await waitForText(mine, /Exposed\s*0 kH\/s/, "a lone long is unexposed");
    ok("executes the due request with poke, is credited the bounty, and the long opens unexposed");

    // A request pays what the pot is short of. Somebody fills the pot in the first block of a bucket,
    // with what it lacks once that call's own reading has been paid. A request in the next block,
    // the same bucket, then finds it full: the ticket prices it at the execution bounty alone.
    while (((await blockNumber()) + 1n) % READING_BLOCKS !== 0n) await keeperBlock(operator);
    const potBeforeFill = await readAs("readingPot", []);
    const paidFromIt = potBeforeFill < READING_BOUNTY ? potBeforeFill : READING_BOUNTY;
    await sendAs(operator, "fundReadings", [], FULL_POT - (potBeforeFill - paidFromIt));
    if ((await readAs("readingPot", [])) !== FULL_POT) throw new Error("funding the pot with what it lacked did not fill it");
    await waitForAttribute(page.getByTestId("ticket-price"), "data-wei", BOUNTY.toString(), "the price of a request with the pot full");
    await waitForText(page.getByTestId("ticket-price"), /^0\.001000/, "the price on the ticket with the pot full");
    await waitForText(page.getByTestId("ticket-readings"), /^0\.000000/, "what a request pays into a full pot");
    await page.getByText("· readings pot is full").waitFor();
    await waitForText(page.getByTestId("ticket-price-max"), /^0\.001160/, "the most a request can cost, with the pot full");
    await waitForText(await behind(page, "ticket-price", "ticket-price-note"), /The pot is full now: earlier requests have paid for the readings, and this one pays the execution bounty alone\./, "why the request costs the bounty alone");
    await shot(page, "ticket-pot-full-desktop");

    // The counterparty requests a short of 2 units over JSON-RPC, sending the most a request can
    // cost. It is the second request since the pot was filled: it pays its margin and the
    // execution bounty, and the rest of what it sent stays in its margin balance.
    await sendAs(counterparty, "requestOpen", [false, parseEther("2"), parseEther("6")], parseEther("6") + REQUEST_PRICE);
    const unused = await readAs("marginBalance", [counterparty]);
    if (unused !== REQUEST_PRICE - BOUNTY) throw new Error(`a request with the pot full kept ${REQUEST_PRICE - unused} wei of its price, not the execution bounty of ${BOUNTY}`);
    if ((await readAs("readingPot", [])) !== FULL_POT) throw new Error("a request with the pot full changed the pot");
    ok("prices a request at the execution bounty alone while the pot is full, and a second request is debited exactly that");
    await waitForText(page.getByTestId("short-pending"), /^2 kH\/s/, "short size waiting to open");
    await waitForText(page.getByTestId("row-2").getByTestId("status"), /Opening in [1-8] blocks?/, "the counterparty's request in the table");
    await mineNotice(operator);
    await sendAs(operator, "poke", [8n]);
    await waitForText(
      await behind(page, "matching", "oi-summary"),
      /Longs are the heavier side and are scaled to 40\.0%/,
      "skew summary",
    );
    await waitForText(mine, /Exposed\s*2 kH\/s/, "exposed size of the long");
    await waitForText(mine.getByTestId("lines"), /^85% \/ 25%$/, "maintenance and close-out on the position");
    ok("shows the heavier side scaled to the matched amount once the counterparty's short opens");

    // Index 2 → 2.5: the long gains 0.5 on each of its 2 exposed units, less the funding it pays
    // as the heavier side, which over a few blocks is in the fifth decimal.
    await moveIndexTo(2.5, operator);
    await waitForText(page.getByTestId("ticket-index"), /^2\.5000$/, "the index after a window of readings at the new difficulty");
    const pnl = await waitForText(mine.getByTestId("pnl"), /^\+(0\.999\d|1\.0000)/, "long profit after the index rises");
    ok(`marks profit to the index after difficulty falls (${pnl.replace(/\s+/g, " ")})`);
    await shot(page, "desk-connected-desktop");

    // Margin in and out. The requirement follows the index: 150% of 5 units at 2.5 is 18.75, and
    // the long has gained on only 2 of them, so nothing can be removed until margin is added.
    await waitForText(mine, /Removable now: 0\.0000/, "nothing removable after the index rose");
    await mine.getByLabel("Margin amount").fill("3");
    await mine.getByRole("button", { name: "Add", exact: true }).click();
    await confirmed(page, "Add 3.0000");
    await waitForText(mine, /Margin\s*18\.1500/, "margin after adding");
    await mine.getByLabel("Margin amount").fill("0.25");
    await mine.getByRole("button", { name: "Remove", exact: true }).click();
    await confirmed(page, "Remove 0.2500");
    await waitForText(mine, /Margin\s*17\.9000/, "margin after removing");
    ok("adds and removes margin against the requirement at the current index");

    const shortRow = page.getByTestId("row-2");
    const shortNote = page.getByTestId("note-2");
    if (!(await shortRow.getByRole("button", { name: "Give notice" }).isDisabled())) throw new Error("Give notice should be disabled above maintenance");
    if (await shortNote.count()) throw new Error("a position above maintenance carries a liquidation note");
    ok("keeps Give notice disabled above maintenance");

    // Nobody calls the contract for a whole window, so every reading in it is out of date and
    // there is no index. The page says so, refuses what the contract would refuse and gives the
    // reason, and leaves the rest alone.
    await emptyWindow();
    const notReady = page.getByTestId("index-not-ready");
    await notReady.waitFor({ timeout: 30_000 });
    // The headline, what it stops and the count are in view without opening anything.
    if ((await notReady.locator('[data-disclosure="no-index"]').getAttribute("aria-expanded")) !== "false") throw new Error("the explanation in the no-index notice is open before anyone asked for it");
    await waitForText(notReady, /^No index right now\s+Until there is one, positions cannot be requested, requests that are due are not executed, margin cannot be removed, and no position can be given notice or\s+removed\./, "the headline of the no-index notice and what it stops");
    await waitForText(notReady.getByTestId("not-ready-readings"), /^1$/, "readings the contract counts without an index");
    await waitForText(notReady.getByTestId("not-ready-pot-state"), /^(It cannot pay for a reading\. Anyone who wants the index back can fund it below\.|It holds 0\.\d{6} \S+, enough for \d+ readings\.)$/, "whether the pot can pay, in view");
    await waitForText(await behind(notReady, "no-index", "not-ready-why"), /last 4 buckets of 2 blocks: 8 blocks.*at least 2 readings\. As\s+of this block the contract counts 1\./s, "why there is no index");
    await waitForText(page.getByTestId("not-ready-bucket"), /This bucket has no reading yet: the next call to the contract takes it, and the window then holds 1\./, "what a call would do");
    // The earliest there can be an index: a reading in the bucket that starts with the next block,
    // and a second in the bucket after it, which starts three blocks from the latest.
    await waitForText(page.getByTestId("not-ready-wait"), /there can be an index again in 1 bucket: from block [\d,]+, 3 blocks from now \(/, "how long until there can be an index");
    await waitForAttribute(notReady.getByTestId("reading-strip"), "data-taken", "0", "buckets with a reading once the window is out of date");
    await waitForText(page.getByTestId("index-readings"), /^no index: 1 of 2 readings needed$/, "the index figure without an index");
    const NO_INDEX = /There is no index right now: the window has 1 of the 2 readings it needs\. Anyone can take one: one call in each bucket of 2 blocks \(/;
    await waitForText(page.getByTestId("ticket-problem"), NO_INDEX, "why a position cannot be requested");
    if (!(await page.getByRole("button", { name: "Request long" }).isDisabled())) throw new Error("a position can be requested without an index");
    await mine.getByLabel("Margin amount").fill("0.1");
    const removeMargin = mine.getByRole("button", { name: "Remove", exact: true });
    if (!(await removeMargin.isDisabled())) throw new Error("margin can be removed without an index");
    if (!NO_INDEX.test((await removeMargin.getAttribute("title")) ?? "")) throw new Error("Remove does not say that there is no index");
    const noticeWithoutIndex = shortRow.getByRole("button", { name: "Give notice" });
    if (!NO_INDEX.test((await noticeWithoutIndex.getAttribute("title")) ?? "")) throw new Error("Give notice does not say that there is no index");
    const pokeButton = page.getByRole("button", { name: "Poke", exact: true });
    if (!(await pokeButton.isDisabled())) throw new Error("Poke is offered when nothing can be executed");
    // What needs no index stays available: adding margin, requesting a close, depositing, withdrawing.
    if (await mine.getByRole("button", { name: "Add", exact: true }).isDisabled()) throw new Error("margin cannot be added without an index");
    if (await mine.getByRole("button", { name: "Request close" }).isDisabled()) throw new Error("a close cannot be requested without an index");
    await page.getByLabel("Deposit").fill("1");
    if (await page.getByRole("button", { name: "Deposit", exact: true }).isDisabled()) throw new Error("a deposit cannot be made without an index");
    await page.getByLabel("Withdraw").fill("1");
    if (await page.getByRole("button", { name: "Withdraw", exact: true }).isDisabled()) throw new Error("a withdrawal cannot be made without an index");
    await page.getByLabel("Deposit").fill("");
    await page.getByLabel("Withdraw").fill("");
    await mine.getByLabel("Margin amount").fill("");
    await shot(page, "desk-not-ready-desktop");
    await foldAll(page);
    await shot(page, "desk-no-index-desktop");
    ok("says there is no index once the window is out of date, refuses opening, removing margin, liquidating and executing with that reason, and leaves the rest available");

    // Readings bring the index back: one in each of two buckets. The first is taken in the first
    // block of its bucket. A second call in that bucket would take none, so the button waits for
    // the next bucket; on this chain a block has to be made for that.
    const takeReading = notReady.getByRole("button", { name: "Take a reading" });
    await takeReading.click();
    await confirmed(page, "Take a reading");
    await waitForAttribute(notReady.getByTestId("reading-strip"), "data-taken", "1", "buckets with a reading after taking one");
    await waitForText(
      page.getByTestId("not-ready-bucket"),
      /This bucket has its reading, and the window holds 1\. The next can be taken from block [\d,]+, 2 blocks from now/,
      "when the next reading can be taken",
    );
    if (!(await takeReading.isDisabled())) throw new Error("a second reading is offered in a bucket that has one");
    await waitForText(page.getByTestId("not-ready-wait"), /there can be an index again in 1 bucket: from block [\d,]+, 2 blocks from now \(/, "how long until there can be an index, after one reading");
    await shot(page, "desk-not-ready-bucket-read-desktop");

    // Nothing can be requested without an index, so no request can pay for the readings that bring
    // it back. The notice says so and carries the form that funds the pot. The amount it suggests
    // is what an index needs: two readings here. The transaction is mined in the second block of
    // this bucket, takes no reading, and puts all it sent in the pot.
    await waitForText(await behind(notReady, "no-index", "not-ready-pot"), /Nothing can be requested without an index, so no request can pay for the readings that bring it back\..*Anyone who wants the index back can pay for them by funding the pot\./s, "who pays for readings without an index");
    await waitForText(notReady.getByTestId("fund-note"), /the only way to pay for the readings that bring a lapsed\s+index back/, "what funding the pot is for, in the notice");
    await waitForText(notReady.getByTestId("fund-suggest"), /^2 readings, what an index needs: 0\.000040 \S+$/, "the amount the form suggests without an index");
    await notReady.getByTestId("fund-suggest").click();
    if ((await notReady.getByLabel("Add to the pot").inputValue()) !== "0.00004") throw new Error("the suggested amount was not put in the form");
    await shot(page, "desk-fund-control-desktop");
    if (SHOTS_DIR) await notReady.screenshot({ path: `${SHOTS_DIR}/readings-fund-control.png` });
    // The same at 375px, without a wallet: the notice and the form need none to be read.
    const small = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: SHOTS_DIR ? 2 : 1 });
    const smallPage = await small.newPage();
    smallPage.on("pageerror", (error) => errors.push(error.message));
    await smallPage.goto(APP_URL);
    await smallPage.getByTestId("index-not-ready").getByTestId("fund-note").waitFor({ timeout: 30_000 });
    const overflowNotReady = await overflowOf(smallPage);
    if (overflowNotReady > 0) throw new Error(`the no-index notice overflows horizontally by ${overflowNotReady}px at 375px`);
    if (!(await smallPage.getByTestId("index-not-ready").getByText("No index right now").isVisible())) throw new Error("the no-index headline is not in view at 375px");
    await shot(smallPage, "desk-not-ready-mobile");
    await shot(smallPage, "desk-no-index-mobile");
    await unfoldAll(smallPage, { fund: true });
    const overflowNotReadyOpen = await overflowOf(smallPage);
    if (overflowNotReadyOpen > 0) throw new Error(`the desk without an index overflows horizontally by ${overflowNotReadyOpen}px at 375px with every explanation open`);
    await small.close();
    const potBeforeFunding = await readAs("readingPot", []);
    await notReady.getByTestId("fund-submit").click();
    await confirmed(page, "Fund the readings pot with 0.000040");
    const funded = (await readAs("readingPot", [])) - potBeforeFunding;
    if (funded !== 2n * READING_BOUNTY) throw new Error(`funding the pot with 0.00004 raised it by ${funded} wei`);
    if ((await notReady.getByLabel("Add to the pot").inputValue()) !== "") throw new Error("the form kept its amount after the pot was funded");

    // The next bucket's reading is paid from it: the button says so, and taking it credits the bounty.
    await waitForText(page.getByTestId("not-ready-bucket"), /This bucket has no reading yet: the next call to the contract takes it, and the window then holds 2\./, "the next bucket");
    await waitForText(page.getByTestId("not-ready-wait"), /A reading in this bucket is enough for there to be an index again\./, "that one more reading is enough");
    await waitForEnabled(takeReading, "Take a reading stayed disabled in a bucket with no reading");
    await waitForAttribute(takeReading, "data-pays", READING_BOUNTY.toString(), "what a reading pays once the pot has been funded");
    await waitForText(takeReading, /^Take a reading · pays 0\.000020$/, "the pay on the button in the notice");
    const potBeforeReading = await readAs("readingPot", []);
    const balanceBeforePaidReading = await readAs("marginBalance", [trader]);
    await takeReading.click();
    await confirmed(page, "Take a reading");
    if ((await readAs("marginBalance", [trader])) - balanceBeforePaidReading !== READING_BOUNTY) throw new Error("the reading taken after funding the pot was not credited the bounty");
    if (potBeforeReading - (await readAs("readingPot", [])) !== READING_BOUNTY) throw new Error("the reading taken after funding the pot was not paid from the pot");
    ok("funds the readings pot from the notice while there is no index: the pot rises by the amount, and the next reading is paid from it");
    await notReady.waitFor({ state: "detached", timeout: 30_000 });
    await waitForText(page.getByTestId("index-readings"), /^mean of 2 of 4 readings$/, "readings behind the index once it is back");
    await waitForText(page.getByTestId("index-value"), /^2\.5000$/, "the index once it is back");
    if (await page.getByTestId("ticket-problem").count()) throw new Error(`the ticket still reports a problem: ${await page.getByTestId("ticket-problem").innerText()}`);
    if (await page.getByRole("button", { name: "Request long" }).isDisabled()) throw new Error("a position cannot be requested once the index is back");
    await shot(page, "desk-ready-desktop");
    ok("takes two readings from the page, one in each of two buckets, is not offered a second in the same bucket, says how long until there can be an index, and the index is back");

    // The window now holds the two readings an index needs and no more, and this bucket has its
    // own: nothing is lost by what happens in the rest of it.
    const edge = page.getByTestId("index-edge");
    await waitForText(page.getByTestId("readings-spare"), /^The window has no reading to spare\.$/, "readings to spare with two of two");
    if (await edge.count()) throw new Error("the page warns about a bucket that has its reading");
    // Nobody calls for three blocks. The next block begins a bucket whose window holds both
    // readings: with its own that is three, one to spare.
    for (let i = 0; i < 3; i++) await rpc("evm_mine");
    await waitForText(page.getByTestId("readings-spare"), /^The window can lose 1 more reading before the index stops\.$/, "readings to spare one bucket later");
    if (await edge.count()) throw new Error("the page warns that the index is about to stop with a reading to spare");
    // Two blocks more and the next begins a bucket whose window has lost the older reading: one
    // held, two with its own. If this bucket goes unread as well, the bucket after it finds one
    // reading and there is no index until the bucket after that. The page says so while a call
    // can still prevent it, and offers the call.
    for (let i = 0; i < 2; i++) await rpc("evm_mine");
    await edge.waitFor({ timeout: 30_000 });
    await waitForText(edge, /The index stops unless this bucket is read/, "the warning in the bucket that decides");
    await waitForText(edge.getByTestId("edge-blocks-left"), /^2 blocks$/, "blocks left to take the reading in");
    await waitForText(edge.getByTestId("edge-buckets"), /^1 bucket$/, "how long the index would be gone");
    await waitForText(edge, /there is no index for the next\s+1 bucket, 2 blocks \(.*\)\. In that time nothing can be\s+opened, executed or liquidated\./s, "what is lost if the bucket goes unread");
    await waitForText(await behind(edge, "edge", "edge-why"), /the index is gone whatever is done afterwards: a bucket that went unread cannot be read later/, "why the bucket decides it");
    await waitForAttribute(edge.getByTestId("reading-strip"), "data-taken", "1", "buckets with a reading at the edge");
    await waitForText(page.getByTestId("readings-spare"), /^The window has no reading to spare\.$/, "readings to spare at the edge");
    if (await page.getByTestId("index-not-ready").count()) throw new Error("the page says there is no index while there still is one");
    await shot(page, "desk-edge-desktop");
    // The same at 375px, without a wallet: the warning needs none.
    const narrow = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: SHOTS_DIR ? 2 : 1 });
    const narrowPage = await narrow.newPage();
    narrowPage.on("pageerror", (error) => errors.push(error.message));
    await narrowPage.goto(APP_URL);
    await narrowPage.getByTestId("index-edge").waitFor({ timeout: 30_000 });
    const overflowEdge = await narrowPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflowEdge > 0) throw new Error(`the warning overflows horizontally by ${overflowEdge}px at 375px`);
    await shot(narrowPage, "desk-edge-mobile");
    await narrow.close();
    const readNow = edge.getByRole("button", { name: "Take a reading" });
    await waitForEnabled(readNow, "Take a reading is not offered in the warning");
    await readNow.click();
    await confirmed(page, "Take a reading");
    await edge.waitFor({ state: "detached", timeout: 30_000 });
    if (await page.getByTestId("index-not-ready").count()) throw new Error("the index was lost although the bucket was read");
    if (await page.getByRole("button", { name: "Request long" }).isDisabled()) throw new Error("a position cannot be requested after the reading");
    ok("warns in the bucket that decides whether the index stops, says for how long, and the reading taken from the warning keeps the index");

    // Index → 3.4: the short has lost 2.8 on 2 units, leaving 3.2 against a notional of 6.8. That is
    // below maintenance, 5.78, and above close-out, 1.7: notice can be given, for a penalty of 0.34.
    await moveIndexTo(3.4, operator);
    await waitForText(page.getByTestId("ticket-index"), /^3\.4000$/, "the index after the second move");
    const giveNotice = shortRow.getByRole("button", { name: "Give notice" });
    await waitForEnabled(giveNotice, "the short never came below maintenance in the page");
    if (await shortRow.getByRole("button", { name: "Remove position" }).count()) throw new Error("a position above close-out offers removal");
    await waitForText(
      shortNote,
      /Below maintenance \(85% of notional\)\. Giving notice credits you 0\.3400 \S+, taken from the position\. It is not removed: it stays open and exposed, and closes from about block [\d,]+, 8 blocks after/,
      "what giving notice does",
    );
    await waitForText(page.getByTestId("liquidation-count"), /^Of 2 open positions, 1 can be given notice and 0 removed now\.$/, "count of positions below maintenance");
    await waitForText(await behind(page, "liquidation", "liquidation-note"), /Anyone may give notice for an open position whose equity is below its maintenance margin, 85% of its notional/, "the liquidation rule, behind its caret");
    await shot(page, "desk-notice-desktop");
    const beforeNotice = await page.getByTestId("margin-balance").innerText();
    await giveNotice.click();
    await confirmed(page, "Give notice for #2");
    const afterNotice = await waitForChange(page.getByTestId("margin-balance"), beforeNotice, "margin balance after the penalty");
    if (Math.abs(parseFloat(afterNotice) - parseFloat(beforeNotice) - 0.34) > 0.00011)
      throw new Error(`giving notice credited ${parseFloat(afterNotice) - parseFloat(beforeNotice)}, not the penalty of 0.34`);
    // The position is still there, closing and exposed, and nothing more can be done to it.
    await waitForText(shortRow.getByTestId("status"), /Closing in [1-8] blocks?/, "status of the short after notice");
    await shortRow.getByTestId("no-action").waitFor();
    if (await shortRow.getByRole("button").count()) throw new Error("a position that has been given notice still offers an action");
    await waitForText(shortNote, /already closing, from block [\d,]+\. Notice is given once, .* falls below 25% of notional/, "why nothing can be done after notice");
    await waitForText(shortRow, /2\.85\d\d/, "equity of the short after the penalty and the price of its request");
    await waitForText(page.getByTestId("queue"), /Queue: 1 waiting, 0 due/, "queue with the short's close waiting");
    await waitForText(await behind(page, "matching", "oi-summary"), /Longs are the heavier side and are scaled to 40\.0%/, "the short still counted on its side");
    ok(`gives notice for the short below maintenance and is credited the penalty; the short stays open and closing (${beforeNotice} → ${afterNotice})`);
    await shot(page, "desk-notice-given-desktop");

    // Index → 4.2, before the short's notice runs out: it loses another 1.6, leaving about 1.26
    // against a notional of 8.4. That is below close-out, 2.1, so it can be removed at once, for a
    // penalty of 0.42 out of what it is worth. The notice here is as long as the window, so the
    // index is taken there with one reading.
    await stepIndexTo(4.2, operator);
    await waitForText(page.getByTestId("ticket-index"), /^4\.2000$/, "the index after one reading that brings the mean to it");
    const remove = shortRow.getByRole("button", { name: "Remove position" });
    await remove.waitFor({ timeout: 30_000 });
    await waitForEnabled(remove, "the short never came below close-out in the page");
    await waitForText(
      shortNote,
      /Below close-out \(25% of notional\)\. Removing it closes it in the block that mines the transaction, at that block's index\. It credits you 0\.4200 \S+ and its owner 0\.83\d\d/,
      "what removing does",
    );
    await shot(page, "desk-closeout-desktop");
    const beforeRemoval = await page.getByTestId("margin-balance").innerText();
    await remove.click();
    await confirmed(page, "Remove position #2");
    await shortRow.waitFor({ state: "detached", timeout: 30_000 });
    const afterRemoval = await waitForChange(page.getByTestId("margin-balance"), beforeRemoval, "margin balance after the removal");
    if (Math.abs(parseFloat(afterRemoval) - parseFloat(beforeRemoval) - 0.42) > 0.00011)
      throw new Error(`removing credited ${parseFloat(afterRemoval) - parseFloat(beforeRemoval)}, not the penalty of 0.42`);
    await waitForText(await behind(page, "matching", "oi-summary"), /No shorts are open/, "summary after the short is removed");
    ok(`removes the short once it is below close-out and is credited the penalty (${beforeRemoval} → ${afterRemoval})`);
    await settleIndexAt(4.2, operator);

    // Request the close. It costs the price of a request, the position stays open and exposed, and a second
    // request is not offered. The close that was queued for the short is still in the queue: its
    // position is gone, and it is skipped when it comes due.
    await waitForText(mine.getByTestId("close-cost"), /^A close costs 0\.001\d{3} \S+ now, 0\.001160 at most, and takes 8 blocks \(.*\)\. It cannot be withdrawn\.$/, "cost of a close, in view");
    await waitForText(
      await behind(mine, "close-terms", "close-terms"),
      /Requesting a close costs 0\.001\d{3} \S+ now(: 0\.001000 for whoever executes it and 0\.000\d{3} to fill the readings pot|, the execution bounty: the readings pot is full, so earlier requests have paid for the readings)\.\s+It can cost up to 0\.001160 \S+ if readings are paid from the pot before the request is mined\. The transaction covers that, and what is not used stays in your margin balance\.\s+It cannot be withdrawn\. The position closes\s+8 blocks later/,
      "terms of a close",
    );
    const beforeCloseText = await page.getByTestId("margin-balance").innerText();
    // What the page says the request costs is what it costs: the execution bounty and what the pot
    // is short of full once the request's own call has been paid for its reading, if it takes one.
    const potBeforeClose = await readAs("readingPot", []);
    const balanceBeforeClose = await readAs("marginBalance", [trader]);
    let closePrice;
    let readingPaid;
    // The page reads the chain a moment after each block, so wait until it has caught up.
    for (const deadline = Date.now() + 30_000; ; await page.waitForTimeout(300)) {
      closePrice = BigInt(await mine.getByTestId("close-price").getAttribute("data-wei"));
      readingPaid = BigInt(await page.getByTestId("take-reading").first().getAttribute("data-pays"));
      const left = potBeforeClose - readingPaid;
      if (closePrice === BOUNTY + (left < FULL_POT ? FULL_POT - left : 0n)) break;
      if (Date.now() > deadline) throw new Error(`the page prices the close at ${closePrice} wei with ${potBeforeClose} wei in the pot and ${readingPaid} due for the reading`);
    }
    await mine.getByRole("button", { name: "Request close" }).click();
    await confirmed(page, "Request close of long #1");
    const closeDebit = balanceBeforeClose - (await readAs("marginBalance", [trader]));
    if (closeDebit !== closePrice - readingPaid) throw new Error(`the close request took ${closeDebit} wei; the page showed a price of ${closePrice} wei and ${readingPaid} wei for its reading`);
    if ((await readAs("readingPot", [])) !== FULL_POT) throw new Error("the close request did not leave the readings pot full");
    await waitForText(mine.getByTestId("state"), /Closing/, "state after the close is requested");
    await waitForText(mine.getByTestId("waiting"), /Closes in about [1-8] blocks?.*It would be paid \d+\.\d{4} \S+ if it closed now/, "countdown of the close");
    await waitForText(longRow.getByTestId("status"), /Closing in [1-8] blocks?/, "status of the closing position in the table");
    await waitForText(page.getByTestId("queue"), /Queue: 2 waiting, 0 due/, "queue with the close waiting behind the removed short's");
    if (await mine.getByRole("button", { name: "Request close" }).count()) throw new Error("a closing position offers a second request");
    await waitForChange(page.getByTestId("margin-balance"), beforeCloseText, "margin balance after the close request");
    ok("requests a close for exactly the price the page showed, which tops the pot up; the position stays open until its notice runs out");
    await shot(page, "desk-closing-desktop");

    // Mobile layout and the second tab, with a position still open.
    const mobile = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: SHOTS_DIR ? 2 : 1 });
    await mobile.addInitScript(injectWallet, { rpcUrl: RPC_URL, account: trader });
    const phone = await mobile.newPage();
    phone.on("pageerror", (error) => errors.push(error.message));
    await phone.goto(APP_URL);
    await phone.getByRole("button", { name: "Connect wallet" }).click();
    await phone.getByRole("menuitem", { name: "Test Wallet" }).click();
    await phone.locator('[data-testid^="position-"]').first().waitFor();
    const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 0) throw new Error(`the page overflows horizontally by ${overflow}px at 375px`);
    await shot(phone, "desk-connected-mobile");
    await shot(phone, "desk-collapsed-mobile");
    // Every explanation open, and a tip open at each edge of the screen: nothing is wider than it.
    await unfoldAll(phone, { fund: true });
    const overflowOpen = await overflowOf(phone);
    if (overflowOpen > 0) throw new Error(`the page overflows horizontally by ${overflowOpen}px at 375px with every explanation open`);
    for (const name of ["About: Mark", "About: Notice", "About: Short pot"]) {
      const icon = phone.getByRole("button", { name, exact: true }).first();
      await icon.scrollIntoViewIfNeeded();
      await icon.focus();
      const box = await phone.getByRole("tooltip").boundingBox();
      if (!box || box.x < 0 || box.x + box.width > 375) throw new Error(`the tip "${name}" is not inside a 375px screen`);
      if ((await overflowOf(phone)) > 0) throw new Error(`the tip "${name}" widens the page at 375px`);
      await phone.keyboard.press("Escape");
    }
    await shot(phone, "desk-open-mobile");
    await phone.getByRole("button", { name: "How it works" }).click();
    await phone.getByText("Side pots: where losses go").waitFor();
    const overflowMechanics = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflowMechanics > 0) throw new Error(`the mechanism page overflows horizontally by ${overflowMechanics}px at 375px`);
    await shot(phone, "how-it-works-mobile");
    await mobile.close();
    ok("fits a 375px viewport without horizontal overflow, also with every explanation and a tip open");

    await page.getByRole("button", { name: "How it works" }).click();
    await page.getByText("requestOpen(bool isLong, uint256 size, uint256 margin) payable → uint256").waitFor();
    await page.getByText("requestClose(uint256 positionId) payable").waitFor();
    await page.getByText("poke(uint256 maxRequests) → uint256, uint256").waitFor();
    await page.getByText("The index: the mean of the readings in a window").waitFor();
    await waitForText(page.getByTestId("index-formula"), /window\s+= 4 buckets of 2 blocks = 8 blocks\s+readings\s+= \d of 4 as of this block; 2 needed for an index/, "the window in the index formula");
    await page.getByText("Notice: nothing opens or closes at the index it was asked at").waitFor();
    await waitForText(page.getByTestId("notice-window"), /The notice has to outlast the window\..*This deployment's notice is 8 blocks against a window of 8, less than two windows: it is set for testing/s, "the notice against the window");
    await page.getByText("Liquidation: notice below maintenance, removal below close-out").waitFor();
    await waitForText(
      page.getByTestId("margin-parameters"),
      /Maintenance margin\s*85% of notional\s*Close-out margin\s*25% of notional\s*Liquidation penalty\s*5% of notional\s*Notice\s*8 blocks .*Reading bucket\s*2 blocks .*Window\s*4 buckets, 8 blocks .*Readings needed for an index\s*2 of 4/s,
      "parameters",
    );
    await waitForText(
      page.getByTestId("review-status"),
      /Two independent reviews of version 0\.4\.0 were run, one of the\s+code and one of the economics\..*One is open: a block producer can move difficulty with its timestamps.*Readings are now paid\s+for out of what requests pay, which answers it for as long as any request is waiting\. In a quiet market with no\s+requests the pot runs out, and whoever wants the index kept up can fund it\..*test\/HashPerp\.timestamps\.test\.js and\s+test\/HashPerp\.standstill\.test\.js.*no external audit/s,
      "review status",
    );
    // The two findings are described where the index is, with this deployment's own figures for the standstill.
    await waitForText(
      page.getByTestId("standstill-limit"),
      /eight unread buckets cost nothing, and a ninth, 6 h 45 min without a\s+call, stops the index for the next 17 h 15 min.*On this deployment: 2 unread buckets cost nothing; one more, 6 blocks without a call \(.*stops the index for 2 blocks \(/s,
      "the standstill",
    );
    await waitForText(
      page.getByTestId("reader-limit"),
      /ended 21% of its notional ahead instead of 1%.*One\s+call from anyone else in any of those buckets ends it, and for as long as any request is waiting out its notice that\s+call is now paid for.*What remains open is a quiet market/s,
      "the reader's option and what paid readings do about it",
    );
    await page.getByText("Readings are paid for", { exact: true }).waitFor();
    await waitForText(
      page.getByTestId("paid-readings"),
      /is credited one reading bounty of 0\.000020 \S+ from it,\s+whatever else the call does\. Besides the bounty for its own execution, every request tops the pot up to one reading\s+bounty for each bucket of its notice and of one window more: 8 readings, 0\.000160 \S+, on this deployment\./,
      "what a request pays for readings",
    );
    await page.getByText("A request pays what the pot is short of, and no more.").waitFor();
    await page.getByText("Anyone can fund the pot.").waitFor();
    await page.getByText("fundReadings() payable").waitFor();
    await waitForText(
      page.getByTestId("pot-figures"),
      /^Readings pot \d\.\d{6} \S+ · \d+ readings' worth · full at 0\.000160 \S+ · a reading now pays 0\.0000[02]0 \S+ · a request now costs 0\.001\d{3} \S+$/,
      "the pot's figures",
    );
    await waitForText(
      page.getByTestId("margin-parameters"),
      /Execution bounty\s*0\.001000 \S+\s*Reading bounty\s*0\.000020 \S+\s*Full readings pot\s*0\.000160 \S+ \(8 readings\)\s*Price of a request, at most\s*0\.001160 \S+\s*Price of a request now\s*0\.001\d{3} \S+/,
      "the price of a request among the parameters",
    );
    await waitForText(page.getByTestId("timestamp-limit"), /7% to 13% of the index with 30% of the blocks.*property of ETC's difficulty rule.*bounded only by the open interest limit/s, "timestamps");
    await shot(page, "how-it-works-desktop");
    await page.getByRole("button", { name: "Desk" }).click();
    ok("renders the mechanism page with signatures read from the ABI and the margin lines, window and notice read from the contract");

    // The notice runs out, the page executes the close, and everything is withdrawn.
    await mineNotice(operator);
    const closing = page.locator('[data-testid^="position-"]').first();
    await waitForText(closing.getByTestId("waiting"), /The notice has run out\. This position closes in the next transaction/, "the due close");
    const closeValue = parseFloat((await closing.getByTestId("close-value").innerText()).replace(/,/g, ""));
    const beforeExecutionText = await page.getByTestId("margin-balance").innerText();
    const beforeExecution = parseFloat(beforeExecutionText);
    await closing.getByRole("button", { name: "Close it now" }).click();
    await confirmed(page, "Poke: execute due requests");
    await page.getByText("Nothing open.").waitFor();
    const afterExecution = parseFloat(await waitForChange(page.getByTestId("margin-balance"), beforeExecutionText, "margin balance after the close"));
    // The close pays what the position is worth at that block. The caller is credited two bounties:
    // one for this close, and one for the close queued for the short, which finds its position gone.
    if (Math.abs(afterExecution - beforeExecution - closeValue - 0.002) > 0.001)
      throw new Error(`the close credited ${afterExecution - beforeExecution}; the page showed ${closeValue} plus two bounties`);
    await waitForText(page.getByTestId("queue"), /Queue: 0 waiting, 0 due/, "queue after the close");
    await page.getByRole("button", { name: "Use full margin balance" }).click();
    await page.getByRole("button", { name: "Withdraw", exact: true }).click();
    await confirmed(page, "Withdraw");
    await waitForText(page.getByTestId("margin-balance"), /^0\.0000/, "margin balance after withdrawing");
    ok(`executes the close when its notice runs out, is paid ${closeValue.toFixed(4)} and withdraws the full balance`);

    // Every transaction the page sent carried its own gas limit, with room for an accrual the
    // node's estimate can miss when someone else used the contract in the latest block, for the
    // reading a transaction takes when it is mined in a later bucket than the estimate, and for the
    // queued requests that can come due before the transaction is mined.
    if (sent.length < 10) throw new Error(`expected the page to send at least 10 transactions, saw ${sent.length}`);
    for (const tx of sent) {
      if (!tx.gas) throw new Error(`transaction ${tx.hash} was sent without a gas limit`);
      const receipt = await rpc("eth_getTransactionReceipt", [tx.hash]);
      const limit = BigInt(tx.gas);
      const used = BigInt(receipt.gasUsed);
      const selector = tx.data.slice(0, 10);
      // poke executes as many requests as its argument says: eight to execute what is due, none to take a reading.
      const requests = NO_REQUESTS.includes(selector) ? 0n : selector === POKE ? BigInt(`0x${tx.data.slice(10, 74)}`) : REQUESTS_PER_CALL;
      const reserve = ACCRUAL_GAS_RESERVE + READING_GAS_RESERVE + requests * REQUEST_GAS_RESERVE;
      if (limit < used + reserve) throw new Error(`transaction ${tx.hash}: limit ${limit} leaves less than the reserve of ${reserve} over the ${used} used`);
    }
    ok(`sends every transaction with a gas limit that leaves room for accrual, a reading and queued requests (${sent.length} transactions)`);

    // An address with no code: the not-deployed state, with the trading panels gone.
    await page.goto(`${APP_URL}?address=0x000000000000000000000000000000000000dEaD`);
    await page.getByTestId("not-deployed").waitFor();
    if (await page.getByRole("button", { name: /^Request (long|short)$/ }).count()) throw new Error("the ticket is shown without a contract");
    await shot(page, "desk-no-contract-local");
    ok("shows the not-deployed state for an address without code");

    const real = errors.filter((message) => !/favicon/.test(message));
    if (real.length) throw new Error(`page errors:\n${real.join("\n")}`);
    console.log(`\n${steps.length} checks passed.`);
  } finally {
    await browser.close();
    // Leave the chain as it was found, so the test can be run again.
    await rpc("evm_revert", [snapshot]);
  }
}

main().catch((error) => {
  console.error(`\nFAILED: ${error.message}`);
  process.exitCode = 1;
});
