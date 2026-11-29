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
  assert.equal(blind.title, p.title);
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
  const read = (flags: number, selectors: Hex[], hooks: Hex[], module = SINGLE) => readValidationInstall(config(module, 7, flags), selectors, signerData(7), hooks);
  // Global: every function of the account's own, whatever else is said.
  const global = read(5, [], [timeRange(7, UNTIL, 100)]);
  assert.deepEqual([global.scope, global.global, global.userOp, global.signs, global.signer, global.until, global.after], ['account', true, true, false, KEY, UNTIL, 100]);
  // execute and executeBatch, with nothing reading their targets: any call.
  assert.equal(read(1, [EXECUTE, BATCH], [timeRange(7, UNTIL)]).scope, 'any-call');
  // With the allowlist checking validation and running around execution: only what it lists, and its limits count.
  const list = allowlist(7, [{ target: USDC, hasSelectorAllowlist: true, hasERC20SpendLimit: true, erc20SpendLimit: 25_000_000n, selectors: [TRANSFER] }]);
  const limited = read(1, [EXECUTE, BATCH], [hook(ALLOW, 7, 1, list), hook(ALLOW, 7, 4), hook(LIMIT, 7, 1, encodeAbiParameters(parseAbiParameters('uint32, uint256'), [7, 10n ** 16n])), hook(GUARD, 7, 1, signerData(7, PAYMASTER))]);
  assert.equal(limited.scope, 'allowlisted');
  assert.deepEqual(limited.allowlist, [{ target: USDC, selectors: [TRANSFER], limit: 25_000_000n }]);
  assert.deepEqual([limited.allowlistExecutes, limited.nativeLimit, limited.paymaster], [true, 10n ** 16n, PAYMASTER]);
  // A global validation behind an allowlist that only checks validation: the list reads execute and executeBatch and
  // lets the account's other functions through, so it can still install a key of its own.
  assert.equal(read(5, [], [hook(ALLOW, 7, 1, list)]).scope, 'account');
  // Around execution too, any other function reverts: it is held to the list.
  assert.equal(read(5, [], [hook(ALLOW, 7, 1, list), hook(ALLOW, 7, 4)]).scope, 'allowlisted');
  // An allowlist that only runs around execution reads no target: it limits nothing a call does.
  const execOnly = read(1, [EXECUTE], [hook(ALLOW, 7, 4, list)]);
  assert.deepEqual([execOnly.scope, execOnly.allowlist], ['any-call', undefined]);
  // installValidation among its functions: it can install a key with any rights.
  assert.equal(read(1, [toFunctionSelector('function installValidation(bytes25,bytes4[],bytes,bytes[])')], []).scope, 'account');
  // Functions that aren't the account's own; none at all, signing only.
  assert.equal(read(1, ['0xdeadbeef'], []).scope, 'functions');
  const signs = read(2, [], []);
  assert.deepEqual([signs.scope, signs.signs, signs.userOp], ['none', true, false]);
  // Another module's validation, and a hook that isn't known: whose it is isn't read, and the hook is named.
  const unknown = read(5, [], [hook('0x4444444444444444444444444444444444444444', 7, 1)], '0x5555555555555555555555555555555555555555');
  assert.deepEqual([unknown.signer, unknown.unknownHooks], [undefined, ['0x4444444444444444444444444444444444444444']]);
  // A time range past the year 9999 is no end; several ranges hold together.
  assert.equal(read(5, [], [timeRange(7, 2 ** 47)]).until, undefined);
  assert.equal(read(5, [], [timeRange(7, UNTIL + 50), timeRange(7, UNTIL)]).until, UNTIL);
  assert.throws(() => readValidationInstall('0x1234', [], '0x', []));
  assert.throws(() => read(5, [], ['0x1234']));
});

test('Deferred installs: each grant is told for what it gives', async () => {
  // A key held to an allowlist, a native limit and a paymaster: a caution, with the list.
  const list = allowlist(7, [{ target: USDC, hasSelectorAllowlist: true, hasERC20SpendLimit: true, erc20SpendLimit: 25_000_000n, selectors: [TRANSFER] }]);
  const hooks = [hook(ALLOW, 7, 1, list), hook(ALLOW, 7, 4), hook(LIMIT, 7, 1, encodeAbiParameters(parseAbiParameters('uint32, uint256'), [7, 10n ** 16n])), hook(GUARD, 7, 1, signerData(7, PAYMASTER)), timeRange(7, UNTIL)];
  const limited = await sign(typed(install(1, [EXECUTE, BATCH], hooks)));
  assert.deepEqual(codes(limited), ['modular_account_allowlisted']);
  assert.equal(warning(limited, 'modular_account_allowlisted')!.severity, 'caution');
  assert.equal(detail(limited, 'Installs: functions'), 'execute, executeBatch');
  assert.equal(detail(limited, 'Installs: limits'), `only until ${new Date(UNTIL * 1000).toISOString().replace('.000Z', 'Z')}; user operations only through the paymaster ${PAYMASTER}; at most 0.01 ETH in what its calls send and the gas it pays itself; calls to ${USDC} (transfer (${TRANSFER})), its transfers and approvals up to 25000000 base units in all`);
  assert.match(limited.title, /Install the key 0x1111…1111 on your account, for allowlisted calls until /);
  // (The operation named is validated by another validation than the one installed.)
  assert.ok(limited.decoding.notes.some(n => n === "The operation that carries this is validated by the account's validation 7096, not by the validation it installs (entity 7)."));
  // An allowlist with a token open to any call, and one not installed around execution: said.
  const open = await sign(typed(install(1, [EXECUTE], [hook(ALLOW, 7, 1, allowlist(7, [{ target: USDC }]))])));
  assert.equal(warning(open, 'modular_account_allowlisted')!.severity, 'danger');
  assert.match(warning(open, 'modular_account_allowlisted')!.message, /The list is wide: it allows every function of a contract, with no limit, which for a token is everything the account holds of it\. The allowlist is not installed around execution, so the token limits it names are not enforced\.$/);
  // A passkey behind a wildcard entry, which signs too: no direct calls, and the signature is the way round its list.
  const passkey = await sign(typed(install(3, [EXECUTE], [hook(ALLOW, 7, 1, allowlist(7, [{ target: '0x0000000000000000000000000000000000000000', selectors: ['0x095ea7b3'] }])), hook(ALLOW, 7, 4)], 7, '0x0000000000001d9d34e07d9834274df9ae575217', encodeAbiParameters(parseAbiParameters('uint32, uint256, uint256'), [7, 5n, 6n]))));
  assert.equal(detail(passkey, 'Installs: used through'), 'user operations, signatures for your account (ERC-1271)');
  assert.equal(detail(passkey, 'Installs: limits'), 'approve (0x095ea7b3) on any contract');
  assert.match(warning(passkey, 'modular_account_allowlisted')!.message, /^Whoever holds that passkey can make calls from your account, to what its allowlist names\. The list is wide: it allows a function on any contract/);
  assert.equal(warning(passkey, 'modular_account_signs')!.severity, 'danger');
  // execute with nothing reading its targets: any transaction, the native limit said not to cover tokens.
  const any = await sign(typed(install(1, [EXECUTE, BATCH], [hook(LIMIT, 7, 1, encodeAbiParameters(parseAbiParameters('uint32, uint256'), [7, 10n ** 18n]))])));
  assert.match(warning(any, 'modular_account_any_call')!.message, /^Whoever holds the key 0x1111…1111 can send any transaction from your account: move everything it holds, and approve others to\. Its ETH is limited \(1 ETH\); tokens and approvals are not\./);
  assert.equal(warning(any, 'modular_account_any_call')!.severity, 'danger');
  // A validation that only signs for the account: no hook limits a signature.
  const signs = await sign(typed(install(2, [], [timeRange(7, UNTIL)])));
  assert.deepEqual(codes(signs), ['modular_account_signs']);
  assert.equal(warning(signs, 'modular_account_signs')!.severity, 'danger');
  assert.match(warning(signs, 'modular_account_signs')!.message, /None of its limits covers a signature, nor does its time range end that\./);
  // Full control and a signature: both said, the signature as a caution beside the danger.
  const both = await sign(typed(install(7, [], [])));
  assert.deepEqual(codes(both).sort(), ['modular_account_full_control', 'modular_account_signs']);
  assert.equal(warning(both, 'modular_account_signs')!.severity, 'caution');
  // Another module's validation behind a hook that isn't known: who holds it isn't read, and the hook is said to be unread.
  const unknown = await sign(typed(install(5, [], [hook('0x4444444444444444444444444444444444444444', 7, 1)], 7, '0x5555555555555555555555555555555555555555', '0x')), node());
  assert.match(warning(unknown, 'modular_account_full_control')!.message, /^Whoever the module 0x5555…5555, which this previewer doesn't know, accepts can do anything with your account, unless the hook 0x4444…4444, which this previewer can't read, stops it/);
  assert.equal(unknown.decoding.status, 'partial');
  // Given nothing: said to do nothing.
  assert.deepEqual(codes(await sign(typed(install(1, [], [])))), ['modular_account_inert']);
  // A time range already over.
  const over = await sign(typed(install(5, [], [timeRange(7, MINED.deadline - 3600)])));
  assert.ok(codes(over).includes('modular_account_validation_expired'));
});

test('Other deferred calls: the owner key, the code, a removal, and a call the account makes', async () => {
  const owner = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'updateFallbackSignerData', args: [KEY, false] })));
  assert.equal(owner.title, 'Sign a deferred action for your Modular Account 0xef13…2379: Make 0x1111…1111 the owner key of your account');
  assert.equal(warning(owner, 'modular_account_owner')!.severity, 'danger');
  const disabled = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'updateFallbackSignerData', args: [KEY, true] })));
  assert.match(warning(disabled, 'modular_account_owner')!.message, /^Disables your owner key \(its fallback signer\)/);
  const upgrade = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'upgradeToAndCall', args: [KEY, '0x'] })));
  assert.equal(warning(upgrade, 'modular_account_upgrade')!.severity, 'danger');
  assert.match(upgrade.title, /Replace the code of your account \(0x1111…1111\)$/);
  const removal = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'uninstallValidation', args: [`${SINGLE}${entity(7)}`, '0x', []] })));
  assert.deepEqual([codes(removal), warning(removal, 'modular_account_uninstall')!.severity], [['modular_account_uninstall'], 'info']);
  // A call the account makes: read as its own, a transfer here.
  const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [FRIEND, 5_000_000n] });
  const sends = await sign(typed(encodeFunctionData({ abi: ABI, functionName: 'execute', args: [USDC, 0n, transfer] })));
  assert.equal(sends.title, 'Sign a deferred action for your Modular Account 0xef13…2379: Send 5 USDC');
  assert.equal(detail(sends, 'Recipient')?.toLowerCase(), FRIEND);
  assert.equal(sends.details.filter(d => d.label === 'Account').length, 1);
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
  // In a batch: the call is named, with what it installs.
  const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [FRIEND, 5_000_000n] });
  const batch = await send(encodeFunctionData({ abi: ABI, functionName: 'executeBatch', args: [[{ target: MINED.account as Hex, value: 0n, data: MINED.call }, { target: USDC, value: 0n, data: transfer }]] }), offline);
  assert.match(warning(batch, 'modular_account_full_control')!.message, /^Call 1: whoever holds the key 0x47bc…e420 can do anything with your account until/);
  assert.equal(detail(batch, 'Call 1: Installs: limits'), 'only until 2026-11-29T08:03:40Z');
  assert.equal(detail(batch, 'Call 2'), 'Send 5 USDC (0xaf88…5831)');
});
