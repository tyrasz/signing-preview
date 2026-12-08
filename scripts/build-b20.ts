// Compiles the Solidity references the local EVM runs for Base's native token standard (B20) and writes
// src/b20-reference.ts:
//
//   npm run build:b20              (writes the file)
//   npm run build:b20 -- --check   (compiles, and fails if the committed file differs)
//   npm run build:b20 -- --update  (fetches base-std's main again into vendor/base-std, and says what changed)
//
// Base's node runs B20 tokens itself, in Rust: each token's code is the marker byte 0xef, so there is no EVM code to
// run. The Base Standard Library (github.com/base/base-std) ships a Solidity reference for each of them, which Base
// keeps behaving like the Rust precompiles and storing state in the same slots (its suite runs against both): the
// token variants (MockB20Asset, MockB20Stablecoin) and the registries a token asks on every transfer
// (MockPolicyRegistry, MockActivationRegistry), and the factory that creates tokens (MockB20Factory). Compiled here,
// they run in the local EVM in place of the markers, on the chain's own storage (src/fork-simulator.ts:
// nativeStandIn). The factory writes a new token's state with two of Foundry's cheatcodes, vm.etch and vm.store,
// which the local EVM answers for it: the token's code becomes the chain's marker, and each store is a write to the
// token's own storage, priced as one (src/fork-simulator.ts). Its Vm interface is the two functions it calls, here
// (VM_SOURCE), not forge-std's.
//
// The sources are base/base-std's `main` as fetched on 2026-11-12 (raw.githubusercontent.com), kept in
// vendor/base-std with its licence (MIT) and checked against a sha256 over them (each path and content, in path
// order), so the build needs no network and gives the same output for good. `main`, not the latest tag (v1.1.0), is
// what Base runs: v1.1.0's token takes a transfer to the token's own address, which the chain refuses
// (InvalidReceiver), as `main`'s does. --update fetches `main` again (the branch moves: a change to what Base runs
// shows there first) and prints the new hash, to be checked against the chain before it replaces SOURCES_SHA256.
// The compiler is this repository's solc (package.json), so the output depends on nothing else.
//
// Checked against the live precompiles call by call (188 calls to a token, 372 to the registries, 141 creations and
// what the tokens answered after), the references differ in a few ways, patched here (PATCHES) so that they do what
// the chain does:
//   - the token's bootstrap window: the reference lets the factory skip every role and policy check until a flag it
//     alone stores is set; the chain never stores that flag (a created token's slot for it is 0), so read from the
//     chain's storage the window would be open for good. The chain's factory is native code that calls a token only
//     as it creates it, so the window is open only then: to calls from the factory's address while the local EVM
//     runs the factory's creation of that token, which it marks in the token's transient storage
//     (B20_BOOTSTRAP_SLOT, from the factory's vm.etch of the token to the end of its createB20). A transaction sent
//     from the factory's own address, which only a simulation can send, is an ordinary caller, as on the chain
//     (measured: mint, burn, seize, grantRole, pause, setters and transfers from 0xb20f… refused or checked as
//     anyone's), and so is grantInitialAdmin, this patch's own (below), refused with its selector as a function the
//     token hasn't. The factory writes no flag, and answers isB20Initialized by whether the token exists, as the
//     chain does (measured: true for a created token, false for an address with none). It etches the chain's
//     marker, not the reference's code.
//   - in that window the reference let the factory skip every role check, where the chain's burn, burnWithMemo
//     and seizeWithMemo check theirs (measured: a creation whose init call burns or seizes fails
//     AccessControlUnauthorizedAccount of the factory and BURN_ROLE or SEIZE_ROLE, after the pause check and
//     before the function's own checks, charged the role's read, unless an earlier init call granted the factory
//     the role): they check it here too (onlyRoleHeld), and the window's other role-gated functions (mint,
//     burnBlocked, the grants, pause, the setters, the multiplier's functions, announce) skip it, as on the chain;
//   - permit to spender 0 (after the nonce is written, as the chain writes it once the signature verifies): the
//     chain refuses it (InvalidSpender), the reference didn't;
//   - MAX_SUPPLY_CAP() and the policy registry's ALWAYS_ALLOW_ID() and ALWAYS_BLOCK_ID() are the references' own:
//     the chain has no such functions;
//   - a call to no function of the token's: the chain reverts with the call's first four bytes (0x00000000 when it
//     has fewer), or with NonPayable() when value is sent, where the reference reverted empty;
//   - the activation registry's admin: the chain's (its configuration's), not the reference's placeholder;
//   - an asset's fromUIAmount and toRawBalance read the multiplier before they multiply the amount by 1e18, as the
//     chain's do: an amount that overflows is charged those reads before it fails Panic(0x11) (measured: 4,200 more
//     with nothing pending, 2,200 with an update that took effect), where the reference failed before reading;
//   - transferFrom and transferFromWithMemo check the allowance first and write it after the transfer and its
//     Transfer event (before the Memo), as the chain does, where the reference wrote it before the transfer: in a
//     static call the chain's write fails at the balance, after the policies and the balance are read (measured:
//     4,200 more than the reference's with no policies, 10,500 with the live token's, and InsufficientBalance where
//     the balance is short);
//   - pause and unpause decode the whole list before anything, as the chain does: a feature out of range (4 or
//     more) fails as calldata the token can't decode, the selector, with nothing read (the reference read the role
//     and wrote the features before it: 20,200 more, 24,200 on a cold token, or AccessControlUnauthorizedAccount
//     without the role); and the paused features are read and written once, whatever the list (the reference read
//     and wrote them for each feature: a two-feature list given its least gas ran out here, at a write the chain
//     doesn't make).
//   - the policy registry's writes ask the activation registry whether it is switched on (checkActivated: the flag
//     in that registry's storage, cold or warm as the chain's read of it), once their calldata decodes and before
//     any check of their arguments, as the chain's do, and are refused with FeatureNotActivated(feature) while it
//     is off; its views don't ask. The reference has no such gate (measured: each write 2,100 more on the chain,
//     100 with the flag warm; with the flag off, the chain's revert charged that read alone);
//   - and they write a member's flag, a pending admin and the policy counter as whole slots, without reading them
//     first, and read the counter once, as the chain does, where the compiled reference read each slot before
//     writing it, and the counter three times (measured: a creation 200 less on the chain than the reads it lacks
//     besides, a repeated account and finalizeUpdateAdmin 100 less, renounceAdmin's least gas 11,187 there and
//     9,413 here, its read of the pending admin before EIP-2200's sentry, a static updateAllowlist charged a cold
//     read the chain's write fails before).
//   - a composite's children are read as the chain reads them, the length once and each slot of four ids once, all
//     before the first child is asked, and written so, each slot whole, the length, and the old list's slots past
//     the new one zeroed, where the reference read the length and the shared slot again for each child (a two-child
//     UNION 300 high), its copy to memory read a slot past the last of four children or none (a token's transfer
//     under a four-child UNION 2,200 high, compositePolicyChildIds 2,100), and shrinking a list cleared its tail
//     and wrote the slot again (100 high).
// Four things the chain does to any call are done by the local EVM instead (src/fork-simulator.ts): value sent to a
// token or registry is refused with NonPayable(); a token or registry run as another contract's code (DELEGATECALL)
// with DelegateCallNotAllowed(); calldata a function can't decode reverts with the call's selector, where the
// reference reverts empty (its only empty revert); and a bool argument (updateAllowlist's, updateBlocklist's) is
// decoded as the chain decodes it, any word with its upper 31 bytes zero, true unless it is 0 (the reference's
// decoder takes 0 and 1 alone): such a word runs as 1.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getAddress, keccak256, toHex } from 'viem';

const root = new URL('..', import.meta.url).pathname;
const BASE = 'https://raw.githubusercontent.com/base/base-std/main/';
/** The files compiled (the references, their storage libraries, and the interfaces and libraries they import). */
const FILES = [
  'src/StdPrecompiles.sol',
  'src/interfaces/IActivationRegistry.sol', 'src/interfaces/IB20.sol', 'src/interfaces/IB20Asset.sol', 'src/interfaces/IB20Factory.sol',
  'src/interfaces/IB20Stablecoin.sol', 'src/interfaces/IERC165.sol', 'src/interfaces/IERC8056.sol', 'src/interfaces/IPolicyRegistry.sol',
  'src/lib/B20Constants.sol', 'src/lib/B20FactoryLib.sol',
  'test/lib/mocks/ActivationRegistryFeatureList.sol', 'test/lib/mocks/MockActivationRegistry.sol', 'test/lib/mocks/MockActivationRegistryStorage.sol',
  'test/lib/mocks/MockB20.sol', 'test/lib/mocks/MockB20Asset.sol', 'test/lib/mocks/MockB20Factory.sol', 'test/lib/mocks/MockB20Stablecoin.sol', 'test/lib/mocks/MockB20Storage.sol',
  'test/lib/mocks/MockPolicyRegistry.sol', 'test/lib/mocks/MockPolicyRegistryStorage.sol',
] as const;
const SOURCES_SHA256 = '7b5172add3d241aac80c4be0b0183cb0ef316b7981dd083f03e52a59d32635f9';
/** The contracts written out, by the name the generated file gives each one's runtime code. */
const OUTPUTS = {
  B20_ASSET_CODE: ['test/lib/mocks/MockB20Asset.sol', 'MockB20Asset'],
  B20_STABLECOIN_CODE: ['test/lib/mocks/MockB20Stablecoin.sol', 'MockB20Stablecoin'],
  POLICY_REGISTRY_CODE: ['test/lib/mocks/MockPolicyRegistry.sol', 'MockPolicyRegistry'],
  ACTIVATION_REGISTRY_CODE: ['test/lib/mocks/MockActivationRegistry.sol', 'MockActivationRegistry'],
  B20_FACTORY_CODE: ['test/lib/mocks/MockB20Factory.sol', 'MockB20Factory'],
} as const;
/**
 * The cheatcodes the factory calls (forge-std's Vm, cut to them): the local EVM answers them for the factory alone.
 * etch and store return a word here (forge-std's return nothing), so that the compiled call doesn't first check the
 * address has code, which the cheatcodes' hasn't; the local EVM's answer is that word.
 */
const VM_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
interface Vm {
    function etch(address target, bytes calldata newRuntimeBytecode) external returns (bool);
    function store(address target, bytes32 slot, bytes32 value) external returns (bool);
    function load(address target, bytes32 slot) external view returns (bytes32 data);
}
`;
/**
 * Where the local EVM marks a token's bootstrap window, in the token's transient storage (EIP-1153): set as the factory's
 * reference etches the token, cleared as its createB20 ends (src/fork-simulator.ts). Nothing else can write a token's
 * transient storage: its code is the marker, and the local EVM runs its reference at its own address alone.
 */
const B20_BOOTSTRAP_SLOT = keccak256(toHex('signing-preview.b20.bootstrap'));
/** Base's activation registry admin (its admin() on the chain: the chain configuration's, the registry storing none). */
const ACTIVATION_ADMIN = getAddress('0xce3a3bee7e72e2a24079f3c0cb3b97740ed425a9');
/** The changes made to the sources before compiling (see the top of the file): each must occur exactly once. */
/** A write's array argument, by name (the policy registry's accounts or child policy ids), from its declaration. */
const ARRAY_ARGUMENT = /(?:address|uint64)\[\] calldata (\w+)/;
const PATCHES: Record<string, [string, string][]> = {
  'test/lib/mocks/MockB20.sol': [
    // The bootstrap window: open to the factory's calls only while the local EVM runs its creation of this token (the
    // mark in the token's transient storage, B20_BOOTSTRAP_SLOT), not to a transaction sent from its address.
    ['        return msg.sender == FACTORY && !MockB20Storage.layout().initialized;\n', '        return msg.sender == FACTORY && _bootstrapping();\n'],
    // (After the nonce is written: the node writes it, and charges it, once the signature verifies.)
    ['            $.nonces[owner] = nonce + 1;\n        }\n', '            $.nonces[owner] = nonce + 1;\n        }\n        if (spender == address(0)) revert InvalidSpender(spender);\n'],
    // The default admin role granted under the factory's bootstrap (an init call): the chain reads the admin count
    // first, and refuses it on a token without admins (measured: a creation with no admin whose init call grants it
    // fails AccessControlUnauthorizedAccount(factory, 0); with an admin, such a grant costs one read more). The
    // factory's own grant of the initial admin, which the chain's creation writes itself, goes another way.
    ['    function grantRole(bytes32 role, address account) external onlyRoleAdmin(role) {\n        _grantRole(role, account);\n    }\n',
      `    function grantRole(bytes32 role, address account) external onlyRoleAdmin(role) {
        if (role == DEFAULT_ADMIN_ROLE && _isPrivileged() && MockB20Storage.layout().adminCount == 0) {
            revert AccessControlUnauthorizedAccount(msg.sender, DEFAULT_ADMIN_ROLE);
        }
        _grantRole(role, account);
    }

    function grantInitialAdmin(address account) external {
        bool done;
        assembly { done := tload(0x5f0b4a63c4f34c1c1b0e3f6b9b9d0b6b2f2f8f6f0e3c1a7a2b6d5e4c3b2a1900) }
        if (!_isPrivileged() || done) {
            assembly { mstore(0, shl(224, 0x62a80d42)) revert(0, 4) }
        }
        assembly { tstore(0x5f0b4a63c4f34c1c1b0e3f6b9b9d0b6b2f2f8f6f0e3c1a7a2b6d5e4c3b2a1900, 1) }
        if (account != address(0)) _grantRole(DEFAULT_ADMIN_ROLE, account);
    }
`],
    // burn, burnWithMemo and seizeWithMemo check the caller's role in the bootstrap window too, as the chain's do
    // (measured on Base's node: a creation whose init call burns or seizes fails AccessControlUnauthorizedAccount
    // of the factory and BURN_ROLE or SEIZE_ROLE, after the pause check and before the function's own checks, the
    // role's flag read; it goes through once an init call has granted the factory the role, and is refused again
    // once one has revoked it). The window's other role-gated functions (mint, mintWithMemo, batchMint, burnBlocked,
    // the grants, pause and unpause, the setters, the multiplier's, announce) skip the check, as the chain's do.
    ['    modifier onlyRoleAdmin(bytes32 role) {\n', `    modifier onlyRoleHeld(bytes32 role) {
        if (!hasRole(role, msg.sender)) revert AccessControlUnauthorizedAccount(msg.sender, role);
        _;
    }

    modifier onlyRoleAdmin(bytes32 role) {
`],
    ['    function burn(uint256 amount) external whenNotPaused(PausableFeature.BURN) onlyRole(BURN_ROLE) {\n', '    function burn(uint256 amount) external whenNotPaused(PausableFeature.BURN) onlyRoleHeld(BURN_ROLE) {\n'],
    ['        whenNotPaused(PausableFeature.BURN)\n        onlyRole(BURN_ROLE)\n', '        whenNotPaused(PausableFeature.BURN)\n        onlyRoleHeld(BURN_ROLE)\n'],
    ['        whenNotPaused(PausableFeature.SEIZE)\n        onlyRole(SEIZE_ROLE)\n', '        whenNotPaused(PausableFeature.SEIZE)\n        onlyRoleHeld(SEIZE_ROLE)\n'],
    ['    uint256 public constant MAX_SUPPLY_CAP = B20Constants.MAX_SUPPLY_CAP;', '    uint256 internal constant MAX_SUPPLY_CAP = B20Constants.MAX_SUPPLY_CAP;'],
    // transferFrom and transferFromWithMemo: the chain checks the allowance first, and writes it after the transfer
    // and its Transfer event (before transferFromWithMemo's Memo), where the reference wrote it before the transfer
    // (measured: a static call's write fails at the balance, after the policies and the balance are read; a second
    // transferFrom in a transaction runs out until 2,201 over its charge, transferFromWithMemo 701).
    ['        _consumeAllowance(from, msg.sender, amount);\n        _transfer(from, to, amount);\n        return true;\n',
      '        uint256 allowance_ = _checkAllowance(from, msg.sender, amount);\n        _transfer(from, to, amount);\n        _spendAllowance(from, msg.sender, allowance_, amount);\n        return true;\n'],
    ['        _consumeAllowance(from, msg.sender, amount);\n        _transfer(from, to, amount);\n        emit Memo(msg.sender, memo);\n',
      '        uint256 allowance_ = _checkAllowance(from, msg.sender, amount);\n        _transfer(from, to, amount);\n        _spendAllowance(from, msg.sender, allowance_, amount);\n        emit Memo(msg.sender, memo);\n'],
    [`    function _consumeAllowance(address owner, address spender, uint256 amount) internal {
        uint256 current = MockB20Storage.layout().allowances[owner][spender];
        if (current != type(uint256).max) {
            if (current < amount) revert InsufficientAllowance(spender, current, amount);
            unchecked {
                MockB20Storage.layout().allowances[owner][spender] = current - amount;
            }
        }
    }
`, `    function _checkAllowance(address owner, address spender, uint256 amount) internal view returns (uint256 current) {
        current = MockB20Storage.layout().allowances[owner][spender];
        if (current != type(uint256).max && current < amount) revert InsufficientAllowance(spender, current, amount);
    }

    function _spendAllowance(address owner, address spender, uint256 current, uint256 amount) internal {
        if (current != type(uint256).max) {
            unchecked {
                MockB20Storage.layout().allowances[owner][spender] = current - amount;
            }
        }
    }
`],
    // pause and unpause: the chain decodes the whole list before anything, so a feature out of range fails as
    // calldata it can't decode (the selector, with nothing read: the reference checked its role and wrote the
    // features before it), and then reads and writes the paused features once, whatever the list (the reference
    // read and wrote them for each feature, a duplicate too).
    [`    function pause(PausableFeature[] calldata features) external onlyRole(PAUSE_ROLE) {
        if (features.length == 0) revert EmptyFeatureSet();
        MockB20Storage.Layout storage $ = MockB20Storage.layout();
        for (uint256 i = 0; i < features.length; i++) {
            $.pausedVectors |= uint256(1) << uint8(features[i]);
        }
        emit Paused(msg.sender, features);
    }
`, `    function pause(PausableFeature[] calldata features) external {
        uint256 bits = _featureBits(features);
        _requireRole(PAUSE_ROLE);
        if (features.length == 0) revert EmptyFeatureSet();
        MockB20Storage.layout().pausedVectors |= bits;
        emit Paused(msg.sender, features);
    }
`],
    [`    function unpause(PausableFeature[] calldata features) external onlyRole(UNPAUSE_ROLE) {
        if (features.length == 0) revert EmptyFeatureSet();
        MockB20Storage.Layout storage $ = MockB20Storage.layout();
        for (uint256 i = 0; i < features.length; i++) {
            $.pausedVectors &= ~(uint256(1) << uint8(features[i]));
        }
        emit Unpaused(msg.sender, features);
    }
`, `    function unpause(PausableFeature[] calldata features) external {
        uint256 bits = _featureBits(features);
        _requireRole(UNPAUSE_ROLE);
        if (features.length == 0) revert EmptyFeatureSet();
        MockB20Storage.layout().pausedVectors &= ~bits;
        emit Unpaused(msg.sender, features);
    }

    /// (Each feature read is checked: one out of range reverts empty, as calldata the token can't decode.)
    function _featureBits(PausableFeature[] calldata features) internal pure returns (uint256 bits) {
        for (uint256 i = 0; i < features.length; i++) {
            bits |= uint256(1) << uint8(features[i]);
        }
    }
`],
    ['    function _isPrivileged() internal view returns (bool) {', `    fallback() external payable {
        assembly {
            if callvalue() { mstore(0, shl(224, 0x6fb1b0e9)) revert(0, 4) }
            mstore(0, 0)
            if gt(calldatasize(), 3) { mstore(0, calldataload(0)) }
            revert(0, 4)
        }
    }

    /// Whether the factory is creating this token: marked by the local EVM in its transient storage.
    function _bootstrapping() internal view returns (bool open) {
        assembly { open := iszero(iszero(tload(${B20_BOOTSTRAP_SLOT}))) }
    }

    function _isPrivileged() internal view returns (bool) {`],
  ],
  'test/lib/mocks/MockB20Asset.sol': [
    // fromUIAmount and toRawBalance: the chain reads the multiplier before it multiplies the amount by 1e18, so an
    // amount that overflows is charged those reads (the reference panicked before it read anything).
    ['        return (uiAmount * WAD_PRECISION) / _multiplier();\n', '        uint256 multiplier_ = _multiplier();\n        return (uiAmount * WAD_PRECISION) / multiplier_;\n'],
  ],
  'test/lib/mocks/MockPolicyRegistry.sol': [
    // A composite's children, read as the node reads them (_childIds): the list's length once, then each of its slots
    // (four ids a slot) once, all before the first child is asked, where the reference's index access read the length
    // again for each child's bounds check and the shared slot again for each id in it (a two-child UNION or
    // INTERSECT 300 high), and a copy to memory (compositePolicyChildIds's return, and this patch's first form) read
    // one slot past the last when the count is a multiple of four or none (2,100 high cold, 100 warm: four children
    // are the most a write allows).
    ...(['_isAuthorizedUnion', '_isAuthorizedIntersect'].map((name): [string, string] => [
      `    function ${name}(uint64 policyId, address account) internal view returns (bool) {\n        uint64[] storage childPolicyIds = MockPolicyRegistryStorage.layout().children[policyId];\n`,
      `    function ${name}(uint64 policyId, address account) internal view returns (bool) {\n        uint64[] memory childPolicyIds = _childIds(policyId);\n`])),
    ['        return MockPolicyRegistryStorage.layout().children[policyId];\n', '        return _childIds(policyId);\n'],
    // And written as the node writes them (_storeChildIds): each packed slot whole, the length (whose old value the
    // node's write returns: read here after the first slot's write, so that a static call fails before it, as the
    // node's does), and the slots past the new length zeroed, where the reference cleared the old tail of a shrunk
    // list and then wrote its slot again (4 children to 2 or 3, 100 high).
    ['        MockPolicyRegistryStorage.layout().children[newPolicyId] = childPolicyIds;\n', '        _storeChildIds(newPolicyId, childPolicyIds);\n'],
    ['        MockPolicyRegistryStorage.layout().children[policyId] = childPolicyIds;\n', '        _storeChildIds(policyId, childPolicyIds);\n'],
    ['    uint64 public constant ALWAYS_ALLOW_ID = PolicyRegistryConstants.ALWAYS_ALLOW_ID;', '    uint64 internal constant ALWAYS_ALLOW_ID = PolicyRegistryConstants.ALWAYS_ALLOW_ID;'],
    ['    uint64 public constant ALWAYS_BLOCK_ID = PolicyRegistryConstants.ALWAYS_BLOCK_ID;', '    uint64 internal constant ALWAYS_BLOCK_ID = PolicyRegistryConstants.ALWAYS_BLOCK_ID;'],
    // Every write asks the activation registry whether the policy registry is switched on, once its calldata
    // decodes and before any check of its arguments, as the chain's does (it reads the flag in the activation
    // registry's storage: 2,100 cold, 100 warm; FeatureNotActivated(feature) while it is off). Views don't.
    ['import {MockPolicyRegistryStorage} from "base-std-test/lib/mocks/MockPolicyRegistryStorage.sol";\n',
      'import {MockPolicyRegistryStorage} from "base-std-test/lib/mocks/MockPolicyRegistryStorage.sol";\nimport {IActivationRegistry} from "base-std/interfaces/IActivationRegistry.sol";\nimport {StdPrecompiles} from "base-std/StdPrecompiles.sol";\nimport {ActivationRegistryFeatureList} from "base-std-test/lib/mocks/ActivationRegistryFeatureList.sol";\n'],
    ...[
      '    function createPolicy(address admin, PolicyType policyType) external returns (uint64 newPolicyId) {\n',
      '    function createPolicyWithAccounts(address admin, PolicyType policyType, address[] calldata accounts)\n        external\n        returns (uint64 newPolicyId)\n    {\n',
      '    function createCompositePolicy(address admin, PolicyType policyType, uint64[] calldata childPolicyIds)\n        external\n        returns (uint64 newPolicyId)\n    {\n',
      '    function stageUpdateAdmin(uint64 policyId, address newAdmin) external {\n',
      '    function finalizeUpdateAdmin(uint64 policyId) external {\n',
      '    function renounceAdmin(uint64 policyId) external {\n',
      '    function updateAllowlist(uint64 policyId, bool allowed, address[] calldata accounts) external {\n',
      '    function updateBlocklist(uint64 policyId, bool blocked, address[] calldata accounts) external {\n',
      '    function updateComposite(uint64 policyId, uint64[] calldata childPolicyIds) external {\n',
    ].map((head): [string, string] => [head, `${head}${ARRAY_ARGUMENT.exec(head) ? `        _decoded(${ARRAY_ARGUMENT.exec(head)![1]});\n` : ''}        _requireActivated();\n`]),
    // A member's flag, a pending admin and the counter are written whole, without reading the slot first, as the
    // chain writes them (the compiler reads a slot before writing a field narrower than it: 100 more for a flag
    // written twice in a call, finalizeUpdateAdmin's delete, and the counter, which the reference also read twice
    // more; and in a static call the chain's write fails before the cold read the compiler's would have made).
    // The counter is read once, as the chain reads it.
    [`        _writeBuiltins();
        MockPolicyRegistryStorage.Layout storage $ = MockPolicyRegistryStorage.layout();
        uint56 counter = $.nextCounter;
        // Solidity checked arithmetic panics with Panic(0x11) on uint56 overflow,
        // matching the Rust precompile which reverts with Panic(UnderOverflow) at COUNTER_MASK.
        $.nextCounter = counter + 1;
        newPolicyId = _makeId({policyType: policyType, counter: counter});
        $.policies[newPolicyId] = _encode(admin);
`, `        uint56 counter = _writeBuiltins();
        MockPolicyRegistryStorage.Layout storage $ = MockPolicyRegistryStorage.layout();
        // Solidity checked arithmetic panics with Panic(0x11) on uint56 overflow,
        // matching the Rust precompile which reverts with Panic(UnderOverflow) at COUNTER_MASK.
        uint56 next = counter + 1;
        _storeWord(MockPolicyRegistryStorage.nextCounterSlot(), next);
        newPolicyId = _makeId({policyType: policyType, counter: counter});
        $.policies[newPolicyId] = _encode(admin);
`],
    [`    function _writeBuiltins() internal {
        MockPolicyRegistryStorage.Layout storage $ = MockPolicyRegistryStorage.layout();
        if ($.nextCounter >= PolicyRegistryConstants.BUILTIN_POLICY_COUNT) return;
        uint256 packed = _encode(address(0));
        $.policies[PolicyRegistryConstants.ALWAYS_ALLOW_ID] = packed;
        $.policies[PolicyRegistryConstants.ALWAYS_BLOCK_ID] = packed;
        $.nextCounter = PolicyRegistryConstants.BUILTIN_POLICY_COUNT;
    }
`, `    function _writeBuiltins() internal returns (uint56 counter) {
        MockPolicyRegistryStorage.Layout storage $ = MockPolicyRegistryStorage.layout();
        counter = $.nextCounter;
        if (counter >= PolicyRegistryConstants.BUILTIN_POLICY_COUNT) return counter;
        uint256 packed = _encode(address(0));
        $.policies[PolicyRegistryConstants.ALWAYS_ALLOW_ID] = packed;
        $.policies[PolicyRegistryConstants.ALWAYS_BLOCK_ID] = packed;
        counter = PolicyRegistryConstants.BUILTIN_POLICY_COUNT;
        _storeWord(MockPolicyRegistryStorage.nextCounterSlot(), counter);
    }

    /// Base's dispatch decodes the whole calldata before anything else, so an array element out of its type's range
    /// (an address or uint64 with its upper bytes set) is refused there, before the flag is read: read here, each
    /// element is checked as the decoder checks it (an empty revert, which the local EVM answers with the selector).
    function _decoded(address[] calldata accounts) internal pure {
        uint256 all;
        for (uint256 i; i < accounts.length; ++i) all |= uint160(accounts[i]);
        if (all >> 160 != 0) revert();
    }

    function _decoded(uint64[] calldata ids) internal pure {
        uint256 all;
        for (uint256 i; i < ids.length; ++i) all |= ids[i];
        if (all >> 64 != 0) revert();
    }

    function _requireActivated() internal view {
        address registry = StdPrecompiles.ACTIVATION_REGISTRY_ADDRESS;
        bytes4 selector = IActivationRegistry.checkActivated.selector;
        bytes32 feature = ActivationRegistryFeatureList.POLICY_REGISTRY;
        assembly ("memory-safe") {
            mstore(0, selector)
            mstore(4, feature)
            if iszero(staticcall(gas(), registry, 0, 36, 0, 0)) {
                let p := mload(0x40)
                returndatacopy(p, 0, returndatasize())
                revert(p, returndatasize())
            }
        }
    }

    function _storeWord(bytes32 slot, uint256 value) internal {
        assembly ("memory-safe") { sstore(slot, value) }
    }

    /// A composite's children: the length read once, then each slot of four ids once (none past the last).
    function _childIds(uint64 policyId) internal view returns (uint64[] memory ids) {
        bytes32 slot = MockPolicyRegistryStorage.childrenSlot(policyId);
        uint256 count;
        uint256 first;
        assembly ("memory-safe") {
            count := sload(slot)
            mstore(0, slot)
            first := keccak256(0, 32)
        }
        ids = new uint64[](count);
        uint256 word;
        for (uint256 i; i < count; ++i) {
            if (i % 4 == 0) assembly ("memory-safe") { word := sload(add(first, div(i, 4))) }
            ids[i] = uint64(word >> (64 * (i % 4)));
        }
    }

    /// A composite's children written: each slot of four ids whole, the length, and the old list's slots past the new
    /// one's zeroed. (Its first write is a slot's, before the length is read: the node's write of the length returns
    /// its old value, read by nothing before it.)
    function _storeChildIds(uint64 policyId, uint64[] calldata ids) internal {
        bytes32 slot = MockPolicyRegistryStorage.childrenSlot(policyId);
        uint256 first;
        assembly ("memory-safe") {
            mstore(0, slot)
            first := keccak256(0, 32)
        }
        uint256 slots = (ids.length + 3) / 4;
        for (uint256 j; j < slots; ++j) {
            uint256 word;
            for (uint256 i = 4 * j; i < ids.length && i < 4 * j + 4; ++i) word |= uint256(ids[i]) << (64 * (i % 4));
            _storeWord(bytes32(first + j), word);
        }
        uint256 old;
        assembly ("memory-safe") { old := sload(slot) }
        _storeWord(slot, ids.length);
        uint256 oldSlots = old / 4 + (old % 4 == 0 ? 0 : 1);
        for (uint256 j = slots; j < oldSlots; ++j) _storeWord(bytes32(first + j), 0);
    }
`],
    ['        mapping(address => bool) storage members = MockPolicyRegistryStorage.layout().members[policyId];\n        for (uint256 i = 0; i < accounts.length; ++i) {\n            members[accounts[i]] = value;\n        }\n',
      '        for (uint256 i = 0; i < accounts.length; ++i) {\n            _storeWord(MockPolicyRegistryStorage.policyMemberSlot(policyId, accounts[i]), value ? 1 : 0);\n        }\n'],
    ['        MockPolicyRegistryStorage.layout().pendingAdmins[policyId] = newAdmin;\n', '        _storeWord(MockPolicyRegistryStorage.pendingAdminSlot(policyId), uint160(newAdmin));\n'],
    ['        $.policies[policyId] = _encode(msg.sender);\n        delete $.pendingAdmins[policyId];\n', '        $.policies[policyId] = _encode(msg.sender);\n        _storeWord(MockPolicyRegistryStorage.pendingAdminSlot(policyId), 0);\n'],
    ['        $.policies[policyId] = _encode(address(0));\n        delete $.pendingAdmins[policyId];\n', '        $.policies[policyId] = _encode(address(0));\n        _storeWord(MockPolicyRegistryStorage.pendingAdminSlot(policyId), 0);\n'],
  ],
  'test/lib/mocks/MockB20Factory.sol': [
    // The token's code is the chain's marker, not the reference's (which the local EVM gives a call to it).
    ['            vm.etch(token, type(MockB20Asset).runtimeCode);', '            vm.etch(token, hex"ef");'],
    ['            vm.etch(token, type(MockB20Stablecoin).runtimeCode);', '            vm.etch(token, hex"ef");'],
    // No initialized flag: the chain stores none (a created token's slot for it is 0), and has a token initialized
    // once it exists.
    ['        _writeUint(token, MockB20Storage.initializedSlot(), 1);', '        // (The chain stores no initialized flag: the window closes as this creation ends, src/fork-simulator.ts.)'],
    ['        return uint256(vm.load(token, MockB20Storage.initializedSlot())) != 0;', '        return token.code.length != 0;'],
    // A stablecoin's currency is checked after the factory finds whether the token exists (measured: re-creating one
    // with a bad currency fails TokenAlreadyExists on the chain), not before it works out the address.
    ['            bytes memory cb = bytes(p.currency);\n            if (cb.length == 0) revert MissingRequiredField("currency");\n            // Format check: every byte must be an uppercase ASCII letter (A-Z).\n            for (uint256 i = 0; i < cb.length; ++i) {\n                if (cb[i] < 0x41 || cb[i] > 0x5A) revert InvalidCurrency(p.currency);\n            }\n', ''],
    ['        if (token.code.length != 0) revert TokenAlreadyExists(token);\n', '        if (token.code.length != 0) revert TokenAlreadyExists(token);\n        if (variant == B20Variant.STABLECOIN) {\n            bytes memory cb = bytes(currency_);\n            if (cb.length == 0) revert MissingRequiredField("currency");\n            for (uint256 i = 0; i < cb.length; ++i) {\n                if (cb[i] < 0x41 || cb[i] > 0x5A) revert InvalidCurrency(currency_);\n            }\n        }\n'],
    // An init call the token can't dispatch (a function it hasn't, or calldata too short for a selector) fails the
    // creation with InitCallFailed(i) on the chain, where the reference passed on the token's answer, the selector
    // (measured: 0xdeadbeef, 0x12; an error the token raises, SupplyCapExceeded, is passed on by both).
    ['                if (reason.length > 0) {', '                if (reason.length > 0 && !(reason.length == 4 && (initCalls[i].length < 4 || bytes4(reason) == bytes4(initCalls[i])))) {'],
    // (The token's patched fallback is payable: the cast says so. Its initial admin, as the chain's creation writes
    // it, through grantInitialAdmin: see the token's patches.)
    ['        if (admin != address(0)) {\n            MockB20(token).grantRole(DEFAULT_ADMIN_ROLE, admin);\n        }\n', '        MockB20(payable(token)).grantInitialAdmin(admin);\n'],
  ],
  'test/lib/mocks/MockActivationRegistry.sol': [
    ['    address internal constant ADMIN = 0xCB00000000000000000000000000000000000000;', `    address internal constant ADMIN = ${ACTIVATION_ADMIN};`],
  ],
};
const patched = (file: string, source: string) => {
  for (const [from, to] of PATCHES[file] ?? []) {
    if (source.split(from).length !== 2) throw new Error(`${file}: expected exactly one ${JSON.stringify(from.trim().slice(0, 70))}`);
    source = source.replace(from, to);
  }
  return source;
};
// Cancun's opcodes run on every chain this repository supports; the optimizer keeps the references' gas near what a
// compiled token's would be (the Rust precompile's own isn't reproduced: see src/fork-simulator.ts).
const SETTINGS = { viaIR: true, optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun', remappings: ['base-std/=src/', 'base-std-test/=test/'] };

const args = process.argv.slice(2);
const vendor = join(root, 'vendor', 'base-std');

const hashOf = (files: Record<string, string>) => {
  const h = createHash('sha256');
  for (const k of Object.keys(files).sort()) h.update(`${k}\0${files[k]}\0`);
  return h.digest('hex');
};

const read = () => Object.fromEntries(FILES.map(f => [f, readFileSync(join(vendor, f), 'utf8')]));
if (args.includes('--update')) {
  const before = existsSync(join(vendor, FILES[0])) ? read() : {};
  for (const f of FILES) {
    const res = await fetch(BASE + f);
    if (!res.ok) throw new Error(`${BASE}${f}: HTTP ${res.status}`);
    mkdirSync(dirname(join(vendor, f)), { recursive: true });
    writeFileSync(join(vendor, f), await res.text());
  }
  const after = read(), changed = FILES.filter(f => before[f] !== after[f]);
  console.log(changed.length ? `changed: ${changed.join(', ')}\nsources sha256 ${hashOf(after)}: check them against the chain, then pin it as SOURCES_SHA256` : 'base-std main is unchanged.');
  process.exit(0);
}
const files = read();
if (hashOf(files) !== SOURCES_SHA256) throw new Error(`vendor/base-std doesn't match its pinned hash (${hashOf(files)}): pin it as SOURCES_SHA256 only once it is checked against the chain`);
const solc = createRequire(import.meta.url)('solc') as { compile(input: string): string; version(): string };
const input = { language: 'Solidity', sources: { ...Object.fromEntries(Object.entries(files).map(([k, content]) => [k, { content: patched(k, content) }])), 'forge-std/Vm.sol': { content: VM_SOURCE } }, settings: { ...SETTINGS, outputSelection: { '*': { '*': ['evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences'] } } } };
const out = JSON.parse(solc.compile(JSON.stringify(input))) as { errors?: { severity: string; formattedMessage: string }[]; contracts: Record<string, Record<string, { evm: { deployedBytecode: { object: string; immutableReferences?: Record<string, unknown> } } }>> };
const errors = (out.errors ?? []).filter(e => e.severity === 'error');
if (errors.length) throw new Error(errors.map(e => e.formattedMessage).join('\n'));
const codes = Object.entries(OUTPUTS).map(([name, [file, contract]]) => {
  const c = out.contracts[file]?.[contract]?.evm.deployedBytecode;
  if (!c?.object) throw new Error(`${contract}: no runtime code`);
  // Run as they are, at an address that never ran a constructor: nothing may be set at deployment.
  if (Object.keys(c.immutableReferences ?? {}).length) throw new Error(`${contract} has immutables, which no constructor would set here`);
  return [name, `0x${c.object}`] as const;
});

const text = `// Generated by scripts/build-b20.ts (npm run build:b20): do not edit.
//
// Runtime code compiled from the Base Standard Library's Solidity references for Base's B20 tokens and the
// registries they call (base/base-std \`main\`, sources sha256 ${SOURCES_SHA256}, patched as the build script
// says; solc ${solc.version()}, via IR, 200 runs, cancun). The local EVM runs them in place of the chain's own Rust
// precompiles: see nativeStandIn in src/fork-simulator.ts.
//
// Licence: the code in this file is compiled from Base's sources, which are under the MIT licence, Copyright (c)
// 2026 Base: its text is in vendor/base-std/LICENSE and in THIRD-PARTY-NOTICES.md.

/** Where the code came from. */
export const B20_REFERENCE = { source: 'base/base-std main', sourcesSha256: '${SOURCES_SHA256}', solc: '${solc.version()}' } as const;

/** Where a token's bootstrap window is marked, in its transient storage, while the factory's reference creates it. */
export const B20_BOOTSTRAP_SLOT = '${B20_BOOTSTRAP_SLOT}';
${codes.map(([name, code]) => `\nexport const ${name} = '${code}';`).join('')}
`;
const target = join(root, 'src', 'b20-reference.ts');
if (args.includes('--check')) {
  if (!existsSync(target) || readFileSync(target, 'utf8') !== text) { console.error('src/b20-reference.ts differs from what its sources compile to: run npm run build:b20'); process.exit(1); }
  console.log('src/b20-reference.ts is what its sources compile to.');
} else {
  writeFileSync(target, text);
  console.log(`wrote src/b20-reference.ts (${codes.map(([n, c]) => `${n} ${(c.length - 2) / 2} bytes`).join(', ')})`);
}
