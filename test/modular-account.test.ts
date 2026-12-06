// Alchemy's Modular Account v2: the deferred action its owner signs (EIP-712), and the account's own functions that
// change who acts for it, in a deferred action, a call the account makes to itself, and a batch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { concatHex, encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, recoverTypedDataAddress, toFunctionSelector, type Hex } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { readValidationInstall, type ValidationState } from '../src/evm/modular-account.ts';
import { modularAccountNonce } from '../src/typed-data/modular-account.ts';
import type { Dependencies, Preview } from '../src/types.ts';
import { codes, detail } from './helpers.ts';

// A deferred action a mined operation carried (Arbitrum One, 2026-11-29), with the signature its owner key made.
const MINED = JSON.parse(readFileSync(new URL('./fixtures/modular-account-deferred.json', import.meta.url), 'utf8')) as { chainId: number; account: string; owner: string; nonce: Hex; deadline: number; call: Hex; signature: Hex };
const ABI = parseAbi(['function installValidation(bytes25 validationConfig, bytes4[] selectors, bytes installData, bytes[] hooks)', 'function uninstallValidation(bytes24 validationFunction, bytes uninstallData, bytes[] hookUninstallData)',
  'function execute(address target, uint256 value, bytes data)', 'function executeBatch((address target, uint256 value, bytes data)[] calls)', 'function transfer(address,uint256)',
  'function updateFallbackSignerData(address fallbackSigner, bool isFallbackSignerDisabled)', 'function upgradeToAndCall(address newImplementation, bytes data)',
  'function performCreate(uint256 value, bytes initCode, bool isCreate2, bytes32 salt)', 'function executeWithRuntimeValidation(bytes data, bytes authorization)',
  'struct ManifestExecutionFunction { bytes4 executionSelector; bool skipRuntimeValidation; bool allowGlobalValidation; }', 'struct ManifestExecutionHook { bytes4 executionSelector; uint32 entityId; bool isPreHook; bool isPostHook; }',
  'struct ExecutionManifest { ManifestExecutionFunction[] executionFunctions; ManifestExecutionHook[] executionHooks; bytes4[] interfaceIds; }',
  'function installExecution(address module, ExecutionManifest manifest, bytes installData)', 'function uninstallExecution(address module, ExecutionManifest manifest, bytes uninstallData)',
  // (the modules' own)
  'function transferSigner(uint32 entityId, address newSigner)', 'function setTimeRange(uint32 entityId, uint48 validUntil, uint48 validAfter)',
  'function updateAllowlist(uint32 entityId, (address target, bool hasSelectorAllowlist, bool hasERC20SpendLimit, uint256 erc20SpendLimit, bytes4[] selectors)[] inputs)']);
const TYPES = { EIP712Domain: [{ name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], DeferredAction: [{ name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint48' }, { name: 'call', type: 'bytes' }] };
const typed = (call: Hex = MINED.call, message: Record<string, unknown> = {}, domain: Record<string, unknown> = {}, types: Record<string, unknown> = {}) => ({
  types: { ...structuredClone(TYPES), ...types }, primaryType: 'DeferredAction', domain: { chainId: MINED.chainId, verifyingContract: MINED.account, ...domain },
  message: { nonce: BigInt(MINED.nonce).toString(), deadline: MINED.deadline, call, ...message },
});
const NOW = (MINED.deadline - 300) * 1000;
const offline: Dependencies = { tokens: new StaticTokenRegistry() };
const sign = (t: unknown, d = offline, context: Record<string, unknown> = {}, signer = MINED.owner) => previewRequest({ method: 'eth_signTypedData_v4', params: [signer, JSON.stringify(t)] }, { now: NOW, ...context }, d);
const warning = (p: Preview, code: string) => p.warnings.find(w => w.code === code);

// The modules, and what installValidation is given for them.
const SINGLE = '0x00000000000099de0bf6fa90deb851e2a2df7d83', TIME = '0x00000000000082b8e2012be914dfa4f62a0573ea', GUARD = '0x0000000000001aa7a7f7e29abe0be06c72fd42a1';
const LIMIT = '0x00000000000001e541f0d090868fbe24b59fbe06', ALLOW = '0x00000000003e826473a313e600b5b9b791f5a59a';
const KEY = '0x1111111111111111111111111111111111111111', USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831', FRIEND = '0xc51e9af67c16a7176e244d8803a32aaf1430cb08', PAYMASTER = '0x2222222222222222222222222222222222222222';
const EXECUTE = toFunctionSelector('function execute(address,uint256,bytes)'), BATCH = toFunctionSelector('function executeBatch((address,uint256,bytes)[])'), TRANSFER = toFunctionSelector('function transfer(address,uint256)');
const entity = (id: number) => id.toString(16).padStart(8, '0');
const config = (module: string, id: number, flags: number): Hex => `${module}${entity(id)}${flags.toString(16).padStart(2, '0')}` as Hex;
const hook = (module: string, id: number, flags: number, data: Hex = '0x'): Hex => concatHex([config(module, id, flags), data]);
const signerData = (id: number, key = KEY) => encodeAbiParameters(parseAbiParameters('uint32, address'), [id, key as Hex]);
const timeRange = (id: number, until: number, after = 0) => hook(TIME, id, 1, encodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), [id, until, after]));
const allowlist = (id: number, inputs: { target: string; hasSelectorAllowlist?: boolean; hasERC20SpendLimit?: boolean; erc20SpendLimit?: bigint; selectors?: Hex[] }[]) =>
  encodeAbiParameters(parseAbiParameters('uint32, (address target, bool hasSelectorAllowlist, bool hasERC20SpendLimit, uint256 erc20SpendLimit, bytes4[] selectors)[]'),
    [id, inputs.map(i => ({ target: i.target as Hex, hasSelectorAllowlist: !!i.hasSelectorAllowlist, hasERC20SpendLimit: !!i.hasERC20SpendLimit, erc20SpendLimit: i.erc20SpendLimit ?? 0n, selectors: i.selectors ?? [] }))]);
const install = (flags: number, selectors: Hex[], hooks: Hex[], id = 7, module = SINGLE, data: Hex = signerData(id)) => encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [config(module, id, flags), selectors, data, hooks] });
const UNTIL = MINED.deadline + 3600;

// A node that says what the account runs, who its owner key is, and what it has under a validation's entity
// (getValidationData: nothing, unless `state` says otherwise; `state: null` for a node that doesn't answer it).
const IMPLEMENTATION = '0x000000000000c5a9089039570dd36455b5c07383', FULLY_MODULAR = '0x00000000000002377b26b1eda7b0bc371c60dd4f', DELEGATE = '0x69007702764179f14f51cdce752f4f775d74e139';
const PROXY_CODE = '0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3';
const NONE: ValidationState = { flags: 0, selectors: [], validationHooks: [], executionHooks: [] };
const stateAnswer = (state: ValidationState) => encodeAbiParameters(parseAbiParameters('(uint8 validationFlags, bytes25[] validationHooks, bytes25[] executionHooks, bytes4[] selectors)'),
  [{ validationFlags: state.flags, validationHooks: state.validationHooks as Hex[], executionHooks: state.executionHooks as Hex[], selectors: state.selectors as Hex[] }]);
const node = (o: { code?: string; implementation?: string; owner?: string; disabled?: boolean; state?: ValidationState | null; contracts?: string[] } = {}): Dependencies => ({ ...offline, rpc: { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
  if (method === 'eth_getCode') return (params[0] as string).toLowerCase() === MINED.account ? o.code ?? PROXY_CODE : o.contracts?.includes((params[0] as string).toLowerCase()) ? '0x6000' : '0x';
  if (method === 'eth_getStorageAt') return `0x${'00'.repeat(12)}${(o.implementation ?? IMPLEMENTATION).slice(2)}`;
  if (method === 'eth_call' && (params[0] as { data: string }).data === toFunctionSelector('function getFallbackSignerData()')) return `0x${'00'.repeat(12)}${(o.owner ?? MINED.owner).slice(2)}${(o.disabled ? 1 : 0).toString(16).padStart(64, '0')}`;
  if (method === 'eth_call' && (params[0] as { data: string }).data.startsWith(toFunctionSelector('function getValidationData(bytes24)')) && o.state !== null) return stateAnswer(o.state ?? NONE);
  throw new Error(`no answer for ${method}`);
} } } as Dependencies);

test('A mined deferred action: its owner key signed this typed data, and the preview says what it installs', async () => {
  // The signature the operation carried recovers as the account's owner key over the message as the adapter reads it.
  assert.equal((await recoverTypedDataAddress({ ...typed(), signature: MINED.signature } as never)).toLowerCase(), MINED.owner);
  const p = await sign(typed(), node());
  assert.equal(p.decoding.decoder, 'modular_account_deferred_action');
  assert.equal(p.decoding.status, 'full');
  // (No "until": a key with the whole account isn't held by a time range it can lift itself.)
  assert.equal(p.title, 'Sign a deferred action for your Modular Account 0xef13…2379: Install the key 0x47bc…e420 on your account, with full control');
  assert.equal(detail(p, 'Account code'), 'Modular Account v2 (semi-modular)');
  assert.equal(detail(p, 'Owner key'), MINED.owner);
  assert.equal(detail(p, 'Valid until'), '2026-11-29T08:03:40Z');
  assert.equal(detail(p, 'Carried by'), "the user operation with nonce 0x1bb8030000000000000000: sequence 0, validated by the account's validation 7096 as a global validation");
  assert.equal(detail(p, 'Installs'), "a validation for the key 0x47bcfe01c44f44d1d4d459e2a125a3e97c6fe420 (Alchemy's SingleSignerValidationModule, entity 7096)");
  assert.equal(detail(p, 'Installs: functions'), 'any function of the account');
  assert.equal(detail(p, 'Installs: used through'), 'user operations, direct calls from that key');
  assert.equal(detail(p, 'Installs: limits'), 'only until 2026-11-29T08:03:40Z');
  const w = warning(p, 'modular_account_full_control')!;
  assert.equal(w.severity, 'danger');
  assert.match(w.message, /^Whoever holds the key 0x47bc…e420 can do anything with your account: send any transaction from it, install other keys on it, replace its code\. The limits set here \(its time range, until 2026-11-29T08:03:40Z\) don't hold it: with that reach it can lift them, or install a key without them\./);
  assert.ok(p.decoding.notes.some(n => n.startsWith('The operation that carries this is validated by the validation it installs (entity 7096): its key signs that operation')), p.decoding.notes.join(' | '));
  assert.ok(p.decoding.notes.some(n => /^An off-chain signature: it costs nothing now\. Whoever holds it can put it in a user operation with that nonce until 2026-11-29T08:03:40Z, once/.test(n)));
  // With no node to ask: the same reading, said to be unchecked.
  const blind = await sign(typed());
  assert.equal(blind.title, 'Sign a deferred action for the account 0xef13…2379: Install the key 0x47bc…e420 on the account 0xef13…2379, with full control');
  assert.deepEqual([blind.decoding.status, warning(blind, 'modular_account_full_control')?.severity], ['partial', 'danger']);
  assert.ok(blind.decoding.notes.includes("Whether the account runs Modular Account v2 wasn't checked (no RPC for this chain)."));
  // Asked of someone who isn't the account's owner key.
  const other = await sign(typed(), node(), {}, FRIEND);
  assert.ok(other.decoding.notes.some(n => n.startsWith("0xc51e…cb08, asked to sign, isn't the account's owner key (0x5ea8…2c96)")), other.decoding.notes.join(' | '));
});

test('What the account runs: other code, or none yet', async () => {
  const elsewhere = await sign(typed(), node({ implementation: '0x3333333333333333333333333333333333333333' }));
  assert.equal(warning(elsewhere, 'deferred_action_other_code')?.severity, 'caution');
  assert.equal(elsewhere.decoding.status, 'partial');
  assert.equal(detail(elsewhere, 'Account code'), undefined);
  const undeployed = await sign(typed(), node({ code: '0x' }));
  assert.match(warning(undeployed, 'deferred_action_no_code')!.message, /runs no code now, so nothing takes this signature yet/);
  // An EIP-7702 account delegating to Modular Account v2's delegate.
  const delegated = await sign(typed(), node({ code: '0xef010069007702764179f14f51cdce752f4f775d74e139' }));
  assert.equal(detail(delegated, 'Account code'), 'Modular Account v2 (semi-modular, an EIP-7702 delegate)');
});

test('A validation as installValidation describes it: what it may run, through what, within which hooks', () => {
  const ACCOUNT = MINED.account, INSTALL = toFunctionSelector('function installValidation(bytes25,bytes4[],bytes,bytes[])'), CREATE = toFunctionSelector('function performCreate(uint256,bytes,bool,bytes32)');
  const read = (flags: number, selectors: Hex[], hooks: Hex[], module = SINGLE, data: Hex = signerData(7)) => readValidationInstall(config(module, 7, flags), selectors, data, hooks, { account: ACCOUNT, existing: NONE });
  const nativeLimit = (id: number, amount: bigint) => encodeAbiParameters(parseAbiParameters('uint32, uint256'), [id, amount]);
  // Global: every function of the account's own, whatever else is said.
  const global = read(5, [], [timeRange(7, UNTIL, 100)]);
  assert.deepEqual([global.scope, global.global, global.userOp, global.signs, global.signer, global.until, global.after, global.partial], ['account', true, true, false, KEY, UNTIL, 100, false]);
  // execute and executeBatch, with nothing reading their targets: any call.
  assert.equal(read(1, [EXECUTE, BATCH], [timeRange(7, UNTIL)]).scope, 'any-call');
  // With the allowlist checking validation and running before execution: only what it lists, and its limits count.
  const list = allowlist(7, [{ target: USDC, hasSelectorAllowlist: true, hasERC20SpendLimit: true, erc20SpendLimit: 25_000_000n, selectors: [TRANSFER] }]);
  const limited = read(1, [EXECUTE, BATCH], [hook(ALLOW, 7, 1, list), hook(ALLOW, 7, 4), hook(LIMIT, 7, 1, nativeLimit(7, 10n ** 16n)), hook(LIMIT, 7, 4), hook(GUARD, 7, 1, signerData(7, PAYMASTER))]);
  assert.equal(limited.scope, 'allowlisted');
  assert.deepEqual(limited.allowlist, [{ target: USDC, selectors: [TRANSFER], limit: 25_000_000n }]);
  assert.deepEqual([limited.allowlistExecutes, limited.limitsEnforced, limited.native, limited.paymasters, limited.unread, limited.partial], [true, true, [{ limit: 10n ** 16n, gas: true, value: true }], [PAYMASTER], [], false]);
  // A global validation behind an allowlist that only checks validation: the list reads execute and executeBatch and
  // lets the account's other functions through, so it can still install a key of its own.
  assert.equal(read(5, [], [hook(ALLOW, 7, 1, list)]).scope, 'account');
  // Before execution too, any other function reverts: it is held to the list.
  assert.equal(read(5, [], [hook(ALLOW, 7, 1, list), hook(ALLOW, 7, 4)]).scope, 'allowlisted');
  // An execution hook runs before the call only with its "pre" bit: one with neither bit, or the post bit alone,
  // never stops anything (it read as held to the list).
  for (const flags of [0, 2, 8]) assert.equal(read(5, [], [hook(ALLOW, 7, 1, list), hook(ALLOW, 7, flags)]).scope, 'account', `flags ${flags}`);
  // An allowlist that only runs before execution reads no target: it limits nothing a call does.
  const execOnly = read(1, [EXECUTE], [hook(ALLOW, 7, 4, list)]);
  assert.deepEqual([execOnly.scope, execOnly.allowlist], ['any-call', undefined]);
  // installValidation among its functions: it can install a key with any rights.
  assert.equal(read(1, [INSTALL], []).scope, 'account');
  // The list admits a call back into the account that changes it (the account as a target, or the function on any
  // contract), and a batch may make it: the list stops nothing. Another function of the account's isn't that.
  for (const entry of [{ target: ACCOUNT, hasSelectorAllowlist: true, selectors: [INSTALL] }, { target: ACCOUNT }, { target: '0x0000000000000000000000000000000000000000', selectors: [INSTALL] }]) {
    const back = read(5, [], [hook(ALLOW, 7, 1, allowlist(7, [entry])), hook(ALLOW, 7, 4)]);
    assert.deepEqual([back.scope, back.wayBack], ['account', true], JSON.stringify(entry));
  }
  assert.equal(read(5, [], [hook(ALLOW, 7, 1, allowlist(7, [{ target: ACCOUNT, hasSelectorAllowlist: true, selectors: ['0xdeadbeef'] }])), hook(ALLOW, 7, 4)]).scope, 'allowlisted');
  // (A key that can't run the function itself isn't let in by the list.)
  assert.equal(read(1, [EXECUTE, BATCH], [hook(ALLOW, 7, 1, allowlist(7, [{ target: ACCOUNT }])), hook(ALLOW, 7, 4)]).scope, 'allowlisted');
  // A list whose data doesn't read limits nothing that can be shown: not an empty list.
  const garbled = read(5, [], [hook(ALLOW, 7, 1, '0x1234'), hook(ALLOW, 7, 4)]);
  assert.deepEqual([garbled.scope, garbled.allowlist, garbled.partial], ['account', undefined, true]);
  assert.deepEqual(garbled.unread, [{ what: 'the allowlist the account already keeps for entity 7', why: "this message's data for it doesn't read" }]);
  // The module keeps what install data sets under the entity that data names. A key for another entity is that
  // validation's key; a limit for another entity isn't this hook's, and changes someone else's.
  const rekeyed = readValidationInstall(config(SINGLE, 99, 1), [], signerData(1), [], { account: ACCOUNT, existing: NONE });
  assert.deepEqual([rekeyed.signer, rekeyed.rekeys, rekeyed.partial], [undefined, { entityId: 1, signer: KEY }, true]);
  const elsewhere = read(5, [], [hook(TIME, 7, 1, encodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), [8, UNTIL, 0]))]);
  assert.deepEqual([elsewhere.until, elsewhere.rewrites, elsewhere.partial], [undefined, [{ module: TIME, entityId: 8, runs: false }], true]);
  assert.deepEqual(elsewhere.unread, [{ what: 'the time range the account already keeps for entity 7', why: 'this message sets none there' }]);
  // The allowlist's limits count only where it runs before execution under the list's own entity.
  assert.equal(read(1, [EXECUTE], [hook(ALLOW, 7, 1, list), hook(ALLOW, 8, 4)]).limitsEnforced, false);
  // The native budget: the validation hook counts gas, the execution hook what the calls send; the later data stands.
  assert.deepEqual(read(1, [EXECUTE], [hook(LIMIT, 7, 1, nativeLimit(7, 5n))]).native, [{ limit: 5n, gas: true, value: false }]);
  assert.deepEqual(read(1, [EXECUTE], [hook(LIMIT, 7, 4, nativeLimit(7, 5n))]).native, [{ limit: 5n, gas: false, value: true }]);
  assert.deepEqual(read(1, [EXECUTE], [hook(LIMIT, 7, 1, nativeLimit(7, 5n)), hook(LIMIT, 7, 4, nativeLimit(7, 10n ** 24n))]).native, [{ limit: 10n ** 24n, gas: true, value: true }]);
  assert.deepEqual(read(1, [EXECUTE], [hook(LIMIT, 7, 1, nativeLimit(7, 5n)), hook(LIMIT, 7, 0)]).native, [{ limit: 5n, gas: true, value: false }]);
  // performCreate isn't read by an allowlist that only checks validation.
  const creates = read(1, [EXECUTE, CREATE], [hook(ALLOW, 7, 1, list)]);
  assert.deepEqual([creates.scope, creates.creates], ['allowlisted', true]);
  assert.equal(read(1, [EXECUTE, CREATE], [hook(ALLOW, 7, 1, list), hook(ALLOW, 7, 4)]).creates, false);
  // Functions that aren't the account's own; none at all, signing only.
  assert.equal(read(1, ['0xdeadbeef'], []).scope, 'functions');
  const signs = read(2, [], []);
  assert.deepEqual([signs.scope, signs.signs, signs.userOp], ['none', true, false]);
  // Another module's validation, and a hook that isn't known: whose it is isn't read, and the hook is named.
  const unknown = read(5, [], [hook('0x4444444444444444444444444444444444444444', 7, 1)], '0x5555555555555555555555555555555555555555');
  assert.deepEqual([unknown.signer, unknown.unknownHooks, unknown.partial], [undefined, ['0x4444444444444444444444444444444444444444'], true]);
  // A direct-call validation (entity 0xffffffff): the address named may call the account itself.
  const directly = readValidationInstall(config(KEY, 0xffffffff, 4), [], '0x', [], { account: ACCOUNT, existing: NONE, directContract: false });
  assert.deepEqual([directly.direct, directly.scope, directly.partial], [true, 'account', false]);
  // (Whether that address has code not read: not read whole.)
  assert.equal(readValidationInstall(config(KEY, 0xffffffff, 4), [], '0x', [], { account: ACCOUNT, existing: NONE }).partial, true);
  // No install data for a known module: whose key it is isn't set here.
  assert.deepEqual([read(5, [], [], SINGLE, '0x').signer, read(5, [], [], SINGLE, '0x').partial], [undefined, true]);
  // A time range past the year 9999 is no end; of two hooks' data for one entity, the later stands.
  assert.equal(read(5, [], [timeRange(7, 2 ** 47)]).until, undefined);
  assert.equal(read(5, [], [timeRange(7, UNTIL + 50), timeRange(7, UNTIL)]).until, UNTIL);
  assert.equal(read(5, [], [timeRange(7, UNTIL), timeRange(7, UNTIL + 50)]).until, UNTIL + 50);
  assert.throws(() => readValidationInstall('0x1234', [], '0x', []));
  assert.throws(() => read(5, [], ['0x1234']));
});

test('Deferred installs: each grant is told for what it gives', async () => {
  const known = node(), nativeLimit = (amount: bigint) => encodeAbiParameters(parseAbiParameters('uint32, uint256'), [7, amount]);
  // A key held to an allowlist, a native limit and a paymaster: a caution, with the list.
  const list = allowlist(7, [{ target: USDC, hasSelectorAllowlist: true, hasERC20SpendLimit: true, erc20SpendLimit: 25_000_000n, selectors: [TRANSFER] }]);
  const hooks = [hook(ALLOW, 7, 1, list), hook(ALLOW, 7, 4), hook(LIMIT, 7, 1, nativeLimit(10n ** 16n)), hook(LIMIT, 7, 4), hook(GUARD, 7, 1, signerData(7, PAYMASTER)), timeRange(7, UNTIL)];
  const limited = await sign(typed(install(1, [EXECUTE, BATCH], hooks)), known);
  assert.deepEqual(codes(limited), ['modular_account_allowlisted']);
  assert.deepEqual([warning(limited, 'modular_account_allowlisted')!.severity, limited.decoding.status], ['caution', 'full']);
  assert.equal(detail(limited, 'Installs: functions'), 'execute, executeBatch');
  assert.equal(detail(limited, 'Installs: limits'), `only until ${new Date(UNTIL * 1000).toISOString().replace('.000Z', 'Z')}; user operations only through the paymaster ${PAYMASTER}; at most 0.01 ETH in what its calls send and the gas it pays itself; calls to ${USDC} (transfer (${TRANSFER})), its transfers and approvals up to 25000000 base units in all; with any entries the module already keeps for that entity of the account (not read)`);
  assert.match(limited.title, /Install the key 0x1111…1111 on your account, for allowlisted calls until /);
  // (The operation named is validated by another validation than the one installed.)
  assert.ok(limited.decoding.notes.some(n => n === "The operation that carries this is validated by the account's validation 7096, not by the validation it installs (entity 7)."));
  // A token open to any call, or to transfer with no limit in force: wide, a danger. A limit nothing enforces (no
  // allowlist before execution), and one no balance reaches, are no limit.
  for (const [entry, exec] of [[{ target: USDC }, false], [{ target: USDC, hasERC20SpendLimit: true, erc20SpendLimit: 1n }, false], [{ target: USDC, hasERC20SpendLimit: true, erc20SpendLimit: (1n << 256n) - 1n }, true], [{ target: USDC, hasSelectorAllowlist: true, selectors: [TRANSFER] }, true]] as const) {
    const open = await sign(typed(install(1, [EXECUTE], [hook(ALLOW, 7, 1, allowlist(7, [entry as never])), ...(exec ? [hook(ALLOW, 7, 4)] : [])])), known);
    assert.equal(warning(open, 'modular_account_allowlisted')!.severity, 'danger', JSON.stringify(entry, (_, x) => (typeof x === 'bigint' ? String(x) : x)));
    assert.match(warning(open, 'modular_account_allowlisted')!.message, /The list is wide: it allows a contract to be called with no limit in force, which for a token is everything the account holds of it\./);
  }
  assert.match(warning(await sign(typed(install(1, [EXECUTE], [hook(ALLOW, 7, 1, allowlist(7, [{ target: USDC, hasERC20SpendLimit: true, erc20SpendLimit: 1n }]))])), known), 'modular_account_allowlisted')!.message, /No allowlist runs before execution for this list, so the token limits it names are not enforced\. Its calls can carry ETH too, which nothing here limits: to a listed target that takes it \(an address with no code takes any call\), all the account holds\.$/);
  // A passkey behind a wildcard entry, which signs too: no direct calls, and the signature is the way round its list.
  const passkey = await sign(typed(install(3, [EXECUTE], [hook(ALLOW, 7, 1, allowlist(7, [{ target: '0x0000000000000000000000000000000000000000', selectors: ['0x095ea7b3'] }])), hook(ALLOW, 7, 4)], 7, '0x0000000000001d9d34e07d9834274df9ae575217', encodeAbiParameters(parseAbiParameters('uint32, uint256, uint256'), [7, 5n, 6n]))), known);
  assert.equal(detail(passkey, 'Installs: used through'), 'user operations, signatures for your account (ERC-1271)');
  assert.equal(detail(passkey, 'Installs: limits'), 'approve (0x095ea7b3) on any contract; with any entries the module already keeps for that entity of the account (not read)');
  assert.match(warning(passkey, 'modular_account_allowlisted')!.message, /^Whoever holds that passkey can make calls from your account, to what its allowlist names\. The list is wide: it allows a function on any contract/);
  assert.equal(warning(passkey, 'modular_account_signs')!.severity, 'danger');
  // execute with nothing reading its targets: any transaction, the modules that keep the account's keys and limits
  // among its targets. Its native limit and time range are its own to lift there, so neither is said to hold it (it
  // read "What its calls send in ETH is limited", and "until" in the title).
  const any = await sign(typed(install(1, [EXECUTE, BATCH], [hook(LIMIT, 7, 1, nativeLimit(10n ** 18n)), hook(LIMIT, 7, 4), timeRange(7, UNTIL)])), known);
  assert.match(warning(any, 'modular_account_any_call')!.message, /^Whoever holds the key 0x1111…1111 can send any transaction from your account: move everything it holds, and approve others to\. That includes calls to the modules that keep the account's keys and limits: it can lift the limits set here \(its time range, until [^;]+; its ETH limit\), and replace the key of any other validation the account has in Alchemy's SingleSignerValidationModule or its passkey module, and act as that one/);
  assert.match(any.title, /Install the key 0x1111…1111 on your account, to send any transaction$/);
  const gasOnly = await sign(typed(install(1, [EXECUTE, BATCH], [hook(LIMIT, 7, 1, nativeLimit(10n ** 16n))])), known);
  assert.ok(!/is limited/.test(warning(gasOnly, 'modular_account_any_call')!.message));
  assert.equal(detail(gasOnly, 'Installs: limits'), "at most 0.01 ETH in the gas of user operations it pays for itself (what its calls send isn't counted)");
  // A validation that only signs for the account: no hook limits a signature.
  const signs = await sign(typed(install(2, [], [timeRange(7, UNTIL)])), known);
  assert.deepEqual(codes(signs), ['modular_account_signs']);
  assert.equal(warning(signs, 'modular_account_signs')!.severity, 'danger');
  assert.match(warning(signs, 'modular_account_signs')!.message, /None of its limits covers a signature, nor does its time range end that\./);
  // Full control and a signature: both said, the signature as a caution beside the danger.
  const both = await sign(typed(install(7, [], [])), known);
  assert.deepEqual(codes(both).sort(), ['modular_account_full_control', 'modular_account_signs']);
  assert.equal(warning(both, 'modular_account_signs')!.severity, 'caution');
  // Another module's validation behind a hook that isn't known: who holds it isn't read, and the hook is said to be unread.
  const unknown = await sign(typed(install(5, [], [hook('0x4444444444444444444444444444444444444444', 7, 1)], 7, '0x5555555555555555555555555555555555555555', '0x')), known);
  assert.match(warning(unknown, 'modular_account_full_control')!.message, /^Whoever the module 0x5555…5555, which this previewer doesn't know, accepts can do anything with your account, unless the hook 0x4444…4444 stops it \(this previewer doesn't know it: not read here\)/);
  assert.equal(unknown.decoding.status, 'partial');
  // Given nothing: said to do nothing.
  assert.deepEqual(codes(await sign(typed(install(1, [], [])), known)), ['modular_account_inert']);
  // A time range already over.
  const over = await sign(typed(install(5, [], [timeRange(7, MINED.deadline - 3600)])), known);
  assert.ok(codes(over).includes('modular_account_validation_expired'));
});

test('Install data that names another entity, a list that lets the key back in, and data that doesn’t read', async () => {
  const known = node(), INSTALL = toFunctionSelector('function installValidation(bytes25,bytes4[],bytes,bytes[])');
  // The module keeps a key under the entity its install data names. Named for another entity than the one installed,
  // it is that validation's key: it read "it can do nothing", for a key that takes an existing validation over.
  const rekeys = await sign(typed(install(1, [], [], 99, SINGLE, signerData(1))), known);
  assert.equal(warning(rekeys, 'modular_account_rekeys')?.severity, 'danger');
  assert.match(warning(rekeys, 'modular_account_rekeys')!.message, /^Its install data sets the key 0x1111111111111111111111111111111111111111 for entity 1, not for the validation it installs \(entity 99\): if your account has a validation of Alchemy's SingleSignerValidationModule under entity 1, that key replaces its key/);
  assert.ok(!codes(rekeys).includes('modular_account_inert'));
  assert.deepEqual([rekeys.decoding.status, /Install a validation \(its key set for entity 1 instead\) on your account/.test(rekeys.title)], ['partial', true]);
  // A time range set for another entity than the hook runs with isn't in force: the key isn't said to end.
  const unbound = await sign(typed(install(5, [], [hook(TIME, 7, 1, encodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), [8, UNTIL, 0]))])), known);
  assert.ok(!/until/.test(unbound.title), unbound.title);
  assert.equal(warning(unbound, 'modular_account_rewrites')?.severity, 'danger');
  assert.match(warning(unbound, 'modular_account_full_control')!.message, /can do anything with your account, unless the time range the account already keeps for entity 7 stops it \(this message sets none there: not read here\)/);
  assert.equal(detail(unbound, 'Installs: limits'), 'the time range the account already keeps for entity 7: not read (this message sets none there)');
  // A list that admits installValidation on the account itself: a global key behind it has the account.
  const back = await sign(typed(install(5, [], [hook(ALLOW, 7, 1, allowlist(7, [{ target: MINED.account, hasSelectorAllowlist: true, selectors: [INSTALL] }])), hook(ALLOW, 7, 4)])), known);
  assert.equal(warning(back, 'modular_account_full_control')?.severity, 'danger');
  assert.match(warning(back, 'modular_account_full_control')!.message, /Its allowlist doesn't stop that: it admits calls back into the account that change it\./);
  assert.match(back.title, /with full control$/);
  // A list that doesn't read isn't an empty one.
  const garbled = await sign(typed(install(5, [], [hook(ALLOW, 7, 1, '0x1234'), hook(ALLOW, 7, 4)])), known);
  assert.equal(warning(garbled, 'modular_account_full_control')?.severity, 'danger');
  assert.ok(!/empty allowlist/.test(detail(garbled, 'Installs: limits')!));
  assert.equal(garbled.decoding.status, 'partial');
  // performCreate behind a list that only checks validation: the coin can leave through a contract it creates.
  const creates = await sign(typed(install(1, [EXECUTE, toFunctionSelector('function performCreate(uint256,bytes,bool,bytes32)')], [hook(ALLOW, 7, 1, allowlist(7, [{ target: USDC, hasSelectorAllowlist: true, selectors: ['0xdeadbeef'] }]))])), known);
  assert.equal(warning(creates, 'modular_account_creates')?.severity, 'danger');
});

test('Other deferred calls: the owner key, the code, a removal, and a call the account makes', async () => {
  const known = node();
  const owner = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'updateFallbackSignerData', args: [KEY, false] })), known);
  assert.equal(owner.title, 'Sign a deferred action for your Modular Account 0xef13…2379: Make 0x1111…1111 the owner key of your account');
  assert.equal(warning(owner, 'modular_account_owner')!.severity, 'danger');
  const disabled = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'updateFallbackSignerData', args: [KEY, true] })), known);
  assert.match(warning(disabled, 'modular_account_owner')!.message, /^Disables your owner key \(its fallback signer\)/);
  const upgrade = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'upgradeToAndCall', args: [KEY, '0x'] })), known);
  assert.equal(warning(upgrade, 'modular_account_upgrade')!.severity, 'danger');
  assert.match(upgrade.title, /Replace the code of your account \(0x1111…1111\)$/);
  const removal = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'uninstallValidation', args: [`${SINGLE}${entity(7)}`, '0x', []] })), known);
  assert.deepEqual([codes(removal), warning(removal, 'modular_account_uninstall')!.severity], [['modular_account_uninstall'], 'info']);
  // A call the account makes: read as its own, a transfer here.
  const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [FRIEND, 5_000_000n] });
  const sends = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'execute', args: [USDC, 0n, transfer] })));
  assert.equal(sends.title, 'Sign a deferred action for the account 0xef13…2379: Send 5 USDC');
  assert.equal(detail(sends, 'Recipient')?.toLowerCase(), FRIEND);
  assert.equal(sends.details.filter(d => d.label === 'Account').length, 1);
  // For an account not deployed yet, its calls are read for what they say (the operation that carries the action
  // deploys it first): a batch read "this call to it runs nothing: the calls it lists would not happen", with the
  // key it installs and the approval it makes unsaid.
  const approve = encodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), functionName: 'approve', args: [KEY, (1n << 256n) - 1n] });
  const undeployed = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'executeBatch', args: [[{ target: MINED.account as Hex, value: 0n, data: MINED.call }, { target: USDC, value: 0n, data: approve }]] })), node({ code: '0x' }));
  assert.ok(codes(undeployed).includes('deferred_action_no_code') && !codes(undeployed).includes('smart_account_no_code'), codes(undeployed).join(' '));
  assert.equal(warning(undeployed, 'modular_account_full_control')?.severity, 'danger');
  assert.ok(codes(undeployed).includes('unlimited_approval'), codes(undeployed).join(' '));
  assert.ok(undeployed.decoding.notes.some(n => n.startsWith('Not simulated: the account has no code yet.')));
  // One of the account's own functions with arguments that don't read: it may be anything.
  const garbled = await sign(typed(`${toFunctionSelector('function installValidation(bytes25,bytes4[],bytes,bytes[])')}${'ff'.repeat(40)}` as Hex));
  assert.deepEqual([warning(garbled, 'deferred_action_unread')?.severity, garbled.decoding.status], ['danger', 'opaque']);
  const short = await sign(typed('0x1234'));
  assert.deepEqual([warning(short, 'deferred_action_unread')?.severity, short.decoding.status], ['caution', 'opaque']);
});

test('The message itself: its domain, nonce and deadline', async () => {
  // A name beside the domain, which its types don't declare: no part of what is signed (the hash is the account's
  // own still), and said to be left out. A name the types declare: not a hash the account computes.
  const beside = await sign(typed(MINED.call, {}, { name: 'Modular Account' }));
  assert.equal(warning(beside, 'deferred_action_domain'), undefined);
  assert.ok(beside.decoding.notes.some(n => n.includes("a field its types don't declare (domain.name)")));
  assert.equal(warning(await sign(typed(MINED.call, {}, {}, { EIP712Domain: [{ name: 'name', type: 'string' }, ...TYPES.EIP712Domain] })), 'deferred_action_domain')?.severity, 'caution');
  // A nonce without the deferred-action flag (its options byte 1, not 3).
  const plain = (BigInt(MINED.nonce) & ~(2n << 64n)).toString();
  assert.ok(codes(await sign(typed(MINED.call, { nonce: plain }))).includes('deferred_action_no_flag'));
  assert.ok(!codes(await sign(typed())).includes('deferred_action_no_flag'));
  // No deadline, and one that has passed.
  const never = await sign(typed(MINED.call, { deadline: 0 }));
  assert.equal(warning(never, 'deferred_action_no_deadline')?.severity, 'caution');
  assert.equal(detail(never, 'Valid until'), 'no deadline');
  for (const far of [2 ** 48 - 1, MINED.deadline + 400 * 86_400]) assert.equal(warning(await sign(typed(MINED.call, { deadline: far })), 'deferred_action_no_deadline')?.severity, 'caution', String(far));
  assert.equal(detail(await sign(typed(MINED.call, { deadline: 2 ** 48 - 1 })), 'Valid until'), 'a time that will not come');
  assert.ok(codes(await sign(typed(), offline, { now: (MINED.deadline + 60) * 1000 })).includes('deferred_action_expired'));
  // The wallet on another chain.
  assert.ok(codes(await sign(typed(), offline, { chainId: 1 })).includes('chain_mismatch'));
  // Another type by the same name is shown as any typed data is.
  const other = await sign(typed(MINED.call, {}, {}, { DeferredAction: [{ name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'call', type: 'bytes' }] }));
  assert.notEqual(other.decoding.decoder, 'modular_account_deferred_action');
  // The nonce's validation: an entity ID, or a direct-call validation's address.
  assert.deepEqual(modularAccountNonce(BigInt(MINED.nonce)), { sequence: 0n, global: true, deferred: true, entityId: 7096 });
  assert.deepEqual(modularAccountNonce((BigInt(KEY) << 72n) | (6n << 64n) | 9n), { sequence: 9n, global: false, deferred: true, direct: KEY });
});

test("The account's own call, as a transaction to itself and in a batch", async () => {
  const send = (data: Hex, d: Dependencies) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: MINED.account, to: MINED.account, data }] }, { now: NOW, chainId: MINED.chainId }, d);
  const own = await send(MINED.call, node());
  assert.equal(own.title, 'Install the key 0x47bc…e420 on your account, with full control');
  assert.deepEqual([own.decoding.decoder, own.decoding.status], ['smart_account', 'full']);
  assert.equal(detail(own, 'Account code'), `Modular Account v2 (semi-modular) (${IMPLEMENTATION})`);
  assert.equal(warning(own, 'modular_account_full_control')?.severity, 'danger');
  // An account that runs other code: not read as Modular Account v2's.
  const elsewhere = await send(MINED.call, node({ implementation: '0x3333333333333333333333333333333333333333' }));
  assert.ok(!codes(elsewhere).includes('modular_account_full_control'));
  // Its code not read: ERC-6900's installValidation is read as it is, and said to be; an upgrade isn't taken for Modular Account v2's.
  const unread = await send(MINED.call, offline);
  assert.ok(codes(unread).includes('modular_account_full_control'));
  assert.equal(unread.decoding.status, 'partial');
  assert.ok(unread.decoding.notes.some(n => n.startsWith("The account's code wasn't read")));
  const upgrade = encodeFunctionData({ abi: ABI, functionName: 'upgradeToAndCall', args: [KEY, '0x'] });
  assert.ok(!codes(await send(upgrade, offline)).includes('modular_account_upgrade'));
  assert.equal(warning(await send(upgrade, node()), 'modular_account_upgrade')?.severity, 'danger');
  // A plain account (no code, none on its way) sending it to itself runs nothing: not read as an install.
  assert.ok(!codes(await send(MINED.call, node({ code: '0x' }))).includes('modular_account_full_control'));
  // The owner key calling the account directly (a semi-modular account takes its owner's call): read of the account called.
  const direct = (data: Hex, d: Dependencies) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: MINED.owner, to: MINED.account, data }] }, { now: NOW, chainId: MINED.chainId }, d);
  const byOwner = await direct(MINED.call, node());
  assert.equal(byOwner.title, 'Install the key 0x47bc…e420 on the account 0xef13…2379, with full control');
  assert.equal(warning(byOwner, 'modular_account_full_control')?.severity, 'danger');
  assert.equal(warning(await direct(upgrade, node()), 'modular_account_upgrade')?.severity, 'danger');
  assert.ok(!codes(await direct(MINED.call, node({ implementation: '0x3333333333333333333333333333333333333333' }))).includes('modular_account_full_control'));
  assert.ok(!codes(await direct(upgrade, offline)).includes('modular_account_upgrade'));
  // In a batch, what the account runs is read as it is for a call sent straight: an upgrade behind its proxy is read,
  // and an account that runs other code isn't read as Modular Account v2's.
  const batched = (calls: Hex[]) => encodeFunctionData({ abi: ABI, functionName: 'executeBatch', args: [calls.map(data => ({ target: MINED.account as Hex, value: 0n, data }))] });
  assert.equal(warning(await send(batched([upgrade]), node()), 'modular_account_upgrade')?.severity, 'danger');
  const other = await send(batched([MINED.call]), node({ implementation: '0x3333333333333333333333333333333333333333' }));
  assert.ok(!codes(other).includes('modular_account_full_control') && codes(other).includes('smart_account_self_call'), codes(other).join(' '));
  // In a batch: the call is named, with what it installs.
  const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [FRIEND, 5_000_000n] });
  const batch = await send(encodeFunctionData({ abi: ABI, functionName: 'executeBatch', args: [[{ target: MINED.account as Hex, value: 0n, data: MINED.call }, { target: USDC, value: 0n, data: transfer }]] }), offline);
  assert.match(warning(batch, 'modular_account_full_control')!.message, /^Call 1: whoever holds the key 0x47bc…e420 can do anything with your account: send any transaction from it/);
  assert.equal(detail(batch, 'Call 1: Installs: limits'), 'only until 2026-11-29T08:03:40Z');
  assert.equal(detail(batch, 'Call 2'), 'Send 5 USDC (0xaf88…5831)');
});

// ── What a ninth review found the reading above to miss ───────────────────────────────────────────────────────────

const ZERO = '0x0000000000000000000000000000000000000000', RUNTIME = toFunctionSelector('function executeWithRuntimeValidation(bytes,bytes)'), CREATE = toFunctionSelector('function performCreate(uint256,bytes,bool,bytes32)');
const INSTALL = toFunctionSelector('function installValidation(bytes25,bytes4[],bytes,bytes[])'), APPROVE = toFunctionSelector('function approve(address,uint256)');
const NO_MANIFEST = { executionFunctions: [], executionHooks: [], interfaceIds: [] };
const word = (id: number) => encodeAbiParameters(parseAbiParameters('uint32'), [id]);
const timeData = (id: number, until: number, after = 0) => encodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), [id, until, after]);

test('installValidation on an entity the account already has adds to that validation', async () => {
  // The account keeps a validation under its entity ID alone, and an install on one it has replaces its flags and
  // key and keeps its functions and hooks. A key given nothing here read "it can do nothing" while it took over a
  // session key's execute and executeBatch.
  const session: ValidationState = { flags: 1, selectors: [EXECUTE, BATCH], validationHooks: [], executionHooks: [] };
  const taken = await sign(typed(install(1, [], [])), node({ state: session }));
  assert.equal(taken.title, 'Sign a deferred action for your Modular Account 0xef13…2379: Replace the key of the validation under entity 7 of your account with 0x1111…1111, to send any transaction');
  assert.ok(!codes(taken).includes('modular_account_inert'), codes(taken).join(' '));
  assert.equal(warning(taken, 'modular_account_any_call')?.severity, 'danger');
  const changes = warning(taken, 'modular_account_changes_validation')!;
  assert.equal(changes.severity, 'danger');
  assert.match(changes.message, /^Your account already has the validation under entity 7, and this changes that one rather than installing another: it keeps its functions \(execute, executeBatch\) and its 0 hooks, and takes the flags here\. Its key is replaced by the key 0x1111111111111111111111111111111111111111/);
  assert.equal(detail(taken, 'Installs: functions'), 'execute, executeBatch (those it already has)');
  // Flags taken away: an owner validation that is no longer global can't change the account's keys.
  const owner: ValidationState = { flags: 7, selectors: [], validationHooks: [], executionHooks: [] };
  assert.match(warning(await sign(typed(install(1, [], [], 0)), node({ state: owner, implementation: FULLY_MODULAR })), 'modular_account_changes_validation')!.message, /It is no longer global \(it could run any function of the account\), no longer signs for the account: if nothing else of the account can do that, it is lost with it/);
  // A hook it already has runs on what its module keeps: an allowlist this message adds to isn't a list to count on.
  const listed: ValidationState = { flags: 1, selectors: [EXECUTE], validationHooks: [config(ALLOW, 7, 1)], executionHooks: [] };
  const adds = readValidationInstall(config(SINGLE, 7, 1), [], signerData(7), [hook(ALLOW, 7, 4, allowlist(7, [{ target: USDC }]))], { account: MINED.account, runs: IMPLEMENTATION, existing: listed });
  assert.deepEqual([adds.scope, adds.allowlist, adds.selectors, adds.partial], ['any-call', undefined, [EXECUTE], true]);
  assert.deepEqual(adds.unread, [{ what: 'the allowlist the account already keeps for entity 7', why: 'a list the validation already has, which this message adds to' }]);
  // The account refuses a function or a hook the validation already has: said, with what was asked for.
  assert.equal(readValidationInstall(config(SINGLE, 7, 1), [EXECUTE], signerData(7), [], { existing: session }).reverts, 'it names a function the validation already has');
  assert.equal(readValidationInstall(config(SINGLE, 7, 1), [], signerData(7), [hook(ALLOW, 7, 1)], { existing: listed }).reverts, 'it names a hook the validation already has, or names one twice');
  // What the account has there not read: not "it can do nothing", and not read whole.
  const unseen = await sign(typed(install(1, [], [])), node({ state: null }));
  assert.deepEqual([codes(unseen), unseen.decoding.status], [['modular_account_unseen'], 'partial']);
  assert.match(warning(unseen, 'modular_account_unseen')!.message, /^What your account already has under entity 7 wasn't read: if it has a validation there, this changes that one\./);
});

test('Install and uninstall data reach a module for whatever entity they name', async () => {
  const known = node();
  // installExecution hands its data to onInstall of the module named: one of Alchemy's sets a key or a limit there.
  // It read "it adds no function", a caution, for the owner key of a Modular Account replaced.
  const rekey = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'installExecution', args: [SINGLE, NO_MANIFEST, signerData(0)] })), known);
  assert.equal(rekey.title, "Sign a deferred action for your Modular Account 0xef13…2379: Set 0x1111…1111 as the key Alchemy's SingleSignerValidationModule keeps for entity 0 of your account, through a module install");
  assert.equal(warning(rekey, 'modular_account_rekeys')?.severity, 'danger');
  assert.match(warning(rekey, 'modular_account_rekeys')!.message, /^Its install data goes to Alchemy's SingleSignerValidationModule, where it sets 0x1111111111111111111111111111111111111111 as the key it keeps for entity 0: whoever holds it can do whatever the validation under entity 0 may/);
  const widened = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'installExecution', args: [ALLOW, NO_MANIFEST, allowlist(5, [{ target: USDC }])] })), known);
  assert.equal(warning(widened, 'modular_account_rewrites')?.severity, 'danger');
  assert.equal(warning(await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'installExecution', args: [TIME, NO_MANIFEST, timeData(5, UNTIL)] })), known), 'modular_account_rewrites')?.severity, 'caution');
  // A manifest that names one of the account's own functions as needing no validation opens that function to anyone
  // (the account doesn't refuse the name): it read as a function of the module's.
  const opened = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'installExecution', args: [KEY, { executionFunctions: [{ executionSelector: EXECUTE, skipRuntimeValidation: true, allowGlobalValidation: false }], executionHooks: [], interfaceIds: [] }, '0x'] })), known);
  assert.equal(warning(opened, 'modular_account_public_function')?.severity, 'danger');
  assert.match(warning(opened, 'modular_account_public_function')!.message, /^Its manifest names execute, one of the account's own functions, as one that needs no validation: from then on anyone can call it on your account, and so send any transaction from it\.$/);
  assert.match(opened.title, /Open execute on your account to anyone, through a module install$/);
  // uninstallValidation hands its data to onUninstall of the module the call names (the account doesn't check that
  // module against the validation removed): a time range cleared for another entity is a key with no end date.
  const removes = (fn: Hex, data: Hex, hooks: Hex[] = []) => typed(encodeFunctionData({ abi: ABI, functionName: 'uninstallValidation', args: [fn, data, hooks] }));
  const unbound = await sign(removes(`${TIME}${entity(999)}`, word(5)), known);
  assert.equal(warning(unbound, 'modular_account_rewrites')?.severity, 'danger');
  assert.match(warning(unbound, 'modular_account_rewrites')!.message, /^Its uninstall data goes to Alchemy's TimeRangeModule, where it clears the time range it keeps for entity 5: a key held to that time range by a hook under entity 5 is no longer: its user operations have no end date/);
  assert.match(warning(unbound, 'modular_account_uninstall')!.message, /^Your account has nothing under entity 999: no validation is removed\./);
  // A key cleared for another entity than the one removed: that validation is locked. Its own is the usual cleanup.
  assert.equal(warning(await sign(removes(`${SINGLE}${entity(7)}`, word(0)), known), 'modular_account_rekeys')?.severity, 'danger');
  assert.deepEqual(codes(await sign(removes(`${SINGLE}${entity(7)}`, word(7)), known)), ['modular_account_uninstall']);
  // Each hook's data goes to that hook's module (the account keeps them newest first): for another entity than the
  // hook's own, it clears someone else's.
  const hooked: ValidationState = { flags: 5, selectors: [], validationHooks: [config(TIME, 7, 1)], executionHooks: [] };
  const other = await sign(removes(`${SINGLE}${entity(7)}`, '0x', [word(5)]), node({ state: hooked }));
  assert.match(warning(other, 'modular_account_rewrites')!.message, /^The uninstall data for its hook 1 \(entity 7\) goes to Alchemy's TimeRangeModule, where it clears the time range it keeps for entity 5/);
  assert.equal(warning(other, 'modular_account_uninstall')?.severity, 'caution');   // (a global validation removed)
  assert.deepEqual(codes(await sign(removes(`${SINGLE}${entity(7)}`, '0x', [word(7)]), node({ state: hooked }))), ['modular_account_uninstall']);
  assert.ok(codes(await sign(removes(`${SINGLE}${entity(7)}`, '0x', [word(7), word(7)]), node({ state: hooked }))).includes('modular_account_install_refused'));
  // What the validation has not read: its hook data can't be placed, which is said.
  const blind = await sign(removes(`${SINGLE}${entity(7)}`, '0x', [word(5)]), node({ state: null }));
  assert.deepEqual([codes(blind).sort(), blind.decoding.status], [['modular_account_uninstall', 'modular_account_uninstall_data', 'modular_account_unseen'], 'partial']);
  // uninstallExecution, the same.
  assert.equal(warning(await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'uninstallExecution', args: [TIME, NO_MANIFEST, word(5)] })), known), 'modular_account_rewrites')?.severity, 'danger');
});

test('An allowlist as its module keeps it: functions once listed, data that reads on chain alone, token functions', async () => {
  const on = { account: MINED.account, runs: IMPLEMENTATION, existing: NONE };
  const read = (flags: number, selectors: Hex[], hooks: Hex[]) => readValidationInstall(config(SINGLE, 7, flags), selectors, signerData(7), hooks, on);
  // A function listed for a target stays listed in the module while the target is switched to "any function" and
  // back: the last entry read "balanceOf alone" for a target whose transfer and approve were still allowed.
  const balanceOf = '0x70a08231' as Hex;
  const kept = read(1, [EXECUTE], [hook(ALLOW, 7, 1, allowlist(7, [{ target: USDC, hasSelectorAllowlist: true, selectors: [TRANSFER, APPROVE] }, { target: USDC }, { target: USDC, hasSelectorAllowlist: true, selectors: [balanceOf] }])), hook(ALLOW, 7, 4)]);
  assert.deepEqual(kept.allowlist, [{ target: USDC, selectors: [TRANSFER, APPROVE, balanceOf], limit: null }]);
  // Data this decoder refuses and Solidity's takes (two thousand element offsets naming one struct): what it sets
  // isn't known, but where is, from its first word. For another entity it is a rewrite, as readable data is.
  const w = (x: bigint | number) => BigInt(x).toString(16).padStart(64, '0');
  const aliased = (id: number, n: number): Hex => {
    const empty = [w(0), w(0), w(0), w(0), w(0xa0), w(0)], real = [w(BigInt(USDC)), w(0), w(0), w(0), w(0xa0), w(0)], size = 32 * (n + 1);
    return `0x${[w(id), w(0x40), w(n + 1), ...Array.from({ length: n }, () => w(size)), w(size + 32 * empty.length), ...empty, ...real].join('')}`;
  };
  const elsewhere = read(1, [], [hook(ALLOW, 7, 1, aliased(5, 2000))]);
  assert.deepEqual(elsewhere.rewrites, [{ module: ALLOW, entityId: 5, runs: false }]);
  assert.deepEqual(read(1, [], [hook(ALLOW, 7, 1, aliased(5, 3))]).rewrites, [{ module: ALLOW, entityId: 5, runs: false }]);
  const own = read(1, [EXECUTE], [hook(ALLOW, 7, 1, aliased(7, 2000)), hook(ALLOW, 7, 4)]);
  assert.deepEqual([own.scope, own.allowlist, own.rewrites, own.unread], ['any-call', undefined, [], [{ what: 'the allowlist the account already keeps for entity 7', why: "this message's data for it doesn't read" }]]);
  assert.equal(warning(await sign(typed(install(1, [], [hook(ALLOW, 7, 1, aliased(5, 2000))])), node()), 'modular_account_rewrites')?.severity, 'danger');
  // A module that isn't read, handed data by a hook that never runs: said.
  assert.deepEqual(read(1, [], [hook('0x4444444444444444444444444444444444444444', 7, 0, '0x1234')]).handed, ['0x4444444444444444444444444444444444444444']);
  // transferFrom, increaseAllowance and setApprovalForAll move what an account holds as transfer and approve do.
  for (const fn of ['0x23b872dd', '0x39509351', '0xa22cb465'] as Hex[]) {
    const p = await sign(typed(install(1, [EXECUTE], [hook(ALLOW, 7, 1, allowlist(7, [{ target: USDC, hasSelectorAllowlist: true, selectors: [fn] }])), hook(ALLOW, 7, 4)])), node());
    assert.equal(warning(p, 'modular_account_allowlisted')?.severity, 'danger', fn);
  }
});

test('Ways round a list and a limit: the modules as targets, a batch back into the account, executeUserOp', async () => {
  const on = { account: MINED.account, runs: IMPLEMENTATION, existing: NONE };
  // (`runs` null: what the account runs wasn't read.)
  const read = (flags: number, selectors: Hex[], hooks: Hex[], runs: string | null = IMPLEMENTATION) => readValidationInstall(config(SINGLE, 7, flags), selectors, signerData(7), hooks, { ...on, runs: runs ?? undefined });
  const both = (inputs: Parameters<typeof allowlist>[1]) => [hook(ALLOW, 7, 1, allowlist(7, inputs)), hook(ALLOW, 7, 4)];
  const TRANSFER_SIGNER = toFunctionSelector('function transferSigner(uint32,address)'), SET_TIME_RANGE = toFunctionSelector('function setTimeRange(uint32,uint48,uint48)'), ON_INSTALL = toFunctionSelector('function onInstall(bytes)');
  const nativeLimit = encodeAbiParameters(parseAbiParameters('uint32, uint256'), [7, 10n ** 16n]);
  // What a module keeps for the account, any call from the account changes: a list that admits the modules lets the
  // key replace another validation's key and lift its own time range. It read "for allowlisted calls until …".
  const hooks = [...both([{ target: SINGLE, hasSelectorAllowlist: true, selectors: [TRANSFER_SIGNER] }, { target: TIME, hasSelectorAllowlist: true, selectors: [SET_TIME_RANGE] }]), timeRange(7, UNTIL)];
  const reaches = read(1, [EXECUTE, BATCH], hooks);
  assert.deepEqual([reaches.scope, reaches.reKeys, reaches.lifts], ['allowlisted', true, ['time range']]);
  const told = await sign(typed(install(1, [EXECUTE, BATCH], hooks)), node());
  assert.equal(warning(told, 'modular_account_reaches_modules')?.severity, 'danger');
  assert.match(warning(told, 'modular_account_reaches_modules')!.message, /it can lift the limits set here \(its time range, until [^)]+\), and replace the key of any other validation the account has/);
  assert.ok(!/until/.test(told.title), told.title);
  // (onInstall is a setter like any other, on any contract too.)
  assert.equal(read(1, [EXECUTE], both([{ target: ZERO, selectors: [ON_INSTALL] }])).reKeys, true);
  assert.deepEqual([read(1, [EXECUTE], both([{ target: USDC, hasSelectorAllowlist: true, selectors: [TRANSFER] }])).reKeys, read(1, [EXECUTE], [...both([{ target: USDC, hasSelectorAllowlist: true, selectors: [TRANSFER] }]), timeRange(7, UNTIL)]).lifts], [false, []]);
  // The AllowlistModule itself on the list: the key can add to its own list, which then bounds nothing.
  const relists = read(1, [EXECUTE], both([{ target: ALLOW }]));
  assert.deepEqual([relists.scope, relists.relists], ['any-call', true]);
  assert.match(warning(await sign(typed(install(1, [EXECUTE], both([{ target: ALLOW }]))), node()), 'modular_account_any_call')!.message, /Its allowlist doesn't hold it: the list admits calls to the AllowlistModule itself, where the key can add to its own list\./);
  // performCreate through a batch back into the account runs no hook of the validation: the native limit doesn't
  // count what it sends. It read "(within its ETH limit)", and with both allowlist hooks, nothing.
  const creates = read(5, [], [...both([{ target: MINED.account, hasSelectorAllowlist: true, selectors: [CREATE] }]), hook(LIMIT, 7, 4, nativeLimit)]);
  assert.deepEqual([creates.scope, creates.creates, creates.createsUncounted], ['allowlisted', true, true]);
  assert.match(warning(await sign(typed(install(5, [], [...both([{ target: MINED.account, hasSelectorAllowlist: true, selectors: [CREATE] }]), hook(LIMIT, 7, 4, nativeLimit)])), node()), 'modular_account_creates')!.message, /which its ETH limit doesn't count: reached through a batch back into the account, no hook of the validation runs\.$/);
  // executeWithRuntimeValidation called by the account itself is checked with the account as the caller: the owner
  // key on an EIP-7702 account. Reached in a batch where the list admits it, and by an operation through
  // executeUserOp unless an allowlist runs before execution. Nothing on an account read to run the other code.
  const admitted = both([{ target: MINED.account, hasSelectorAllowlist: true, selectors: [RUNTIME] }]);
  assert.deepEqual([read(5, [], admitted, DELEGATE).scope, read(5, [], admitted, DELEGATE).runtime, read(5, [], admitted).scope], ['account', true, 'allowlisted']);
  // (The user-operation flag isn't needed: the key's own call of the wrapper around the wrapper gets there, and a deferred action it signs.)
  assert.deepEqual([read(1, [RUNTIME], [], DELEGATE).scope, read(1, [RUNTIME], [hook(ALLOW, 7, 4)], DELEGATE).scope, read(1, [RUNTIME], []).scope, read(0, [RUNTIME], [], DELEGATE).scope, read(2, [RUNTIME], [], DELEGATE).scope], ['account', 'functions', 'functions', 'account', 'account']);
  assert.equal(read(1, [EXECUTE, RUNTIME], [hook(ALLOW, 7, 1, allowlist(7, [{ target: USDC, hasSelectorAllowlist: true, selectors: [TRANSFER] }]))], DELEGATE).scope, 'account');
  const delegated = await sign(typed(install(1, [RUNTIME], [])), node({ code: `0xef0100${DELEGATE.slice(2)}` }));
  assert.match(warning(delegated, 'modular_account_full_control')!.message, /It gets there through executeWithRuntimeValidation, which the account checks with itself as the caller when the call comes from the account \(an operation through executeUserOp, or a batch back into the account\): on an EIP-7702 account the account is its own owner key/);
  // (What the account runs not read: said as what it would be.)
  const unsure = read(1, [RUNTIME], [], null);
  assert.deepEqual([unsure.scope, unsure.runtimeUnsure], ['functions', true]);
  assert.equal(warning(await sign(typed(install(1, [RUNTIME], []))), 'modular_account_runtime_route')?.severity, 'danger');
  // A key with every call, or the whole account, isn't held by limits it can lift: no "until" in what it is told.
  assert.deepEqual([read(1, [EXECUTE, BATCH], [timeRange(7, UNTIL), hook(LIMIT, 7, 4, nativeLimit)]).lifts, read(5, [], [timeRange(7, UNTIL)]).lifts, read(1, ['0xdeadbeef'], [timeRange(7, UNTIL)]).lifts], [['time range', 'native limit'], ['time range'], []]);
  assert.match((await sign(typed(install(1, ['0xdeadbeef'], [timeRange(7, UNTIL)])), node())).title, /Install the key 0x1111…1111 on your account until /);
});

test("A semi-modular account's owner key: hooks installed on its own validation", async () => {
  // (The zero address, entity 0) is where a semi-modular account keeps its owner key's validation: an install there
  // adds hooks to it. It read "it can do nothing" for a time range that ends the owner key's user operations.
  const past = MINED.deadline - 86_400, call = encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [config(ZERO, 0, 0), [], '0x', [timeRange(0, past)]] });
  const p = await sign(typed(call), node());
  assert.equal(p.title, 'Sign a deferred action for your Modular Account 0xef13…2379: Add limits to the owner key of your account');
  assert.deepEqual([codes(p), warning(p, 'modular_account_owner_hooks')?.severity], [['modular_account_owner_hooks'], 'caution']);
  assert.match(warning(p, 'modular_account_owner_hooks')!.message, /^Adds a hook to the validation of your owner key itself \(a semi-modular account keeps it under entity 0, with no module\): from then on user operations signed with the owner key, and what they run, are held to it: only until [^ ]+ \(already past\)\. With a time range already past, the owner key can send none\. Its deferred actions stop too: the account takes none signed by a validation that has a validation hook\. A call sent straight from the owner key isn't held to it, and can remove it\./);
  // An execution hook alone doesn't stop its deferred actions; no hook at all changes nothing.
  const execOnly = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [config(ZERO, 0, 0), [], '0x', [hook(LIMIT, 0, 4, encodeAbiParameters(parseAbiParameters('uint32, uint256'), [0, 5n]))]] })), node());
  assert.ok(!/deferred actions stop/.test(warning(execOnly, 'modular_account_owner_hooks')!.message));
  assert.deepEqual(codes(await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [config(ZERO, 0, 0), [], '0x', []] })), node())), ['modular_account_inert']);
  // On an account that isn't semi-modular there is no such validation.
  assert.equal(readValidationInstall(config(ZERO, 0, 0), [], '0x', [timeRange(0, past)], { runs: FULLY_MODULAR, existing: NONE }).owner, false);
  // Removing them again.
  const removal = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'uninstallValidation', args: [`${ZERO}${entity(0)}`, '0x', []] })), node({ state: { flags: 0, selectors: [], validationHooks: [config(TIME, 0, 1)], executionHooks: [] } }));
  assert.match(removal.title, /Remove the hooks on the owner key of your account$/);
});

test('Calls to the modules, performCreate and executeWithRuntimeValidation, and an account that only says what it runs', async () => {
  const send = (data: Hex, d: Dependencies, from = MINED.account) => previewRequest({ method: 'eth_sendTransaction', params: [{ from, to: MINED.account, data }] }, { now: NOW, chainId: MINED.chainId }, d);
  const batch = (calls: { target: string; data: Hex }[]) => encodeFunctionData({ abi: ABI, functionName: 'executeBatch', args: [calls.map(c => ({ target: c.target as Hex, value: 0n, data: c.data }))] });
  // A call from the account to a module changes what the module keeps for it: beside an install held to a narrow
  // list, a call that adds transfer and approve on any contract to that list read "could not be decoded", a caution.
  const narrow = install(1, [EXECUTE, BATCH], [hook(ALLOW, 7, 1, allowlist(7, [{ target: USDC, hasSelectorAllowlist: true, hasERC20SpendLimit: true, erc20SpendLimit: 25_000_000n, selectors: [TRANSFER] }])), hook(ALLOW, 7, 4)]);
  const widen = encodeFunctionData({ abi: ABI, functionName: 'updateAllowlist', args: [7, [{ target: ZERO, hasSelectorAllowlist: false, hasERC20SpendLimit: false, erc20SpendLimit: 0n, selectors: [TRANSFER, APPROVE] }]] });
  const beside = await send(batch([{ target: MINED.account, data: narrow }, { target: ALLOW, data: widen }]), node());
  assert.equal(warning(beside, 'modular_account_module_limit')?.severity, 'danger');
  assert.match(warning(beside, 'modular_account_module_limit')!.message, /^Call 2: This call adds to the allowlist Alchemy's AllowlistModule keeps for entity 7: transfer \(0xa9059cbb\), approve \(0x095ea7b3\) on any contract, for your account/);
  assert.equal(detail(beside, 'Call 2'), 'Add to the allowlist kept for entity 7 of your account (0x0000…a59a)');
  assert.ok(!codes(beside).includes('unknown_function'), codes(beside).join(' '));
  // The key of a validation replaced by a call to its module.
  const rekey = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'execute', args: [SINGLE, 0n, encodeFunctionData({ abi: ABI, functionName: 'transferSigner', args: [0, KEY] })] })));
  assert.equal(warning(rekey, 'modular_account_module_key')?.severity, 'danger');
  assert.match(rekey.title, /Set 0x1111…1111 as the key Alchemy's SingleSignerValidationModule keeps for entity 0 of your account$/);
  assert.equal(warning(await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'execute', args: [TIME, 0n, encodeFunctionData({ abi: ABI, functionName: 'setTimeRange', args: [7, UNTIL, 1] })] }))), 'modular_account_module_limit')?.severity, 'caution');
  // performCreate, as the call itself.
  const created = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'performCreate', args: [10n ** 18n, '0x6000', false, `0x${'00'.repeat(32)}`] })));
  assert.match(created.title, /Create a contract from your account, sending it 1 ETH$/);
  assert.equal(warning(created, 'modular_account_create')?.severity, 'danger');
  // executeWithRuntimeValidation around one of the account's own functions: read as that function, and said to be wrapped.
  const fallback = '0x0100000000' as Hex, wrap = (data: Hex) => encodeFunctionData({ abi: ABI, functionName: 'executeWithRuntimeValidation', args: [data, fallback] });
  const wrapped = await send(wrap(install(5, [], [])), node());
  assert.equal(wrapped.title, 'Install the key 0x1111…1111 on your account, with full control (through executeWithRuntimeValidation)');
  assert.deepEqual([warning(wrapped, 'modular_account_full_control')?.severity, warning(wrapped, 'modular_account_runtime_call')?.severity], ['danger', 'caution']);
  assert.equal(detail(wrapped, 'Through'), "executeWithRuntimeValidation, checked by the validation under entity 0 (a semi-modular account's owner key, named as global)");
  const inBatch = await send(batch([{ target: MINED.account, data: wrap(install(5, [], [])) }]), node());
  assert.match(warning(inBatch, 'modular_account_full_control')!.message, /^Call 1: whoever holds the key 0x1111…1111 can do anything with your account/);
  // …with arguments that don't read: it may be anything.
  assert.equal(warning(await send(wrap(`${INSTALL}${'ff'.repeat(40)}` as Hex), node()), 'modular_account_unread')?.severity, 'danger');
  // …around a batch, sent by a key of the account's (its own call is taken only so): the calls are the account's.
  const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [FRIEND, 5_000_000n] });
  const byKey = await send(wrap(encodeFunctionData({ abi: ABI, functionName: 'execute', args: [USDC, 0n, transfer] })), node(), KEY);
  assert.match(byKey.title, /Send 5 USDC.* \(through executeWithRuntimeValidation\)$/);
  assert.equal(detail(byKey, 'Recipient')?.toLowerCase(), FRIEND);
  assert.match(warning(byKey, 'modular_account_runtime_call')!.message, /Sent by anyone that validation doesn't take, it fails\.$/);
  // An EIP-7702 account on this code refuses upgradeToAndCall.
  const upgrade = encodeFunctionData({ abi: ABI, functionName: 'upgradeToAndCall', args: [KEY, '0x'] });
  const refused = await send(upgrade, node({ code: `0xef0100${DELEGATE.slice(2)}` }));
  assert.deepEqual([warning(refused, 'modular_account_upgrade')?.severity, /refused by this account$/.test(refused.title)], ['info', true]);
  // Code that keeps a Modular Account's address in the ERC-1967 slot without being a proxy known here only says what
  // it runs: the call is read, and neither "your Modular Account" nor read whole.
  const says = node({ code: '0x60806040526004361061' });
  const unsure = await sign(typed(), says);
  assert.equal(unsure.title, 'Sign a deferred action for the account 0xef13…2379: Install the key 0x47bc…e420 on the account 0xef13…2379, with full control');
  assert.deepEqual([warning(unsure, 'deferred_action_other_code')?.severity, unsure.decoding.status, warning(unsure, 'modular_account_full_control')?.severity], ['caution', 'partial', 'danger']);
  const own = await send(MINED.call, says);
  assert.equal(own.decoding.status, 'partial');
  assert.match(detail(own, 'Account code')!, /as its ERC-1967 slot says: its own code isn't a proxy known here, so that isn't confirmed$/);
});

// ── What a tenth review found ─────────────────────────────────────────────────────────────────────────────────────

test('A module keeps one setting per entity for the account: a hook under another entity than its validation shares it', async () => {
  // A validation given nothing (entity 99), with an allowlist hook under entity 5 carrying a wide list for entity 5:
  // every AllowlistModule hook of the account under entity 5 runs on that list, the session key's under entity 5
  // too. A hook of this validation runs with it, so it wasn't a "rewrite", and the whole read "it can do nothing".
  const widens = [hook(ALLOW, 5, 1, allowlist(5, [{ target: USDC }]))];
  const v = readValidationInstall(config(SINGLE, 99, 0), [], signerData(99), widens, { account: MINED.account, runs: IMPLEMENTATION, existing: NONE });
  assert.deepEqual([v.scope, v.rewrites], ['none', [{ module: ALLOW, entityId: 5, runs: true }]]);
  const p = await sign(typed(install(0, [], widens, 99)), node());
  assert.deepEqual([codes(p), warning(p, 'modular_account_rewrites')?.severity], [['modular_account_rewrites'], 'danger']);
  assert.match(warning(p, 'modular_account_rewrites')!.message, /^Its hooks' data sets the allowlist for entity 5, not under this validation's own entity \(99\): a module keeps one setting per entity for the account, and every hook of that module under that entity runs on it, another validation's too/);
  // (Under its own entity, with a hook that runs on it: its own, as before.)
  assert.deepEqual(readValidationInstall(config(SINGLE, 7, 1), [EXECUTE], signerData(7), [hook(ALLOW, 7, 1, allowlist(7, [{ target: USDC }]))], { existing: NONE }).rewrites, []);
  // A removal: a hook's data for the hook's own entity is its cleanup only under the validation's own entity too.
  const removes = (hooks: Hex[]) => typed(encodeFunctionData({ abi: ABI, functionName: 'uninstallValidation', args: [`${SINGLE}${entity(7)}`, '0x', hooks] }));
  const shared = await sign(removes([word(5)]), node({ state: { flags: 1, selectors: [], validationHooks: [config(TIME, 5, 1)], executionHooks: [] } }));
  assert.equal(warning(shared, 'modular_account_rewrites')?.severity, 'danger');
});

test('A batch: each call meets what the calls before it leave', async () => {
  const send = (data: Hex, d: Dependencies) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: MINED.account, to: MINED.account, data }] }, { now: NOW, chainId: MINED.chainId }, d);
  const batch = (calls: Hex[]) => encodeFunctionData({ abi: ABI, functionName: 'executeBatch', args: [calls.map(data => ({ target: MINED.account as Hex, value: 0n, data }))] });
  const uninstall = (data: Hex, hooks: Hex[]) => encodeFunctionData({ abi: ABI, functionName: 'uninstallValidation', args: [`${SINGLE}${entity(7)}`, data, hooks] });
  // A validation installed with a time-range hook, then removed with that hook's data naming entity 5: the removal
  // clears entity 5's time range. Read against the state before the batch it was "nothing under entity 7: no
  // validation is removed", "the account refuses it", three infos.
  const cleared = await send(batch([install(0, [], [timeRange(7, UNTIL)]), uninstall(word(7), [word(5)])]), node());
  const told = cleared.warnings.filter(w => w.code === 'modular_account_rewrites');
  assert.deepEqual(told.map(w => w.severity), ['danger']);
  assert.match(told[0].message, /^Call 2: the uninstall data for its hook 1 \(entity 7\) goes to Alchemy's TimeRangeModule, where it clears the time range it keeps for entity 5/);
  assert.ok(!cleared.warnings.some(w => /has nothing under entity 7|refuses/.test(w.message)), cleared.warnings.map(w => w.message).join(' | '));
  // A key installed with execute and executeBatch, and replaced by the next call: the second key has what the first got.
  const replaced = await send(batch([install(1, [EXECUTE, BATCH], [], 7, SINGLE, signerData(7, MINED.owner)), install(1, [], [], 7, SINGLE, signerData(7, '0x9999999999999999999999999999999999999999'))]), node());
  const second = replaced.warnings.filter(w => w.message.startsWith('Call 2: '));
  assert.deepEqual(second.map(w => w.code).sort(), ['modular_account_any_call', 'modular_account_changes_validation']);
  assert.ok(!replaced.warnings.some(w => w.code === 'modular_account_inert'));
  // Removed and installed again: not "the account refuses this install (it names a function the validation already has)".
  const session: ValidationState = { flags: 1, selectors: [EXECUTE], validationHooks: [], executionHooks: [] };
  const again = await send(batch([uninstall('0x', []), install(1, [EXECUTE], [])]), node({ state: session }));
  assert.ok(!again.warnings.some(w => w.code === 'modular_account_install_refused' || w.code === 'modular_account_changes_validation'), again.warnings.map(w => w.code).join(' '));
  // What the account has not read: the second call still meets what the first installs, said as what is known of it.
  const blind = await send(batch([install(1, [EXECUTE, BATCH], [], 7, SINGLE, signerData(7, MINED.owner)), install(1, [], [], 7, SINGLE, signerData(7, '0x9999999999999999999999999999999999999999'))]), offline);
  assert.ok(blind.warnings.some(w => w.code === 'modular_account_any_call' && w.message.startsWith('Call 2: ')), blind.warnings.map(w => w.code).join(' '));
});

test("A user operation's call through executeUserOp is read as the call that follows the selector", async () => {
  // A Modular Account v2 runs callData[4:] on itself (an operation validated by a key with execution hooks must come
  // this way): it read "Call contract …", opaque, for an install with full control.
  const send = (data: Hex, d: Dependencies) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: MINED.account, to: MINED.account, data }] }, { now: NOW, chainId: MINED.chainId }, d);
  const through = (data: Hex) => `0x8dd7712f${data.slice(2)}` as Hex;
  const p = await send(through(MINED.call), node());
  assert.equal(p.title, 'Install the key 0x47bc…e420 on your account, with full control');
  assert.equal(warning(p, 'modular_account_full_control')?.severity, 'danger');
  assert.ok(p.decoding.notes.some(n => n.startsWith("The call starts with executeUserOp's selector")), p.decoding.notes.join(' | '));
  // Its execute, laid out; and not for an account read to run other code, or a call wrapped twice.
  const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [FRIEND, 5_000_000n] });
  assert.match((await send(through(encodeFunctionData({ abi: ABI, functionName: 'execute', args: [USDC, 0n, transfer] })), node())).title, /Send 5 USDC/);
  assert.ok(!codes(await send(through(MINED.call), node({ implementation: '0x3333333333333333333333333333333333333333' }))).includes('modular_account_full_control'));
  assert.ok(!codes(await send(through(through(MINED.call)), node())).includes('modular_account_full_control'));
});

test('What else a list, a module call, a direct caller and a removal let through', async () => {
  const known = node(), nativeLimit = encodeAbiParameters(parseAbiParameters('uint32, uint256'), [7, 10n ** 16n]);
  const both = (inputs: Parameters<typeof allowlist>[1]) => [hook(ALLOW, 7, 1, allowlist(7, inputs)), hook(ALLOW, 7, 4)];
  const narrow = [{ target: USDC, hasSelectorAllowlist: true, hasERC20SpendLimit: true, erc20SpendLimit: 25_000_000n, selectors: [TRANSFER] }];
  // The allowlist reads a call's target and function, never the coin sent with it: only a native limit that runs
  // before execution bounds that. A key "for allowlisted calls" read as a caution with nothing said of the coin.
  const message = async (hooks: Hex[]) => warning(await sign(typed(install(1, [EXECUTE, BATCH], hooks)), known), 'modular_account_allowlisted')!.message;
  assert.match(await message(both(narrow)), /Its calls can carry ETH too, which nothing here limits: to a listed target that takes it \(an address with no code takes any call\), all the account holds\.$/);
  assert.match(await message([...both(narrow), hook(LIMIT, 7, 4, nativeLimit)]), /What its calls send in ETH is limited \(0\.01 ETH\)\.$/);
  assert.match(await message(both([{ target: ZERO, selectors: ['0xd0e30db0'] }])), /Its calls can carry ETH too, which nothing here limits: to any address, all the account holds\.$/);
  // A limit no supply reaches is none: 10^30 base units read as a limit in force.
  assert.equal(warning(await sign(typed(install(1, [EXECUTE], both([{ target: USDC, hasSelectorAllowlist: true, hasERC20SpendLimit: true, erc20SpendLimit: 10n ** 30n, selectors: [TRANSFER] }]))), known), 'modular_account_allowlisted')?.severity, 'danger');

  // Calls to the modules. An entry that lets a key held to the list reach a module, or the account, is a danger (it
  // was a caution with a bare selector); so is a time range with no end, and a limit no balance reaches.
  const call = async (target: string, data: Hex) => (await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'execute', args: [target as Hex, 0n, data] })), known)).warnings.find(w => w.code.startsWith('modular_account_'))!;
  const UPDATE = toFunctionSelector('function updateAllowlist(uint32,(address,bool,bool,uint256,bytes4[])[])');
  const list = (inputs: { target: string; selectors: Hex[] }[]) => encodeFunctionData({ abi: ABI, functionName: 'updateAllowlist', args: [7, inputs.map(i => ({ target: i.target as Hex, hasSelectorAllowlist: true, hasERC20SpendLimit: false, erc20SpendLimit: 0n, selectors: i.selectors }))] });
  const reaches = await call(ALLOW, list([{ target: ALLOW, selectors: [UPDATE] }]));
  assert.equal(reaches.severity, 'danger');
  assert.match(reaches.message, /it admits calls to Alchemy's AllowlistModule itself: a key held to the list can then change its own limits, or who holds the account's keys/);
  assert.equal((await call(ALLOW, list([{ target: MINED.account, selectors: [INSTALL] }]))).severity, 'danger');
  assert.equal((await call(ALLOW, list([{ target: FRIEND, selectors: ['0xdeadbeef'] }]))).severity, 'caution');
  assert.equal((await call(TIME, encodeFunctionData({ abi: ABI, functionName: 'setTimeRange', args: [7, 0, 1] }))).severity, 'danger');
  // …one the module refuses (a time range with no time in it) is said to fail.
  const refused = await call(TIME, encodeFunctionData({ abi: ABI, functionName: 'setTimeRange', args: [7, 0, 0] }));
  assert.deepEqual([refused.code, refused.severity], ['modular_account_install_refused', 'info']);
  // …and data this decoder refuses and Solidity takes is told for the entity its first word names, not left "unknown".
  const w = (x: bigint | number) => BigInt(x).toString(16).padStart(64, '0'), n = 2000, size = 32 * (n + 1), empty = [w(0), w(0), w(0), w(0), w(0xa0), w(0)];
  const aliased = `${[w(7), w(0x40), w(n + 1), ...Array.from({ length: n + 1 }, () => w(size)), ...empty].join('')}`;
  const unread = await call(ALLOW, `${UPDATE}${aliased}` as Hex);
  assert.deepEqual([unread.code, unread.severity], ['modular_account_module_limit', 'danger']);
  assert.match(unread.message, /sets something of the allowlist Alchemy's AllowlistModule keeps for entity 7, in data that doesn't read here/);
  assert.equal(warning(await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'installExecution', args: [ALLOW, NO_MANIFEST, `0x${aliased}`] })), known), 'modular_account_rewrites')?.severity, 'danger');

  // A direct-call validation for a contract: the contract's own callers have its rights, and anyone at all through
  // executeWithRuntimeValidation if the contract doesn't fail a call it doesn't know. It read "whoever controls the address".
  const FORWARDER = '0xca11bde05977b3631167028862be2a173976ca11', direct = encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [config(FORWARDER, 0xffffffff, 4), [], '0x', []] });
  const contract = await sign(typed(direct), node({ contracts: [FORWARDER] }));
  assert.equal(warning(contract, 'modular_account_direct_contract')?.severity, 'danger');
  assert.match(warning(contract, 'modular_account_full_control')!.message, /^Whoever can make the contract 0xca11…ca11 call the account can do anything with your account/);
  assert.ok(!codes(await sign(typed(direct), known)).includes('modular_account_direct_contract'));
  assert.equal(warning(await sign(typed(direct)), 'modular_account_direct_contract')?.severity, 'caution');

  // A removal that names entity 0 on a semi-modular account takes the owner key's hooks away, whatever module it names.
  const removal = (fn: Hex, data: Hex, hooks: Hex[]) => typed(encodeFunctionData({ abi: ABI, functionName: 'uninstallValidation', args: [fn, data, hooks] }));
  assert.match((await sign(removal(`${SINGLE}${entity(0)}`, '0x', []), node({ state: { flags: 0, selectors: [], validationHooks: [config(TIME, 0, 1)], executionHooks: [] } }))).title, /Remove the hooks on the owner key of your account$/);
  // Hook data given, of another count than the validation's hooks: the account refuses the removal (empty items count).
  const miscounted = await sign(removal(`${SINGLE}${entity(7)}`, word(7), ['0x']), node({ state: { flags: 1, selectors: [EXECUTE], validationHooks: [], executionHooks: [] } }));
  assert.deepEqual(codes(miscounted), ['modular_account_install_refused']);
  // A module installed under entity 0 of a semi-modular account is refused; a global validation removed from one
  // that isn't semi-modular can lock it.
  assert.ok(codes(await sign(typed(install(7, [], [], 0)), known)).includes('modular_account_install_refused'));
  assert.equal(warning(await sign(removal(`${SINGLE}${entity(0)}`, word(0), []), node({ implementation: FULLY_MODULAR, state: { flags: 7, selectors: [], validationHooks: [], executionHooks: [] } })), 'modular_account_uninstall')?.severity, 'danger');

  // Install data handed to a module that isn't read: not "it can do nothing".
  const handed = await sign(typed(install(0, [], [], 7, '0x5555555555555555555555555555555555555555', '0x1234')), known);
  assert.deepEqual([codes(handed), warning(handed, 'modular_account_handed')?.severity, handed.decoding.status], [['modular_account_handed'], 'caution', 'partial']);
  // Wrappers one inside another are read four deep: past that the call inside is said to be unread, and nothing throws.
  const wrap = (data: Hex) => encodeFunctionData({ abi: ABI, functionName: 'executeWithRuntimeValidation', args: [data, '0x0100000000'] });
  let nested = install(5, [], []);
  for (let i = 0; i < 40; i++) nested = wrap(nested);
  const deep = await previewRequest({ method: 'eth_sendTransaction', params: [{ from: MINED.account, to: MINED.account, data: nested }] }, { now: NOW, chainId: MINED.chainId }, known);
  assert.equal(warning(deep, 'modular_account_unread')?.severity, 'danger');
  // performCreate named as needing no validation: anyone can have the account create contracts, not "send any transaction".
  const opened = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'installExecution', args: [KEY, { executionFunctions: [{ executionSelector: CREATE, skipRuntimeValidation: true, allowGlobalValidation: false }, { executionSelector: RUNTIME, skipRuntimeValidation: true, allowGlobalValidation: false }], executionHooks: [], interfaceIds: [] }, '0x'] })), known);
  assert.match(warning(opened, 'modular_account_public_function')!.message, /^Its manifest names performCreate, one of the account's own functions, as one that needs no validation: from then on anyone can call it on your account, and so have it create contracts with any of its coin\.$/);
});
