// Alchemy's Modular Account v2 (ERC-6900 v0.8): the account's own functions that change who can act for it, read
// from its verified sources (Sourcify, Arbitrum One: ModularAccount 0x0000…dd4f, SemiModularAccountBytecode
// 0x0000…7383, SemiModularAccount7702 0x6900…e139, and each module below).
//
// installValidation(bytes25 validationConfig, bytes4[] selectors, bytes installData, bytes[] hooks)
// - validationConfig: the validation module's address (20 bytes), its entity ID (4) and a flags byte: 1 it validates
//   user operations, 2 it signs for the account (ERC-1271), 4 it is global (ValidationConfigLib).
// - selectors: the account functions it may run. A global validation runs any of the account's own (execute,
//   executeBatch, installValidation, uninstallValidation, installExecution, uninstallExecution, upgradeToAndCall,
//   performCreate, and a semi-modular account's updateFallbackSignerData: ModularAccountView's
//   _isGlobalValidationAllowedNativeFunction) and any installed function that allows global validation.
// - installData: the module's own (onInstall): SingleSignerValidationModule's is (uint32 entityId, address signer),
//   WebAuthnValidationModule's (uint32 entityId, uint256 x, uint256 y).
// - hooks: each a hook's config (module, entity ID, a flags byte: 1 a validation hook; else an execution hook, 4
//   run before, 2 after: HookConfigLib) and then that module's install data. Alchemy's:
//   - TimeRangeModule (uint32, uint48 validUntil, uint48 validAfter): user operations and direct calls only then.
//   - PaymasterGuardModule (uint32, address paymaster): user operations only with that paymaster (direct calls
//     aren't checked).
//   - NativeTokenLimitModule (uint32, uint256 spendLimit): the native coin its calls send, and the gas of user
//     operations it pays for itself, count against the limit (as an execution hook, and a validation hook).
//   - AllowlistModule (uint32, AllowlistInput[]): execute and executeBatch only to the targets listed (and, where
//     said, only their listed functions; a zero target lists functions allowed on any contract); as an execution
//     hook too, ERC-20 transfer and approve amounts count against a token's limit, and any account function other
//     than execute and executeBatch reverts (SpendingRequestNotAllowed). As a validation hook alone it lets other
//     account functions through unchecked (checkAllowlistCalldata reads the two and returns for the rest).
//   None of the four checks a signature made for the account (each preSignatureValidationHook is empty): a
//   validation that signs for the account does so whatever its hooks, and after its time range.
//   Each module keeps what its install data sets under the entity ID in that data, and a hook runs with the entity
//   ID in its own config: a limit holds only where the two agree (readValidationInstall). An execution hook runs
//   before a call only with its "pre" bit. The native limit's validation hook counts gas alone, its execution hook
//   what the calls send (execute, executeBatch, performCreate).
// - A config with entity ID 0xffffffff is a direct-call validation: its "module" is an address that may call the
//   account itself.
// What a validation limited to execute and executeBatch can't do: call back into the account (execute to the account
// itself reverts, and each call of a batch into the account must be a function the validation may run). One that may
// run such a function can, through a batch, wherever its allowlist admits the call: the account as a target, or the
// function on any contract.
import { decodeAbiParameters, decodeFunctionData, parseAbi, parseAbiParameters, toFunctionSelector, type Hex } from 'viem';
import { formatTimestamp, formatUnits, shortAddress, type PreviewBuilder } from '../format.ts';
import { CHAINS } from '../chains.ts';

/** Modular Account v2's implementations (and its EIP-7702 delegate), by address. */
export const MODULAR_ACCOUNTS_V2: Record<string, string> = {
  '0x00000000000002377b26b1eda7b0bc371c60dd4f': 'Modular Account v2',
  '0x000000000000c5a9089039570dd36455b5c07383': 'Modular Account v2 (semi-modular)',
  '0x69007702764179f14f51cdce752f4f775d74e139': 'Modular Account v2 (semi-modular, an EIP-7702 delegate)',
};
const SINGLE_SIGNER = '0x00000000000099de0bf6fa90deb851e2a2df7d83', WEBAUTHN = '0x0000000000001d9d34e07d9834274df9ae575217';
const TIME_RANGE = '0x00000000000082b8e2012be914dfa4f62a0573ea', PAYMASTER_GUARD = '0x0000000000001aa7a7f7e29abe0be06c72fd42a1';
const NATIVE_LIMIT = '0x00000000000001e541f0d090868fbe24b59fbe06', ALLOWLIST = '0x00000000003e826473a313e600b5b9b791f5a59a';
/** Alchemy's modules for it (each source verified on Sourcify). */
export const MODULAR_ACCOUNT_MODULES: Record<string, string> = {
  [SINGLE_SIGNER]: "Alchemy's SingleSignerValidationModule", [WEBAUTHN]: "Alchemy's WebAuthnValidationModule",
  [TIME_RANGE]: "Alchemy's TimeRangeModule", [PAYMASTER_GUARD]: "Alchemy's PaymasterGuardModule",
  [NATIVE_LIMIT]: "Alchemy's NativeTokenLimitModule", [ALLOWLIST]: "Alchemy's AllowlistModule",
};

const ACCOUNT = parseAbi([
  'struct ManifestExecutionFunction { bytes4 executionSelector; bool skipRuntimeValidation; bool allowGlobalValidation; }',
  'struct ManifestExecutionHook { bytes4 executionSelector; uint32 entityId; bool isPreHook; bool isPostHook; }',
  'struct ExecutionManifest { ManifestExecutionFunction[] executionFunctions; ManifestExecutionHook[] executionHooks; bytes4[] interfaceIds; }',
  'function installValidation(bytes25 validationConfig, bytes4[] selectors, bytes installData, bytes[] hooks)',
  'function uninstallValidation(bytes24 validationFunction, bytes uninstallData, bytes[] hookUninstallData)',
  'function installExecution(address module, ExecutionManifest manifest, bytes installData)',
  'function uninstallExecution(address module, ExecutionManifest manifest, bytes uninstallData)',
  'function upgradeToAndCall(address newImplementation, bytes data)',
  'function updateFallbackSignerData(address fallbackSigner, bool isFallbackSignerDisabled)',
]);
const sel = (signature: string) => toFunctionSelector(`function ${signature}`);
const EXECUTE = sel('execute(address,uint256,bytes)'), EXECUTE_BATCH = sel('executeBatch((address,uint256,bytes)[])');
const MANIFEST = '((bytes4,bool,bool)[],(bytes4,uint32,bool,bool)[],bytes4[])';
/** The account's own functions a validation can be given, by selector: its name, and whether it changes the account itself. */
const NATIVE: Record<string, { name: string; admin?: true; sends?: true }> = {
  [EXECUTE]: { name: 'execute', sends: true }, [EXECUTE_BATCH]: { name: 'executeBatch', sends: true },
  [sel('performCreate(uint256,bytes,bool,bytes32)')]: { name: 'performCreate', sends: true },
  [sel('executeWithRuntimeValidation(bytes,bytes)')]: { name: 'executeWithRuntimeValidation' },
  [sel('installValidation(bytes25,bytes4[],bytes,bytes[])')]: { name: 'installValidation', admin: true },
  [sel('uninstallValidation(bytes24,bytes,bytes[])')]: { name: 'uninstallValidation', admin: true },
  [sel(`installExecution(address,${MANIFEST},bytes)`)]: { name: 'installExecution', admin: true },
  [sel(`uninstallExecution(address,${MANIFEST},bytes)`)]: { name: 'uninstallExecution', admin: true },
  [sel('upgradeToAndCall(address,bytes)')]: { name: 'upgradeToAndCall', admin: true },
  [sel('updateFallbackSignerData(address,bool)')]: { name: 'updateFallbackSignerData', admin: true },
};
/** The selectors of the functions read here (modularAccountAdmin). */
export const MODULAR_ACCOUNT_ADMIN = new Set(Object.entries(NATIVE).filter(([, f]) => f.admin).map(([s]) => s));

type Allowed = { target: string; selectors: string[] | null; limit: bigint | null };
type Budget = { limit: bigint; gas: boolean; value: boolean };
/** A validation as installValidation's arguments describe it. */
export interface ValidationInstall {
  module: string; entityId: number;
  /** Any of the account's own functions, and installed ones that allow it. */
  global: boolean;
  /** It validates user operations; it signs for the account (ERC-1271). */
  userOp: boolean; signs: boolean;
  /** The account functions it is given (with `global`, besides every one of the account's own). */
  selectors: string[];
  /** Whose it is, where its install data sets that for the entity installed: a key's address, or a passkey's public key. */
  signer?: string; passkey?: { x: bigint; y: bigint };
  /**
   * Its install data names another entity than the one installed. The module keeps the key under the data's entity:
   * it becomes the key of that validation, if the account has one there, and the one installed is given none.
   */
  rekeys?: { entityId: number; signer?: string; passkey?: { x: bigint; y: bigint } };
  /** Settings its hooks' data writes under an entity none of its hooks of that module runs with: another validation's, if any. */
  rewrites: { module: string; entityId: number }[];
  /** Its hooks' limits in force, where this message sets them. */
  until?: number; after?: number; paymasters: string[];
  /** Native budgets: the amount, and what counts against it (the gas of operations it pays itself; what its calls send). */
  native: Budget[];
  /** The list its calls are checked against at validation (the AllowlistModule as a validation hook, its entries set here). */
  allowlist?: Allowed[];
  /** An allowlist runs before execution: any account function but execute and executeBatch reverts. */
  allowlistExecutes: boolean;
  /** …and under the entity the list is kept under: its token limits count (and a limited token takes only transfer and approve). */
  limitsEnforced: boolean;
  /** Hooks of modules that aren't read (each can only refuse). */
  unknownHooks: string[];
  /** Limits of Alchemy's modules this message doesn't set, or whose data doesn't read: whatever the account keeps there, and why it isn't known. */
  unread: { what: string; why: string }[];
  /** A direct-call validation (entity ID 0xffffffff): the "module" is an address that may call the account itself. */
  direct: boolean;
  /** Its allowlist admits calls back into the account that change it (the account itself as a target, or such a function on any contract). */
  wayBack: boolean;
  /** It can run performCreate with nothing reading it: a contract made with any of the account's native coin. */
  creates: boolean;
  /** Functions it is given that the allowlist doesn't read and nothing stops (not the account's own). */
  unchecked: string[];
  /** What it can do: take the account over, send any call, only allowlisted calls, only functions named, or nothing read. */
  scope: 'account' | 'any-call' | 'allowlisted' | 'functions' | 'none';
  /** Something of it wasn't read: whose key, a hook, a limit. */
  partial: boolean;
}

/** The last second a date holds (the year 9999): a validUntil past it is no end. */
const LAST = 253_402_300_799;
const ZERO_ADDRESS = /^0x0{40}$/, LIMIT_MODULES = new Set([TIME_RANGE, PAYMASTER_GUARD, NATIVE_LIMIT, ALLOWLIST]);
const LIMIT_NAMES: Record<string, string> = { [TIME_RANGE]: 'time range', [PAYMASTER_GUARD]: 'paymaster', [NATIVE_LIMIT]: 'native limit', [ALLOWLIST]: 'allowlist' };
const TRANSFER = '0xa9059cbb', APPROVE = '0x095ea7b3';
/**
 * installValidation's arguments, read (throws on a config or hook too short to be one). `account`: the account they
 * are for, where known: an allowlist entry that names it is a call back into the account.
 *
 * A module keeps what its install data sets under the entity ID in that data, and a hook runs with the entity ID in
 * its own config: a limit is in force only where the two agree, or another hook's data in the same call set it for
 * that entity (the allowlist's two hooks, its list in one). Otherwise the hook runs on whatever the account already
 * keeps there (not read), and the data changes another entity's settings. The account installs the hooks in order,
 * then the validation: a later hook's data replaces an earlier one's for the same entity (an allowlist's entries add up).
 */
export function readValidationInstall(config: Hex, selectors: readonly Hex[], installData: Hex, hooks: readonly Hex[], account?: string): ValidationInstall {
  if (config.length !== 52) throw new Error('validationConfig is not 25 bytes');
  const module = config.slice(0, 42).toLowerCase(), entityId = parseInt(config.slice(42, 50), 16), flags = parseInt(config.slice(50, 52), 16);
  const v: ValidationInstall = { module, entityId, global: !!(flags & 4), signs: !!(flags & 2), userOp: !!(flags & 1), selectors: selectors.map(s => s.toLowerCase()), rewrites: [], paymasters: [], native: [],
    allowlistExecutes: false, limitsEnforced: false, unknownHooks: [], unread: [], direct: entityId === 0xffffffff, wayBack: false, creates: false, unchecked: [], scope: 'none', partial: false };
  // Whose key: the module's own data, for the entity it names.
  if (module === SINGLE_SIGNER || module === WEBAUTHN) {
    try {
      if (installData.length <= 2) throw new Error('no install data');
      if (module === SINGLE_SIGNER) {
        const [id, signer] = decodeAbiParameters(parseAbiParameters('uint32, address'), installData);
        if (id === entityId) v.signer = signer.toLowerCase(); else v.rekeys = { entityId: id, signer: signer.toLowerCase() };
      } else {
        const [id, x, y] = decodeAbiParameters(parseAbiParameters('uint32, uint256, uint256'), installData);
        if (id === entityId) v.passkey = { x, y }; else v.rekeys = { entityId: id, passkey: { x, y } };
      }
    } catch { /* none set here, or data that doesn't read: whose it is isn't known */ }
  }
  // The hooks, in order: what each one's data sets, and under which entity.
  type Hook = { module: string; entityId: number; kind: 'validation' | 'before' | 'never' };
  const list: Hook[] = [], set = new Map<string, unknown>(), garbled = new Set<string>();
  const at = (m: string, e: number) => `${m}:${e}`;
  for (const hook of hooks) {
    if (hook.length < 52) throw new Error('a hook shorter than its config');
    const m = hook.slice(0, 42).toLowerCase(), f = parseInt(hook.slice(50, 52), 16), data = `0x${hook.slice(52)}` as Hex;
    // (An execution hook runs before the call only with its "pre" bit: one with neither bit never runs.)
    list.push({ module: m, entityId: parseInt(hook.slice(42, 50), 16), kind: f & 1 ? 'validation' : f & 4 ? 'before' : 'never' });
    if (data.length <= 2 || !LIMIT_MODULES.has(m)) continue;
    try {
      if (m === TIME_RANGE) { const [id, until, after] = decodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), data); set.set(at(m, id), { until, after }); }
      else if (m === PAYMASTER_GUARD) { const [id, paymaster] = decodeAbiParameters(parseAbiParameters('uint32, address'), data); set.set(at(m, id), paymaster.toLowerCase()); }
      else if (m === NATIVE_LIMIT) { const [id, limit] = decodeAbiParameters(parseAbiParameters('uint32, uint256'), data); set.set(at(m, id), limit); }
      else {
        const [id, inputs] = decodeAbiParameters(parseAbiParameters('uint32, (address target, bool hasSelectorAllowlist, bool hasERC20SpendLimit, uint256 erc20SpendLimit, bytes4[] selectors)[]'), data);
        const entries = (set.get(at(m, id)) as Allowed[] | undefined) ?? [];
        for (const i of inputs) {
          const target = i.target.toLowerCase(), wildcard = ZERO_ADDRESS.test(target), earlier = entries.findIndex(e => e.target === target), had = earlier < 0 ? undefined : entries.splice(earlier, 1)[0];
          // (A target's flags and limit are the latest input's; its functions add up. A zero target lists functions for any contract.)
          const listed = wildcard || i.hasSelectorAllowlist ? [...new Set([...(had?.selectors ?? []), ...i.selectors.map(x => x.toLowerCase())])] : null;
          entries.push({ target, selectors: listed, limit: !wildcard && i.hasERC20SpendLimit ? i.erc20SpendLimit : null });
        }
        set.set(at(m, id), entries);
      }
    } catch { garbled.add(m); }
  }
  // What each hook runs on: what this call set for its own entity, if anything (a module whose data didn't read: nothing).
  const kept = <T,>(h: Hook): T | undefined => (garbled.has(h.module) ? undefined : set.get(at(h.module, h.entityId)) as T | undefined);
  const of = (m: string, kind: Hook['kind']) => list.filter(h => h.module === m && h.kind === kind);
  const unset = (h: Hook) => { const what = `the ${LIMIT_NAMES[h.module]} the account already keeps for entity ${h.entityId}`; if (!v.unread.some(u => u.what === what)) v.unread.push({ what, why: garbled.has(h.module) ? "this message's data for it doesn't read" : 'this message sets none there' }); };
  for (const h of of(TIME_RANGE, 'validation')) {
    const range = kept<{ until: number; after: number }>(h);
    if (!range) { unset(h); continue; }
    // (Each hook's range holds: the narrowest. A validUntil of 0, or past the year 9999, is no end.)
    if (range.until && range.until <= LAST) v.until = Math.min(v.until ?? Infinity, range.until);
    if (range.after) v.after = Math.max(v.after ?? 0, range.after);
  }
  for (const h of of(PAYMASTER_GUARD, 'validation')) { const paymaster = kept<string>(h); if (!paymaster) unset(h); else if (!v.paymasters.includes(paymaster)) v.paymasters.push(paymaster); }
  // A native budget is one figure per entity: the validation hook counts the gas of operations the account pays for
  // itself against it, the execution hook what execute, executeBatch and performCreate send.
  const budgets = new Map<number, Budget>();
  for (const h of [...of(NATIVE_LIMIT, 'validation'), ...of(NATIVE_LIMIT, 'before')]) {
    const limit = kept<bigint>(h);
    if (limit === undefined) { unset(h); continue; }
    const budget = budgets.get(h.entityId) ?? { limit, gas: false, value: false };
    if (h.kind === 'validation') budget.gas = true; else budget.value = true;
    budgets.set(h.entityId, budget);
  }
  v.native = [...budgets.values()];
  const checks = of(ALLOWLIST, 'validation'), before = of(ALLOWLIST, 'before'), read = checks.find(h => kept<Allowed[]>(h));
  for (const h of checks) if (!kept<Allowed[]>(h)) unset(h);
  if (read) { v.allowlist = kept<Allowed[]>(read)!; v.limitsEnforced = before.some(h => h.entityId === read.entityId); }
  v.allowlistExecutes = before.length > 0;
  for (const h of list) if (!LIMIT_MODULES.has(h.module) && h.kind !== 'never' && !v.unknownHooks.includes(h.module)) v.unknownHooks.push(h.module);
  for (const k of set.keys()) { const [m, e] = k.split(':'); if (!list.some(h => h.module === m && h.entityId === Number(e) && h.kind !== 'never')) v.rewrites.push({ module: m, entityId: Number(e) }); }

  // What it can do. The allowlist's validation hook reads execute and executeBatch alone, and lets every other
  // function through: only installed before execution too does it turn those away.
  const listed = !!v.allowlist, mine = account?.toLowerCase();
  const admin = v.global || v.selectors.some(s => NATIVE[s]?.admin), sends = v.global || v.selectors.some(s => s === EXECUTE || s === EXECUTE_BATCH);
  const creates = v.global || v.selectors.some(s => NATIVE[s]?.name === 'performCreate');
  // A batch may call back into the account where the list admits it (the account as a target, or the function on any
  // contract) and the validation may run the function called: then the account changes itself, whatever else is listed.
  v.wayBack = listed && admin && v.allowlist!.some(e => (mine !== undefined && e.target === mine && (e.selectors === null || e.selectors.some(s => NATIVE[s]?.admin)))
    || (ZERO_ADDRESS.test(e.target) && !!e.selectors?.some(s => NATIVE[s]?.admin)));
  v.scope = admin && (!(listed && v.allowlistExecutes) || v.wayBack) ? 'account' : sends || admin ? (listed ? 'allowlisted' : 'any-call') : v.selectors.length ? 'functions' : 'none';
  v.creates = creates && v.scope !== 'account' && v.scope !== 'any-call' && !v.allowlistExecutes;
  v.unchecked = v.allowlistExecutes ? [] : v.selectors.filter(s => !NATIVE[s]);
  const known = v.direct || (!!MODULAR_ACCOUNT_MODULES[module] && (!!v.signer || !!v.passkey));
  v.partial = !known || v.unknownHooks.length > 0 || v.unread.length > 0;
  return v;
}

const words = (selectors: string[]) => selectors.map(s => NATIVE[s]?.name ?? s).join(', ');
/** The token functions an allowlist most often names. */
const TOKEN_FUNCTIONS: Record<string, string> = { [TRANSFER]: 'transfer', [APPROVE]: 'approve', '0x23b872dd': 'transferFrom' };
const named = (selectors: string[]) => selectors.map(s => (TOKEN_FUNCTIONS[s] ? `${TOKEN_FUNCTIONS[s]} (${s})` : NATIVE[s] ? `${NATIVE[s].name} (${s})` : s)).join(', ');
/** A warning's text after its prefix ("Call 2: "), or with none, starting with a capital. */
const sentence = (p: string) => (text: string) => (p ? `${p}${text}` : `${text[0].toUpperCase()}${text.slice(1)}`);
/** When a validation's time range lets it act, in words ('' with none). */
export function validationWindow(v: ValidationInstall): string {
  const from = v.after ? `from ${formatTimestamp(v.after * 1000)}` : '', to = v.until !== undefined ? `until ${formatTimestamp(v.until * 1000)}` : '';
  return [from, to].filter(Boolean).join(' ');
}
/**
 * An allowlist entry that bounds little: a function on any contract; a contract it may call in any way, or whose
 * transfer or approve it may call, with no limit in force (a token: everything held of it). A limit counts only
 * where the allowlist runs before execution under the list's entity, and isn't a figure no balance reaches.
 */
const wide = (e: Allowed, enforced: boolean): boolean => {
  if (ZERO_ADDRESS.test(e.target)) return !!e.selectors?.length;
  const limited = enforced && e.limit !== null && e.limit < 1n << 128n;
  return !limited && (e.selectors === null || e.selectors.some(s => s === TRANSFER || s === APPROVE));
};
/**
 * What installing the validation gives, as details under `label`, and its warning (b.also, so that several in one
 * batch are each told). `whose`: 'your account', or a short address. Returns the headline.
 */
export function describeValidationInstall(v: ValidationInstall, b: PreviewBuilder, p: string, chainId: number, whose: string, now: number, label = 'Installs'): string {
  const native = CHAINS[chainId]?.nativeSymbol ?? 'native', decimals = CHAINS[chainId]?.nativeDecimals ?? 18;
  const say = sentence(p);
  const moduleName = MODULAR_ACCOUNT_MODULES[v.module];
  const keyOf = (k: { signer?: string; passkey?: { x: bigint; y: bigint } }) => (k.signer ? `the key ${k.signer}` : `a passkey (public key x ${`0x${k.passkey!.x.toString(16)}`.slice(0, 12)}…)`);
  const set = !!v.signer || !!v.passkey;
  const who = set ? keyOf(v) : v.direct ? `the address ${v.module}, calling the account itself` : moduleName ? `whatever key ${moduleName} already keeps for entity ${v.entityId} (this message sets none for it)` : `whatever the module ${v.module} accepts`;
  const holder = v.signer ? `whoever holds the key ${shortAddress(v.signer)}` : v.passkey ? 'whoever holds that passkey' : v.direct ? `whoever controls the address ${shortAddress(v.module)}` : moduleName ? `whoever holds the key ${moduleName} already keeps for entity ${v.entityId}, which this message doesn't say,` : `whoever the module ${shortAddress(v.module)}, which this previewer doesn't know, accepts`;
  b.detail(label, v.direct ? `a direct-call validation for ${who}` : `a validation for ${who} (${moduleName ?? `module ${v.module}, not known here`}, entity ${v.entityId})`, v.module);
  const functions = v.global ? `any function of the account${v.selectors.length ? ` (and ${words(v.selectors)})` : ''}` : v.selectors.length ? words(v.selectors) : 'none';
  b.detail(`${label}: functions`, functions);
  const window = validationWindow(v), expired = v.until !== undefined && v.until * 1000 <= now;
  // (A passkey makes no call of its own: WebAuthnValidationModule's validateRuntime refuses every caller. A key's is taken from that key alone.)
  const direct = v.direct ? 'direct calls from that address' : v.module === SINGLE_SIGNER ? 'direct calls from that key' : v.module === WEBAUTHN ? '' : 'direct calls, where its module takes the caller';
  const ways = [v.userOp && !v.direct ? 'user operations' : '', direct, v.signs && !v.direct ? `signatures for ${whose} (ERC-1271)` : ''].filter(Boolean);
  b.detail(`${label}: used through`, ways.join(', ') || 'nothing');
  const coin = (amount: bigint) => `${formatUnits(amount, decimals)} ${native}`;
  const valueBudget = v.native.filter(x => x.value);
  const limits: string[] = [];
  if (window) limits.push(`only ${window}${expired ? ' (already past)' : ''}`);
  for (const paymaster of v.paymasters) limits.push(`user operations only through the paymaster ${paymaster}`);
  for (const x of v.native) limits.push(x.gas && x.value ? `at most ${coin(x.limit)} in what its calls send and the gas it pays itself` : x.value ? `at most ${coin(x.limit)} in what its calls send (the gas it pays isn't counted)` : `at most ${coin(x.limit)} in the gas of user operations it pays for itself (what its calls send isn't counted)`);
  if (v.allowlist) {
    const any = v.allowlist.filter(a => ZERO_ADDRESS.test(a.target)), targets = v.allowlist.filter(a => !ZERO_ADDRESS.test(a.target));
    for (const a of targets.slice(0, 12)) limits.push(`calls to ${a.target}${a.selectors ? ` (${a.selectors.length ? named(a.selectors) : 'no function'})` : ' (any function)'}${a.limit !== null ? `, its transfers and approvals up to ${a.limit} base units in all${v.limitsEnforced ? '' : ' (a limit nothing enforces: no allowlist runs before execution for this list)'}` : ''}`);
    if (targets.length > 12) limits.push(`calls to ${targets.length - 12} more contracts`);
    for (const a of any) limits.push(`${a.selectors?.length ? named(a.selectors) : 'no function'} on any contract`);
    if (!v.allowlist.length) limits.push('calls to no contract (an empty allowlist)');
  }
  for (const u of v.unread) limits.push(`${u.what}: not read (${u.why})`);
  for (const h of v.unknownHooks) limits.push(`whatever the hook ${h}, which this previewer doesn't know, refuses`);
  b.detail(`${label}: limits`, limits.length ? limits.join('; ') : 'none');

  const when = window ? ` ${window}` : '';
  const stops = [...v.unknownHooks.map(h => ({ what: `the hook ${shortAddress(h)}`, why: "this previewer doesn't know it" })), ...v.unread];
  const unread = stops.length ? `, unless ${stops.length === 1 ? `${stops[0].what} stops it (${stops[0].why}: not read here)` : `one of ${stops.length} limits this message doesn't show stops it (not read here)`}` : '';
  const spend = valueBudget.length ? ` What its calls send in ${native} is limited (${coin(valueBudget.reduce((least, x) => (x.limit < least ? x.limit : least), valueBudget[0].limit))}); tokens and approvals are not.` : '';
  const its = whose === 'your account' ? 'you trust with all of the account' : 'its owner trusts with all of it';
  // The key set is another validation's: said first, whatever this one may do.
  if (v.rekeys) b.also('danger', 'modular_account_rekeys', say(`its install data sets ${keyOf(v.rekeys)} for entity ${v.rekeys.entityId}, not for the validation it installs (entity ${v.entityId}): if ${whose === 'your account' ? 'your account has' : `${whose} has`} a validation of ${moduleName} under entity ${v.rekeys.entityId}, that key replaces its key and can do whatever that validation may, which this message doesn't say. The validation installed is given no key here.`));
  if (v.rewrites.length) b.also('danger', 'modular_account_rewrites', say(`its hooks' data also sets ${v.rewrites.map(r => `the ${LIMIT_NAMES[r.module]} for entity ${r.entityId}`).join(' and ')}, which no hook of this validation runs with: it changes another validation's limits, if the account has one that does, and limits nothing here.`));
  if (expired) b.also('info', 'modular_account_validation_expired', say(`its time range ended ${formatTimestamp(v.until! * 1000)}: it can no longer send operations or calls.`));
  if (v.scope === 'account') b.also('danger', 'modular_account_full_control', say(`${holder} can do anything with ${whose}${when}${unread}: send any transaction from it, install other keys on it, replace its code.${v.wayBack ? " Its allowlist doesn't stop that: it admits calls back into the account that change it." : ''}${spend} Sign this only for a key that is yours, or an app ${its}.`));
  else if (v.scope === 'any-call') b.also('danger', 'modular_account_any_call', say(`${holder} can send any transaction from ${whose}${when}${unread}: move everything it holds, and approve others to.${spend} Sign this only for a key that is yours, or an app ${its}.`));
  else if (v.scope === 'allowlisted') {
    const open = (v.allowlist ?? []).filter(a => wide(a, v.limitsEnforced)), anywhere = open.some(a => ZERO_ADDRESS.test(a.target));
    b.also(open.length ? 'danger' : 'caution', 'modular_account_allowlisted', say(`${holder} can make calls from ${whose}${when}, to what its allowlist names.${open.length ? ` The list is wide: it allows ${anywhere ? 'a function on any contract' : `${open.length === 1 ? 'a contract' : `${open.length} contracts`} to be called with no limit in force`}, which for a token is everything the account holds of it.` : ''}${v.limitsEnforced || !(v.allowlist ?? []).some(a => a.limit !== null) ? '' : ' No allowlist runs before execution for this list, so the token limits it names are not enforced.'}`));
  } else if (v.scope === 'functions' && (v.selectors.some(x => !NATIVE[x]) || !v.creates)) b.also('caution', 'modular_account_functions', say(`${holder} can call ${words(v.selectors)} on ${whose}${when}${v.selectors.some(x => !NATIVE[x]) ? ": functions that aren't the account's own, whose effect isn't read here" : ''}.`));
  if (v.creates) b.also('danger', 'modular_account_creates', say(`it can also have ${whose} create contracts, with any of its ${native} sent to them (performCreate), which the allowlist doesn't read${valueBudget.length ? ` (within its ${native} limit)` : ''}.`));
  if (v.scope === 'allowlisted' && v.unchecked.length) b.also('caution', 'modular_account_functions', say(`it can also call ${words(v.unchecked)} on ${whose}, which the allowlist doesn't read: functions that aren't the account's own, whose effect isn't read here.`));
  // (Beside full control it adds little; for a key otherwise held to a list, or to nothing, it is the way round.)
  if (v.signs) b.also(v.scope === 'account' || v.scope === 'any-call' ? 'caution' : 'danger', 'modular_account_signs', say(`it can also sign for ${whose} (ERC-1271): orders, permits and logins signed with it count as the account's. None of its limits covers a signature${window ? ', nor does its time range end that' : ''}.`));
  if (v.scope === 'none' && !v.signs && !v.rekeys && !v.rewrites.length) b.also('info', 'modular_account_inert', say(`it is given no function of the account and doesn't sign for it: as installed, it can do nothing.`));
  const what = set ? (v.signer ? `the key ${shortAddress(v.signer)}` : 'a passkey') : v.direct ? `a direct-call validation for ${shortAddress(v.module)}` : v.rekeys ? `a validation (its key set for entity ${v.rekeys.entityId} instead)` : `a validation (${moduleName ?? shortAddress(v.module)})`;
  return `Install ${what} on ${whose}${v.scope === 'account' ? ', with full control' : v.scope === 'any-call' ? ', to send any transaction' : v.scope === 'allowlisted' ? ', for allowlisted calls' : ''}${v.until !== undefined ? ` until ${formatTimestamp(v.until * 1000)}` : ''}`;
}

/**
 * One of Modular Account v2's own functions that changes who can act for the account: what it does, told as details
 * and warnings (b.also: each of several is told), and its headline. Null for anything else (execute and executeBatch
 * are calls, read as calls are).
 */
export function modularAccountAdmin(data: Hex, b: PreviewBuilder, p: string, chainId: number, whose = 'your account', now = Date.now(), account?: string, read?: { partial?: boolean }): string | null {
  let call;
  try { call = decodeFunctionData({ abi: ACCOUNT, data }); } catch { return null; }
  const its = whose === 'your account' ? 'your' : `${whose}'s`, say = sentence(p);
  switch (call.functionName) {
    case 'installValidation': {
      const [config, selectors, installData, hooks] = call.args;
      try {
        const install = readValidationInstall(config, selectors, installData, hooks, account);
        if (read && install.partial) read.partial = true;
        return describeValidationInstall(install, b, p, chainId, whose, now);
      } catch { return null; }
    }
    case 'uninstallValidation': {
      const [fn] = call.args, module = fn.slice(0, 42).toLowerCase(), entityId = parseInt(fn.slice(42, 50), 16);
      b.detail('Removes', `the validation of ${MODULAR_ACCOUNT_MODULES[module] ?? `module ${module}`}, entity ${entityId}`, module);
      b.also('info', 'modular_account_uninstall', say(`removes a validation from ${whose} (${MODULAR_ACCOUNT_MODULES[module] ?? shortAddress(module)}, entity ${entityId}): the key behind it can no longer act for the account. If it is the only one the account has, and its owner key is disabled, nothing can act for it afterwards.`));
      return `Remove a validation from ${whose}`;
    }
    case 'updateFallbackSignerData': {
      const [signer, disabled] = call.args;
      if (disabled) { b.also('danger', 'modular_account_owner', say(`disables ${its} owner key (its fallback signer): from then on only the validations installed on it can act for it, and with none, nothing can.`)); return `Disable ${its} owner key`; }
      b.detail('New owner key', signer.toLowerCase());
      b.also('danger', 'modular_account_owner', say(`makes ${signer.toLowerCase()} the owner key of ${whose} (its fallback signer), in place of the one it has: whoever holds that key controls the account and everything in it.`));
      return `Make ${shortAddress(signer)} the owner key of ${whose}`;
    }
    case 'upgradeToAndCall': {
      const [implementation, init] = call.args;
      b.detail('New code', implementation.toLowerCase());
      b.also('danger', 'modular_account_upgrade', say(`replaces the code ${whose} runs with ${implementation.toLowerCase()}'s${init.length > 2 ? `, and runs a call in it (${init.slice(0, 10)})` : ''}: that code decides from then on who controls the account and what it does.`));
      return `Replace the code of ${whose} (${shortAddress(implementation)})`;
    }
    case 'installExecution': {
      const [module, manifest] = call.args, open = manifest.executionFunctions.filter(f => f.skipRuntimeValidation), global = manifest.executionFunctions.filter(f => f.allowGlobalValidation);
      if (read) read.partial = true;   // (the module's own code isn't read)
      b.detail('Installs', `the module ${module.toLowerCase()}: ${manifest.executionFunctions.length} function${manifest.executionFunctions.length === 1 ? '' : 's'} (${manifest.executionFunctions.map(f => f.executionSelector).slice(0, 8).join(', ') || 'none'}${manifest.executionFunctions.length > 8 ? ', …' : ''}), ${manifest.executionHooks.length} hook${manifest.executionHooks.length === 1 ? '' : 's'}`, module.toLowerCase());
      b.also(open.length ? 'danger' : 'caution', 'modular_account_install_execution', say(`installs the module ${module.toLowerCase()} on ${whose}, which this previewer doesn't read: ${manifest.executionFunctions.length ? `calls to ${manifest.executionFunctions.length === 1 ? 'its function' : `its ${manifest.executionFunctions.length} functions`} on the account are handed to it` : 'it adds no function'}${manifest.executionHooks.length ? `, and it runs around ${manifest.executionHooks.length === 1 ? 'a function' : `${manifest.executionHooks.length} functions`} of the account as a hook` : ''}.${open.length ? ` ${open.length === 1 ? 'One of them' : `${open.length} of them`} can be called by anyone (no validation).` : ''}${global.length ? ` ${global.length === 1 ? 'One' : `${global.length}`} can be run by any global validation.` : ''}`));
      return `Install a module on ${whose} (${shortAddress(module)})`;
    }
    case 'uninstallExecution': {
      const [module] = call.args;
      b.detail('Removes', `the module ${module.toLowerCase()}`, module.toLowerCase());
      b.also('info', 'modular_account_uninstall', say(`removes the module ${module.toLowerCase()} from ${whose}, with the functions and hooks it added.`));
      return `Remove a module from ${whose}`;
    }
  }
  return null;
}
