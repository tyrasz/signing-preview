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
// What a validation limited to execute and executeBatch can't do: call back into the account (execute to the account
// itself reverts, and each call of a batch into the account must be a function the validation may run).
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
/** A validation as installValidation's arguments describe it. */
export interface ValidationInstall {
  module: string; entityId: number;
  /** Any of the account's own functions, and installed ones that allow it. */
  global: boolean;
  /** It validates user operations; it signs for the account (ERC-1271). */
  userOp: boolean; signs: boolean;
  /** The account functions it is given (with `global`, besides every one of the account's own). */
  selectors: string[];
  /** Whose it is: a key's address, a passkey's public key, or neither read (another module, or data that doesn't decode). */
  signer?: string; passkey?: { x: bigint; y: bigint };
  /** Its hooks' limits, where Alchemy's modules set them. */
  until?: number; after?: number; paymaster?: string; nativeLimit?: bigint;
  allowlist?: Allowed[];
  /** The allowlist runs around execution too: other account functions revert, and token limits count. */
  allowlistExecutes?: boolean;
  /** Hooks of modules that aren't read (each can only refuse). */
  unknownHooks: string[];
  /** What it can do: take the account over, send any call, only allowlisted calls, only functions named, or nothing read. */
  scope: 'account' | 'any-call' | 'allowlisted' | 'functions' | 'none';
}

/** The last second a date holds (the year 9999): a validUntil past it is no end. */
const LAST = 253_402_300_799;
/** installValidation's arguments, read (throws on a config or hook too short to be one). */
export function readValidationInstall(config: Hex, selectors: readonly Hex[], installData: Hex, hooks: readonly Hex[]): ValidationInstall {
  if (config.length !== 52) throw new Error('validationConfig is not 25 bytes');
  const module = config.slice(0, 42).toLowerCase(), entityId = parseInt(config.slice(42, 50), 16), flags = parseInt(config.slice(50, 52), 16);
  const v: ValidationInstall = { module, entityId, global: !!(flags & 4), signs: !!(flags & 2), userOp: !!(flags & 1), selectors: selectors.map(s => s.toLowerCase()), unknownHooks: [], scope: 'none' };
  try {
    if (module === SINGLE_SIGNER) v.signer = decodeAbiParameters(parseAbiParameters('uint32, address'), installData)[1].toLowerCase();
    else if (module === WEBAUTHN) { const [, x, y] = decodeAbiParameters(parseAbiParameters('uint32, uint256, uint256'), installData); v.passkey = { x, y }; }
  } catch { /* its data doesn't decode: whose it is isn't read */ }
  for (const hook of hooks) {
    if (hook.length < 52) throw new Error('a hook shorter than its config');
    const at = hook.slice(0, 42).toLowerCase(), validation = !!(parseInt(hook.slice(50, 52), 16) & 1), data = `0x${hook.slice(52)}` as Hex;
    try {
      if (at === TIME_RANGE && validation) {
        const [, until, after] = decodeAbiParameters(parseAbiParameters('uint32, uint48, uint48'), data);
        // (Each hook's range holds: the narrowest of several. A validUntil of 0 is no end, as ERC-4337 has it.)
        if (until && until <= LAST) v.until = Math.min(v.until ?? Infinity, until);
        if (after) v.after = Math.max(v.after ?? 0, after);
      } else if (at === PAYMASTER_GUARD && validation) v.paymaster = decodeAbiParameters(parseAbiParameters('uint32, address'), data)[1].toLowerCase();
      else if (at === NATIVE_LIMIT) { const limit = decodeAbiParameters(parseAbiParameters('uint32, uint256'), data)[1]; v.nativeLimit = v.nativeLimit === undefined || limit < v.nativeLimit ? limit : v.nativeLimit; }
      else if (at === ALLOWLIST) {
        // (Installed twice, as a validation hook and an execution hook, with its data in one: the other's empty.)
        if (!validation) v.allowlistExecutes = true;
        if (data.length > 2) {
          const [, inputs] = decodeAbiParameters(parseAbiParameters('uint32, (address target, bool hasSelectorAllowlist, bool hasERC20SpendLimit, uint256 erc20SpendLimit, bytes4[] selectors)[]'), data);
          (v.allowlist ??= []).push(...inputs.map(i => ({ target: i.target.toLowerCase(), selectors: /^0x0{40}$/.test(i.target) || i.hasSelectorAllowlist ? i.selectors.map(s => s.toLowerCase()) : null, limit: i.hasERC20SpendLimit ? i.erc20SpendLimit : null })));
        } else v.allowlist ??= [];
      } else v.unknownHooks.push(at);
    } catch { v.unknownHooks.push(at); }
  }
  // An allowlist that checks validation (the hook that reads the calls' targets): without it the list limits nothing
  // a user operation or a direct call does.
  const listed = hooks.some(h => h.slice(0, 42).toLowerCase() === ALLOWLIST && !!(parseInt(h.slice(50, 52), 16) & 1));
  const admin = v.global || v.selectors.some(s => NATIVE[s]?.admin), sends = v.global || v.selectors.some(s => NATIVE[s]?.sends);
  v.scope = admin && !(listed && v.allowlistExecutes) ? 'account' : sends || admin ? (listed ? 'allowlisted' : 'any-call') : v.selectors.length ? 'functions' : 'none';
  if (!listed) delete v.allowlist;
  return v;
}

const words = (selectors: string[]) => selectors.map(s => NATIVE[s]?.name ?? s).join(', ');
/** The token functions an allowlist most often names. */
const TOKEN_FUNCTIONS: Record<string, string> = { '0xa9059cbb': 'transfer', '0x095ea7b3': 'approve', '0x23b872dd': 'transferFrom' };
const named = (selectors: string[]) => selectors.map(s => (TOKEN_FUNCTIONS[s] ? `${TOKEN_FUNCTIONS[s]} (${s})` : s)).join(', ');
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
  const say = sentence(p);
  const moduleName = MODULAR_ACCOUNT_MODULES[v.module];
  const who = v.signer ? `the key ${v.signer}` : v.passkey ? `a passkey (public key x ${`0x${v.passkey.x.toString(16)}`.slice(0, 12)}…)` : `whatever ${moduleName ?? `the module ${v.module}`} accepts`;
  const holder = v.signer ? `whoever holds the key ${shortAddress(v.signer)}` : v.passkey ? 'whoever holds that passkey' : moduleName ? `whoever ${moduleName} accepts` : `whoever the module ${shortAddress(v.module)}, which this previewer doesn't know, accepts`;
  b.detail(label, `a validation for ${who} (${moduleName ?? `module ${v.module}, not known here`}, entity ${v.entityId})`, v.module);
  const functions = v.global ? `any function of the account${v.selectors.length ? ` (and ${words(v.selectors)})` : ''}` : v.selectors.length ? words(v.selectors) : 'none';
  b.detail(`${label}: functions`, functions);
  const window = validationWindow(v), expired = v.until !== undefined && v.until * 1000 <= now;
  // (A passkey makes no call of its own: WebAuthnValidationModule's validateRuntime refuses every caller. A key's is taken from that key alone.)
  const direct = v.module === SINGLE_SIGNER ? 'direct calls from that key' : v.module === WEBAUTHN ? '' : 'direct calls, where its module takes the caller';
  const ways = [v.userOp ? 'user operations' : '', direct, v.signs ? `signatures for ${whose} (ERC-1271)` : ''].filter(Boolean);
  b.detail(`${label}: used through`, ways.join(', ') || 'nothing');
  const limits: string[] = [];
  if (window) limits.push(`only ${window}${expired ? ' (already past)' : ''}`);
  if (v.paymaster) limits.push(`user operations only through the paymaster ${v.paymaster}`);
  if (v.nativeLimit !== undefined) limits.push(`at most ${formatUnits(v.nativeLimit, decimals)} ${native} in what its calls send and the gas it pays itself`);
  if (v.allowlist) {
    const any = v.allowlist.filter(a => /^0x0{40}$/.test(a.target)), targets = v.allowlist.filter(a => !/^0x0{40}$/.test(a.target));
    for (const a of targets.slice(0, 12)) limits.push(`calls to ${a.target}${a.selectors ? ` (${a.selectors.length ? named(a.selectors) : 'no function'})` : ' (any function)'}${a.limit !== null ? `, its transfers and approvals up to ${a.limit} base units in all${v.allowlistExecutes ? '' : ' (a limit nothing enforces: the allowlist is not installed around execution)'}` : ''}`);
    if (targets.length > 12) limits.push(`calls to ${targets.length - 12} more contracts`);
    for (const a of any) limits.push(`${a.selectors?.length ? named(a.selectors) : 'no function'} on any contract`);
    if (!v.allowlist.length) limits.push('calls to no contract (an empty allowlist)');
  }
  for (const h of v.unknownHooks) limits.push(`whatever the hook ${h}, which this previewer doesn't know, refuses`);
  b.detail(`${label}: limits`, limits.length ? limits.join('; ') : 'none');

  const when = window ? ` ${window}` : '', unread = v.unknownHooks.length ? `, unless ${v.unknownHooks.length === 1 ? `the hook ${shortAddress(v.unknownHooks[0])}` : `one of ${v.unknownHooks.length} hooks`}, which this previewer can't read, stops it` : '';
  const spend = v.nativeLimit !== undefined ? ` Its ${native} is limited (${formatUnits(v.nativeLimit, decimals)} ${native}); tokens and approvals are not.` : '';
  const its = whose === 'your account' ? 'you trust with all of the account' : 'its owner trusts with all of it';
  if (expired) b.also('info', 'modular_account_validation_expired', say(`its time range ended ${formatTimestamp(v.until! * 1000)}: it can no longer send operations or calls.`));
  if (v.scope === 'account') b.also('danger', 'modular_account_full_control', say(`${holder} can do anything with ${whose}${when}${unread}: send any transaction from it, install other keys on it, replace its code.${spend} Sign this only for a key that is yours, or an app ${its}.`));
  else if (v.scope === 'any-call') b.also('danger', 'modular_account_any_call', say(`${holder} can send any transaction from ${whose}${when}${unread}: move everything it holds, and approve others to.${spend} Sign this only for a key that is yours, or an app ${its}.`));
  else if (v.scope === 'allowlisted') {
    // Open entries: a token (or any contract) every function of which is allowed with no limit, and functions allowed on every contract.
    const open = (v.allowlist ?? []).filter(a => (a.selectors === null && a.limit === null) || /^0x0{40}$/.test(a.target) && !!a.selectors?.length);
    b.also(open.length ? 'danger' : 'caution', 'modular_account_allowlisted', say(`${holder} can make calls from ${whose}${when}, to what its allowlist names.${open.length ? ` The list is wide: it allows ${open.some(a => /^0x0{40}$/.test(a.target)) ? 'a function on any contract' : `every function of ${open.length === 1 ? 'a contract' : `${open.length} contracts`}, with no limit`}, which for a token is everything the account holds of it.` : ''}${v.allowlistExecutes ? '' : ' The allowlist is not installed around execution, so the token limits it names are not enforced.'}`));
  } else if (v.scope === 'functions') b.also('caution', 'modular_account_functions', say(`${holder} can call ${words(v.selectors)} on ${whose}${when}: functions that aren't the account's own, whose effect isn't read here.`));
  // (Beside full control it adds little; for a key otherwise held to a list, or to nothing, it is the way round.)
  if (v.signs) b.also(v.scope === 'account' || v.scope === 'any-call' ? 'caution' : 'danger', 'modular_account_signs', say(`it can also sign for ${whose} (ERC-1271): orders, permits and logins signed with it count as the account's. None of its limits covers a signature${window ? ', nor does its time range end that' : ''}.`));
  if (v.scope === 'none' && !v.signs) b.also('info', 'modular_account_inert', say(`it is given no function of the account and doesn't sign for it: as installed, it can do nothing.`));
  return `Install ${v.signer ? `the key ${shortAddress(v.signer)}` : v.passkey ? 'a passkey' : `a validation (${moduleName ?? shortAddress(v.module)})`} on ${whose}${v.scope === 'account' ? ', with full control' : v.scope === 'any-call' ? ', to send any transaction' : v.scope === 'allowlisted' ? ', for allowlisted calls' : ''}${v.until !== undefined ? ` until ${formatTimestamp(v.until * 1000)}` : ''}`;
}

/**
 * One of Modular Account v2's own functions that changes who can act for the account: what it does, told as details
 * and warnings (b.also: each of several is told), and its headline. Null for anything else (execute and executeBatch
 * are calls, read as calls are).
 */
export function modularAccountAdmin(data: Hex, b: PreviewBuilder, p: string, chainId: number, whose = 'your account', now = Date.now()): string | null {
  let call;
  try { call = decodeFunctionData({ abi: ACCOUNT, data }); } catch { return null; }
  const its = whose === 'your account' ? 'your' : `${whose}'s`, say = sentence(p);
  switch (call.functionName) {
    case 'installValidation': {
      const [config, selectors, installData, hooks] = call.args;
      try { return describeValidationInstall(readValidationInstall(config, selectors, installData, hooks), b, p, chainId, whose, now); } catch { return null; }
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
