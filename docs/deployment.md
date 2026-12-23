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

Without `--network` this prints the factory, salt, init code hash and the address HashPerp will
have. It sends nothing. Options, all environment variables:

| Variable                        | Default                                      |                                                                   |
| ------------------------------- | -------------------------------------------- | ----------------------------------------------------------------- |
| `HASHPERP_PARAMS`               | the network name, else `mordor`              | File in `scripts/deploy/params/`, or a path                       |
| `CREATE2_SALT`                  | `chippr.hash-perp.v0.1.0`                    | A label (hashed) or a 32-byte hex salt                            |
| `CREATE2_FACTORY`               | `0x4e59b44847b379578588920cA78FbF26c0B4956C` | Deterministic deployment proxy                                    |
| `DEPLOY_FACTORY`                | unset                                        | `1` deploys a copy of the proxy if none exists (see below)        |
| `DRY_RUN`                       | unset                                        | `1` runs every check against the network and stops before sending |
| `MORDOR_RPC_URL`, `ETC_RPC_URL` | public endpoints                             |                                                                   |
| `DEPLOYER_PRIVATE_KEY`          | —                                            | Export it in your shell only. Nothing here reads a `.env` file    |

## 2. Check against the chain

```bash
DRY_RUN=1 npx hardhat run scripts/deploy/create2-deploy.js --network mordor
```

Read the output before going further:

- **Proof of work.** The script reads the latest header's difficulty and refuses to continue if the
  chain is not proof-of-work.
- **Starting index.** Printed in coin per unit per day. If the number is unreadable (far above or
  below 1), change `unitHashrate` in the parameter file. Parameters are immutable after deployment.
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

## Changing anything changes the address

Any edit to the contract, the compiler settings or the parameters changes the init code hash and
therefore the address. Bump the salt label for a new release so that addresses do not collide in
discussion: `CREATE2_SALT=chippr.hash-perp.v0.2.0`.
