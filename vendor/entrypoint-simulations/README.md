# The EntryPoint simulation code's sources

`src/entrypoint-simulations.ts` holds runtime code for the ERC-4337 EntryPoints (v0.6 to v0.9) that a simulation
puts in place of an EntryPoint's own. This folder holds the Solidity it is compiled from: for each version, the
contract's file and every file it imports, at the path the compiler knows it by, exactly as compiled.
`scripts/build-entrypoint-simulations.ts` (`npm run build:entrypoints`) fetches the pinned packages named below,
makes the changes, compiles, and writes both that file and this folder; with `--check`, as CI runs it, it fails
if either differs from what it would write. Nothing here is written by hand except this file.

## Where each comes from

| Folder | Contract compiled | Sources | Compiler and settings |
| --- | --- | --- | --- |
| `v0.6` | `core/EntryPoint.sol`: `EntryPoint` | `@account-abstraction/contracts` 0.6.0 (`core`, `interfaces`, `utils`), `@openzeppelin/contracts` 4.9.6 | solc 0.8.17, via IR, optimizer at 1,000,000 runs |
| `v0.7` | `core/EntryPointSimulations.sol`: `EntryPointSimulations` | `@account-abstraction/contracts` 0.7.0, `@openzeppelin/contracts` 5.0.2 | solc 0.8.23, via IR, 1,000,000 runs, EVM version paris |
| `v0.8` | `core/EntryPointSimulations.sol`: `EntryPointSimulations` | `@account-abstraction/contracts` 0.8.0, `@openzeppelin/contracts` 5.1.0 | solc 0.8.28, via IR, 1,000,000 runs, EVM version cancun |
| `v0.9` | `contracts/core/EntryPointSimulations.sol`: `EntryPointSimulations` | the sources of the EntryPoint deployed at `0x433709009B8330FDa32311DF1C2AFA402eD8D009` on Ethereum, as verified on Sourcify (OpenZeppelin's files among them), with `core/EntryPointSimulations.sol` and `interfaces/IEntryPointSimulations.sol` of `@account-abstraction/contracts` 0.9.0-rc.1 | solc 0.8.28, with the deployed EntryPoint's own settings (via IR, 1,000,000 runs, EVM version cancun) |

The packages are the npm registry's, each checked against the sha512 integrity the script pins; v0.9's verified
sources are checked against a sha256 the script pins. `@account-abstraction/contracts` is eth-infinitism's
[account-abstraction](https://github.com/eth-infinitism/account-abstraction); `@openzeppelin/contracts` is
[OpenZeppelin Contracts](https://github.com/OpenZeppelin/openzeppelin-contracts).

## What was changed

Four files differ from their upstream, and each says so in its first line. The changes were made on 2026-11-09;
the first line saying so was added on 2026-12-08.

- `v0.6/core/EntryPoint.sol`: `simulateHandleOp` returns its result (the account's and the paymaster's validation
  data whole) instead of reverting with it; the `SenderCreator`, an immutable upstream, is the deployed one
  (`0x7fc98430eAEdbb6070B35B39D798725049088348`) as a constant; and the simulation-only check that a paymaster has
  code takes a paymaster of address 0 as no paymaster.
- `v0.7/core/EntryPointSimulations.sol`, `v0.8/core/EntryPointSimulations.sol` and
  `v0.9/contracts/core/EntryPointSimulations.sol`: `depositTo` no longer spends extra gas on purpose, and the same
  check takes a paymaster of address 0 as no paymaster.

Every other file is byte for byte its upstream's.

## Licences

Each file carries its own `SPDX-License-Identifier`, which is its author's statement and is kept as it came:

- the EntryPoint's own contracts (`core/EntryPoint.sol`, `EntryPointSimulations.sol`, `NonceManager.sol`,
  `SenderCreator.sol`, `StakeManager.sol` in every version, and in v0.6 and v0.7 the rest of `core` and
  `interfaces` too) are marked `GPL-3.0` or `GPL-3.0-only`: the GNU General Public License, version 3, whose text
  is in [`LICENSES/GPL-3.0.txt`](../../LICENSES/GPL-3.0.txt);
- `utils/Exec.sol` in v0.6 and v0.7 is marked `LGPL-3.0-only`: the GNU Lesser General Public License, version 3,
  in [`LICENSES/LGPL-3.0.txt`](../../LICENSES/LGPL-3.0.txt);
- the other files of v0.8 and v0.9, and OpenZeppelin's in every version, are marked `MIT`.

The npm packages these came from ship no licence file, and `@account-abstraction/contracts` names MIT in its
`package.json` while its files say the above. This project goes by the files: it treats the compiled code as
covered by the GPL, version 3, and so keeps its source here, with the changes named.

The changes are this project's, and are offered under the same licences as the files they are in.
