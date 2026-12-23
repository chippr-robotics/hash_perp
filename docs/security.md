# Security

HashPerp is unaudited research code. This document describes what is checked automatically, what
the contract assumes, and what it knowingly does not protect against.

## Pipeline

Every pull request and every push to `main` runs the following. Each gate fails the build; none is
advisory.

| Gate                                   | Tool                                             | Fails on                                                    |
| -------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------- |
| Solidity lint                          | solhint                                          | any warning                                                 |
| Script lint, formatting                | eslint, prettier                                 | any finding                                                 |
| Unit, real-opcode and deployment tests | Hardhat                                          | any failure                                                 |
| Randomised stateful invariants         | Hardhat, 12 seeds × 200 actions                  | any violated invariant                                      |
| Coverage                               | solidity-coverage                                | below 100% lines, statements, functions; below 98% branches |
| Static analysis                        | Slither 0.11.6                                   | any finding, informational included                         |
| Stateful fuzzing                       | Medusa 1.5.1, 150,000 calls                      | any failed property or assertion                            |
| Contract size                          | EIP-170 check                                    | runtime bytecode over 24,576 bytes                          |
| Generated ABI                          | diff                                             | frontend ABI out of date                                    |
| Frontend                               | eslint, tsc, vitest, production build            | any failure                                                 |
| End to end                             | Playwright against a local chain                 | any failed step                                             |
| Secrets                                | gitleaks, full history                           | any finding                                                 |
| Dependencies                           | `npm audit` on the dapp's whole tree             | high severity                                               |
| Dependency changes                     | dependency review (off until enabled, see below) | high severity introduced by a pull request                  |
| JavaScript and TypeScript analysis     | CodeQL, security-extended                        | any alert (reported to code scanning)                       |

A nightly workflow (`torture-test.yml`) runs a five-million-call Medusa campaign and 150 invariant
seeds of 400 actions from a seed that changes every night.

Two things the pipeline does not gate, and why:

- **Dependency review** needs GitHub's dependency graph, which is a repository setting. Turn the
  graph on under Settings → Advanced Security, then set the repository variable
  `DEPENDENCY_REVIEW` to `true`; the step is skipped until then.
- **`npm audit` on the contract tooling.** Hardhat 2's toolchain carries known advisories in
  development-only transitive packages (`tmp` through `solc`, `ws` through ethers v5). None of it
  is deployed or shipped to a browser. The dapp's tree, which is, audits clean and is gated.

Tools are pinned: npm packages by exact version and lockfile, actions by commit, downloaded
binaries by SHA-256.

## Invariants

Checked after every action in the randomised tests and as Medusa properties:

1. `address(this).balance == totalMarginBalance + longPot + shortPot` (≥ if coin is force-sent).
2. Accrual conserves the pots: what one pot loses the other gains, to the wei.
3. `totalMarginBalance` equals the sum of all margin balances.
4. Each pot covers what its positions would be paid if they all closed, to within rounding dust in
   the pot's favour.
5. `poke()` never reverts, for any difficulty and any gap in blocks.
6. The funding rate stays within the cap and the mark within `index × (1 ± premiumScale)`.
7. After every position is closed and every balance withdrawn, the contract holds only dust.

## Trust assumptions

- **The difficulty opcode reports proof-of-work difficulty.** True on ETC and Mordor. The
  constructor refuses to deploy where it does not.
- **Miners do not find it profitable to move difficulty.** Raising the index means withholding
  hashrate and forgoing block rewards for at least the smoothing window. The profit from doing so
  is bounded by the matched size the miner holds. With thin network hashrate (Mordor) this is
  cheap; do not read anything into testnet prices.
- **Someone calls the contract.** The moving average is sampled when the contract is touched.
  Whoever touches it chooses the block, and so the sample, within what consensus allows difficulty
  to move per block.

## Known limitations

- A position has exposure only while matched; exposure on the heavier side floats.
- Losses beyond a liquidated position's margin are borne by the rest of its own side.
- Positions on the heavier side can dilute each other by adding nominal size.
- The index excludes fees and uncle rewards.
- No partial close, no partial liquidation, no transfer of positions.
- `getOpenPositions` enumerates all positions; a production interface needs an indexer.

## Reporting

Please report vulnerabilities privately through GitHub's "Report a vulnerability" on this
repository, not in a public issue.
