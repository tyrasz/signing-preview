# Test fixtures

What the tests replay: mined transactions and operations, typed data people signed, a node's recorded answers, and
the runtime code of contracts as deployed (read with `eth_getCode`), so the tests run without a network against
what the chains run. None of it is in the package (`package.json`'s `files`).

The calls, signatures and recorded answers are public chain data. The contract code and the Solidity sources below
are their authors' work, on their authors' terms, not this project's MIT licence. This file says whose each is and
what licence its sources carry, as looked up on [Sourcify](https://sourcify.dev) on 2026-12-08: a verified contract's
sources, each with its licence marker, are at
`https://sourcify.dev/server/v2/contract/<chain id>/<address>?fields=sources`.

## Contract code read from the chains

| File | Contract | Chain | Verified on Sourcify as | Licence markers of its sources |
| --- | --- | --- | --- | --- |
| `ambire.json` | `0x0f2aa7bcda3d9d210df69a394b6965cb2566c828` | Base (8453) | AmbireAccount | agpl-3.0 |
| `barz.json` | `0xfde53272dcd7938d16e031a6989753c321728332` | BNB Chain (56) | AccountFacet | Apache-2.0, GPL-3.0, GPL-3.0-only, MIT |
| `barz.json` | `0xee1af8e967ec04c84711842796a5e714d2fd33e6` | BNB Chain (56) | Secp256r1VerificationFacet | Apache-2.0, GPL-3.0, GPL-3.0-only, MIT |
| `barz.json` | `0xce36b85d12d81cd619c745c7717f3396e184ac7c` | BNB Chain (56) | DiamondLoupeFacet | Apache-2.0, MIT |
| `barz.json` | `0xa028d9d8f50b233c67a77728aa55006f29466782` (the account, 573 bytes), `0x2e7f1dae1f3799d20f5c31befdc7a620f664728d` (its facet registry) | BNB Chain (56) | not verified | none published there |
| `coinbase-copy.json` | `0xca7f2d0354902f772a83759c347921e681146aaf`, `0x645559f6e247ca85412724711a3af4f40987b749` | Base (8453) | not verified | none published there |
| `cosigned-7702.json` | `0x13e00e089f81ad9f36b655c9e9a07c6bf1489a5a`, `0x980df04b4e8c40bc728198f998459700d97f083b` | BNB Chain (56) | not verified | none published there |
| `cosigned-7702-v2.json` | `0x6640c1cccaf07dbe765ec05e294fe427cc92831c`, `0x82eace5d23ef8fc5e825a05e8eacd908289ee4dc` | BNB Chain (56) | not verified | none published there |
| `erc4337-gaps.json` | `0xbac849bb641841b44e965fb01a4bf5f074f84b4d` | BNB Chain (56) | Kernel | GPL-3.0, GPL-3.0-only, MIT, MIT OR Apache-2.0 |
| `erc4337-gaps.json` | `0xd703aae79538628d27099b8c4f621be4ccd142d5` | BNB Chain (56) | FactoryStaker | GPL-3.0, GPL-3.0-only, MIT |
| `erc4337-gaps.json` | `0xaac5d4240af87249b3f71bc8e4a2cae074a3e419` | BNB Chain (56) | KernelFactory | MIT |
| `erc4337-gaps.json` | `0x845adb2c711129d4f3966735ed98a9f09fc4ce57` | BNB Chain (56) | ECDSAValidator | GPL-3.0, MIT |
| `erc4337-gaps.json` | `0xefc2c1444ebcc4db75e7613d20c6a62ff67a167c` (451 bytes) | BNB Chain (56) | not verified | none published there |
| `erc4337-gaps.json` | `0x8bf5b18b733a864c17cd92615cd45d833fcfe105` | Base (8453) | VerifyingPaymaster | AGPL-3.0-only, GPL-3.0, GPL-3.0-only, MIT |
| `exa-mav1.json` | `0x0046000000000151008789797b54fdb500e2a61e` | Arbitrum One (42161) | UpgradeableModularAccount | CC0-1.0, GPL-3.0-or-later, MIT |
| `exa-mav1.json` | `0x9d654197aa393d198b628e9f4cc03903574cd7d5` | Arbitrum One (42161) | not verified | none published there |
| `k1mee-session.json` | `0x0000000031ef4155c978d48a8a7d4edba03b04fe` | Arbitrum One (42161) | K1MeeValidator | AGPL-3.0-only, Apache-2.0, GPL-3.0, LGPL-3.0-only, MIT, Unlicense |
| `mav2-multisig.json` | `0x00000000000002377b26b1eda7b0bc371c60dd4f` | Arbitrum One (42161) | ModularAccount | CC0-1.0, GPL-3.0, GPL-3.0-only, GPL-3.0-or-later, MIT |
| `mav2-multisig.json` | `0xcbecfad4196836b5185dac5c2f3c81b19ed7a3e6` | Arbitrum One (42161) | MultiSigValidationModule | CC0-1.0, GPL-3.0, GPL-3.0-or-later, MIT |
| `nexus-k1mee.json` | `0x00000000383e8cbe298514674ea60ee1d1de50ac` | Base (8453) | Nexus | GPL-3.0, GPL-3.0-only, LGPL-3.0-only, MIT, MIT OR Apache-2.0 |
| `nexus-k1mee.json` | `0x0000006648ed9b2b842552be63af870bc74af837` | Base (8453) | NexusAccountFactory | GPL-3.0, GPL-3.0-only, MIT |
| `nexus-k1mee.json` | `0x0000003edf18913c01cbc482c978bbd3d6e8ffa3` | Base (8453) | NexusBootstrap | GPL-3.0, MIT, MIT OR Apache-2.0 |
| `nexus-mee3.json` | `0x0000000020fe2f30453074ad916edeb653ec7e9d` | Base (8453) | Nexus | GPL-3.0, LGPL-3.0-only, MIT, MIT OR Apache-2.0 |
| `nexus-mee3.json` | `0x0000000002d3cc5642a748b6783f32c032616e03` | Base (8453) | K1MeeValidator | AGPL-3.0-only, Apache-2.0, GPL-3.0, LGPL-3.0-only, MIT, Unlicense |
| `okx-eip191-verifier.json` | `0x36d3cbd83961868398d056efbf50f5ce15528c0d`, `0xd963ba3b7c1ca15abf60606c9bea4ab545cffe99` | BNB Chain (56) | not verified | none published there |
| `okx-passkey-verifier.json` | `0x36d3cbd83961868398d056efbf50f5ce15528c0d`, `0x47f00fd16ccfdcec08617373f524a5e68ac8a29a` | OP Mainnet (10) | not verified | none published there |

The markers are the source files' own `SPDX-License-Identifier` lines, all that appear among a contract's sources:
a contract is compiled from its own files and the libraries they import, so several appear together.

These files also hold accounts' proxies, a few hundred bytes each, that hand every call to an implementation:
`exa-mav1.json` (`proxy`), `mav2-multisig.json` (`account`), `semi-modular-proxy.json` (`code`),
`okx-eip191-verifier.json` and `okx-passkey-verifier.json` (the accounts and the verifier's proxy among `codes`).

Where the table says "not verified", no source or licence for that code was found on Sourcify: it is kept here as
the chain publishes it, to test against, and every right in it stays its author's.

## Solidity sources

- `zerodev-webauthn/`: ZeroDev's WebAuthn validator sources and the OpenZeppelin file they import, MIT, with their
  own headers; see its [README](zerodev-webauthn/README.md).
- `KernelPasskey.sol` and `SimulationMocks.sol` are this project's own.
