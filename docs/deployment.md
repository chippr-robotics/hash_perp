# Deployment

HashPerp is deployed with CREATE2 through a deterministic deployment proxy, so its address is a
function of the compiled bytecode, the constructor parameters and the salt, and of nothing else.
The constructor reads nothing from the deployer, and the build strips the metadata hash, so anyone
who compiles the same commit gets the same address.

Deployment is manual. No workflow in this repository holds a key.

## 1. Plan

```bash
npm ci
npx hardhat run scripts/deploy/create2-deploy.js
```

Without `--network` this prints the parameters, the factory, the salt, the init code hash and the
address HashPerp will have. It sends nothing. Options, all environment variables:

| Variable                        | Default                                      |                                                                   |
| ------------------------------- | -------------------------------------------- | ----------------------------------------------------------------- |
| `HASHPERP_PARAMS`               | the network name, else `mordor`              | File in `scripts/deploy/params/`, or a path                       |
| `CREATE2_SALT`                  | `chippr.hash-perp.v0.4.0`                    | A label (hashed) or a 32-byte hex salt                            |
| `CREATE2_FACTORY`               | `0x4e59b44847b379578588920cA78FbF26c0B4956C` | Deterministic deployment proxy                                    |
| `DEPLOY_FACTORY`                | unset                                        | `1` deploys a copy of the proxy if none exists (see below)        |
| `DRY_RUN`                       | unset                                        | `1` runs every check against the network and stops before sending |
| `MORDOR_RPC_URL`, `ETC_RPC_URL` | public endpoints                             |                                                                   |
| `DEPLOYER_PRIVATE_KEY`          | —                                            | Export it in your shell only. Nothing here reads a `.env` file    |

The parameters are in `scripts/deploy/params/mordor.json` and `etc.json`; what each one means and
why it has its value is in [mechanism.md](mechanism.md#8-parameters). Those that are new or changed
in v0.4.0:

| Parameter        | Mordor | ETC (draft) |                                                                    |
| ---------------- | ------ | ----------- | ------------------------------------------------------------------ |
| `noticeBlocks`   | 300    | 13,200      | Blocks between a request and the first block it can be executed in |
| `readingBlocks`  | 10     | 200         | Blocks in a bucket; the first call in a bucket reads difficulty    |
| `windowReadings` | 15     | 32          | Buckets the index is the mean over                                 |
| `minReadings`    | 3      | 24          | Readings the window needs before there is an index                 |

Mordor's notice of 300 blocks and window of 150 are settings for a functional test: they are far
too short to do what the notice and the window are for, and a deployment meant to hold value must
not copy them.

The script refuses a parameter file that the constructor would accept but that makes a market
nobody should use: a notice under 100 blocks, a dust floor under 0.01 coin, a penalty below
0.1%, a close-out margin above half of maintenance or below twice the penalty, initial margin
below notional, maintenance below 1%, a
funding interval under 100 blocks, a funding cap above 10% per interval, no execution bounty, no
reading bounty, a request that costs more than a tenth of the dust floor, a notice under twice
the index's window, a
window of fewer than 8 readings, or `minReadings` below 2. See `checkParams` in
`scripts/deploy/create2.js`.

On a live network the script also reads the latest block and the one a notice before it, and
prints what a unit earns at this block's difficulty, the chain's block time, the window and the
notice in hours, how long after deployment the first index can exist, and what one side can hold
at its limit, in coin and in block rewards. It warns if the window is more than 5% off 24 hours,
which Mordor's is by design. It stops if the limit holds fewer than ten positions of the smallest
size, and warns above 500 block rewards: the limit is what bounds a miner's gain from moving the
index (mechanism.md, section 8).

## 2. Check against the chain

```bash
DRY_RUN=1 npx hardhat run scripts/deploy/create2-deploy.js --network mordor
```

Read the output before going further:

- **Proof of work.** The script reads the latest header's difficulty and refuses to continue if the
  chain is not proof-of-work.
- **This block's figure.** Printed in coin per unit per day; the index will be the mean of such
  figures. If the number is unreadable (far above or below 1), change `unitHashrate` in the
  parameter file. Parameters are immutable after deployment.
- **Window and notice in hours.** On a chain meant to hold value the window has to be a day at
  the chain's block time, and the notice at least twice the window.
- **Factory.** The script reports whether code exists at the factory address. If it does not, either point
  `CREATE2_FACTORY` at a proxy that exists on the chain, or set `DEPLOY_FACTORY=1` to deploy a copy
  from your account. A copy deployed by you has an address that depends on your account and nonce,
  so the HashPerp address will differ from the plan; the script recomputes and prints it.

## 3. Deploy

```bash
DEPLOYER_PRIVATE_KEY=… npx hardhat run scripts/deploy/create2-deploy.js --network mordor
```

The script sends `salt ++ initCode` to the factory, waits, confirms code exists at the predicted
address, writes `deployments/mordor.json` and regenerates `frontend/src/contracts/`. Running it
again is safe: it finds the code and only re-records it.

## 4. Verify the source

```bash
HASHPERP_PARAMS=mordor npx hardhat verify --network mordor \
  --constructor-args scripts/deploy/constructor-args.js <address>
```

## 5. Publish

Commit `deployments/mordor.json` and `frontend/src/contracts/deployments.json` and merge to `main`.
The Pages workflow rebuilds the dapp, which reads the address from that file. To try a contract
before recording it, open the dapp with `?address=0x…`.

## 6. Keep the index read and the queue moving

Three things need a caller: the index's readings, the queue of requests and liquidations. All
three pay, the first for as long as requests keep coming.

**Readings.** The constructor takes the first. After that the first call in each bucket of
`readingBlocks` takes that bucket's, and with fewer than `minReadings` in the window there is no
index: nothing can be opened, executed or liquidated. So after deployment, and after any long
silence, somebody has to call once in each of `minReadings` buckets before the market does
anything. A keeper should call `poke(n)` in the first blocks of every bucket, with `n` the number
of requests due: that takes the reading before anyone can choose a later block for it
(mechanism.md, section 4), and executes what is due in the same call. `getMarket()` returns
`ready`, `readings` (counting the reading a call in this block would take) and `spotIndex`, what
this block's difficulty alone would give. The `DifficultyRead` event records each reading, who
took it and what they were paid.

The first call in a bucket is credited `READING_BOUNTY` from the readings pot (`readingPot`),
which every request tops up to a bounty for each bucket of a notice and of one window more.
`getMarket().readingDue` is what a call in the current block would be paid. While any request
is waiting out its notice the pot holds enough for every bucket; in a market with no request
for longer than that it runs out and readings pay nothing. Whoever wants the index kept then
either reads at its own cost or sends coin to `fundReadings()`, which adds it to the pot for
whoever reads. It is not returned.

**Requests.** A request to open or close can be executed from `noticeBlocks` after it was made, and
it is executed at the index of the block that executes it. Until someone does, the requester alone
decides when, and can wait for a block it likes better (mechanism.md, section 4). A keeper that
executes each request in the block it falls due takes that choice away, and is paid
`executionBounty` for each one:

1. Read `dueRequests()`, the number of requests that can be executed in the current block.
   `getMarket()` returns the same figure with `queuedRequests` and `nextExecutableFromBlock`, the
   block the oldest request falls due in. `getRequests(offset, limit)` lists the queue, oldest
   first.
2. Call `poke(n)` with `n` at least that number. It executes up to `n` due requests, oldest first,
   and returns the index and the number executed. Asking for more than are due costs nothing extra.
3. The bounties are credited to the caller's margin balance. Take them out with `withdraw`.

Executing a request costs about 50,000 gas after refunds, so 0.002 coin covers it at a gas price of
up to about 40 gwei. Set the gas limit yourself: allow for the accrual and for every request the
call can execute, including ones that fall due between the estimate and the block that mines the
transaction (see [Integrating](../README.md#integrating)). Every other call that touches the market
executes up to two due requests on its way and collects their bounties, so in a busy market the
queue moves without a keeper and `poke` often finds nothing to do.

**Liquidations.** Watch `previewPosition(id).liquidatable`, or page through `getPositions`. Below
maintenance, `liquidate` gives notice for the position: the caller is credited the penalty out of
it, and the position is closed from the queue a notice later. Below the close-out margin
(`closeout` in the view) the call removes it at once. A position that is waiting out its notice
cannot be liquidated; one that is already closing can only be removed, below close-out. Removing
positions promptly matters to everyone on their side: a position left under water is charged to
its side when it goes, including to positions that became active after the loss. `liquidate`
executes up to two due requests before it looks at
its target. If the target's own close is one of them the call reverts with `UnknownPosition`: the
position is leaving by its close, and `poke` executes that for the execution bounty instead.

A slow keeper is safe for the contract's funds. What it costs is the requester's choice of block
described above, and positions that stay under water longer than they should, whose shortfall is
charged to their own side.

## Releases

| Version | Mordor                                                                                             | Salt label                |
| ------- | -------------------------------------------------------------------------------------------------- | ------------------------- |
| v0.1.0  | `0x57dcA20C28c07184184904E8F94241d285ada396` ([record](../deployments/archive/mordor-v0.1.0.json)) | `chippr.hash-perp.v0.1.0` |
| v0.2.0  | was not deployed                                                                                   | `chippr.hash-perp.v0.2.0` |
| v0.3.0  | was not deployed                                                                                   | `chippr.hash-perp.v0.3.0` |
| v0.4.0  | not deployed yet                                                                                   | `chippr.hash-perp.v0.4.0` |

v0.2.0 was superseded by v0.3.0 before it was deployed: its reviews left findings open that needed
a change of mechanism. v0.3.0 was superseded by v0.4.0 the same way: a month of the chain's
headers showed that an index made of one block's difficulty carries the hour of the day
([security.md](security.md#against-the-chain)).

A release is a new contract at a new address; nothing migrates. Before recording a new deployment,
close the positions in the old one and withdraw, because the dapp follows `deployments/<network>.json`
and its interface is that of the release it was built from. The old contract keeps working for
anyone who calls it directly.

## Changing anything changes the address

Any edit to the contract, the compiler settings or the parameters changes the init code hash and
therefore the address. Bump the salt label for a new release so that addresses do not collide in
discussion: `CREATE2_SALT=chippr.hash-perp.v0.5.0`.
