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
import { encodeFunctionData, parseAbi, parseEther, toFunctionSelector } from "viem";

const APP_URL = process.env.APP_URL ?? "http://127.0.0.1:5173/";
const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const SHOTS_DIR = process.env.SHOTS_DIR;

const deploymentFile = new URL("../src/contracts/deployments.local.json", import.meta.url);
const PERP = JSON.parse(readFileSync(deploymentFile, "utf8"))["31337"].address;

const abi = parseAbi([
  "function requestOpen(bool isLong, uint256 size, uint256 margin) payable returns (uint256)",
  "function setDifficulty(uint256 difficulty)",
  "function poke(uint256 maxRequests) returns (uint256, uint256)",
]);

// deploy-local.js leaves the index at 2 coins per unit per day with this difficulty, and deploys
// with a notice of this many blocks and Mordor's other parameters: an execution bounty of 0.002,
// maintenance at 85% of notional, close-out at 25% and a liquidation penalty of 5%.
const BASE_DIFFICULTY = 216_000_000n;
const NOTICE_BLOCKS = 5;
const BOUNTY = parseEther("0.002");
// Mirror ACCRUAL_GAS_RESERVE, REQUEST_GAS_RESERVE and REQUESTS_PER_CALL in src/lib/gas.ts. On this
// chain every estimate already includes accrual and the requests that are due, so a correct limit
// exceeds the gas used by at least the reserves.
const ACCRUAL_GAS_RESERVE = 150_000n;
const REQUEST_GAS_RESERVE = 110_000n;
const REQUESTS_PER_CALL = 2n;
const NO_REQUESTS = ["function deposit()", "function withdraw(uint256)"].map((signature) => toFunctionSelector(signature));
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

/**
 * Move the index: the index is the block's own difficulty, so setting the harness difficulty is
 * all it takes. The page sees it from the next block on.
 */
async function moveIndexTo(coinsPerUnit, from) {
  await sendAs(from, "setDifficulty", [(BASE_DIFFICULTY * 2_000n) / BigInt(Math.round(coinsPerUnit * 1000))]);
  await rpc("evm_mine");
}

/**
 * Let a notice run out. The blocks are mined one at a time: Hardhat keeps no queryable state for
 * blocks made in bulk by hardhat_mine, and the chart reads the contract at past blocks.
 */
async function mineNotice() {
  for (let i = 0; i < NOTICE_BLOCKS; i++) await rpc("evm_mine");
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

/** Wait until a button can be pressed. */
async function waitForEnabled(button, what) {
  const deadline = Date.now() + 30_000;
  while (await button.isDisabled()) {
    if (Date.now() > deadline) throw new Error(what);
    await button.page().waitForTimeout(300);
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
    await waitForText(page.getByTestId("queue"), /Queue: 0 waiting, 0 due/, "empty queue");
    ok("reads the market and the request queue from the contract");

    // Deposit.
    await page.getByLabel("Deposit").fill("100");
    await page.getByRole("button", { name: "Deposit", exact: true }).click();
    await confirmed(page, "Deposit 100");
    await waitForText(page.getByTestId("margin-balance"), /^100\.0000/, "margin balance after deposit");
    ok("deposits 100 into the margin balance");

    // Request a long of 5 units. Index 2, so notional 10; the ticket locks 150% of notional at an
    // index 1% above the one shown, 15.15, and the request also costs the bounty of 0.002.
    await page.getByRole("radio", { name: "Long hashprice" }).click();
    await page.getByLabel(/^Size/).fill("5");
    await waitForText(page.getByTestId("ticket-index"), /^2\.0000$/, "index on the ticket");
    await waitForText(page.getByTestId("ticket-margin"), /^15\.1500/, "margin on the ticket");
    await waitForText(page.getByTestId("ticket-bounty"), /^0\.002000/, "bounty on the ticket");
    await waitForText(page.getByTestId("ticket-notice"), /^5 blocks, /, "notice on the ticket");
    // 15.15 covers 85% of 5 units up to an index of 15.15 / 4.25, and 25% up to 15.15 / 1.25.
    await waitForText(page.getByTestId("ticket-maintenance"), /^3\.5647 \(\+78%\)$/, "index at which the position would open below maintenance");
    await waitForText(page.getByTestId("ticket-closeout"), /^12\.1200 \(\+506%\)$/, "index at which the position would open below close-out");
    await waitForText(
      page.getByTestId("ticket-liquidation"),
      /below 85% of notional, the maintenance margin\. Anyone can then give notice for it: a penalty of\s+5% of notional .* closes 5 blocks later .* below 25% of notional, the\s+close-out margin, and anyone can remove it at once/,
      "the liquidation terms on the ticket",
    );
    await waitForText(page.getByTestId("ticket-binding"), /This request is binding\. It cannot be withdrawn/, "the binding warning");
    ok("states the margin, the bounty, the notice, both margin lines and that a request is binding");

    await page.getByRole("button", { name: "Request long" }).click();
    await confirmed(page, "Request long 5");
    const mine = page.locator('[data-testid^="position-"]').first();
    await mine.waitFor();
    await waitForText(mine.getByTestId("state"), /Waiting to open/, "state of the requested position");
    await waitForText(mine.getByTestId("waiting"), /Opens in about [1-5] blocks?/, "countdown of the requested position");
    await waitForText(page.getByTestId("margin-balance"), /^84\.8480/, "margin balance after the request");
    await waitForText(page.getByTestId("long-pending"), /^5 kH\/s/, "long size waiting to open");
    await waitForText(page.getByTestId("oi-summary"), /No positions are open yet\..*5 kH\/s long and 0 kH\/s short/, "summary with a request waiting");
    await waitForText(page.getByTestId("queue"), /Queue: 1 waiting, 0 due/, "queue with one request waiting");
    const longRow = page.getByTestId("row-1");
    await waitForText(longRow.getByTestId("status"), /Opening in [1-5] blocks?/, "status of the requested position in the table");
    if (await longRow.getByRole("button").count()) throw new Error("a position waiting to open offers an action in the table");
    if (await mine.getByRole("button", { name: "Remove", exact: true }).count()) throw new Error("a position waiting to open offers Remove");
    if (await mine.getByRole("button", { name: "Request close" }).count()) throw new Error("a position waiting to open offers Request close");
    ok("requests a long: margin and bounty leave the balance, and the position waits on no side");
    await shot(page, "desk-pending-desktop");

    // The notice runs out. The request is due, and the page's own poke executes it and is paid the bounty.
    await mineNotice();
    await waitForText(mine.getByTestId("waiting"), /The notice has run out\. This position opens in the next transaction/, "the due notice");
    await waitForText(page.getByTestId("queue"), /Queue: 1 waiting, 1 due/, "queue with one request due");
    await waitForText(page.getByTestId("queue-note"), /it would earn 0\.002000/, "bounty offered for the due request");
    await shot(page, "desk-due-desktop");
    await mine.getByRole("button", { name: "Open it now" }).click();
    await confirmed(page, "Poke: execute due requests");
    await waitForText(mine.getByTestId("state"), /^Open$/, "state after the request is executed");
    await waitForText(page.getByTestId("oi-summary"), /No shorts are open/, "summary with a lone long");
    await waitForText(page.getByTestId("margin-balance"), /^84\.8500/, "margin balance after the bounty");
    await waitForText(page.getByTestId("queue"), /Queue: 0 waiting, 0 due/, "queue after execution");
    await waitForText(mine, /Exposed\s*0 kH\/s/, "a lone long is unexposed");
    ok("executes the due request with poke, is credited the bounty, and the long opens unexposed");

    // The counterparty requests a short of 2 units over JSON-RPC, and somebody else executes it.
    await sendAs(counterparty, "requestOpen", [false, parseEther("2"), parseEther("6")], parseEther("6") + BOUNTY);
    await waitForText(page.getByTestId("short-pending"), /^2 kH\/s/, "short size waiting to open");
    await waitForText(page.getByTestId("row-2").getByTestId("status"), /Opening in [1-5] blocks?/, "the counterparty's request in the table");
    await mineNotice();
    await sendAs(operator, "poke", [8n]);
    await waitForText(
      page.getByTestId("oi-summary"),
      /Longs are the heavier side and are scaled to 40\.0%/,
      "skew summary",
    );
    await waitForText(mine, /Exposed\s*2 kH\/s/, "exposed size of the long");
    await waitForText(mine.getByTestId("lines"), /^85% \/ 25%$/, "maintenance and close-out on the position");
    ok("shows the heavier side scaled to the matched amount once the counterparty's short opens");

    // Index 2 → 2.5: the long gains 0.5 on each of its 2 exposed units, less the funding it pays
    // as the heavier side, which over a few blocks is in the fifth decimal.
    await moveIndexTo(2.5, operator);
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

    // Index → 3.4: the short has lost 2.8 on 2 units, leaving 3.2 against a notional of 6.8. That is
    // below maintenance, 5.78, and above close-out, 1.7: notice can be given, for a penalty of 0.34.
    await moveIndexTo(3.4, operator);
    const giveNotice = shortRow.getByRole("button", { name: "Give notice" });
    await waitForEnabled(giveNotice, "the short never came below maintenance in the page");
    if (await shortRow.getByRole("button", { name: "Remove position" }).count()) throw new Error("a position above close-out offers removal");
    await waitForText(
      shortNote,
      /Below maintenance \(85% of notional\)\. Giving notice credits you 0\.3400 \S+, taken from the position\. It is not removed: it stays open and exposed, and closes from about block [\d,]+, 5 blocks after/,
      "what giving notice does",
    );
    await waitForText(page.getByTestId("liquidation-note"), /Of 2 open positions, 1 can be given notice and 0 removed now\./, "count of positions below maintenance");
    await shot(page, "desk-notice-desktop");
    const beforeNotice = await page.getByTestId("margin-balance").innerText();
    await giveNotice.click();
    await confirmed(page, "Give notice for #2");
    const afterNotice = await waitForChange(page.getByTestId("margin-balance"), beforeNotice, "margin balance after the penalty");
    if (Math.abs(parseFloat(afterNotice) - parseFloat(beforeNotice) - 0.34) > 0.00011)
      throw new Error(`giving notice credited ${parseFloat(afterNotice) - parseFloat(beforeNotice)}, not the penalty of 0.34`);
    // The position is still there, closing and exposed, and nothing more can be done to it.
    await waitForText(shortRow.getByTestId("status"), /Closing in [1-5] blocks?/, "status of the short after notice");
    await shortRow.getByTestId("no-action").waitFor();
    if (await shortRow.getByRole("button").count()) throw new Error("a position that has been given notice still offers an action");
    await waitForText(shortNote, /already closing, from block [\d,]+\. Notice is given once, .* falls below 25% of notional/, "why nothing can be done after notice");
    await waitForText(shortRow, /2\.85\d\d/, "equity of the short after the penalty and the bounty for its request");
    await waitForText(page.getByTestId("queue"), /Queue: 1 waiting, 0 due/, "queue with the short's close waiting");
    await waitForText(page.getByTestId("oi-summary"), /Longs are the heavier side and are scaled to 40\.0%/, "the short still counted on its side");
    ok(`gives notice for the short below maintenance and is credited the penalty; the short stays open and closing (${beforeNotice} → ${afterNotice})`);
    await shot(page, "desk-notice-given-desktop");

    // Index → 4.2, before the short's notice runs out: it loses another 1.6, leaving about 1.26
    // against a notional of 8.4. That is below close-out, 2.1, so it can be removed at once, for a
    // penalty of 0.42 out of what it is worth.
    await moveIndexTo(4.2, operator);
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
    await waitForText(page.getByTestId("oi-summary"), /No shorts are open/, "summary after the short is removed");
    ok(`removes the short once it is below close-out and is credited the penalty (${beforeRemoval} → ${afterRemoval})`);

    // Request the close. It costs the bounty, the position stays open and exposed, and a second
    // request is not offered. The close that was queued for the short is still in the queue: its
    // position is gone, and it is skipped when it comes due.
    await waitForText(mine.getByTestId("close-terms"), /costs the execution bounty of 0\.002000 .* closes\s+5 blocks later/, "terms of a close");
    const beforeCloseText = await page.getByTestId("margin-balance").innerText();
    const beforeClose = parseFloat(beforeCloseText);
    await mine.getByRole("button", { name: "Request close" }).click();
    await confirmed(page, "Request close of long #1");
    await waitForText(mine.getByTestId("state"), /Closing/, "state after the close is requested");
    await waitForText(mine.getByTestId("waiting"), /Closes in about [1-5] blocks?.*It would be paid \d+\.\d{4} \S+ if it closed now/, "countdown of the close");
    await waitForText(longRow.getByTestId("status"), /Closing in [1-5] blocks?/, "status of the closing position in the table");
    await waitForText(page.getByTestId("queue"), /Queue: 2 waiting, 0 due/, "queue with the close waiting behind the removed short's");
    if (await mine.getByRole("button", { name: "Request close" }).count()) throw new Error("a closing position offers a second request");
    const afterRequest = parseFloat(await waitForChange(page.getByTestId("margin-balance"), beforeCloseText, "margin balance after the close request"));
    if (Math.abs(beforeClose - afterRequest - 0.002) > 0.00011) throw new Error(`the close request cost ${beforeClose - afterRequest}, not the bounty`);
    ok("requests a close for the bounty; the position stays open until its notice runs out");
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
    await phone.getByRole("button", { name: "How it works" }).click();
    await phone.getByText("Side pots: where losses go").waitFor();
    const overflowMechanics = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflowMechanics > 0) throw new Error(`the mechanism page overflows horizontally by ${overflowMechanics}px at 375px`);
    await shot(phone, "how-it-works-mobile");
    await mobile.close();
    ok("fits a 375px viewport without horizontal overflow");

    await page.getByRole("button", { name: "How it works" }).click();
    await page.getByText("requestOpen(bool isLong, uint256 size, uint256 margin) payable → uint256").waitFor();
    await page.getByText("requestClose(uint256 positionId) payable").waitFor();
    await page.getByText("poke(uint256 maxRequests) → uint256, uint256").waitFor();
    await page.getByText("Notice: nothing opens or closes at the index it was asked at").waitFor();
    await page.getByText("Liquidation: notice below maintenance, removal below close-out").waitFor();
    await waitForText(page.getByTestId("margin-parameters"), /Maintenance margin\s*85% of notional\s*Close-out margin\s*25% of notional\s*Liquidation penalty\s*5% of notional/, "margin parameters");
    await waitForText(page.getByTestId("review-status"), /Independent adversarial reviews of version 0\.3\.0 were run\./, "review status");
    await shot(page, "how-it-works-desktop");
    await page.getByRole("button", { name: "Desk" }).click();
    ok("renders the mechanism page with signatures read from the ABI and the margin lines read from the contract");

    // The notice runs out, the page executes the close, and everything is withdrawn.
    await mineNotice();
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
    if (Math.abs(afterExecution - beforeExecution - closeValue - 0.004) > 0.001)
      throw new Error(`the close credited ${afterExecution - beforeExecution}; the page showed ${closeValue} plus two bounties`);
    await waitForText(page.getByTestId("queue"), /Queue: 0 waiting, 0 due/, "queue after the close");
    await page.getByRole("button", { name: "Use full margin balance" }).click();
    await page.getByRole("button", { name: "Withdraw", exact: true }).click();
    await confirmed(page, "Withdraw");
    await waitForText(page.getByTestId("margin-balance"), /^0\.0000/, "margin balance after withdrawing");
    ok(`executes the close when its notice runs out, is paid ${closeValue.toFixed(4)} and withdraws the full balance`);

    // Every transaction the page sent carried its own gas limit, with room for an accrual the
    // node's estimate can miss when someone else used the contract in the latest block, and for
    // the queued requests that can come due before the transaction is mined.
    if (sent.length < 10) throw new Error(`expected the page to send at least 10 transactions, saw ${sent.length}`);
    for (const tx of sent) {
      if (!tx.gas) throw new Error(`transaction ${tx.hash} was sent without a gas limit`);
      const receipt = await rpc("eth_getTransactionReceipt", [tx.hash]);
      const limit = BigInt(tx.gas);
      const used = BigInt(receipt.gasUsed);
      const selector = tx.data.slice(0, 10);
      const requests = NO_REQUESTS.includes(selector) ? 0n : selector === POKE ? 8n : REQUESTS_PER_CALL;
      const reserve = ACCRUAL_GAS_RESERVE + requests * REQUEST_GAS_RESERVE;
      if (limit < used + reserve) throw new Error(`transaction ${tx.hash}: limit ${limit} leaves less than the reserve of ${reserve} over the ${used} used`);
    }
    ok(`sends every transaction with a gas limit that leaves room for accrual and queued requests (${sent.length} transactions)`);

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
