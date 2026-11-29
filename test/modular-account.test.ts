// Alchemy's Modular Account v2: the deferred action its owner signs (EIP-712), and the account's own functions that
// change who acts for it, in a deferred action, a call the account makes to itself, and a batch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { concatHex, encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, recoverTypedDataAddress, toFunctionSelector, type Hex } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { readValidationInstall } from '../src/evm/modular-account.ts';
import { modularAccountNonce } from '../src/typed-data/modular-account.ts';
import type { Dependencies, Preview } from '../src/types.ts';
import { codes, detail } from './helpers.ts';

// A deferred action a mined operation carried (Arbitrum One, 2026-11-29), with the signature its owner key made.
const MINED = JSON.parse(readFileSync(new URL('./fixtures/modular-account-deferred.json', import.meta.url), 'utf8')) as { chainId: number; account: string; owner: string; nonce: Hex; deadline: number; call: Hex; signature: Hex };
const ABI = parseAbi(['function installValidation(bytes25 validationConfig, bytes4[] selectors, bytes installData, bytes[] hooks)', 'function uninstallValidation(bytes24 validationFunction, bytes uninstallData, bytes[] hookUninstallData)',
  'function execute(address target, uint256 value, bytes data)', 'function executeBatch((address target, uint256 value, bytes data)[] calls)', 'function transfer(address,uint256)',
  'function updateFallbackSignerData(address fallbackSigner, bool isFallbackSignerDisabled)', 'function upgradeToAndCall(address newImplementation, bytes data)']);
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

// A node that says what the account runs, and who its owner key is.
const IMPLEMENTATION = '0x000000000000c5a9089039570dd36455b5c07383', PROXY_CODE = '0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3';
const node = (o: { code?: string; implementation?: string; owner?: string; disabled?: boolean } = {}): Dependencies => ({ ...offline, rpc: { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
  if (method === 'eth_getCode') return (params[0] as string).toLowerCase() === MINED.account ? o.code ?? PROXY_CODE : '0x';
  if (method === 'eth_getStorageAt') return `0x${'00'.repeat(12)}${(o.implementation ?? IMPLEMENTATION).slice(2)}`;
  if (method === 'eth_call' && (params[0] as { data: string }).data === toFunctionSelector('function getFallbackSignerData()')) return `0x${'00'.repeat(12)}${(o.owner ?? MINED.owner).slice(2)}${(o.disabled ? 1 : 0).toString(16).padStart(64, '0')}`;
  throw new Error(`no answer for ${method}`);
} } } as Dependencies);

test('A mined deferred action: its owner key signed this typed data, and the preview says what it installs', async () => {
  // The signature the operation carried recovers as the account's owner key over the message as the adapter reads it.
  assert.equal((await recoverTypedDataAddress({ ...typed(), signature: MINED.signature } as never)).toLowerCase(), MINED.owner);
  const p = await sign(typed(), node());
  assert.equal(p.decoding.decoder, 'modular_account_deferred_action');
  assert.equal(p.decoding.status, 'full');
  assert.equal(p.title, 'Sign a deferred action for your Modular Account 0xef13…2379: Install the key 0x47bc…e420 on your account, with full control until 2026-11-29T08:03:40Z');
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
  assert.match(w.message, /^Whoever holds the key 0x47bc…e420 can do anything with your account until 2026-11-29T08:03:40Z: send any transaction from it, install other keys on it, replace its code\./);
  assert.ok(p.decoding.notes.some(n => n.startsWith('The operation that carries this is validated by the validation it installs (entity 7096): its key signs that operation')), p.decoding.notes.join(' | '));
  assert.ok(p.decoding.notes.some(n => /^An off-chain signature: it costs nothing now\. Whoever holds it can put it in a user operation with that nonce until 2026-11-29T08:03:40Z, once/.test(n)));
  // With no node to ask: the same reading, said to be unchecked.
  const blind = await sign(typed());
  assert.equal(blind.title, 'Sign a deferred action for the account 0xef13…2379: Install the key 0x47bc…e420 on the account 0xef13…2379, with full control until 2026-11-29T08:03:40Z');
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
  const read = (flags: number, selectors: Hex[], hooks: Hex[], module = SINGLE, data: Hex = signerData(7)) => readValidationInstall(config(module, 7, flags), selectors, data, hooks, ACCOUNT);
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
  const rekeyed = readValidationInstall(config(SINGLE, 99, 1), [], signerData(1), [], ACCOUNT);
  assert.deepEqual([rekeyed.signer, rekeyed.rekeys, rekeyed.partial], [undefined, { entityId: 1, signer: KEY }, true]);
  const elsewhere = read(5, [], [hook(TIME, 7, 1, encodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), [8, UNTIL, 0]))]);
  assert.deepEqual([elsewhere.until, elsewhere.rewrites, elsewhere.partial], [undefined, [{ module: TIME, entityId: 8 }], true]);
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
  const directly = readValidationInstall(config(KEY, 0xffffffff, 4), [], '0x', [], ACCOUNT);
  assert.deepEqual([directly.direct, directly.scope, directly.partial], [true, 'account', false]);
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
  assert.equal(detail(limited, 'Installs: limits'), `only until ${new Date(UNTIL * 1000).toISOString().replace('.000Z', 'Z')}; user operations only through the paymaster ${PAYMASTER}; at most 0.01 ETH in what its calls send and the gas it pays itself; calls to ${USDC} (transfer (${TRANSFER})), its transfers and approvals up to 25000000 base units in all`);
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
  assert.match(warning(await sign(typed(install(1, [EXECUTE], [hook(ALLOW, 7, 1, allowlist(7, [{ target: USDC, hasERC20SpendLimit: true, erc20SpendLimit: 1n }]))])), known), 'modular_account_allowlisted')!.message, /No allowlist runs before execution for this list, so the token limits it names are not enforced\.$/);
  // A passkey behind a wildcard entry, which signs too: no direct calls, and the signature is the way round its list.
  const passkey = await sign(typed(install(3, [EXECUTE], [hook(ALLOW, 7, 1, allowlist(7, [{ target: '0x0000000000000000000000000000000000000000', selectors: ['0x095ea7b3'] }])), hook(ALLOW, 7, 4)], 7, '0x0000000000001d9d34e07d9834274df9ae575217', encodeAbiParameters(parseAbiParameters('uint32, uint256, uint256'), [7, 5n, 6n]))), known);
  assert.equal(detail(passkey, 'Installs: used through'), 'user operations, signatures for your account (ERC-1271)');
  assert.equal(detail(passkey, 'Installs: limits'), 'approve (0x095ea7b3) on any contract');
  assert.match(warning(passkey, 'modular_account_allowlisted')!.message, /^Whoever holds that passkey can make calls from your account, to what its allowlist names\. The list is wide: it allows a function on any contract/);
  assert.equal(warning(passkey, 'modular_account_signs')!.severity, 'danger');
  // execute with nothing reading its targets: any transaction. A native limit that runs before execution bounds the
  // coin sent, not tokens; as a validation hook alone it counts gas, and the coin isn't said to be limited.
  const any = await sign(typed(install(1, [EXECUTE, BATCH], [hook(LIMIT, 7, 1, nativeLimit(10n ** 18n)), hook(LIMIT, 7, 4)])), known);
  assert.match(warning(any, 'modular_account_any_call')!.message, /^Whoever holds the key 0x1111…1111 can send any transaction from your account: move everything it holds, and approve others to\. What its calls send in ETH is limited \(1 ETH\); tokens and approvals are not\./);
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
  // A name in the domain: not a hash the account computes.
  assert.equal(warning(await sign(typed(MINED.call, {}, { name: 'Modular Account' })), 'deferred_action_domain')?.severity, 'caution');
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
  assert.equal(own.title, 'Install the key 0x47bc…e420 on your account, with full control until 2026-11-29T08:03:40Z');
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
  assert.equal(byOwner.title, 'Install the key 0x47bc…e420 on the account 0xef13…2379, with full control until 2026-11-29T08:03:40Z');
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
  assert.match(warning(batch, 'modular_account_full_control')!.message, /^Call 1: whoever holds the key 0x47bc…e420 can do anything with your account until/);
  assert.equal(detail(batch, 'Call 1: Installs: limits'), 'only until 2026-11-29T08:03:40Z');
  assert.equal(detail(batch, 'Call 2'), 'Send 5 USDC (0xaf88…5831)');
});
