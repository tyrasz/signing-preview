# Changelog

Releases are tagged `v<version>` and listed on the repository's
[releases page](https://github.com/tyrasz/signing-preview/releases), each with the built package attached.
Versions follow [semantic versioning](https://semver.org): before 1.0, a minor version may change the library's
API. The `Preview` JSON is versioned on its own, by its `schema` field.

## [0.1.0] - 2026-12-08

The first tagged release.

- Previews of EIP-1193 signing requests: transactions, `wallet_sendCalls` batches, EIP-712 typed data, messages,
  ERC-4337 UserOperations and Safe transactions, on Ethereum, Arbitrum One, Base, OP Mainnet, Polygon, BNB Chain
  and HyperEVM, and Hyperliquid's HyperCore actions.
- Simulation through the chain's node and through a local EVM (`signing-preview/fork`); UserOperations are run
  whole, as their EntryPoint runs them (v0.6 to v0.9).
- The interceptor for wallets and dApps (`signing-preview/interceptor`), the HTTP server and the
  `signing-preview` command (`signing-preview/server`) with their OpenAPI document, and two browser bundles.
- The package says whose code it carries ([THIRD-PARTY-NOTICES.md](https://github.com/tyrasz/signing-preview/blob/main/THIRD-PARTY-NOTICES.md)): the EntryPoint
  simulation code is under the GNU GPL, version 3, and comes with its source; the package's licence reads
  `MIT AND GPL-3.0-only`.
- How to report a vulnerability: [SECURITY.md](https://github.com/tyrasz/signing-preview/blob/main/SECURITY.md).
