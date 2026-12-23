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
import { decodeFunctionResult, encodeFunctionData, parseAbi, parseEther } from "viem";

const APP_URL = process.env.APP_URL ?? "http://127.0.0.1:5173/";
const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const SHOTS_DIR = process.env.SHOTS_DIR;

const deploymentFile = new URL("../src/contracts/deployments.local.json", import.meta.url);
const PERP = JSON.parse(readFileSync(deploymentFile, "utf8"))["31337"].address;

const abi = parseAbi([
  "function openPosition(bool isLong, uint256 size, uint256 margin, uint256 minIndex, uint256 maxIndex, uint256 maxFee) payable returns (uint256)",
  "function setDifficulty(uint256 difficulty)",
  "function poke() returns (uint256)",
  "function emaDifficulty() view returns (uint256)",
]);

// deploy-local.js leaves the index at 2 coins per unit per day with this difficulty.
const BASE_DIFFICULTY = 216_000_000n;
// Mirrors ACCRUAL_GAS_RESERVE in src/lib/gas.ts. On this chain every estimate already includes
// accrual, so a correct limit exceeds the gas used by at least this much.
const ACCRUAL_GAS_RESERVE = 150_000n;
const EMA_WINDOW = 270;
// One call moves the average by what this many blocks would have, however long the gap.
const EMA_SAMPLE_CAP = 32;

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

async function emaDifficulty() {
  const data = await rpc("eth_call", [
    { to: PERP, data: encodeFunctionData({ abi, functionName: "emaDifficulty" }) },
    "latest",
  ]);
  return decodeFunctionResult({ abi, functionName: "emaDifficulty", data });
}

/**
 * Move the index: set the harness difficulty and let the average settle on it. One call moves the
 * average by what EMA_SAMPLE_CAP blocks would have, so that takes a couple of hundred calls that
 * far apart, the blocks between them made in bulk. Rounding stops the average a few units short;
 * one sample chosen for the purpose lands it exactly (the average moves by
 * floor((ema - sample) * weight) two blocks after the sample is set). The last window is mined one
 * block at a time: Hardhat keeps no queryable state for blocks made in bulk by hardhat_mine, and
 * the chart reads the contract at past blocks.
 */
async function moveIndexTo(coinsPerUnit, from) {
  const difficulty = (BASE_DIFFICULTY * 2_000n) / BigInt(Math.round(coinsPerUnit * 1000));
  const distance = (ema) => (ema > difficulty ? ema - difficulty : difficulty - ema);
  await sendAs(from, "setDifficulty", [difficulty]);
  for (let calls = 0; distance(await emaDifficulty()) > 16n; calls++) {
    if (calls > 2000) throw new Error("the moving average has not settled");
    await rpc("hardhat_mine", [`0x${(EMA_SAMPLE_CAP - 1).toString(16)}`]);
    await sendAs(from, "poke", []);
  }
  const ema = await emaDifficulty();
  if (ema !== difficulty) {
    const WAD = 10n ** 18n;
    const base = WAD - WAD / BigInt(EMA_WINDOW);
    const weight = WAD - (base * base) / WAD;
    const reach = (distance(ema) * WAD + weight - 1n) / weight;
    await sendAs(from, "setDifficulty", [ema > difficulty ? ema - reach : ema + reach]);
    await sendAs(from, "poke", []);
    await sendAs(from, "setDifficulty", [difficulty]);
  }
  if ((await emaDifficulty()) !== difficulty) throw new Error("the moving average did not land on the target");
  for (let i = 0; i <= EMA_WINDOW; i++) await rpc("evm_mine");
  await sendAs(from, "poke", []);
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

    await waitForText(page.getByTestId("oi-summary"), /No positions are open/, "empty market summary");
    ok("reads the market from the contract");

    // Deposit.
    await page.getByLabel("Deposit").fill("100");
    await page.getByRole("button", { name: "Deposit", exact: true }).click();
    await confirmed(page, "Deposit 100");
    await waitForText(page.getByTestId("margin-balance"), /^100\.0000/, "margin balance after deposit");
    ok("deposits 100 into the margin balance");

    // Open a long of 5 units. Index 2, so notional 10; the ticket locks 150% of notional at the top of its 1% band, 15.15.
    // The first position in an empty market has nobody to pay an entry fee to.
    await waitForText(
      page.getByText("Entry fee now").locator(".."),
      /0\.000000/,
      "entry fee quote for the first position",
    );
    await page.getByRole("radio", { name: "Long hashprice" }).click();
    await page.getByLabel(/^Size/).fill("5");
    await page.getByRole("button", { name: "Open long" }).click();
    await confirmed(page, "Open long 5");
    const mine = page.locator('[data-testid^="position-"]').first();
    await mine.waitFor();
    await waitForText(page.getByTestId("oi-summary"), /No shorts are open/, "summary with a lone long");
    await waitForText(page.getByTestId("margin-balance"), /^84\.8500/, "margin balance after opening");
    ok("opens a long from the margin balance; it is unexposed while alone");

    // The counterparty shorts 2 units over JSON-RPC: longs become the heavier side at 40%. It
    // pays 0.5% of its notional of 4, all of it exposure the long did not have, to the long.
    await sendAs(
      counterparty,
      "openPosition",
      [false, parseEther("2"), parseEther("6"), 0n, 2n ** 256n - 1n, parseEther("0.02")],
      parseEther("6.02"),
    );
    await waitForText(mine.getByTestId("pnl"), /^\+0\.0200/, "the entry fee received by the long");
    await waitForText(
      page.getByTestId("oi-summary"),
      /Longs are the heavier side and are scaled to 40\.0%/,
      "skew summary",
    );
    await waitForText(mine, /Exposed\s*2 kH\/s/, "exposed size of the long");
    ok("shows the heavier side scaled to the matched amount, and the entry fee paid to it");

    // A second long would only take a share of the first one's exposure, and its fee says so.
    // Five more units would take half of the first long's two units of the match: 0.5% of 1 × 2.
    await waitForText(
      page.getByText("Entry fee now").locator(".."),
      /0\.010000/,
      "entry fee quote for joining the heavier side",
    );
    // Closing the long would take the short's whole match away: 0.5% of 2 × 2.
    await waitForText(mine.getByTestId("exit-fee"), /exit fee of 0\.020000/, "exit fee of the matched long");
    ok("quotes the entry fee from the contract");

    // Index 2 → 2.5: the long gains 0.5 on each of its 2 exposed units and has the fee of 0.02,
    // less the funding it paid as the heavier side while the average settled.
    await moveIndexTo(2.5, operator);
    const pnl = await waitForText(mine.getByTestId("pnl"), /^\+(0\.9|1\.0)\d+/, "long profit after the index rises");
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

    const shortRow = page.locator('[data-testid^="row-"]', { hasText: "Short" });
    if (!(await shortRow.getByRole("button", { name: "Liquidate" }).isDisabled())) throw new Error("Liquidate should be disabled above maintenance");
    ok("keeps Liquidate disabled above maintenance");

    // Index → 3.4: the short has lost 2.8 on 2 units, leaving 3.2 against 85% of a notional of 6.8.
    await moveIndexTo(3.4, operator);
    const liquidate = shortRow.getByRole("button", { name: "Liquidate" });
    const deadline = Date.now() + 30_000;
    while (await liquidate.isDisabled()) {
      if (Date.now() > deadline) throw new Error("the short never became liquidatable in the page");
      await page.waitForTimeout(300);
    }
    await shot(page, "desk-liquidatable-desktop");
    const before = await page.getByTestId("margin-balance").innerText();
    await liquidate.click();
    await confirmed(page, "Liquidate #2");
    await shortRow.waitFor({ state: "detached", timeout: 30_000 });
    const after = await waitForChange(page.getByTestId("margin-balance"), before, "margin balance after the bounty");
    if (parseFloat(after) <= parseFloat(before)) throw new Error(`no bounty credited: ${before} → ${after}`);
    ok(`liquidates the short and is credited the bounty (${before} → ${after})`);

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
    await phone.getByRole("button", { name: "How it works" }).click();
    await phone.getByText("Side pots: where losses go").waitFor();
    await shot(phone, "how-it-works-mobile");
    await mobile.close();
    ok("fits a 375px viewport without horizontal overflow");

    await page.getByRole("button", { name: "How it works" }).click();
    await page
      .getByText(
        "openPosition(bool isLong, uint256 size, uint256 margin, uint256 minIndex, uint256 maxIndex, uint256 maxFee) payable",
      )
      .waitFor();
    await page.getByText("closePosition(uint256 positionId, uint256 minPaid)").waitFor();
    await shot(page, "how-it-works-desktop");
    await page.getByRole("button", { name: "Desk" }).click();
    ok("renders the mechanism page with signatures read from the ABI");

    // Close and withdraw everything.
    await page.locator('[data-testid^="position-"]').first().getByRole("button", { name: "Close" }).click();
    await confirmed(page, "Close long #1");
    await page.getByText("Nothing open.").waitFor();
    await page.getByRole("button", { name: "Use full margin balance" }).click();
    await page.getByRole("button", { name: "Withdraw", exact: true }).click();
    await confirmed(page, "Withdraw");
    await waitForText(page.getByTestId("margin-balance"), /^0\.0000/, "margin balance after withdrawing");
    ok("closes the position and withdraws the full balance");

    // Every transaction the page sent carried its own gas limit, with room for an accrual the
    // node's estimate can miss when someone else used the contract in the latest block.
    if (sent.length < 7) throw new Error(`expected the page to send at least 7 transactions, saw ${sent.length}`);
    for (const tx of sent) {
      if (!tx.gas) throw new Error(`transaction ${tx.hash} was sent without a gas limit`);
      const receipt = await rpc("eth_getTransactionReceipt", [tx.hash]);
      const limit = BigInt(tx.gas);
      const used = BigInt(receipt.gasUsed);
      if (limit < used + ACCRUAL_GAS_RESERVE) throw new Error(`transaction ${tx.hash}: limit ${limit} leaves less than the accrual reserve over the ${used} used`);
    }
    ok(`sends every transaction with a gas limit that leaves room for accrual (${sent.length} transactions)`);

    // An address with no code: the not-deployed state, with the trading panels gone.
    await page.goto(`${APP_URL}?address=0x000000000000000000000000000000000000dEaD`);
    await page.getByTestId("not-deployed").waitFor();
    if (await page.getByRole("button", { name: /^Open (long|short)$/ }).count()) throw new Error("the ticket is shown without a contract");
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
