// Alchemy's Modular Account v2 (ERC-6900 v0.8): the account's own functions that change who can act for it, read
// from its verified sources (Sourcify, Arbitrum One: ModularAccount 0x0000…dd4f, SemiModularAccountBytecode
// 0x0000…7383, SemiModularAccount7702 0x6900…e139, and each module below).
//
// installValidation(bytes25 validationConfig, bytes4[] selectors, bytes installData, bytes[] hooks)
// - validationConfig: the validation module's address (20 bytes), its entity ID (4) and a flags byte: 1 it validates
//   user operations, 2 it signs for the account (ERC-1271), 4 it is global (ValidationConfigLib).
// - selectors: the account functions it may run. A global validation runs any of the account's own (execute,
//   executeBatch, installValidation, uninstallValidation, installExecution, uninstallExecution, upgradeToAndCall,
//   performCreate, executeWithRuntimeValidation, and a semi-modular account's updateFallbackSignerData:
//   ModularAccountView's _isGlobalValidationAllowedNativeFunction) and any installed function that allows it.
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
//   what the calls send (execute, executeBatch, performCreate as the call itself).
// - A config with entity ID 0xffffffff is a direct-call validation: its "module" is an address that may call the
//   account itself.
//
// The account keeps a validation under its entity ID alone (ValidationLocatorLib.configToLookupKey), and
// installValidation on an entity it already has adds to that one (_setValidationFunction): the flags are replaced,
// the functions and hooks are added to those it has, and the module's onInstall replaces its key. What the account
// has there is read from it (getValidationData), where a node answers.
//
// What each module keeps, it keeps for whoever calls it (msg.sender), and every setter is open: transferSigner,
// setTimeRange, updateLimits, updateAllowlist, onInstall and onUninstall themselves. The account's execute calls any
// target, the modules too. So a key that can send a call to a module can change what that module keeps for the
// account: lift its own time range or limit, add to its own allowlist, or replace the key of another validation.
// The same reaches a module through installExecution's and the removals' data, handed to onInstall and onUninstall
// of whatever module the call names, for whatever entity the data names (uninstallValidation doesn't check that the
// module it names is the validation's).
//
// What a validation limited to execute and executeBatch can't do: call back into the account (execute to the account
// itself reverts, and each call of a batch into the account must be a function the validation may run). One that may
// run such a function can, through a batch, wherever its allowlist admits the call: the account as a target, or the
// function on any contract. A call back into the account runs none of the validation's hooks: performCreate reached
// that way sends coin the native limit doesn't count, and executeWithRuntimeValidation reached that way is checked
// with the account itself as the caller, which on the EIP-7702 delegate is the owner key (SemiModularAccount7702
// reads address(this) as the fallback signer until another is set).
//
// A semi-modular account keeps its owner key's own validation under entity 0 with no module: installValidation for
// (the zero address, entity 0) adds hooks to that, which then hold the owner key's user operations (its direct calls
// go by the direct-call path, with no hooks).
import { decodeAbiParameters, decodeFunctionData, encodeFunctionData, parseAbi, parseAbiParameters, toFunctionSelector, type Hex } from 'viem';
import { formatTimestamp, formatUnits, shortAddress, type PreviewBuilder } from '../format.ts';
import { CHAINS } from '../chains.ts';

const FULLY_MODULAR = '0x00000000000002377b26b1eda7b0bc371c60dd4f', DELEGATE = '0x69007702764179f14f51cdce752f4f775d74e139';
/** Modular Account v2's implementations (and its EIP-7702 delegate), by address. */
export const MODULAR_ACCOUNTS_V2: Record<string, string> = {
  [FULLY_MODULAR]: 'Modular Account v2',
  '0x000000000000c5a9089039570dd36455b5c07383': 'Modular Account v2 (semi-modular)',
  [DELEGATE]: 'Modular Account v2 (semi-modular, an EIP-7702 delegate)',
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
  'function performCreate(uint256 value, bytes initCode, bool isCreate2, bytes32 salt)',
  'function executeWithRuntimeValidation(bytes data, bytes authorization)',
]);
const VIEW = parseAbi(['function getValidationData(bytes24 validationFunction) view returns ((uint8 validationFlags, bytes25[] validationHooks, bytes25[] executionHooks, bytes4[] selectors) data)']);
/**
 * The proxy Modular Account v2's factory deploys: Solady's ERC-1967 proxy (61 bytes), with a semi-modular account's
 * owner after it. An account with this code runs what its implementation slot names; other code that keeps an
 * address in that slot may not.
 */
const PROXY = '0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3';
export const isModularAccountProxy = (code: string): boolean => code.toLowerCase().startsWith(PROXY);
const sel = (signature: string) => toFunctionSelector(`function ${signature}`);
const EXECUTE = sel('execute(address,uint256,bytes)'), EXECUTE_BATCH = sel('executeBatch((address,uint256,bytes)[])');
const CREATE = sel('performCreate(uint256,bytes,bool,bytes32)'), RUNTIME = sel('executeWithRuntimeValidation(bytes,bytes)');
const MANIFEST = '((bytes4,bool,bool)[],(bytes4,uint32,bool,bool)[],bytes4[])';
/** The account's own functions a validation can be given, by selector: its name, and whether it changes the account itself. */
const NATIVE: Record<string, { name: string; admin?: true }> = {
  [EXECUTE]: { name: 'execute' }, [EXECUTE_BATCH]: { name: 'executeBatch' },
  [CREATE]: { name: 'performCreate' }, [RUNTIME]: { name: 'executeWithRuntimeValidation' },
  [sel('installValidation(bytes25,bytes4[],bytes,bytes[])')]: { name: 'installValidation', admin: true },
  [sel('uninstallValidation(bytes24,bytes,bytes[])')]: { name: 'uninstallValidation', admin: true },
  [sel(`installExecution(address,${MANIFEST},bytes)`)]: { name: 'installExecution', admin: true },
  [sel(`uninstallExecution(address,${MANIFEST},bytes)`)]: { name: 'uninstallExecution', admin: true },
  [sel('upgradeToAndCall(address,bytes)')]: { name: 'upgradeToAndCall', admin: true },
  [sel('updateFallbackSignerData(address,bool)')]: { name: 'updateFallbackSignerData', admin: true },
};
/** The selectors of its functions that change who acts for the account. */
export const MODULAR_ACCOUNT_ADMIN = new Set(Object.entries(NATIVE).filter(([, f]) => f.admin).map(([s]) => s));
/** …and with them the two others read here (modularAccountAdmin): performCreate and executeWithRuntimeValidation. */
export const MODULAR_ACCOUNT_OWN = new Set([...MODULAR_ACCOUNT_ADMIN, CREATE, RUNTIME]);
const ADMIN = [...MODULAR_ACCOUNT_ADMIN];

// ── What a module keeps for an account, and the calls that change it ──────────────────────────────────────────────

const ON_INSTALL = sel('onInstall(bytes)'), ON_UNINSTALL = sel('onUninstall(bytes)');
const TRANSFER_SIGNER = sel('transferSigner(uint32,address)'), TRANSFER_PASSKEY = sel('transferSigner(uint32,uint256,uint256)');
const SET_TIME_RANGE = sel('setTimeRange(uint32,uint48,uint48)'), NATIVE_UPDATE = sel('updateLimits(uint32,uint256)'), SPECIAL_PAYMASTER = sel('updateSpecialPaymaster(address,bool)');
const TOKEN_LIMIT = sel('updateLimits(uint32,address,bool,uint256)'), INPUT = '(address,bool,bool,uint256,bytes4[])[]';
const UPDATE_ALLOWLIST = sel(`updateAllowlist(uint32,${INPUT})`), DELETE_ALLOWLIST = sel(`deleteAllowlist(uint32,${INPUT})`);
const SET_ADDRESS = sel('setAddressAllowlist(uint32,address,bool,bool,bool)'), SET_SELECTOR = sel('setSelectorAllowlist(uint32,address,bytes4,bool)');
/** Each module's functions that change what it keeps for the account calling it. */
const SETTERS: Record<string, string[]> = {
  [SINGLE_SIGNER]: [TRANSFER_SIGNER, ON_INSTALL, ON_UNINSTALL], [WEBAUTHN]: [TRANSFER_PASSKEY, ON_INSTALL, ON_UNINSTALL],
  [TIME_RANGE]: [SET_TIME_RANGE, ON_INSTALL, ON_UNINSTALL], [PAYMASTER_GUARD]: [ON_INSTALL, ON_UNINSTALL],
  [NATIVE_LIMIT]: [NATIVE_UPDATE, SPECIAL_PAYMASTER, ON_INSTALL, ON_UNINSTALL],
  [ALLOWLIST]: [UPDATE_ALLOWLIST, DELETE_ALLOWLIST, TOKEN_LIMIT, SET_ADDRESS, SET_SELECTOR, ON_INSTALL, ON_UNINSTALL],
};
const INPUTS = parseAbiParameters('uint32, (address target, bool hasSelectorAllowlist, bool hasERC20SpendLimit, uint256 erc20SpendLimit, bytes4[] selectors)[]');

type Allowed = { target: string; selectors: string[] | null; limit: bigint | null };
/** The last second a date holds (the year 9999): a validUntil past it is no end. */
const LAST = 253_402_300_799;
const ZERO_ADDRESS = /^0x0{40}$/, LIMIT_MODULES = new Set([TIME_RANGE, PAYMASTER_GUARD, NATIVE_LIMIT, ALLOWLIST]);
const LIMIT_NAMES: Record<string, string> = { [TIME_RANGE]: 'time range', [PAYMASTER_GUARD]: 'paymaster', [NATIVE_LIMIT]: 'native limit', [ALLOWLIST]: 'allowlist' };
const TRANSFER = '0xa9059cbb', APPROVE = '0x095ea7b3';
/**
 * Token functions that move what an account holds or let another move it: an allowlist that names one of them on a
 * contract, with no limit in force, gives everything held there (the AllowlistModule's own limit takes transfer and
 * approve alone for this reason: a token such as DAI or WETH takes transferFrom from the holder itself).
 */
const TOKEN_FUNCTIONS: Record<string, string> = { [TRANSFER]: 'transfer', [APPROVE]: 'approve', '0x23b872dd': 'transferFrom', '0x39509351': 'increaseAllowance', '0xd73dd623': 'increaseApproval', '0xa22cb465': 'setApprovalForAll',
  '0x42842e0e': 'safeTransferFrom', '0xb88d4fde': 'safeTransferFrom', '0xf242432a': 'safeTransferFrom', '0x2eb2c2d6': 'safeBatchTransferFrom', '0x2e1a7d4d': 'withdraw',
  '0x4000aea0': 'transferAndCall', '0x9bd9bbc6': 'send', '0x42966c68': 'burn', '0x87517c45': 'approve (Permit2)' };
/** A limit from here up is none: no token's whole supply reaches it (2^96 base units: 79 billion of a token with 18 decimals). */
const NO_LIMIT = 1n << 96n;
const named = (selectors: string[]) => selectors.map(s => (TOKEN_FUNCTIONS[s] ? `${TOKEN_FUNCTIONS[s]} (${s})` : NATIVE[s] ? `${NATIVE[s].name} (${s})` : s)).join(', ');
/**
 * An allowlist entry that bounds little: a function on any contract; a contract it may call in any way, or one of
 * whose token functions it may call, with no limit in force (a token: everything held of it). A limit counts only
 * where the allowlist runs before execution under the list's entity (it then takes transfer and approve alone on
 * that token), and isn't a figure no balance reaches.
 */
const wide = (e: Allowed, enforced: boolean): boolean => {
  if (ZERO_ADDRESS.test(e.target)) return !!e.selectors?.length;
  const limited = enforced && e.limit !== null && e.limit < NO_LIMIT;
  return !limited && (e.selectors === null || e.selectors.some(s => !!TOKEN_FUNCTIONS[s]));
};
const entry = (a: Allowed, enforced = true) => `${ZERO_ADDRESS.test(a.target) ? `${a.selectors?.length ? named(a.selectors) : 'no function'} on any contract` : `calls to ${a.target}${a.selectors ? ` (${a.selectors.length ? named(a.selectors) : 'no function'})` : ' (any function)'}`}${a.limit !== null ? `, its transfers and approvals up to ${a.limit} base units in all${enforced ? '' : ' (a limit nothing enforces: no allowlist runs before execution for this list)'}` : ''}`;
/** The entity ID at the head of a module's data (each one's first word), or null where the module's own decoder refuses it. */
const head = (data: string): number | null => (data.length >= 66 && /^0x0{56}/.test(data) ? parseInt(data.slice(58, 66), 16) : null);
const passkeyName = (x: bigint) => `a passkey (public key x ${`0x${x.toString(16)}`.slice(0, 12)}…)`;

/** A change to what one of Alchemy's modules keeps for the account that calls it. */
export interface ModuleWrite {
  module: string;
  /** The entity it is kept under (none for the native limit's special paymasters, which are the account's). */
  entityId?: number;
  /** What is changed: 'key', 'time range', 'paymaster', 'native limit', 'allowlist'. */
  what: string;
  /** In words, after "it": "sets 0x… as the key …". */
  does: string;
  /** What that means for the account, as a sentence. */
  means: string;
  severity: 'danger' | 'caution' | 'info';
  /** A headline for a call that does only this. */
  title: string;
  /** The module refuses it: the call that hands it over fails. */
  refused?: true;
}
const KEY_MEANS = (e: number) => `whoever holds it can do whatever the validation under entity ${e} may, if the account has one of that module there (on a Modular Account that isn't semi-modular, its owner key is such a validation, mostly under entity 0)`;
const LIMIT_MEANS = (e: number) => `it changes the limits of whichever validation has a hook of that module under entity ${e}, widening them if the new ones are wider (the old aren't read here)`;
const KINDS: Record<string, string> = { [SINGLE_SIGNER]: 'key', [WEBAUTHN]: 'key', ...LIMIT_NAMES };
const ALL_SETTERS = new Set(Object.values(SETTERS).flat()), BACK = [...MODULAR_ACCOUNT_OWN];
/**
 * What an allowlist entry lets a key held to the list reach besides contracts: a module that keeps the account's keys
 * or limits (any call from the account changes what it keeps), or the account itself. Null for an entry that doesn't.
 */
function escapes(e: Allowed, account?: string): string | null {
  const some = (fns: string[]) => e.selectors === null || e.selectors.some(s => fns.includes(s));
  if (ZERO_ADDRESS.test(e.target)) return !e.selectors?.length ? null : e.selectors.some(s => ALL_SETTERS.has(s)) ? "the modules that keep the account's keys and limits" : e.selectors.some(s => BACK.includes(s)) ? 'the account itself' : null;
  if (SETTERS[e.target]) return some(SETTERS[e.target]) ? `${MODULAR_ACCOUNT_MODULES[e.target]} itself` : null;
  return account !== undefined && e.target === account.toLowerCase() && some(BACK) ? 'the account itself' : null;
}
const ESCAPES = (to: string[]) => `it admits calls to ${[...new Set(to)].join(' and ')}: a key held to the list can then change its own limits, or who holds the account's keys`;
/** Data that reaches a module for an entity, but doesn't read here (Solidity's decoder takes encodings this one refuses): told for where it lands. */
function unreadWrite(module: string, how: 'install' | 'uninstall', id: number): ModuleWrite {
  const name = MODULAR_ACCOUNT_MODULES[module], what = KINDS[module];
  return { module, entityId: id, what, severity: 'danger', title: `Change the ${what} kept for entity ${id}, with data that isn't read`,
    does: `${how === 'install' ? 'sets' : 'clears'} something of the ${what} ${name} keeps for entity ${id}, in data that doesn't read here (the module's own decoder may take it)`,
    means: what === 'key' ? KEY_MEANS(id) : `what it changes isn't known: it may widen the limits of whichever validation has a hook of that module under entity ${id}` };
}
const refusedWrite = (module: string, what: string, id: number, why: string): ModuleWrite => ({ module, entityId: id, what, severity: 'info', refused: true, title: `Change the ${what} kept for entity ${id}: refused by the module`,
  does: `asks ${MODULAR_ACCOUNT_MODULES[module]} for ${why}, which the module refuses`, means: 'the call fails, and nothing changes' });
/**
 * What a module does with install or uninstall data (onInstall, onUninstall), for the entity the data names. Null
 * for a module that isn't one of Alchemy's, or data with no entity ID at its head (the module's decoder refuses
 * that, and the call that hands it over fails). `account`: the account it is kept for, where known.
 */
function moduleData(module: string, how: 'install' | 'uninstall', data: string, account?: string): ModuleWrite | null {
  const name = MODULAR_ACCOUNT_MODULES[module];
  if (!name) return null;
  const id = head(data);
  if (id === null) return null;
  try {
    if (how === 'uninstall') {
      // (Each onUninstall reads the entity ID alone; the allowlist's reads the entries to remove too.)
      if (module === SINGLE_SIGNER || module === WEBAUTHN) return { module, entityId: id, what: 'key', severity: 'danger', title: `Clear the key ${name} keeps for entity ${id}`, does: `clears the key ${name} keeps for entity ${id}`,
        means: `a validation of that module under entity ${id} is left with no key, and nothing can act through it until one is set: if it is the account's owner key and no other validation is global, the account is locked` };
      if (module === TIME_RANGE) return { module, entityId: id, what: 'time range', severity: 'danger', title: `Clear the time range kept for entity ${id}`, does: `clears the time range ${name} keeps for entity ${id}`,
        means: `a key held to that time range by a hook under entity ${id} is no longer: its user operations have no end date (its direct calls are refused)` };
      if (module === PAYMASTER_GUARD) return { module, entityId: id, what: 'paymaster', severity: 'caution', title: `Clear the paymaster kept for entity ${id}`, does: `clears the paymaster ${name} keeps for entity ${id}`, means: `user operations of a key with a hook of that module under entity ${id} are then refused` };
      if (module === NATIVE_LIMIT) return { module, entityId: id, what: 'native limit', severity: 'caution', title: `Clear the native limit kept for entity ${id}`, does: `sets the native limit ${name} keeps for entity ${id} to zero`, means: `a key with a hook of that module under entity ${id} can send no coin and pay no gas of its own` };
      const [, inputs] = decodeAbiParameters(INPUTS, data as Hex);
      // (Removing a token's entry clears its limit too: where a function on any contract still admits the token, nothing counts it.)
      const anywhere = inputs.filter(i => ZERO_ADDRESS.test(i.target)).flatMap(i => i.selectors), targets = inputs.filter(i => !ZERO_ADDRESS.test(i.target)).map(i => i.target.toLowerCase());
      return { module, entityId: id, what: 'allowlist', severity: 'caution', title: `Remove entries from the allowlist kept for entity ${id}`,
        does: `removes from the allowlist ${name} keeps for entity ${id}: ${[targets.length ? `calls to ${targets.slice(0, 6).join(', ')}${targets.length > 6 ? ` and ${targets.length - 6} more` : ''}` : '', anywhere.length ? `${named(anywhere.map(s => s.toLowerCase()))} on any contract` : ''].filter(Boolean).join('; ') || 'nothing'}`,
        means: `a key held to that list can no longer make those calls; a token removed loses its limit with its entry, so where the list still admits it another way (a function on any contract), nothing counts what is sent` };
    }
    if (module === SINGLE_SIGNER) {
      const [, signer] = decodeAbiParameters(parseAbiParameters('uint32, address'), data as Hex), key = signer.toLowerCase();
      if (ZERO_ADDRESS.test(key)) return moduleData(module, 'uninstall', data);
      return { module, entityId: id, what: 'key', severity: 'danger', title: `Set ${shortAddress(key)} as the key ${name} keeps for entity ${id}`, does: `sets ${key} as the key ${name} keeps for entity ${id}`, means: KEY_MEANS(id) };
    }
    if (module === WEBAUTHN) {
      const [, x] = decodeAbiParameters(parseAbiParameters('uint32, uint256, uint256'), data as Hex);
      return { module, entityId: id, what: 'key', severity: 'danger', title: `Set a passkey as the key ${name} keeps for entity ${id}`, does: `sets ${passkeyName(x)} as the key ${name} keeps for entity ${id}`, means: KEY_MEANS(id) };
    }
    if (module === TIME_RANGE) {
      const [, until, after] = decodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), data as Hex);
      // (setTimeRange refuses a range with no time in it; an end of 0 with a start is no end.)
      if (until === 0 ? after === 0 : until <= after) return refusedWrite(module, 'time range', id, 'a time range with no time in it');
      const endless = until === 0 || until > LAST, range = [after ? `from ${formatTimestamp(after * 1000)}` : '', endless ? 'with no end' : `until ${formatTimestamp(until * 1000)}`].filter(Boolean).join(' ');
      return { module, entityId: id, what: 'time range', severity: endless ? 'danger' : 'caution', title: `Set the time range kept for entity ${id} (${range})`, does: `sets the time range ${name} keeps for entity ${id}: ${range}`,
        means: endless ? `a key held to a time range by a hook under entity ${id} has no end date from then on` : LIMIT_MEANS(id) };
    }
    if (module === PAYMASTER_GUARD) {
      const [, paymaster] = decodeAbiParameters(parseAbiParameters('uint32, address'), data as Hex);
      if (ZERO_ADDRESS.test(paymaster)) return refusedWrite(module, 'paymaster', id, 'the zero address as a paymaster');
      return { module, entityId: id, what: 'paymaster', severity: 'caution', title: `Set the paymaster kept for entity ${id}`, does: `sets ${paymaster.toLowerCase()} as the paymaster ${name} keeps for entity ${id}`, means: LIMIT_MEANS(id) };
    }
    if (module === NATIVE_LIMIT) {
      const [, limit] = decodeAbiParameters(parseAbiParameters('uint32, uint256'), data as Hex), none = limit >= NO_LIMIT;
      return { module, entityId: id, what: 'native limit', severity: none ? 'danger' : 'caution', title: `Set the native limit kept for entity ${id}`, does: `sets the native limit ${name} keeps for entity ${id} to ${limit} wei${none ? ', more than any account holds' : ''}`,
        means: none ? `a key held to a native limit by a hook under entity ${id} is held to none from then on` : LIMIT_MEANS(id) };
    }
    const [, inputs] = decodeAbiParameters(INPUTS, data as Hex);
    const entries: Allowed[] = inputs.map(i => { const wildcard = ZERO_ADDRESS.test(i.target); return { target: i.target.toLowerCase(), selectors: wildcard || i.hasSelectorAllowlist ? i.selectors.map(s => s.toLowerCase()) : null, limit: !wildcard && i.hasERC20SpendLimit ? i.erc20SpendLimit : null }; });
    const open = entries.some(e => wide(e, true)), out = entries.map(e => escapes(e, account)).filter((x): x is string => x !== null);
    // (An entry replaces the target's flags: a token the list already limits loses its limit unless it is named with one again.)
    const unlimits = entries.some(e => !ZERO_ADDRESS.test(e.target) && e.limit === null);
    return { module, entityId: id, what: 'allowlist', severity: open || out.length ? 'danger' : 'caution', title: `Add to the allowlist kept for entity ${id}`,
      does: `adds to the allowlist ${name} keeps for entity ${id}: ${entries.slice(0, 8).map(e => entry(e)).join('; ') || 'nothing'}${entries.length > 8 ? `; and ${entries.length - 8} more` : ''}`,
      means: `a key held to that list by a hook under entity ${id} can make those calls too${open ? ', and what is added is wide: a function on any contract, or a contract with no limit, which for a token is everything the account holds of it' : ''}${out.length ? `; ${ESCAPES(out)}` : ''}${unlimits ? '; a contract named here with no token limit loses a limit the list had for it' : ''}` };
  } catch { return unreadWrite(module, how, id); }
}
/**
 * A call to one of Alchemy's modules that changes what it keeps for the caller (a setter, or onInstall and
 * onUninstall themselves, which anyone may call for their own account). Null for any other call. `account`: the
 * caller, where known.
 */
export function moduleCall(to: string, data: string, account?: string): ModuleWrite | null {
  const module = to.toLowerCase(), name = MODULAR_ACCOUNT_MODULES[module], selector = data.slice(0, 10).toLowerCase(), args = `0x${data.slice(10)}` as Hex;
  if (!name || !SETTERS[module].includes(selector)) return null;
  try {
    if (selector === ON_INSTALL || selector === ON_UNINSTALL) return moduleData(module, selector === ON_INSTALL ? 'install' : 'uninstall', decodeAbiParameters(parseAbiParameters('bytes'), args)[0], account);
    if (selector === TRANSFER_SIGNER || selector === TRANSFER_PASSKEY || selector === SET_TIME_RANGE || selector === NATIVE_UPDATE || selector === UPDATE_ALLOWLIST) return moduleData(module, 'install', args, account);
    if (selector === DELETE_ALLOWLIST) return moduleData(module, 'uninstall', args, account);
    if (selector === SPECIAL_PAYMASTER) {
      const [paymaster, allowed] = decodeAbiParameters(parseAbiParameters('address, bool'), args);
      return { module, what: 'native limit', severity: allowed ? 'info' : 'caution', title: `${allowed ? 'Count' : 'Stop counting'} a paymaster's gas against the account's native limits`, does: `${allowed ? 'has' : 'no longer has'} the gas of operations the paymaster ${paymaster.toLowerCase()} pays for count against the account's native limits`,
        means: allowed ? 'that paymaster is one the account repays, so what it pays is the account\'s spending' : 'operations through that paymaster no longer use up any key\'s native limit, though the account may still repay the paymaster for them' };
    }
    if (selector === TOKEN_LIMIT) {
      const [id, token, has, limit] = decodeAbiParameters(parseAbiParameters('uint32, address, bool, uint256'), args), none = !has || limit >= NO_LIMIT;
      return { module, entityId: id, what: 'allowlist', severity: none ? 'danger' : 'caution', title: has ? `Set a token limit kept for entity ${id}` : `Switch off a token limit kept for entity ${id}`,
        does: has ? `sets the limit for the token ${token.toLowerCase()} in the allowlist ${name} keeps for entity ${id} to ${limit} base units${none ? ', more than any supply' : ''}` : `switches off the limit for the token ${token.toLowerCase()} in the allowlist ${name} keeps for entity ${id}`,
        means: none ? `a key held to that list can then transfer and approve all the account holds of that token${has ? '' : ', and call its other listed functions'}` : LIMIT_MEANS(id) };
    }
    if (selector === SET_ADDRESS) {
      const [id, target, allowed, listed, limited] = decodeAbiParameters(parseAbiParameters('uint32, address, bool, bool, bool'), args), t = target.toLowerCase();
      // (Its functions, where listed, are those the module already keeps for it: not read, so any; and its token limit is on or off as said here.)
      const out = allowed ? escapes({ target: t, selectors: null, limit: null }, account) : null, open = allowed && (!listed || !limited);
      return { module, entityId: id, what: 'allowlist', severity: open || out ? 'danger' : 'caution', title: `${allowed ? 'Add a contract to' : 'Remove a contract from'} the allowlist kept for entity ${id}`,
        does: `${allowed ? 'adds' : 'removes'} ${t} ${allowed ? 'to' : 'from'} the allowlist ${name} keeps for entity ${id}${allowed ? (listed ? ' (the functions the list already has for it, which aren\'t read here)' : ' (any function)') : ''}${allowed ? (limited ? ', with its token limit on' : ', with no token limit') : ''}`,
        means: allowed ? `a key held to that list by a hook under entity ${id} can call it${!listed ? ' in any way' : ''}${limited ? '' : ', with no token limit: a limit it had there is switched off, and for a token that is everything the account holds of it'}${out ? `; ${ESCAPES([out])}` : ''}` : `a key held to that list can no longer call it, unless a function on any contract still admits the call` };
    }
    const [id, target, selected, allowed] = decodeAbiParameters(parseAbiParameters('uint32, address, bytes4, bool'), args);
    const any = ZERO_ADDRESS.test(target), fn = selected.toLowerCase(), out = allowed ? escapes({ target: target.toLowerCase(), selectors: [fn], limit: null }, account) : null, open = allowed && (any || !!TOKEN_FUNCTIONS[fn]);
    return { module, entityId: id, what: 'allowlist', severity: open || out ? 'danger' : 'caution', title: `${allowed ? 'Allow' : 'Disallow'} a function in the allowlist kept for entity ${id}`,
      does: `${allowed ? 'allows' : 'disallows'} ${named([fn])} on ${any ? 'any contract' : target.toLowerCase()} in the allowlist ${name} keeps for entity ${id}`,
      means: allowed ? `a key held to that list by a hook under entity ${id} can make that call${any ? ' to any contract' : ''}${out ? `; ${ESCAPES([out])}` : ''}` : 'a key held to that list can no longer make that call' };
  } catch {
    // A setter whose arguments don't read here: its first is the entity (all but the special paymaster's), which says where it lands.
    const id = selector === SPECIAL_PAYMASTER || selector === ON_INSTALL || selector === ON_UNINSTALL ? null : head(args);
    return id === null ? null : unreadWrite(module, selector === DELETE_ALLOWLIST ? 'uninstall' : 'install', id);
  }
}

// ── What the account already has ──────────────────────────────────────────────────────────────────────────────────

/** What the account keeps under a validation's entity (ModularAccountView.getValidationData): nothing, where all are empty. */
export interface ValidationState {
  flags: number; selectors: string[]; validationHooks: string[]; executionHooks: string[];
  /** Only part of it is known (what an earlier call of the same batch installs, on an account whose own state wasn't read): it has at least this. */
  atLeast?: true;
}
const present = (s: ValidationState | undefined): s is ValidationState => !!s && (s.flags !== 0 || s.selectors.length > 0 || s.validationHooks.length > 0 || s.executionHooks.length > 0);
/**
 * The read of the account that one of its own functions is previewed with, as calldata for it: getValidationData for
 * the entity an installValidation adds to or an uninstallValidation removes (through executeWithRuntimeValidation
 * too). Null for a call that needs none.
 */
export function modularAccountQuery(data: string, depth = 0): Hex | null {
  try {
    const call = decodeFunctionData({ abi: ACCOUNT, data: data as Hex });
    if (call.functionName === 'executeWithRuntimeValidation') return depth >= MAX_WRAPPERS ? null : modularAccountQuery(call.args[0], depth + 1);
    if (call.functionName === 'installValidation' && call.args[0].length === 52) return encodeFunctionData({ abi: VIEW, functionName: 'getValidationData', args: [call.args[0].slice(0, 50) as Hex] });
    if (call.functionName === 'uninstallValidation') return encodeFunctionData({ abi: VIEW, functionName: 'getValidationData', args: [call.args[0]] });
  } catch { /* not one of them */ }
  return null;
}
/** The address a direct-call validation the call installs is for (entity ID 0xffffffff: the config's "module"), or null. */
export function directCallAddress(data: string, depth = 0): string | null {
  try {
    const call = decodeFunctionData({ abi: ACCOUNT, data: data as Hex });
    if (call.functionName === 'executeWithRuntimeValidation') return depth >= MAX_WRAPPERS ? null : directCallAddress(call.args[0], depth + 1);
    return call.functionName === 'installValidation' && call.args[0].length === 52 && call.args[0].slice(42, 50).toLowerCase() === 'ffffffff' ? call.args[0].slice(0, 42).toLowerCase() : null;
  } catch { return null; }
}
/** The validation a query asks for, as the account keeps it: under its entity ID alone, or a direct caller's address (ValidationLocatorLib). */
export function validationSlot(query: string): string {
  const fn = query.slice(10, 58).toLowerCase(), entity = fn.slice(40, 48);
  return entity === 'ffffffff' ? `direct:${fn.slice(0, 40)}` : `entity:${entity}`;
}
/**
 * What the account has under that entity once the call has run, given what it had (`before`; undefined where that
 * wasn't read): an install adds its flags, functions and hooks, a removal leaves nothing. For a batch, where a later
 * call meets what an earlier one left.
 */
export function modularAccountAfter(data: string, before: ValidationState | undefined, depth = 0): ValidationState | undefined {
  try {
    const call = decodeFunctionData({ abi: ACCOUNT, data: data as Hex });
    if (call.functionName === 'executeWithRuntimeValidation') return depth >= MAX_WRAPPERS ? before : modularAccountAfter(call.args[0], before, depth + 1);
    if (call.functionName === 'uninstallValidation') return { flags: 0, selectors: [], validationHooks: [], executionHooks: [] };
    if (call.functionName !== 'installValidation' || call.args[0].length !== 52) return before;
    const [config, selectors, , hooks] = call.args, configs = hooks.filter(h => h.length >= 52).map(h => h.slice(0, 52).toLowerCase());
    return { flags: parseInt(config.slice(50, 52), 16), selectors: [...new Set([...(before?.selectors ?? []), ...selectors.map(x => x.toLowerCase())])],
      validationHooks: [...(before?.validationHooks ?? []), ...configs.filter(h => parseInt(h.slice(50, 52), 16) & 1)], executionHooks: [...(before?.executionHooks ?? []), ...configs.filter(h => !(parseInt(h.slice(50, 52), 16) & 1))],
      ...((!before || before.atLeast) && { atLeast: true as const }) };
  } catch { return before; }
}
/** Its answer, read (undefined for one that doesn't read: the state is then not known). */
export function modularAccountAnswer(result: unknown): ValidationState | undefined {
  if (typeof result !== 'string' || result.length < 66) return undefined;
  try {
    const [d] = decodeAbiParameters(parseAbiParameters('(uint8 validationFlags, bytes25[] validationHooks, bytes25[] executionHooks, bytes4[] selectors)'), result as Hex);
    return { flags: d.validationFlags, selectors: d.selectors.map(s => s.toLowerCase()), validationHooks: d.validationHooks.map(h => h.toLowerCase()), executionHooks: d.executionHooks.map(h => h.toLowerCase()) };
  } catch { return undefined; }
}

// ── installValidation ─────────────────────────────────────────────────────────────────────────────────────────────

type Budget = { limit: bigint; gas: boolean; value: boolean };
/** A validation as installValidation's arguments describe it, with what the account already has under its entity. */
export interface ValidationInstall {
  module: string; entityId: number;
  /** Any of the account's own functions, and installed ones that allow it. */
  global: boolean;
  /** It validates user operations; it signs for the account (ERC-1271). */
  userOp: boolean; signs: boolean;
  /** The account functions it is given (with `global`, besides every one of the account's own): those the account's validation there already has, too. */
  selectors: string[];
  /** Whose it is, where its install data sets that for the entity installed: a key's address, or a passkey's public key. */
  signer?: string; passkey?: { x: bigint; y: bigint };
  /**
   * Its install data names another entity than the one installed. The module keeps the key under the data's entity:
   * it becomes the key of that validation, if the account has one there, and the one installed is given none.
   */
  rekeys?: { entityId: number; signer?: string; passkey?: { x: bigint; y: bigint } };
  /**
   * Settings its hooks' data writes that aren't this validation's alone: under another entity than its own (every hook
   * of that module under that entity runs on them, another validation's too: by convention, those of the validation
   * under that entity), or under an entity none of its hooks of that module runs with. `runs`: one of its hooks does.
   */
  rewrites: { module: string; entityId: number; runs: boolean }[];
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
  /** Modules that aren't read, handed install data: the validation's own, or a hook's. */
  handed: string[];
  /** Its hooks that run, by kind (those the validation already has too). */
  hooks: { validation: number; before: number };
  /** Limits of Alchemy's modules this message doesn't set, or whose data doesn't read: whatever the account keeps there, and why it isn't known. */
  unread: { what: string; why: string }[];
  /** A direct-call validation (entity ID 0xffffffff): the "module" is an address that may call the account itself. */
  direct: boolean;
  /** …and that address has code (undefined where it wasn't read): a contract's callers have its rights, and anyone at all if it answers calls it doesn't know. */
  directContract?: boolean;
  /** The owner key's own validation on a semi-modular account (entity 0, no module): the hooks are added to it. */
  owner: boolean;
  /** The validation the account already has under this entity (or, `atLeast`, what an earlier call of the batch gives it), which this adds to: what it was, and the functions and hooks it keeps. */
  onto?: { global: boolean; signs: boolean; userOp: boolean; selectors: string[]; hooks: number };
  /** What the account has under this entity wasn't read: if it has a validation there, this adds to it. */
  unseen: boolean;
  /** Its allowlist admits calls back into the account that change it (the account itself as a target, or such a function on any contract). */
  wayBack: boolean;
  /** It has the account only through executeWithRuntimeValidation, which the account checks with itself as the caller when it calls itself: the owner key's authority on an EIP-7702 account. */
  runtime: boolean;
  /** …on an account whose code wasn't read: it has the account if that is an EIP-7702 account. */
  runtimeUnsure: boolean;
  /** Its allowlist admits calls to the AllowlistModule itself, where it can add to its own list: the list doesn't hold it. */
  relists: boolean;
  /** It can call the modules that keep the account's keys: the key of another validation there is its to replace. */
  reKeys: boolean;
  /** Limits set here that it can lift itself, by calling the module that keeps them (or, with the account's own functions, by installing a key without them). */
  lifts: string[];
  /** It can run performCreate with nothing reading it: a contract made with any of the account's native coin. */
  creates: boolean;
  /** …through a call back into the account, where the native limit doesn't count what is sent. */
  createsUncounted: boolean;
  /** Functions it is given that the allowlist doesn't read and nothing stops (not the account's own). */
  unchecked: string[];
  /** The account refuses the install as it is, and why. */
  reverts?: string;
  /** What it can do: take the account over, send any call, only allowlisted calls, only functions named, or nothing read. */
  scope: 'account' | 'any-call' | 'allowlisted' | 'functions' | 'none';
  /** Something of it wasn't read: whose key, a hook, a limit, what the account already has there. */
  partial: boolean;
}

/** Data that reaches a module's storage for an entity, but doesn't read here. */
const UNREADABLE = Symbol('unreadable');
/**
 * installValidation's arguments, read (throws on a config or hook too short to be one). `on.account`: the account
 * they are for, where known: an allowlist entry that names it is a call back into the account. `on.runs`: the code
 * it runs. `on.existing`: what the account has under the entity now (left out where it wasn't read).
 *
 * A module keeps what its install data sets under the entity ID in that data, and a hook runs with the entity ID in
 * its own config: a limit is in force only where the two agree, or another hook's data in the same call set it for
 * that entity (the allowlist's two hooks, its list in one). Otherwise the hook runs on whatever the account already
 * keeps there (not read), and the data changes another entity's settings. The account installs the hooks in order,
 * then the validation: a later hook's data replaces an earlier one's for the same entity (an allowlist's entries add
 * up, and a function once listed for a target stays listed).
 */
export function readValidationInstall(config: Hex, selectors: readonly Hex[], installData: Hex, hooks: readonly Hex[], on: { account?: string; runs?: string; existing?: ValidationState; directContract?: boolean } = {}): ValidationInstall {
  if (config.length !== 52) throw new Error('validationConfig is not 25 bytes');
  const module = config.slice(0, 42).toLowerCase(), entityId = parseInt(config.slice(42, 50), 16), flags = parseInt(config.slice(50, 52), 16);
  const v: ValidationInstall = { module, entityId, global: !!(flags & 4), signs: !!(flags & 2), userOp: !!(flags & 1), selectors: [...new Set(selectors.map(s => s.toLowerCase()))], rewrites: [], paymasters: [], native: [],
    allowlistExecutes: false, limitsEnforced: false, unknownHooks: [], handed: [], hooks: { validation: 0, before: 0 }, unread: [], direct: entityId === 0xffffffff, owner: false, unseen: on.existing === undefined || !!on.existing.atLeast, wayBack: false, runtime: false, runtimeUnsure: false, relists: false, reKeys: false, lifts: [],
    creates: false, createsUncounted: false, unchecked: [], scope: 'none', partial: false };
  if (selectors.length !== v.selectors.length) v.reverts = 'it names a function twice';
  if (v.direct && on.directContract !== undefined) v.directContract = on.directContract;
  const semi = on.runs !== undefined && on.runs !== FULLY_MODULAR && !!MODULAR_ACCOUNTS_V2[on.runs];
  // (A semi-modular account keeps entity 0 for its owner key, and refuses a module installed there.)
  if (entityId === 0 && !ZERO_ADDRESS.test(module) && semi) v.reverts = 'a semi-modular account keeps entity 0 for its owner key, and takes no module there';
  // (Install data for an address with no module's interface, the zero address among them, is refused.)
  if (ZERO_ADDRESS.test(module) && installData.length > 2) v.reverts = 'it hands install data to the zero address';
  // (A module that isn't read is handed its install data all the same: what it does with it isn't known.)
  if (installData.length > 2 && !MODULAR_ACCOUNT_MODULES[module] && !v.direct && !ZERO_ADDRESS.test(module)) v.handed.push(module);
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
  type Hook = { module: string; entityId: number; kind: 'validation' | 'before' | 'never'; kept?: true };
  const list: Hook[] = [], set = new Map<string, unknown>(), every = new Map<string, string[]>(), garbled = new Set<string>(), configs = new Set<string>();
  const at = (m: string, e: number) => `${m}:${e}`;
  const kindOf = (f: number): Hook['kind'] => (f & 1 ? 'validation' : f & 4 ? 'before' : 'never');
  // What the account's validation under this entity already has stays: its functions, and its hooks, which run on
  // whatever their modules keep for them (not read here), or on what this message sets there.
  const had = present(on.existing) ? on.existing : undefined;
  if (had) {
    v.onto = { global: !!(had.flags & 4), signs: !!(had.flags & 2), userOp: !!(had.flags & 1), selectors: had.selectors, hooks: had.validationHooks.length + had.executionHooks.length };
    if (v.selectors.some(s => had.selectors.includes(s))) v.reverts = 'it names a function the validation already has';
    v.selectors = [...new Set([...had.selectors, ...v.selectors])];
    for (const h of [...had.validationHooks, ...had.executionHooks]) {
      if (h.length !== 52) continue;
      configs.add(h);
      list.push({ module: h.slice(0, 42), entityId: parseInt(h.slice(42, 50), 16), kind: kindOf(parseInt(h.slice(50, 52), 16)), kept: true });
    }
  }
  for (const hook of hooks) {
    if (hook.length < 52) throw new Error('a hook shorter than its config');
    const m = hook.slice(0, 42).toLowerCase(), f = parseInt(hook.slice(50, 52), 16), data = `0x${hook.slice(52)}` as Hex, own = hook.slice(0, 52).toLowerCase();
    if (configs.has(own)) v.reverts = had ? 'it names a hook the validation already has, or names one twice' : 'it names a hook twice';
    configs.add(own);
    // (An execution hook runs before the call only with its "pre" bit: one with neither bit never runs.)
    const kind = kindOf(f);
    list.push({ module: m, entityId: parseInt(hook.slice(42, 50), 16), kind });
    if (data.length <= 2) continue;
    // (A module that isn't read is handed the data all the same, whether its hook runs or not.)
    if (!LIMIT_MODULES.has(m)) { if (!v.handed.includes(m)) v.handed.push(m); continue; }
    try {
      if (m === TIME_RANGE) {
        const [id, until, after] = decodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), data);
        // (setTimeRange refuses a range with no time in it.)
        if (until === 0 ? after === 0 : until <= after) v.reverts = 'its time range has no time in it';
        set.set(at(m, id), { until, after });
      } else if (m === PAYMASTER_GUARD) {
        const [id, paymaster] = decodeAbiParameters(parseAbiParameters('uint32, address'), data);
        if (ZERO_ADDRESS.test(paymaster)) v.reverts = 'its paymaster is the zero address';
        set.set(at(m, id), paymaster.toLowerCase());
      } else if (m === NATIVE_LIMIT) { const [id, limit] = decodeAbiParameters(parseAbiParameters('uint32, uint256'), data); set.set(at(m, id), limit); }
      else {
        const [id, inputs] = decodeAbiParameters(INPUTS, data);
        if (set.get(at(m, id)) === UNREADABLE) continue;
        const entries = (set.get(at(m, id)) as Allowed[] | undefined) ?? [];
        for (const i of inputs) {
          const target = i.target.toLowerCase(), wildcard = ZERO_ADDRESS.test(target), earlier = entries.findIndex(e => e.target === target);
          if (earlier >= 0) entries.splice(earlier, 1);
          // A target's flags and limit are the latest input's. Its functions add up, and stay listed in the module
          // while the target is switched to "any function" and back: every one named for it with the flag set counts.
          const seen = every.get(`${id}:${target}`) ?? [];
          if (wildcard || i.hasSelectorAllowlist) for (const s of i.selectors) if (!seen.includes(s.toLowerCase())) seen.push(s.toLowerCase());
          every.set(`${id}:${target}`, seen);
          entries.push({ target, selectors: wildcard || i.hasSelectorAllowlist ? [...seen] : null, limit: !wildcard && i.hasERC20SpendLimit ? i.erc20SpendLimit : null });
        }
        set.set(at(m, id), entries);
      }
    } catch {
      // Data that doesn't read here may still read for the module (Solidity's decoder takes encodings this one
      // refuses): what it sets isn't known, but where is, from its first word. With no entity ID there, the module's
      // decoder refuses it too, and the install fails.
      const id = head(data);
      if (id === null) { garbled.add(m); v.reverts = "a hook's install data isn't its module's"; } else set.set(at(m, id), UNREADABLE);
    }
  }
  // What each hook runs on: what this call set for its own entity, if anything (data that didn't read: not known).
  const lost = (h: Hook) => garbled.has(h.module) || set.get(at(h.module, h.entityId)) === UNREADABLE;
  const kept = <T,>(h: Hook): T | undefined => (lost(h) ? undefined : set.get(at(h.module, h.entityId)) as T | undefined);
  const of = (m: string, kind: Hook['kind']) => list.filter(h => h.module === m && h.kind === kind);
  const unset = (h: Hook, why?: string) => {
    const what = `the ${LIMIT_NAMES[h.module]} the account already keeps for entity ${h.entityId}`;
    if (!v.unread.some(u => u.what === what)) v.unread.push({ what, why: why ?? (lost(h) ? "this message's data for it doesn't read" : h.kept ? 'a hook the validation already has, which this message sets nothing for' : 'this message sets none there') });
  };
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
  // An allowlist a hook the validation already has runs on is the entries its module keeps, with any this message
  // adds: not read, so not a list to count on.
  const whole = (h: Hook) => (h.kept ? undefined : kept<Allowed[]>(h));
  const checks = of(ALLOWLIST, 'validation'), before = of(ALLOWLIST, 'before'), read = checks.find(h => whole(h));
  for (const h of checks) if (!whole(h)) unset(h, h.kept && kept<Allowed[]>(h) ? 'a list the validation already has, which this message adds to' : undefined);
  if (read) { v.allowlist = whole(read)!; v.limitsEnforced = before.some(h => h.entityId === read.entityId); }
  v.allowlistExecutes = before.length > 0;
  for (const h of list) if (!LIMIT_MODULES.has(h.module) && h.kind !== 'never' && !v.unknownHooks.includes(h.module)) v.unknownHooks.push(h.module);
  // What the data sets is the validation's own only under its own entity ID, with a hook of its that runs on it: a
  // module keeps one setting per entity for the account, and every hook of that module under that entity runs on it,
  // whichever validation it belongs to.
  for (const k of set.keys()) {
    const [m, e] = k.split(':'), runs = list.some(h => h.module === m && h.entityId === Number(e) && h.kind !== 'never');
    if (!runs || Number(e) !== entityId) v.rewrites.push({ module: m, entityId: Number(e), runs });
  }
  v.hooks = { validation: list.filter(h => h.kind === 'validation').length, before: list.filter(h => h.kind === 'before').length };
  const known = v.direct || (!!MODULAR_ACCOUNT_MODULES[module] && (!!v.signer || !!v.passkey));

  // A semi-modular account's owner key: the hooks are added to its own validation, and nothing else of this is used
  // (its flags and functions aren't read for the owner key). A fully modular account has no such validation.
  if (ZERO_ADDRESS.test(module) && entityId === 0 && on.runs !== FULLY_MODULAR) {
    v.owner = true;
    v.partial = v.unknownHooks.length > 0 || v.unread.length > 0 || v.handed.length > 0 || v.unseen;
    return v;
  }

  // What it can do. `may`: the account functions it can be the validation for. The allowlist's validation hook reads
  // execute and executeBatch alone, and lets every other function through: only installed before execution too does
  // it turn those away.
  const mine = on.account?.toLowerCase() ?? '';
  const may = (s: string) => v.selectors.includes(s) || (v.global && !!NATIVE[s]);
  const batch = may(EXECUTE_BATCH), sends = batch || may(EXECUTE);
  // Whether the list lets a call to `target` through, for one of `fns` (a target listed is checked against its own
  // functions alone; one not listed, against the functions allowed on any contract). No list read: nothing stops it.
  const admits = (rules: Allowed[] | undefined, target: string, fns: string[]) => {
    if (!rules) return true;
    const own = rules.find(e => e.target === target);
    return own ? own.selectors === null || own.selectors.some(s => fns.includes(s)) : rules.some(e => ZERO_ADDRESS.test(e.target) && !!e.selectors?.some(s => fns.includes(s)));
  };
  // A list that admits calls to the AllowlistModule itself is the key's to add to: it bounds nothing.
  let rules = v.allowlist;
  if (rules && sends && admits(rules, ALLOWLIST, SETTERS[ALLOWLIST])) { v.relists = true; rules = undefined; }
  // An admin function as the call itself (not where an allowlist runs before execution), or reached through a batch
  // back into the account, where the list admits it.
  const outer = ADMIN.some(may) && !v.allowlistExecutes;
  const back = batch && ADMIN.some(f => may(f) && admits(rules, mine, [f]));
  // executeWithRuntimeValidation called by the account itself is checked with the account as the caller: the owner
  // key's authority on an EIP-7702 account. The account calls itself in a batch, where the list admits it; in a user
  // operation that comes through executeUserOp (the account runs the operation's call on itself); when the key calls
  // executeWithRuntimeValidation around executeWithRuntimeValidation (the outer is checked for the key, and the
  // account then makes the inner call itself); and in a deferred action the key signs. None needs the user-operation
  // flag. The allowlist's validation hook reads none of them (it reads execute and executeBatch); before execution it
  // refuses each, as it does every function but those two. An account whose code isn't read may be such an account.
  const selfChecked = may(RUNTIME) && (!v.allowlistExecutes || (batch && admits(rules, mine, [RUNTIME]))) && !outer && !back;
  const owned = selfChecked && on.runs === DELEGATE;
  v.runtime = owned;
  v.runtimeUnsure = selfChecked && on.runs === undefined;
  v.wayBack = !!v.allowlist && !outer && back;
  v.scope = outer || back || owned ? 'account' : sends ? (rules ? 'allowlisted' : 'any-call') : v.selectors.length ? 'functions' : 'none';
  const open = v.scope === 'account' || v.scope === 'any-call';
  // performCreate: as the call itself (the native limit counts what it sends, where it runs before execution), or
  // through a batch back into the account (no hook of the validation runs then: nothing counts it).
  v.createsUncounted = !open && batch && may(CREATE) && admits(rules, mine, [CREATE]);
  v.creates = !open && ((may(CREATE) && !v.allowlistExecutes) || v.createsUncounted);
  v.unchecked = v.allowlistExecutes ? [] : v.selectors.filter(s => !NATIVE[s]);
  // The modules themselves as targets: what each keeps for the account is the key's to change.
  const reaches = (m: string) => v.scope === 'account' || (sends && admits(rules, m, SETTERS[m]));
  if ((v.until !== undefined || v.after !== undefined) && reaches(TIME_RANGE)) v.lifts.push('time range');
  if (v.paymasters.length && reaches(PAYMASTER_GUARD)) v.lifts.push('paymaster');
  if (v.native.length && reaches(NATIVE_LIMIT)) v.lifts.push('native limit');
  v.reKeys = v.scope !== 'account' && sends && (admits(rules, SINGLE_SIGNER, SETTERS[SINGLE_SIGNER]) || admits(rules, WEBAUTHN, SETTERS[WEBAUTHN]));
  v.partial = !known || v.unknownHooks.length > 0 || v.unread.length > 0 || v.handed.length > 0 || v.unseen || (v.direct && v.directContract === undefined);
  return v;
}

const words = (selectors: string[]) => selectors.map(s => NATIVE[s]?.name ?? s).join(', ');
/** A warning's text after its prefix ("Call 2: "), or with none, starting with a capital. */
const sentence = (p: string) => (text: string) => (p ? `${p}${text}` : `${text[0].toUpperCase()}${text.slice(1)}`);
/** When a validation's time range lets it act, in words ('' with none). */
export function validationWindow(v: ValidationInstall): string {
  const from = v.after ? `from ${formatTimestamp(v.after * 1000)}` : '', to = v.until !== undefined ? `until ${formatTimestamp(v.until * 1000)}` : '';
  return [from, to].filter(Boolean).join(' ');
}
/**
 * What installing the validation gives, as details under `label`, and its warning (b.also, so that several in one
 * batch are each told). `whose`: 'your account', or a short address. Returns the headline.
 */
export function describeValidationInstall(v: ValidationInstall, b: PreviewBuilder, p: string, chainId: number, whose: string, now: number, label = 'Installs'): string {
  const native = CHAINS[chainId]?.nativeSymbol ?? 'native', decimals = CHAINS[chainId]?.nativeDecimals ?? 18;
  const say = sentence(p), yours = whose === 'your account';
  const moduleName = MODULAR_ACCOUNT_MODULES[v.module];
  const keyOf = (k: { signer?: string; passkey?: { x: bigint; y: bigint } }) => (k.signer ? `the key ${k.signer}` : passkeyName(k.passkey!.x));
  const set = !!v.signer || !!v.passkey;
  const coin = (amount: bigint) => `${formatUnits(amount, decimals)} ${native}`;
  const window = validationWindow(v), expired = v.until !== undefined && v.until * 1000 <= now;
  const valueBudget = v.native.filter(x => x.value);
  const limits: string[] = [];
  if (window) limits.push(`only ${window}${expired ? ' (already past)' : ''}`);
  for (const paymaster of v.paymasters) limits.push(`user operations only through the paymaster ${paymaster}`);
  for (const x of v.native) limits.push(x.gas && x.value ? `at most ${coin(x.limit)} in what its calls send and the gas it pays itself` : x.value ? `at most ${coin(x.limit)} in what its calls send (the gas it pays isn't counted)` : `at most ${coin(x.limit)} in the gas of user operations it pays for itself (what its calls send isn't counted)`);
  if (v.allowlist) {
    const any = v.allowlist.filter(a => ZERO_ADDRESS.test(a.target)), targets = v.allowlist.filter(a => !ZERO_ADDRESS.test(a.target));
    for (const a of targets.slice(0, 12)) limits.push(entry(a, v.limitsEnforced));
    if (targets.length > 12) limits.push(`calls to ${targets.length - 12} more contracts`);
    for (const a of any) limits.push(entry(a));
    if (!v.allowlist.length) limits.push('calls to no contract (an empty allowlist)');
    // (The module adds entries to those it keeps: any left there from an earlier use of the entity stand too.)
    limits.push('with any entries the module already keeps for that entity of the account (not read)');
  }
  for (const u of v.unread) limits.push(`${u.what}: not read (${u.why})`);
  for (const h of v.unknownHooks) limits.push(`whatever the hook ${h}, which this previewer doesn't know, refuses`);
  for (const h of v.handed) limits.push(`install data handed to the module ${h}, which isn't read`);
  if (v.rekeys) b.also('danger', 'modular_account_rekeys', say(`its install data sets ${keyOf(v.rekeys)} for entity ${v.rekeys.entityId}, not for the validation it installs (entity ${v.entityId}): if ${yours ? 'your account has' : `${whose} has`} a validation of ${moduleName} under entity ${v.rekeys.entityId}, that key replaces its key and can do whatever that validation may, which this message doesn't say. The validation installed is given no key here.`));
  const stray = v.rewrites.filter(r => !r.runs), shared = v.rewrites.filter(r => r.runs), setting = (r: { module: string; entityId: number }) => `the ${LIMIT_NAMES[r.module]} for entity ${r.entityId}`;
  if (stray.length) b.also('danger', 'modular_account_rewrites', say(`its hooks' data also sets ${stray.map(setting).join(' and ')}, which no hook of this validation runs with: it changes another validation's limits, if the account has one that does, and limits nothing here.`));
  // (A module keeps one setting per entity for the account: a hook here under another entity than the validation's own shares it with every hook of that module under that entity.)
  if (shared.length) b.also('danger', 'modular_account_rewrites', say(`its hooks' data sets ${shared.map(setting).join(' and ')}, not under this validation's own entity (${v.direct ? 'a direct-call validation has none' : v.entityId}): a module keeps one setting per entity for the account, and every hook of that module under that entity runs on it, another validation's too (by convention, the hooks of the validation under that entity). It changes that validation's limits, if the account has one, as well as this one's.`));
  if (v.reverts) b.also('info', 'modular_account_install_refused', say(`as it is, the account refuses this install (${v.reverts}), and nothing changes: what is shown is what it asks for.`));

  const handedText = `its install data is handed to ${v.handed.length === 1 ? `the module ${v.handed[0]}` : `${v.handed.length} modules`}, which this previewer doesn't read: what ${v.handed.length === 1 ? 'it does' : 'they do'} with it isn't known, and if the account uses ${v.handed.length === 1 ? 'that module' : 'one of them'} elsewhere, it may change what the module keeps for it.`;
  // A semi-modular account's owner key: hooks added to its own validation.
  if (v.owner) {
    b.detail(label, `hooks on the owner key's own validation (a semi-modular account keeps it under entity 0, with no module)`);
    b.detail(`${label}: limits`, limits.length ? limits.join('; ') : 'none');
    if (v.handed.length) b.also('caution', 'modular_account_handed', say(handedText));
    // (Hooks it already has count too: with none at all, the install changes nothing the owner key is held to.)
    const added = v.hooks.validation + v.hooks.before;
    if (!added) { b.also('info', 'modular_account_inert', say(`names the validation of ${yours ? 'your' : "the account's"} owner key itself (a semi-modular account keeps it under entity 0, with no module) and adds no hook to it: nothing changes for the owner key.`)); return `Install nothing on the owner key of ${whose}`; }
    b.also('caution', 'modular_account_owner_hooks', say(`adds ${added === 1 ? 'a hook' : `${added} hooks`} to the validation of ${yours ? 'your' : "the account's"} owner key itself (a semi-modular account keeps it under entity 0, with no module): from then on user operations signed with the owner key, and what they run, are held to ${added === 1 ? 'it' : 'them'}${limits.length ? `: ${limits.join('; ')}` : ''}.${expired ? ' With a time range already past, the owner key can send none.' : ''}${v.hooks.validation ? ' Its deferred actions stop too: the account takes none signed by a validation that has a validation hook.' : ''} A call sent straight from the owner key isn't held to ${added === 1 ? 'it' : 'them'}, and can remove ${added === 1 ? 'it' : 'them'}. On an account that isn't semi-modular this installs nothing usable.`));
    return `Add limits to the owner key of ${whose}`;
  }

  const onto = v.onto, entity = v.direct ? `the direct-call validation of ${shortAddress(v.module)}` : `the validation under entity ${v.entityId}`;
  const who = set ? keyOf(v) : v.direct ? `the address ${v.module}, calling the account itself` : moduleName ? `whatever key ${moduleName} already keeps for entity ${v.entityId} (this message sets none for it)` : `whatever the module ${v.module} accepts`;
  const holder = v.signer ? `whoever holds the key ${shortAddress(v.signer)}` : v.passkey ? 'whoever holds that passkey' : v.direct ? (v.directContract ? `whoever can make the contract ${shortAddress(v.module)} call the account` : `whoever controls the address ${shortAddress(v.module)}`) : moduleName ? `whoever holds the key ${moduleName} already keeps for entity ${v.entityId}, which this message doesn't say,` : `whoever the module ${shortAddress(v.module)}, which this previewer doesn't know, accepts`;
  b.detail(label, `${onto ? `onto ${entity}, which ${yours ? 'your account' : whose} already has: ` : ''}${v.direct ? `a direct-call validation for ${who}` : `a validation for ${who} (${moduleName ?? `module ${v.module}, not known here`}, entity ${v.entityId})`}`, v.module);
  const added = onto ? v.selectors.filter(s => !onto.selectors.includes(s)) : [];
  const functions = `${v.global ? `any function of the account${v.selectors.length ? ` (and ${words(v.selectors)})` : ''}` : v.selectors.length ? words(v.selectors) : 'none'}${onto && onto.selectors.length ? ` (${added.length ? `${words(added)} added to those it has` : 'those it already has'})` : ''}`;
  b.detail(`${label}: functions`, functions);
  // (A passkey makes no call of its own: WebAuthnValidationModule's validateRuntime refuses every caller. A key's is taken from that key alone.)
  const direct = v.direct ? 'direct calls from that address' : v.module === SINGLE_SIGNER ? 'direct calls from that key' : v.module === WEBAUTHN ? '' : 'direct calls, where its module takes the caller';
  const ways = [v.userOp && !v.direct ? 'user operations' : '', direct, v.signs && !v.direct ? `signatures for ${whose} (ERC-1271)` : ''].filter(Boolean);
  b.detail(`${label}: used through`, ways.join(', ') || 'nothing');
  b.detail(`${label}: limits`, limits.length ? limits.join('; ') : 'none');

  // A time range holds only a key that can't lift it (one already past holds any key: it can no longer act to).
  const bound = !v.lifts.includes('time range') || expired, when = window && bound ? ` ${window}` : '';
  const stops = [...v.unknownHooks.map(h => ({ what: `the hook ${shortAddress(h)}`, why: "this previewer doesn't know it" })), ...v.unread];
  const unread = stops.length ? `, unless ${stops.length === 1 ? `${stops[0].what} stops it (${stops[0].why}: not read here)` : `one of ${stops.length} limits this message doesn't show stops it (not read here)`}` : '';
  const its = yours ? 'you trust with all of the account' : 'its owner trusts with all of it';
  const lifted = v.lifts.map(l => (l === 'time range' ? `its time range, ${window}` : l === 'native limit' ? `its ${native} limit` : 'its paymaster')).join('; ');
  const others = `replace the key of any other validation the account has in ${MODULAR_ACCOUNT_MODULES[SINGLE_SIGNER]} or its passkey module, and act as that one (the owner key of a Modular Account that isn't semi-modular is such a key)`;
  // The validation is one the account already has: said first.
  if (onto) {
    const lost = [onto.global && !v.global ? 'is no longer global (it could run any function of the account)' : '', onto.userOp && !v.userOp ? 'no longer validates user operations' : '', onto.signs && !v.signs ? 'no longer signs for the account' : ''].filter(Boolean);
    b.also(set || lost.length ? 'danger' : 'caution', 'modular_account_changes_validation', say(`${yours ? 'your account' : whose} already has ${entity}, and this changes that one rather than installing another: it keeps its ${onto.selectors.length ? `functions (${words(onto.selectors)})` : 'functions'} and its ${onto.hooks} hook${onto.hooks === 1 ? '' : 's'}, and takes the flags here${set ? `. Its key is replaced by ${keyOf(v)}: whoever holds that gets everything the validation may do, and its present key holder loses it` : ''}${lost.length ? `. It ${lost.join(', ')}: if nothing else of the account can do that, it is lost with it (an account whose only global validation this is can no longer change its keys)` : ''}.`));
  }
  if (expired) b.also('info', 'modular_account_validation_expired', say(`its time range ended ${formatTimestamp(v.until! * 1000)}: it can no longer send operations or calls.`));
  if (v.scope === 'account') {
    // How it gets there, where that isn't by running one of the account's own functions as the call itself.
    const wrapped = "executeWithRuntimeValidation, which the account checks with itself as the caller when the call comes from the account (an operation through executeUserOp, or a batch back into the account): on an EIP-7702 account the account is its own owner key, and the call inside runs with the owner key's authority";
    const how = v.runtime ? (v.allowlist ? ` Its allowlist doesn't stop that: no allowlist reads ${wrapped}.` : ` It gets there through ${wrapped}.`)
      : !v.wayBack ? '' : v.relists ? " Its allowlist doesn't stop that: it admits calls to the AllowlistModule itself, where the key can add to its own list." : " Its allowlist doesn't stop that: it admits calls back into the account that change it.";
    b.also('danger', 'modular_account_full_control', say(`${holder} can do anything with ${whose}${when}${unread}: send any transaction from it, install other keys on it, replace its code.${how}${v.lifts.length && !expired ? ` The limits set here (${lifted}) don't hold it: with that reach it can lift them, or install a key without them.` : ''} Sign this only for a key that is yours, or an app ${its}.`));
  } else if (v.scope === 'any-call') {
    b.also('danger', 'modular_account_any_call', say(`${holder} can send any transaction from ${whose}${when}${unread}: move everything it holds, and approve others to.${v.relists ? " Its allowlist doesn't hold it: the list admits calls to the AllowlistModule itself, where the key can add to its own list." : ''} That includes calls to the modules that keep the account's keys and limits: it can ${v.lifts.length && !expired ? `lift the limits set here (${lifted}), and ` : ''}${others}. Sign this only for a key that is yours, or an app ${its}.`));
  } else if (v.scope === 'allowlisted') {
    const open = (v.allowlist ?? []).filter(a => wide(a, v.limitsEnforced)), anywhere = open.some(a => ZERO_ADDRESS.test(a.target));
    // (The allowlist reads a call's target and function, never the coin sent with it: only a native limit that runs before execution, and that the key can't lift, bounds that.)
    const bound = valueBudget.length > 0 && !v.lifts.includes('native limit'), least = valueBudget.reduce((m, x) => (x.limit < m ? x.limit : m), valueBudget[0]?.limit ?? 0n);
    const carried = bound ? ` What its calls send in ${native} is limited (${coin(least)}).` : ` Its calls can carry ${native} too, which nothing here limits: ${anywhere ? 'to any address' : 'to a listed target that takes it (an address with no code takes any call)'}, all the account holds.`;
    b.also(open.length ? 'danger' : 'caution', 'modular_account_allowlisted', say(`${holder} can make calls from ${whose}${when}, to what its allowlist names.${open.length ? ` The list is wide: it allows ${anywhere ? 'a function on any contract' : `${open.length === 1 ? 'a contract' : `${open.length} contracts`} to be called with no limit in force`}, which for a token is everything the account holds of it.` : ''}${v.limitsEnforced || !(v.allowlist ?? []).some(a => a.limit !== null) ? '' : ' No allowlist runs before execution for this list, so the token limits it names are not enforced.'}${carried}`));
    if (v.reKeys || v.lifts.length) b.also('danger', 'modular_account_reaches_modules', say(`its allowlist admits calls to the modules that keep the account's ${v.reKeys ? 'keys' : 'limits'}, and what a module keeps for the account, any call from the account can change: it can ${[v.lifts.length && !expired ? `lift the limits set here (${lifted})` : '', v.reKeys ? others : ''].filter(Boolean).join(', and ')}.`));
  } else if (v.scope === 'functions' && (v.selectors.some(x => !NATIVE[x]) || !v.creates)) b.also('caution', 'modular_account_functions', say(`${holder} can call ${words(v.selectors)} on ${whose}${when}${v.selectors.some(x => !NATIVE[x]) ? ": functions that aren't the account's own, whose effect isn't read here" : ''}.`));
  if (v.runtimeUnsure) b.also('danger', 'modular_account_runtime_route', say(`it can also run executeWithRuntimeValidation, which the account checks with itself as the caller when the call comes from the account (an operation through executeUserOp, or a batch back into the account). What ${whose} runs wasn't read: if it is an EIP-7702 account on Modular Account v2's code, the account is its own owner key, and this key then has all of the account${v.allowlist ? ', whatever its allowlist' : ''}.`));
  if (v.creates) b.also('danger', 'modular_account_creates', say(`it can also have ${whose} create contracts, with any of its ${native} sent to them (performCreate), which the allowlist doesn't read${v.createsUncounted ? `${valueBudget.length ? `, and which its ${native} limit doesn't count: reached through a batch back into the account, no hook of the validation runs` : ''}` : valueBudget.length ? ` (within its ${native} limit)` : ''}.`));
  if (v.scope === 'allowlisted' && v.unchecked.length) b.also('caution', 'modular_account_functions', say(`it can also call ${words(v.unchecked)} on ${whose}, which the allowlist doesn't read: functions that aren't the account's own, whose effect isn't read here.`));
  // (Beside full control it adds little; for a key otherwise held to a list, or to nothing, it is the way round.)
  if (v.signs) b.also(v.scope === 'account' || v.scope === 'any-call' ? 'caution' : 'danger', 'modular_account_signs', say(`it can also sign for ${whose} (ERC-1271): orders, permits and logins signed with it count as the account's. None of its limits covers a signature${window ? ', nor does its time range end that' : ''}.`));
  if (v.handed.length) b.also('caution', 'modular_account_handed', say(handedText));
  // A direct-call validation for a contract: the account takes the contract's own calls, whoever had it make them,
  // and, named in executeWithRuntimeValidation, asks the contract itself whether a caller is allowed (validateRuntime,
  // which has no answer to read: any call that doesn't fail is a yes).
  if (v.direct && v.directContract !== false && v.scope !== 'none') b.also(v.directContract ? 'danger' : 'caution', 'modular_account_direct_contract', say(`${v.directContract ? `the address it names, ${v.module}, is a contract` : `if the address it names, ${v.module}, is a contract (not read here)`}: its rights go to whoever can make that contract call the account (a contract that forwards anyone's calls: anyone), and, through executeWithRuntimeValidation, to anyone at all if the contract doesn't fail a call it doesn't know (a fallback).`));
  // What the account has under the entity wasn't read: a validation there would keep its functions and hooks.
  if (v.unseen && v.scope !== 'account') b.also('caution', 'modular_account_unseen', say(`what ${whose} already has under ${v.direct ? 'that direct-call validation' : `entity ${v.entityId}`} wasn't read: if it has a validation there, this changes that one. The key and flags here replace its own, and it keeps its functions and hooks, so the key here may be able to do more than is shown.`));
  else if (v.scope === 'none' && !v.signs && !v.rekeys && !v.rewrites.length && !onto && !v.handed.length) b.also('info', 'modular_account_inert', say(`it is given no function of the account and doesn't sign for it: as installed, it can do nothing.`));
  const what = set ? (v.signer ? `the key ${shortAddress(v.signer)}` : 'a passkey') : v.direct ? `a direct-call validation for ${shortAddress(v.module)}` : v.rekeys ? `a validation (its key set for entity ${v.rekeys.entityId} instead)` : `a validation (${moduleName ?? shortAddress(v.module)})`;
  const reach = v.scope === 'account' ? ', with full control' : v.scope === 'any-call' ? ', to send any transaction' : v.scope === 'allowlisted' ? ', for allowlisted calls' : '';
  const until = v.until !== undefined && bound ? ` until ${formatTimestamp(v.until * 1000)}` : '';
  return onto ? `${set ? `Replace the key of ${entity} of ${whose} with ${v.signer ? shortAddress(v.signer) : 'a passkey'}` : `Change ${entity} of ${whose}`}${reach}${until}` : `Install ${what} on ${whose}${reach}${until}`;
}

// ── The account's own functions ───────────────────────────────────────────────────────────────────────────────────

/** A module's data handed over by a removal or an execution module's install: what it changes, told (b.also). */
function tellWrite(w: ModuleWrite, b: PreviewBuilder, say: (text: string) => string, through: string, expected: boolean): void {
  if (expected) return;
  b.also(w.severity, w.what === 'key' ? 'modular_account_rekeys' : 'modular_account_rewrites', say(`${through} goes to ${MODULAR_ACCOUNT_MODULES[w.module]}, where it ${w.does.replace(MODULAR_ACCOUNT_MODULES[w.module], 'it')}: ${w.means}.`));
}
/** Who executeWithRuntimeValidation's authorization names (ValidationLocatorLib.loadFromSignature): the options byte, then the entity ID or a direct caller's address. */
function runtimeLocator(authorization: string): string {
  const short = 'no validation (its authorization is too short: the account refuses it)';
  if (authorization.length < 12) return short;
  const options = parseInt(authorization.slice(2, 4), 16), global = options & 1 ? ', named as global' : '';
  if (options & 4) return authorization.length < 44 ? short : `the direct-call validation of 0x${authorization.slice(4, 44).toLowerCase()}${global}`;
  const id = parseInt(authorization.slice(4, 12), 16);
  return id === 0 ? `the validation under entity 0 (a semi-modular account's owner key${global})` : `the validation under entity ${id}${global}`;
}

/** What modularAccountAdmin is told of the account and the call. */
export interface AdminContext {
  /** 'your account', or "the account 0x…". */
  whose?: string; now?: number;
  /** The account the call is for, and the code it runs, where read. */
  account?: string; runs?: string;
  /** What the account has under the entity the call names (modularAccountQuery's answer), where read. */
  existing?: ValidationState;
  /** The account makes the call on itself (a deferred action, a call to itself, a batch): not its owner or a key calling it. */
  self?: boolean;
  /** Set where something of the call wasn't read. */
  read?: { partial?: boolean };
  /** For a direct-call validation the call installs: whether the address it names has code, where read. */
  directContract?: boolean;
  /** How many executeWithRuntimeValidation wrappers this call is inside (the reading stops at four). */
  depth?: number;
}
/** Wrappers read one inside another: past these, the call inside is said to be unread (a chain cannot nest far either). */
const MAX_WRAPPERS = 4;
/**
 * One of Modular Account v2's own functions that changes who can act for the account, or creates a contract from it:
 * what it does, told as details and warnings (b.also: each of several is told), and its headline. Null for anything
 * else (execute and executeBatch are calls, read as calls are).
 */
export function modularAccountAdmin(data: Hex, b: PreviewBuilder, p: string, chainId: number, o: AdminContext = {}): string | null {
  let call;
  try { call = decodeFunctionData({ abi: ACCOUNT, data }); } catch { return null; }
  const whose = o.whose ?? 'your account', now = o.now ?? Date.now(), read = o.read, yours = whose === 'your account';
  const its = yours ? 'your' : `${whose}'s`, say = sentence(p), partial = () => { if (read) read.partial = true; };
  const native = CHAINS[chainId]?.nativeSymbol ?? 'native', coin = (amount: bigint) => `${formatUnits(amount, CHAINS[chainId]?.nativeDecimals ?? 18)} ${native}`;
  switch (call.functionName) {
    case 'installValidation': {
      const [config, selectors, installData, hooks] = call.args;
      try {
        const install = readValidationInstall(config, selectors, installData, hooks, { account: o.account, runs: o.runs, existing: o.existing, directContract: o.directContract });
        if (install.partial) partial();
        return describeValidationInstall(install, b, p, chainId, whose, now);
      } catch { return null; }
    }
    case 'uninstallValidation': {
      const [fn, uninstallData, hookData] = call.args, module = fn.slice(0, 42).toLowerCase(), entityId = parseInt(fn.slice(42, 50), 16), direct = entityId === 0xffffffff;
      const had = o.existing?.atLeast ? undefined : o.existing, there = present(had) || !!o.existing?.atLeast, name = MODULAR_ACCOUNT_MODULES[module] ?? (direct ? undefined : `module ${shortAddress(module)}`);
      // The account finds a validation by its entity ID alone, whatever module the call names: on a semi-modular
      // account entity 0 is the owner key's own validation, whose hooks are what a removal there takes away.
      const semi = o.runs !== undefined && o.runs !== FULLY_MODULAR && !!MODULAR_ACCOUNTS_V2[o.runs];
      const owner = entityId === 0 && (semi || (ZERO_ADDRESS.test(module) && o.runs !== FULLY_MODULAR));
      const which = direct ? `the direct-call validation of ${module}` : owner ? "the hooks on the owner key's own validation (entity 0)" : `the validation under entity ${entityId}`;
      const global = present(had) && !!(had.flags & 4), hookCount = present(had) ? had.validationHooks.length + had.executionHooks.length : 0;
      b.detail('Removes', `${which}${name && !owner ? ` (named with ${name})` : ''}${had && !there ? ': the account has none there' : present(had) ? `: ${global ? 'a global validation' : had.selectors.length ? `one for ${words(had.selectors)}` : 'one with no function'}, with ${hookCount} hook${hookCount === 1 ? '' : 's'}` : ''}`, module);
      // (With hook uninstall data given, the account takes exactly one for each hook the validation has, or refuses the removal.)
      const refused = present(had) || (had && !there) ? hookData.length > 0 && hookData.length !== hookCount : false;
      if (refused) b.also('info', 'modular_account_install_refused', say(`it gives ${hookData.length} hook uninstall data for the ${hookCount} hook${hookCount === 1 ? '' : 's'} the validation has: the account refuses it, and nothing is removed.`));
      else if (had && !there) b.also('info', 'modular_account_uninstall', say(`${whose} has nothing under ${direct ? 'that direct-call validation' : `entity ${entityId}`}: no validation is removed.`));
      else if (owner) b.also('info', 'modular_account_uninstall', say(`removes the hooks on the validation of ${its} owner key (a semi-modular account keeps it under entity 0): the owner key itself stays, no longer held to them.`));
      // (On an account that isn't semi-modular the owner is a validation like any other: with its only global one gone, nothing can change its keys or its code again.)
      else b.also(global ? (o.runs === FULLY_MODULAR ? 'danger' : 'caution') : 'info', 'modular_account_uninstall', say(`removes ${which} from ${whose}${global ? ', a global one (it can run any function of the account)' : ''}: the key behind it can no longer act for the account. If it is the only one the account has, and its owner key is disabled, nothing can act for it afterwards.${global && o.runs === FULLY_MODULAR ? " An account that isn't semi-modular has no owner key besides its validations: if this is its only global one, the account is locked." : ''}${entityId === 0 && !owner && o.runs === undefined ? " (On a semi-modular account entity 0 is the owner key's own validation: the removal takes its hooks away, and the key stays.)" : ''}`));
      // Its data is handed to onUninstall: the validation's to the module the call names (which the account doesn't
      // check against the validation removed), each hook's to that hook's module, for whatever entity the data names.
      if (uninstallData.length > 2 && !refused) {
        const w = moduleData(module, 'uninstall', uninstallData, o.account);
        // (The key of the validation removed is its own to clear; on a semi-modular account no module's key under entity 0 is used at all.)
        if (w) tellWrite(w, b, say, 'its uninstall data', w.what === 'key' && w.entityId === entityId && (!owner || semi));
        else { partial(); b.also('caution', 'modular_account_uninstall_data', say(`its uninstall data (${(uninstallData.length - 2) / 2} bytes) is handed to ${name ?? `the address ${shortAddress(module)}`}, and isn't read here.`)); }
      }
      const given = hookData.filter(d => d.length > 2).length;
      if (given && present(had) && !refused) {
        // (The account keeps the hooks newest first, and takes the data in that order: validation hooks, then execution hooks.)
        const order = [...[...had.validationHooks].reverse(), ...[...had.executionHooks].reverse()];
        for (const [i, d] of hookData.entries()) {
          if (d.length <= 2) continue;
          const m = order[i].slice(0, 42), e = parseInt(order[i].slice(42, 50), 16), w = moduleData(m, 'uninstall', d, o.account);
          // (Its own cleanup only under the validation's own entity: a module keeps one setting per entity for the
          // account, and a hook under another entity shares it with every hook of that module there.)
          if (w) tellWrite(w, b, say, `the uninstall data for its hook ${i + 1} (entity ${e})`, w.entityId === e && e === entityId);
          else { partial(); b.also('caution', 'modular_account_uninstall_data', say(`the uninstall data for its hook ${i + 1} is handed to ${MODULAR_ACCOUNT_MODULES[m] ?? `the module ${shortAddress(m)}`}, and isn't read here.`)); }
        }
      } else if (given && !refused) {
        partial();
        const ids = [...new Set(hookData.map(d => head(d)).filter((x): x is number => x !== null))];
        b.also('caution', 'modular_account_uninstall_data', say(`it hands uninstall data to the validation's ${given === 1 ? 'hook' : `${given} hooks`}${ids.length ? `, naming ${ids.length === 1 ? `entity ${ids[0]}` : `entities ${ids.join(', ')}`}` : ''}: which modules take it wasn't read, and each clears what it keeps for the entity named, whichever validation uses that.`));
      }
      if (!had) { partial(); b.also('caution', 'modular_account_unseen', say(`what ${whose} has under ${direct ? 'that direct-call validation' : `entity ${entityId}`} wasn't read${o.existing?.atLeast ? ' (but for what an earlier call of this batch installs there)' : ''}: what this removes isn't shown.`)); }
      return owner ? `Remove the hooks on the owner key of ${whose}` : `Remove a validation from ${whose}`;
    }
    case 'updateFallbackSignerData': {
      const [signer, disabled] = call.args;
      // (An EIP-7702 account's own private key sends transactions as the account whatever its fallback signer: msg.sender is then the account itself.)
      const eoa = o.runs === DELEGATE ? " The account's own private key still sends transactions as the account: this changes who signs its user operations and signatures." : '';
      if (disabled) { b.also('danger', 'modular_account_owner', say(`disables ${its} owner key (its fallback signer): from then on only the validations installed on it can act for it${eoa ? ' through user operations and signatures.' : ', and with none, nothing can.'}${eoa}`)); return `Disable ${its} owner key`; }
      b.detail('New owner key', signer.toLowerCase());
      b.also('danger', 'modular_account_owner', say(`makes ${signer.toLowerCase()} the owner key of ${whose} (its fallback signer), in place of the one it has: whoever holds that key controls the account and everything in it.${eoa}`));
      return `Make ${shortAddress(signer)} the owner key of ${whose}`;
    }
    case 'upgradeToAndCall': {
      const [implementation, init] = call.args;
      b.detail('New code', implementation.toLowerCase());
      // (SemiModularAccount7702 refuses it: an EIP-7702 account's code is changed by a new delegation.)
      if (o.runs === DELEGATE) { b.also('info', 'modular_account_upgrade', say(`asks ${whose} to replace its code with ${implementation.toLowerCase()}'s, which an EIP-7702 account on this code refuses (its code changes with a new delegation instead): the call fails.`)); return `Replace the code of ${whose} (${shortAddress(implementation)}): refused by this account`; }
      b.also('danger', 'modular_account_upgrade', say(`replaces the code ${whose} runs with ${implementation.toLowerCase()}'s${init.length > 2 ? `, and runs a call in it (${init.slice(0, 10)})` : ''}: that code decides from then on who controls the account and what it does.`));
      return `Replace the code of ${whose} (${shortAddress(implementation)})`;
    }
    case 'installExecution': {
      const [module, manifest, installData] = call.args, m = module.toLowerCase(), open = manifest.executionFunctions.filter(f => f.skipRuntimeValidation), global = manifest.executionFunctions.filter(f => f.allowGlobalValidation);
      const known = MODULAR_ACCOUNT_MODULES[m], w = installData.length > 2 ? moduleData(m, 'install', installData, o.account) : null;
      // (The account refuses the zero address as a module.)
      if (ZERO_ADDRESS.test(m)) { b.also('info', 'modular_account_install_refused', say(`names the zero address as the module to install: ${whose} refuses it, and nothing changes.`)); return `Install a module on ${whose}: refused by the account`; }
      if (!known || (installData.length > 2 && !w)) partial();   // (the module's own code isn't read, or its data)
      b.detail('Installs', `the module ${known ? `${known} (${m})` : m}: ${manifest.executionFunctions.length} function${manifest.executionFunctions.length === 1 ? '' : 's'} (${manifest.executionFunctions.map(f => f.executionSelector).slice(0, 8).join(', ') || 'none'}${manifest.executionFunctions.length > 8 ? ', …' : ''}), ${manifest.executionHooks.length} hook${manifest.executionHooks.length === 1 ? '' : 's'}`, m);
      const handed = installData.length > 2 && !w ? ` Its install data (${(installData.length - 2) / 2} bytes) is handed to the module, and isn't read here.` : '';
      b.also(open.length ? 'danger' : 'caution', 'modular_account_install_execution', say(`installs the module ${known ?? m} on ${whose}${known ? '' : ", which this previewer doesn't read"}: ${manifest.executionFunctions.length ? `calls to ${manifest.executionFunctions.length === 1 ? 'its function' : `its ${manifest.executionFunctions.length} functions`} on the account are handed to it` : 'it adds no function'}${manifest.executionHooks.length ? `, and it runs around ${manifest.executionHooks.length === 1 ? 'a function' : `${manifest.executionHooks.length} functions`} of the account as a hook` : ''}.${open.length ? ` ${open.length === 1 ? 'One of them' : `${open.length} of them`} can be called by anyone (no validation).` : ''}${global.length ? ` ${global.length === 1 ? 'One' : `${global.length}`} can be run by any global validation.` : ''}${handed}`));
      // A function of the account's own named as one to skip validation for: the account doesn't refuse the name, and
      // then takes that function's calls from anyone (_checkPermittedCallerAndAssociatedHooks reads the flag for
      // whatever is called). The module isn't handed those calls: the account's own function runs.
      // (executeWithRuntimeValidation isn't one of them: it checks its own caller, and the flag changes nothing of it.)
      const own = open.map(f => f.executionSelector.toLowerCase()).filter(x => NATIVE[x] && x !== RUNTIME).map(x => ({ ...NATIVE[x], sends: x === EXECUTE || x === EXECUTE_BATCH, creates: x === CREATE }));
      const can = [own.some(f => f.sends) ? 'send any transaction from it' : '', own.some(f => f.creates) ? 'have it create contracts with any of its coin' : '', own.some(f => f.admin) ? 'change who controls it' : ''].filter(Boolean);
      if (own.length) b.also('danger', 'modular_account_public_function', say(`its manifest names ${own.map(f => f.name).join(', ')}, ${own.length === 1 ? "one of the account's own functions, as one that needs" : "functions of the account's own, as ones that need"} no validation: from then on anyone can call ${own.length === 1 ? 'it' : 'them'} on ${whose}, and so ${can.join(', and ')}.`));
      // Its install data goes to the module's onInstall, for whatever entity it names: one of Alchemy's modules sets
      // a key or a limit there as it would for a validation.
      if (w) tellWrite(w, b, say, 'its install data', false);
      return own.length ? `Open ${own.map(f => f.name).join(', ')} on ${whose} to anyone, through a module install` : w ? `${w.title} of ${whose}, through a module install` : `Install a module on ${whose} (${shortAddress(module)})`;
    }
    case 'uninstallExecution': {
      const [module, , uninstallData] = call.args, m = module.toLowerCase(), w = uninstallData.length > 2 ? moduleData(m, 'uninstall', uninstallData, o.account) : null;
      b.detail('Removes', `the module ${MODULAR_ACCOUNT_MODULES[m] ? `${MODULAR_ACCOUNT_MODULES[m]} (${m})` : m}`, m);
      b.also('info', 'modular_account_uninstall', say(`removes the module ${MODULAR_ACCOUNT_MODULES[m] ?? m} from ${whose}, with the functions and hooks it added.`));
      if (w) tellWrite(w, b, say, 'its uninstall data', false);
      else if (uninstallData.length > 2) { partial(); b.also('caution', 'modular_account_uninstall_data', say(`its uninstall data (${(uninstallData.length - 2) / 2} bytes) is handed to the module, and isn't read here.`)); }
      return w ? `${w.title} of ${whose}, through a module removal` : `Remove a module from ${whose}`;
    }
    case 'performCreate': {
      const [value, initCode, isCreate2, salt] = call.args;
      partial();   // (the init code isn't read)
      b.detail('Creates', `a contract from ${(initCode.length - 2) / 2} bytes of init code${isCreate2 ? ` (CREATE2, salt ${salt})` : ''}${value > 0n ? `, sending it ${coin(value)}` : ''}`);
      b.also(value > 0n ? 'danger' : 'caution', 'modular_account_create', say(`has ${whose} create a contract${value > 0n ? ` and send it ${coin(value)}` : ''}: its init code, which isn't read here, runs as the new contract${value > 0n ? ", and what becomes of the coin is that code's to decide" : ''}.`));
      return `Create a contract from ${whose}${value > 0n ? `, sending it ${coin(value)}` : ''}`;
    }
    case 'executeWithRuntimeValidation': {
      const [inner, authorization] = call.args, selector = inner.slice(0, 10).toLowerCase(), by = runtimeLocator(authorization);
      if (!MODULAR_ACCOUNT_OWN.has(selector)) return null;
      const depth = (o.depth ?? 0) + 1;
      let title = depth > MAX_WRAPPERS ? null : modularAccountAdmin(inner, b, p, chainId, { ...o, depth });
      if (!title) {
        // One of the account's own functions, with arguments that don't read: not shown, and said to be what it is.
        partial();
        b.also('danger', 'modular_account_unread', say(`runs one of the account's own functions that change who controls it (${NATIVE[selector]?.name ?? selector}), with arguments that couldn't be read: what it installs or changes can't be shown, and it may be full control of the account.`));
        title = `Run ${NATIVE[selector]?.name ?? selector} on ${whose}, which isn't read`;
      }
      describeRuntimeWrapper(b, p, by, !!o.self);
      return `${title} (through executeWithRuntimeValidation)`;
    }
  }
  return null;
}

/** executeWithRuntimeValidation's two arguments (the call the account runs on itself, and who is to validate it), or null. */
export function runtimeWrapped(data: string): { inner: Hex; by: string } | null {
  try {
    const call = decodeFunctionData({ abi: ACCOUNT, data: data as Hex });
    return call.functionName === 'executeWithRuntimeValidation' ? { inner: call.args[0].toLowerCase() as Hex, by: runtimeLocator(call.args[1]) } : null;
  } catch { return null; }
}
/** What the wrapper means for the call inside it, told. `self`: the account makes the call on itself. */
export function describeRuntimeWrapper(b: PreviewBuilder, p: string, by: string, self: boolean): void {
  b.detail('Through', `executeWithRuntimeValidation, checked by ${by}`);
  b.also('caution', 'modular_account_runtime_call', sentence(p)(`it is wrapped in executeWithRuntimeValidation: the account runs the call inside only if the validation its authorization names takes the caller for its key, and then with that validation's authority: here ${by}. ${self
    ? 'The caller is the account itself: an EIP-7702 account on this code is its own owner key, and runs it with full authority; another account refuses it, unless a validation of its was set to take the account itself.'
    : 'Sent by anyone that validation doesn\'t take, it fails.'}`));
}
