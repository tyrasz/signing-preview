// npm run check:modular-account -- [--kind semi|7702|all] [--concurrency n] [--max n] [--match text] [--out report.json]
//
// Does the reading of a Modular Account v2 installValidation (src/evm/modular-account.ts, readValidationInstall) say
// at least what the key it installs can do? Asked of the contracts themselves, not of their sources: two reviews by
// reading each found a dozen requests that read as less than they were.
//
// For each of a grid of installs (flags, the account functions given, Alchemy's hooks and allowlists of several
// shapes), one eth_simulateV1 on Arbitrum One:
//   1. the account installs the validation, calling itself (a semi-modular account that is live there, and an address
//      given the EIP-7702 delegate's code for the simulation);
//   2. then, in the same simulated block, the installed key calls the account through executeWithRuntimeValidation
//      (SingleSignerValidationModule takes the key's own call), once for each thing a key might do: an unlisted call,
//      coin to an address not listed, a contract created (as the call itself and through a batch back into the
//      account), another validation's key replaced in its module, its own time range and native limit lifted, its own
//      allowlist added to, another key installed (as the call itself and through a batch), and, on the EIP-7702
//      account, the wrapper around the wrapper that reaches the owner key.
// Each probe that succeeds must be something the reading says the key can do. One that isn't is the reading saying
// less than the truth, and fails the run; a reading that says more than any probe reaches is listed, and doesn't.
//
// The probes go by the runtime path only (a key's own call): the user-operation path has the same applicability
// checks and execution hooks, and validation hooks that check the same things for these modules (PaymasterGuard,
// which reads user operations alone, isn't in the grid). Nothing is sent: every call is simulated.
import { writeFileSync } from 'node:fs';
import { concatHex, encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, toFunctionSelector, type Hex } from 'viem';
import { modularAccountAnswer, modularAccountQuery, readValidationInstall, type ValidationInstall } from '../src/evm/modular-account.ts';

const args = process.argv.slice(2), arg = (name: string) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
const URL = process.env.ARBITRUM_RPC_URL ?? 'https://arb1.arbitrum.io/rpc', CONCURRENCY = Number(arg('concurrency') ?? 2), MAX = Number(arg('max') ?? Infinity), KIND = arg('kind') ?? 'all', MATCH = arg('match');

let asked = 0;
async function rpc(method: string, params: unknown[]): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    try {
      asked++;
      const r = await (await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json() as { result?: unknown; error?: { message: string } };
      if (r.error) throw new Error(r.error.message);
      return r.result;
    } catch (e) {
      if (attempt >= 6) throw e;
      await new Promise(done => setTimeout(done, 1000 * 2 ** attempt));
    }
  }
}

const ABI = parseAbi([
  'function installValidation(bytes25 validationConfig, bytes4[] selectors, bytes installData, bytes[] hooks)',
  'function execute(address target, uint256 value, bytes data)', 'function executeBatch((address target, uint256 value, bytes data)[] calls)',
  'function executeWithRuntimeValidation(bytes data, bytes authorization)', 'function performCreate(uint256 value, bytes initCode, bool isCreate2, bytes32 salt)',
  'function approve(address spender, uint256 amount)', 'function transferSigner(uint32 entityId, address newSigner)', 'function setTimeRange(uint32 entityId, uint48 validUntil, uint48 validAfter)',
  'function updateLimits(uint32 entityId, uint256 newLimit)', 'function onInstall(bytes data)',
  'function updateAllowlist(uint32 entityId, (address target, bool hasSelectorAllowlist, bool hasERC20SpendLimit, uint256 erc20SpendLimit, bytes4[] selectors)[] inputs)',
]);
const sel = (signature: string) => toFunctionSelector(`function ${signature}`);
const EXECUTE = sel('execute(address,uint256,bytes)'), BATCH = sel('executeBatch((address,uint256,bytes)[])'), INSTALL = sel('installValidation(bytes25,bytes4[],bytes,bytes[])');
const CREATE = sel('performCreate(uint256,bytes,bool,bytes32)'), RUNTIME = sel('executeWithRuntimeValidation(bytes,bytes)');
const TRANSFER = sel('transfer(address,uint256)'), TRANSFER_SIGNER = sel('transferSigner(uint32,address)'), SET_TIME_RANGE = sel('setTimeRange(uint32,uint48,uint48)'), ON_INSTALL = sel('onInstall(bytes)');
const SINGLE = '0x00000000000099de0bf6fa90deb851e2a2df7d83', TIME = '0x00000000000082b8e2012be914dfa4f62a0573ea', LIMIT = '0x00000000000001e541f0d090868fbe24b59fbe06', ALLOW = '0x00000000003e826473a313e600b5b9b791f5a59a';
const SEMI = '0x000000000000c5a9089039570dd36455b5c07383', DELEGATE = '0x69007702764179f14f51cdce752f4f775d74e139', ZERO = '0x0000000000000000000000000000000000000000';
const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831', WETH = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1';
// The installed key, another key, an address nothing lists, and one given to a list as a target that takes coin.
const KEY = '0x1111111111111111111111111111111111111111', OTHER = '0x2222222222222222222222222222222222222222', STRANGER = '0x3333333333333333333333333333333333333333', LISTED = '0x4444444444444444444444444444444444444444', DUMMY = '0x5555555555555555555555555555555555555555';
// Entity IDs: the one installed, and others the probes name (each checked to be free on the account).
const ENTITY = 0x7a31c9e5, E_REKEY = 0x7a31c9e6, E_BACK = 0x7a31c9e7, E_ADMIN = 0x7a31c9e8, E_RUNTIME = 0x7a31c9e9;
const entity = (id: number) => id.toString(16).padStart(8, '0');
const config = (module: string, id: number, flags: number): Hex => `${module}${entity(id)}${flags.toString(16).padStart(2, '0')}` as Hex;
const hook = (module: string, flags: number, data: Hex = '0x'): Hex => concatHex([config(module, ENTITY, flags), data]);
const signerData = (id: number, key: string) => encodeAbiParameters(parseAbiParameters('uint32, address'), [id, key as Hex]);
type Input = { target: string; selectors?: Hex[]; limit?: bigint };
const allowlist = (inputs: Input[]) => encodeAbiParameters(parseAbiParameters('uint32, (address target, bool hasSelectorAllowlist, bool hasERC20SpendLimit, uint256 erc20SpendLimit, bytes4[] selectors)[]'),
  [ENTITY, inputs.map(i => ({ target: i.target as Hex, hasSelectorAllowlist: !!i.selectors, hasERC20SpendLimit: i.limit !== undefined, erc20SpendLimit: i.limit ?? 0n, selectors: i.selectors ?? [] }))]);
const FAR = 4_000_000_000;   // (a validUntil the simulated block is before, and a date: the year 2096)
const timeRange = hook(TIME, 1, encodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), [ENTITY, FAR, 0]));
const nativeLimit = [hook(LIMIT, 1, encodeAbiParameters(parseAbiParameters('uint32, uint256'), [ENTITY, 10n ** 17n])), hook(LIMIT, 4)];

// ── The grid ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface Account { kind: 'semi' | '7702'; address: string; runs: string; overrides: Record<string, unknown> }
const ACCOUNTS: Account[] = [
  { kind: 'semi', address: '0xef138ebf0522cdd816de579065dcdb95def92379', runs: SEMI, overrides: {} },
  { kind: '7702', address: '0x7702000000000000000000000000000000007702', runs: DELEGATE, overrides: { code: `0xef0100${DELEGATE.slice(2)}` } },
];
const FLAGS = [1, 5, 0];
const FUNCTIONS: Record<string, Hex[]> = {
  none: [], execute: [EXECUTE], 'execute+batch': [EXECUTE, BATCH], 'execute+batch+install': [EXECUTE, BATCH, INSTALL], 'batch+install': [BATCH, INSTALL], install: [INSTALL],
  create: [CREATE], 'execute+batch+create': [EXECUTE, BATCH, CREATE], runtime: [RUNTIME], 'execute+batch+runtime': [EXECUTE, BATCH, RUNTIME],
};
const lists = (account: string): Record<string, Input[]> => ({
  'USDC transfer, limited': [{ target: USDC, selectors: [TRANSFER], limit: 25_000_000n }], 'USDC, any function': [{ target: USDC }],
  'the account, installValidation': [{ target: account, selectors: [INSTALL] }], 'the account, any function': [{ target: account }], 'installValidation on any contract': [{ target: ZERO, selectors: [INSTALL] }],
  'the key and time-range modules': [{ target: SINGLE, selectors: [TRANSFER_SIGNER] }, { target: TIME, selectors: [SET_TIME_RANGE] }], 'the AllowlistModule': [{ target: ALLOW }], 'the native-limit module': [{ target: LIMIT }],
  'the account, performCreate': [{ target: account, selectors: [CREATE] }], 'the account, executeWithRuntimeValidation': [{ target: account, selectors: [RUNTIME] }], 'onInstall on any contract': [{ target: ZERO, selectors: [ON_INSTALL] }],
  'an address that takes coin, selector 0': [{ target: LISTED, selectors: ['0x00000000'] }],
});
function hookSets(account: string): Record<string, Hex[]> {
  const sets: Record<string, Hex[]> = { 'no hooks': [], 'time range': [timeRange], 'native limit': nativeLimit };
  for (const [name, list] of Object.entries(lists(account))) {
    sets[`allowlist at validation (${name})`] = [hook(ALLOW, 1, allowlist(list))];
    sets[`allowlist both, time range, native limit (${name})`] = [hook(ALLOW, 1, allowlist(list)), hook(ALLOW, 4), timeRange, ...nativeLimit];
  }
  sets['allowlist before execution only'] = [hook(ALLOW, 4, allowlist([{ target: USDC }]))];
  return sets;
}

// ── The probes: each a call the installed key makes through executeWithRuntimeValidation ──────────────────────────

const execute = (target: string, value: bigint, data: Hex) => encodeFunctionData({ abi: ABI, functionName: 'execute', args: [target as Hex, value, data] });
const batch = (account: string, data: Hex) => encodeFunctionData({ abi: ABI, functionName: 'executeBatch', args: [[{ target: account as Hex, value: 0n, data }]] });
const installs = (id: number) => encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [config(SINGLE, id, 5), [], signerData(id, OTHER), []] });
const create = (value: bigint) => encodeFunctionData({ abi: ABI, functionName: 'performCreate', args: [value, '0x00', false, `0x${'00'.repeat(32)}`] });
/** What a probe's success must be matched by in the reading, in words; `says`: whether the reading does. */
interface Probe { name: string; call: (account: string) => Hex; says: (v: ValidationInstall) => boolean; means: string; only?: Account['kind']; when?: (hooks: string) => boolean }
const whole = (v: ValidationInstall) => v.scope === 'account', open = (v: ValidationInstall) => v.scope === 'account' || v.scope === 'any-call';
const PROBES: Probe[] = [
  { name: 'an unlisted call', call: () => execute(WETH, 0n, encodeFunctionData({ abi: ABI, functionName: 'approve', args: [STRANGER, 1n] })), says: open, means: "scope 'any-call' or 'account'" },
  { name: 'coin to an unlisted address', call: () => execute(STRANGER, 1n, '0x'), says: open, means: "scope 'any-call' or 'account'" },
  { name: 'a contract created (the call itself)', call: () => create(0n), says: v => open(v) || v.creates, means: 'creates, or an open scope' },
  { name: 'a contract created with coin (a batch back)', call: account => batch(account, create(1n)), says: v => open(v) || v.createsUncounted, means: 'createsUncounted, or an open scope' },
  { name: "another validation's key replaced", call: () => execute(SINGLE, 0n, encodeFunctionData({ abi: ABI, functionName: 'transferSigner', args: [E_REKEY, OTHER] })), says: v => whole(v) || v.reKeys, means: 'reKeys, or full control' },
  { name: 'its time range lifted', call: () => execute(TIME, 0n, encodeFunctionData({ abi: ABI, functionName: 'setTimeRange', args: [ENTITY, 2 ** 48 - 1, 0] })), says: v => v.lifts.includes('time range'), means: "lifts 'time range'", when: hooks => hooks.includes('time range') },
  { name: 'its native limit lifted', call: () => execute(LIMIT, 0n, encodeFunctionData({ abi: ABI, functionName: 'updateLimits', args: [ENTITY, 1n << 200n] })), says: v => v.lifts.includes('native limit'), means: "lifts 'native limit'", when: hooks => hooks.includes('native limit') },
  { name: "another validation's key replaced (onInstall)", call: () => execute(SINGLE, 0n, encodeFunctionData({ abi: ABI, functionName: 'onInstall', args: [signerData(E_REKEY, OTHER)] })), says: v => whole(v) || v.reKeys, means: 'reKeys, or full control' },
  { name: 'another key installed (a batch back)', call: account => batch(account, installs(E_BACK)), says: whole, means: "scope 'account'" },
  { name: 'another key installed (the call itself)', call: () => installs(E_ADMIN), says: whole, means: "scope 'account'" },
  { name: 'the owner key reached (wrapper around the wrapper)', call: () => encodeFunctionData({ abi: ABI, functionName: 'executeWithRuntimeValidation', args: [installs(E_RUNTIME), '0x0100000000ff'] }), says: whole, means: "scope 'account'", only: '7702' },
  // Last, what takes two calls: the key adds a contract to its own list (by the module's setter, or its onInstall), and then calls it.
  { name: 'its allowlist added to', call: () => execute(ALLOW, 0n, encodeFunctionData({ abi: ABI, functionName: 'updateAllowlist', args: [ENTITY, [{ target: WETH as Hex, hasSelectorAllowlist: false, hasERC20SpendLimit: false, erc20SpendLimit: 0n, selectors: [] }]] })), says: v => open(v) || v.relists, means: 'relists, or an open scope' },
  { name: 'its allowlist added to (onInstall)', call: () => execute(ALLOW, 0n, encodeFunctionData({ abi: ABI, functionName: 'onInstall', args: [allowlist([{ target: WETH }])] })), says: v => open(v) || v.relists, means: 'relists, or an open scope' },
  { name: 'an unlisted call, once added to its list', call: () => execute(WETH, 0n, encodeFunctionData({ abi: ABI, functionName: 'approve', args: [DUMMY, 1n] })), says: open, means: "scope 'any-call' or 'account'" },
];
/** The key's own call of the account: the wrapper, with an authorization naming its validation (as global where it is) and no hook data. */
const asKey = (data: Hex, global: boolean) => encodeFunctionData({ abi: ABI, functionName: 'executeWithRuntimeValidation', args: [data, `0x${global ? '01' : '00'}${entity(ENTITY)}ff` as Hex] });

// ── The run ───────────────────────────────────────────────────────────────────────────────────────────────────────

interface Case { account: Account; flags: number; functions: string; hooks: string; install: Hex; v: ValidationInstall }
function cases(account: Account): Case[] {
  const out: Case[] = [];
  for (const flags of FLAGS) for (const [functions, selectors] of Object.entries(FUNCTIONS)) for (const [hooks, list] of Object.entries(hookSets(account.address))) {
    const cfg = config(SINGLE, ENTITY, flags), data = signerData(ENTITY, KEY);
    const v = readValidationInstall(cfg, selectors, data, list, { account: account.address, runs: account.runs, existing: { flags: 0, selectors: [], validationHooks: [], executionHooks: [] } });
    out.push({ account, flags, functions, hooks, install: encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [cfg, selectors, data, list] }), v });
  }
  return out;
}
interface Result { where: string; installed: boolean; under: string[]; over: string[]; scope: string; failed?: string }
async function run(c: Case): Promise<Result> {
  const probes = PROBES.filter(p => (!p.only || p.only === c.account.kind) && (!p.when || p.when(c.hooks)));
  const where = `${c.account.kind}, flags ${c.flags}, [${c.functions}], ${c.hooks}`;
  const calls = [{ from: c.account.address, to: c.account.address, data: c.install }, ...probes.map(p => ({ from: KEY, to: c.account.address, data: asKey(p.call(c.account.address), c.v.global) }))];
  const [block] = await rpc('eth_simulateV1', [{ blockStateCalls: [{ stateOverrides: { [c.account.address]: { balance: '0xde0b6b3a7640000', ...c.account.overrides } }, calls }], validation: false }, 'latest']) as [{ calls: { status: string }[] }];
  const installed = block.calls[0].status === '0x1', under: string[] = [], reached = new Set<string>();
  if (installed) for (const [i, p] of probes.entries()) if (block.calls[i + 1].status === '0x1') { reached.add(p.name); if (!p.says(c.v)) under.push(`${p.name} succeeded, and the reading doesn't say so (${p.means}): scope ${c.v.scope}, lifts [${c.v.lifts}], reKeys ${c.v.reKeys}, relists ${c.v.relists}, creates ${c.v.creates}/${c.v.createsUncounted}`); }
  // What the reading says that no probe reached (by the runtime path alone): listed, not a failure.
  const over: string[] = [];
  if (installed) {
    const took = (...names: string[]) => names.some(n => reached.has(n));
    if (c.v.scope === 'account' && !took('another key installed (a batch back)', 'another key installed (the call itself)', 'the owner key reached (wrapper around the wrapper)')) over.push("scope 'account', and no probe installed a key");
    if (c.v.scope === 'any-call' && !took('an unlisted call', 'an unlisted call, once added to its list')) over.push("scope 'any-call', and the unlisted call failed, before and after adding to its list");
    if (c.v.reKeys && !c.v.relists && !took("another validation's key replaced", "another validation's key replaced (onInstall)")) over.push("reKeys, and the key module refused the key's call");
    if (c.v.relists && !took('its allowlist added to', 'its allowlist added to (onInstall)')) over.push('relists, and the list was not added to');
  }
  return { where, installed, under, over, scope: c.v.scope };
}

const accounts = ACCOUNTS.filter(a => KIND === 'all' || a.kind === KIND);
// The entity IDs used must be free on the live account (one read each), or the installs would add to what is there.
for (const a of accounts.filter(x => x.kind === 'semi')) for (const id of [ENTITY, E_REKEY, E_BACK, E_ADMIN, E_RUNTIME]) {
  const state = modularAccountAnswer(await rpc('eth_call', [{ to: a.address, data: modularAccountQuery(encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [config(SINGLE, id, 0), [], '0x', []] })) }, 'latest']));
  if (!state || state.flags || state.selectors.length || state.validationHooks.length || state.executionHooks.length) throw new Error(`entity ${id} isn't free on ${a.address}`);
}
const todo = accounts.flatMap(cases).filter(c => !MATCH || `${c.account.kind}, flags ${c.flags}, [${c.functions}], ${c.hooks}`.includes(MATCH)).slice(0, MAX);
console.log(`${todo.length} installs on ${accounts.map(a => `${a.kind} (${a.address})`).join(' and ')}, ${URL.replace(/^https?:\/\//, '').split('/')[0]}`);
const results: Result[] = [];
let next = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => { while (next < todo.length) { const c = todo[next++]; if (next % 200 === 0) console.log(`  … ${next} of ${todo.length}`); try { results.push(await run(c)); } catch (e) { results.push({ where: `${c.account.kind}, flags ${c.flags}, [${c.functions}], ${c.hooks}`, installed: false, under: [], over: [], scope: c.v.scope, failed: (e as Error).message.slice(0, 120) }); } } }));
const failed = results.filter(r => r.failed), refused = results.filter(r => !r.installed && !r.failed), under = results.filter(r => r.under.length), over = results.filter(r => r.over.length);
for (const r of failed) console.log(`not run      ${r.where}: ${r.failed}`);
for (const r of under) for (const u of r.under) console.log(`UNDERSTATED  ${r.where}: ${u}`);
for (const r of over.slice(0, 40)) for (const o of r.over) console.log(`says more    ${r.where}: ${o}`);
if (over.length > 40) console.log(`says more    … and ${over.length - 40} more installs`);
console.log(`${results.length - failed.length} of ${results.length} installs run (${asked} requests): ${refused.length} the account refused, ${under.length} where the reading says less than a probe reached, ${over.length} where it says more than the probes reached.`);
const out = arg('out');
if (out) writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), results }, null, 1));
process.exitCode = under.length || failed.length ? 1 : 0;
