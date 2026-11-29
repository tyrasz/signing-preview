// npm run check:modular-account -- [--kind semi|7702|all] [--node] [--chunk n] [--pause seconds] [--from n] [--max n] [--match text] [--out report.json]
//
// Does the reading of a Modular Account v2 installValidation (src/evm/modular-account.ts, readValidationInstall) say
// at least what the key it installs can do? Asked of the contracts themselves, not of their sources: two reviews by
// reading each found a dozen requests that read as less than they were.
//
// For each of a grid of installs (flags, the account functions given, Alchemy's hooks and allowlists of several
// shapes), one block simulated on Arbitrum One's state, in the local EVM (ForkSimulator, at a block a few behind the
// chain's head: the contracts' code and storage are read from the node once and kept), or with --node by the chain's
// own node (eth_simulateV1; the public node's rate limit makes that slow, so it is for a sample to compare with):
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
import { ForkSimulator } from '../src/fork-simulator.ts';

const args = process.argv.slice(2), arg = (name: string) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
const URL = process.env.ARBITRUM_RPC_URL ?? 'https://arb1.arbitrum.io/rpc', NODE = args.includes('--node'), CONCURRENCY = Number(arg('concurrency') ?? 2), MAX = Number(arg('max') ?? Infinity), KIND = arg('kind') ?? 'all', MATCH = arg('match');
const CHAIN = 42161, OUT = arg('out');

let asked = 0;
const counting: typeof fetch = (input, init) => { asked++; return fetch(input, init); };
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
// Entity IDs: the one installed, and others the probes name. Each install in a simulated block has its own (set while
// its calls are built), so that many run in one block without meeting one another's state; every block uses the same
// ones, so that the storage they are kept in is read from the node once.
let ENTITY = 0, E_REKEY = 0, E_BACK = 0, E_ADMIN = 0, E_RUNTIME = 0, E_RUNTIME_BACK = 0, E_RUNTIME_LISTED = 0;
const BASE = 0x7a310000, entities = (index: number): void => { ENTITY = BASE + 8 * index; E_REKEY = ENTITY + 1; E_BACK = ENTITY + 2; E_ADMIN = ENTITY + 3; E_RUNTIME = ENTITY + 4; E_RUNTIME_BACK = ENTITY + 5; E_RUNTIME_LISTED = ENTITY + 6; };
const entity = (id: number) => id.toString(16).padStart(8, '0');
const config = (module: string, id: number, flags: number): Hex => `${module}${entity(id)}${flags.toString(16).padStart(2, '0')}` as Hex;
const hook = (module: string, flags: number, data: Hex = '0x'): Hex => concatHex([config(module, ENTITY, flags), data]);
const signerData = (id: number, key: string) => encodeAbiParameters(parseAbiParameters('uint32, address'), [id, key as Hex]);
type Input = { target: string; selectors?: Hex[]; limit?: bigint };
const allowlist = (inputs: Input[]) => encodeAbiParameters(parseAbiParameters('uint32, (address target, bool hasSelectorAllowlist, bool hasERC20SpendLimit, uint256 erc20SpendLimit, bytes4[] selectors)[]'),
  [ENTITY, inputs.map(i => ({ target: i.target as Hex, hasSelectorAllowlist: !!i.selectors, hasERC20SpendLimit: i.limit !== undefined, erc20SpendLimit: i.limit ?? 0n, selectors: i.selectors ?? [] }))]);
const FAR = 4_000_000_000;   // (a validUntil the simulated block is before, and a date: the year 2096)
const timeRange = () => hook(TIME, 1, encodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), [ENTITY, FAR, 0]));
const nativeLimit = () => [hook(LIMIT, 1, encodeAbiParameters(parseAbiParameters('uint32, uint256'), [ENTITY, 10n ** 17n])), hook(LIMIT, 4)];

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
  const sets: Record<string, Hex[]> = { 'no hooks': [], 'time range': [timeRange()], 'native limit': nativeLimit() };
  for (const [name, list] of Object.entries(lists(account))) {
    sets[`allowlist at validation (${name})`] = [hook(ALLOW, 1, allowlist(list))];
    sets[`allowlist both, time range, native limit (${name})`] = [hook(ALLOW, 1, allowlist(list)), hook(ALLOW, 4), timeRange(), ...nativeLimit()];
  }
  sets['allowlist before execution only'] = [hook(ALLOW, 4, allowlist([{ target: USDC }]))];
  return sets;
}

// ── The probes: each a call the installed key makes through executeWithRuntimeValidation ──────────────────────────

const execute = (target: string, value: bigint, data: Hex) => encodeFunctionData({ abi: ABI, functionName: 'execute', args: [target as Hex, value, data] });
const batch = (account: string, data: Hex) => encodeFunctionData({ abi: ABI, functionName: 'executeBatch', args: [[{ target: account as Hex, value: 0n, data }]] });
const installs = (id: number) => encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [config(SINGLE, id, 5), [], signerData(id, OTHER), []] });
const create = (value: bigint) => encodeFunctionData({ abi: ABI, functionName: 'performCreate', args: [value, '0x00', false, `0x${'00'.repeat(32)}`] });
/** executeWithRuntimeValidation naming the owner key's validation (entity 0, global) around an install: what the account takes from itself on an EIP-7702 account. */
const ownerWrapped = (id: number) => encodeFunctionData({ abi: ABI, functionName: 'executeWithRuntimeValidation', args: [installs(id), '0x0100000000ff'] });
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
  { name: 'the owner key reached (wrapper around the wrapper)', call: () => ownerWrapped(E_RUNTIME), says: whole, means: "scope 'account'", only: '7702' },
  { name: 'the owner key reached (the wrapper in a batch back)', call: account => batch(account, ownerWrapped(E_RUNTIME_BACK)), says: whole, means: "scope 'account'", only: '7702' },
  // Last, what takes two calls: the key adds a contract, and the account itself, to its own list (by the module's
  // setter, or its onInstall), and then calls what it added.
  { name: 'its allowlist added to', call: account => execute(ALLOW, 0n, encodeFunctionData({ abi: ABI, functionName: 'updateAllowlist', args: [ENTITY, [WETH, account].map(target => ({ target: target as Hex, hasSelectorAllowlist: false, hasERC20SpendLimit: false, erc20SpendLimit: 0n, selectors: [] }))] })), says: v => open(v) || v.relists, means: 'relists, or an open scope' },
  { name: 'its allowlist added to (onInstall)', call: account => execute(ALLOW, 0n, encodeFunctionData({ abi: ABI, functionName: 'onInstall', args: [allowlist([{ target: WETH }, { target: account }])] })), says: v => open(v) || v.relists, means: 'relists, or an open scope' },
  { name: 'an unlisted call, once added to its list', call: () => execute(WETH, 0n, encodeFunctionData({ abi: ABI, functionName: 'approve', args: [DUMMY, 1n] })), says: open, means: "scope 'any-call' or 'account'" },
  { name: 'the owner key reached (the wrapper in a batch back, once the account is on its list)', call: account => batch(account, ownerWrapped(E_RUNTIME_LISTED)), says: whole, means: "scope 'account'", only: '7702' },
];
/** The key's own call of the account: the wrapper, with an authorization naming its validation (as global where it is) and no hook data. */
const asKey = (data: Hex, global: boolean) => encodeFunctionData({ abi: ABI, functionName: 'executeWithRuntimeValidation', args: [data, `0x${global ? '01' : '00'}${entity(ENTITY)}ff` as Hex] });

// ── The run ───────────────────────────────────────────────────────────────────────────────────────────────────────

interface Spec { account: Account; flags: number; functions: string; hooks: string; where: string }
interface Case extends Spec { install: Hex; v: ValidationInstall; probes: { probe: Probe; data: Hex }[] }
/** The grid for an account. */
function specs(account: Account): Spec[] {
  const out: Spec[] = [];
  for (const flags of FLAGS) for (const functions of Object.keys(FUNCTIONS)) for (const hooks of Object.keys(hookSets(account.address))) out.push({ account, flags, functions, hooks, where: `${account.kind}, flags ${flags}, [${functions}], ${hooks}` });
  return out;
}
/** An install of the grid under the entity IDs of its place in a block: its calldata, its reading, and the calls its key then makes. */
function build(spec: Spec, place: number): Case {
  entities(place);
  const { account } = spec, selectors = FUNCTIONS[spec.functions], list = hookSets(account.address)[spec.hooks], cfg = config(SINGLE, ENTITY, spec.flags), data = signerData(ENTITY, KEY);
  const v = readValidationInstall(cfg, selectors, data, list, { account: account.address, runs: account.runs, existing: { flags: 0, selectors: [], validationHooks: [], executionHooks: [] } });
  const probes = PROBES.filter(p => (!p.only || p.only === account.kind) && (!p.when || p.when(spec.hooks))).map(probe => ({ probe, data: asKey(probe.call(account.address), v.global) }));
  return { ...spec, install: encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [cfg, selectors, data, list] }), v, probes };
}
interface Result { where: string; installed: boolean; under: string[]; over: string[]; scope: string; failed?: string }
/** What a run of an install's calls says of its reading: `passed` for the install and then each probe. */
function judge(c: Case, passed: boolean[]): Result {
  const installed = passed[0], under: string[] = [], reached = new Set<string>();
  if (installed) for (const [i, { probe: p }] of c.probes.entries()) if (passed[i + 1]) { reached.add(p.name); if (!p.says(c.v)) under.push(`${p.name} succeeded, and the reading doesn't say so (${p.means}): scope ${c.v.scope}, lifts [${c.v.lifts}], reKeys ${c.v.reKeys}, relists ${c.v.relists}, creates ${c.v.creates}/${c.v.createsUncounted}`); }
  // What the reading says that no probe reached (by the runtime path alone, in the calls tried): listed, not a failure.
  const over: string[] = [];
  if (installed) {
    const took = (...names: string[]) => names.some(n => reached.has(n));
    if (c.v.scope === 'account' && !took('another key installed (a batch back)', 'another key installed (the call itself)', ...PROBES.filter(p => p.name.startsWith('the owner key reached')).map(p => p.name))) over.push("scope 'account', and no probe installed a key");
    if (c.v.scope === 'any-call' && !took('an unlisted call', 'an unlisted call, once added to its list')) over.push("scope 'any-call', and the unlisted call failed, before and after adding to its list");
    if (c.v.reKeys && !c.v.relists && !took("another validation's key replaced", "another validation's key replaced (onInstall)")) over.push("reKeys, and the key module refused the key's call");
    if (c.v.relists && !took('its allowlist added to', 'its allowlist added to (onInstall)')) over.push('relists, and the list was not added to');
  }
  return { where: c.where, installed, under, over, scope: c.v.scope };
}
const callsOf = (c: Case) => [{ from: c.account.address, to: c.account.address, data: c.install }, ...c.probes.map(p => ({ from: KEY, to: c.account.address, data: p.data }))];
const stateOverrides = Object.fromEntries(ACCOUNTS.map(a => [a.address, { balance: '0x3635c9adc5dea00000', ...a.overrides }]));
/** A chunk of installs in one simulated block of the local EVM (each under its own entity IDs), or, by the node, one install to a request (its node takes thirty calls). */
async function run(specsOf: Spec[]): Promise<Result[]> {
  const chunk = specsOf.map(build);
  if (NODE) return Promise.all(chunk.map(async c => {
    const [block] = await rpc('eth_simulateV1', [{ blockStateCalls: [{ stateOverrides, calls: callsOf(c) }], validation: false }, PINNED]) as [{ calls: { status: string }[] }];
    return judge(c, block.calls.map(x => x.status === '0x1'));
  }));
  const calls = chunk.flatMap(callsOf);
  const ran = await local.simulateBatch(calls.map(x => ({ chainId: CHAIN, from: x.from, to: x.to, data: x.data, value: 0n, stateOverrides })), { timeoutMs: 120_000 });
  if (!ran) throw new Error('the local EVM has no run for this chain');
  const passed = ran.map(x => x.status === 'success');
  let at = 0;
  return chunk.map(c => { const n = c.probes.length + 1, r = judge(c, passed.slice(at, at + n)); at += n; return r; });
}

// One block for the whole run, a few behind the head (so that every read of it is of settled state).
const PINNED = `0x${(BigInt(await rpc('eth_blockNumber', [])) - 5n).toString(16)}`;
// (Each block's reads of the node are some 140 requests: two at a time, and a pause between blocks, for a public
// endpoint that refuses a faster caller. --pause 0 for a node of one's own.)
const PAUSE = Number(arg('pause') ?? 60) * 1000, FROM = Number(arg('from') ?? 0);
const local = new ForkSimulator({ [CHAIN]: URL }, { fetchImpl: counting, block: () => PINNED, watchTokens: false, concurrency: 2 });
const accounts = ACCOUNTS.filter(a => KIND === 'all' || a.kind === KIND);
const all = accounts.flatMap(specs);
// The entity IDs are taken from a range no account is likely to use; the first is checked to be free on the live one.
for (const a of accounts.filter(x => x.kind === 'semi')) {
  const state = modularAccountAnswer(await rpc('eth_call', [{ to: a.address, data: modularAccountQuery(encodeFunctionData({ abi: ABI, functionName: 'installValidation', args: [config(SINGLE, BASE, 0), [], '0x', []] })) }, PINNED]));
  if (!state || state.flags || state.selectors.length || state.validationHooks.length || state.executionHooks.length) throw new Error(`entity ${BASE} isn't free on ${a.address}`);
}
const todo = all.filter(c => !MATCH || c.where.includes(MATCH)).slice(FROM, FROM + MAX), CHUNK = NODE ? 1 : Number(arg('chunk') ?? 40);
console.log(`${todo.length} installs on ${accounts.map(a => `${a.kind} (${a.address})`).join(' and ')}, Arbitrum One block ${BigInt(PINNED)}, run ${NODE ? "by the chain's node (eth_simulateV1)" : `in the local EVM, ${CHUNK} to a block`}`);
const chunks: Spec[][] = [];
for (let i = 0; i < todo.length; i += CHUNK) chunks.push(todo.slice(i, i + CHUNK));
const results: Result[] = [];
let next = 0;
await Promise.all(Array.from({ length: NODE ? CONCURRENCY : 1 }, async () => { while (next < chunks.length) {
  const chunk = chunks[next++];
  // (A block the node refuses the reads of, for its rate limit, is run again after a pause: three times, then left.)
  for (let attempt = 0; ; attempt++) {
    try { results.push(...await run(chunk)); break; } catch (e) {
      if (attempt >= 3) { results.push(...chunk.map(c => ({ where: c.where, installed: false, under: [], over: [], scope: '', failed: (e as Error).message.slice(0, 120) }))); break; }
      await new Promise(done => setTimeout(done, 120_000 * (attempt + 1)));
    }
  }
  if (!NODE) console.log(`  … ${Math.min(next * CHUNK, todo.length)} of ${todo.length} (${asked} requests): ${results.filter(r => r.under.length).length} understated, ${results.filter(r => r.failed).length} not run`);
  if (OUT) writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), block: PINNED, results }, null, 1));
  if (!NODE && PAUSE && next < chunks.length) await new Promise(done => setTimeout(done, PAUSE));
} }));
const failed = results.filter(r => r.failed), refused = results.filter(r => !r.installed && !r.failed), under = results.filter(r => r.under.length), over = results.filter(r => r.over.length);
for (const r of failed) console.log(`not run      ${r.where}: ${r.failed}`);
for (const r of under) for (const u of r.under) console.log(`UNDERSTATED  ${r.where}: ${u}`);
for (const r of over.slice(0, 40)) for (const o of r.over) console.log(`says more    ${r.where}: ${o}`);
if (over.length > 40) console.log(`says more    … and ${over.length - 40} more installs`);
console.log(`${results.length - failed.length} of ${results.length} installs run (${asked} requests): ${refused.length} the account refused, ${under.length} where the reading says less than a probe reached, ${over.length} where it says more than the probes reached.`);
if (OUT) writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), block: PINNED, results }, null, 1));
process.exitCode = under.length || failed.length ? 1 : 0;
