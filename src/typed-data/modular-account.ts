// Alchemy's Modular Account v2: the deferred action its owner signs (EIP-712), read from the account's verified
// source (ModularAccountBase, ValidationLocatorLib, SemiModularAccountBase; Sourcify, Arbitrum One):
//   DeferredAction(uint256 nonce,uint48 deadline,bytes call), domain EIP712Domain(uint256 chainId,address
//   verifyingContract): the chain and the account, no name or version.
// A user operation whose nonce carries the deferred-action flag has, at the head of its signature, the action's
// deadline and call and a signature over this message by a validation that signs for the account (a semi-modular
// account's owner key signs the message as it is: the account doesn't wrap it again). In validateUserOp the account
// checks that signature, runs `call` on itself, and only then validates the operation, with the validation its nonce
// names: which can be the one the call has just installed. That is how a session key is installed in the first
// operation it sends, and it is also why the message matters: the call is any call the signing validation may make
// (installValidation for a key of someone else's choosing, execute, an upgrade), and the operation that carries it
// needs no other signature of the owner's.
// - nonce: the user operation's whole nonce. Its key's low byte is the validation's options (1 global, 2 a deferred
//   action, 4 a direct-call validation, whose address is the 20 bytes above); otherwise the 4 bytes above are the
//   validation's entity ID. The low 64 bits are the sequence.
// - deadline: seconds; 0 is none. The account returns it as the operation's validUntil.
// Mined on Arbitrum One, Base, Ethereum, OP Mainnet, Polygon and BNB Chain (2026-11-29): 55 of 21,520 v0.7 operations
// had the flag in their nonce. The four read (Arbitrum One and Base) each carried installValidation of a
// SingleSignerValidationModule key, global, with a TimeRangeModule hook ending at the deadline: a key with full
// control of the account for some minutes.
import { toFunctionSelector, type Hex } from 'viem';
import { formatTimestamp, PreviewBuilder, sameAddress, shortAddress } from '../format.ts';
import { chainName } from '../chains.ts';
import { decodeTransaction, normalizeTransaction, previewTransaction } from '../evm/transaction.ts';
import { MODULAR_ACCOUNTS_V2, MODULAR_ACCOUNT_ADMIN, directCallAddress, isModularAccountProxy, modularAccountAdmin, modularAccountAnswer, modularAccountQuery, type ValidationState } from '../evm/modular-account.ts';
import type { ApprovalChange, AssetChange, Preview } from '../types.ts';
import { FAILS, TX_DETAILS, TX_ONLY } from './delegation.ts';
import { big, domainChainId, str, type TypedAdapter } from './common.ts';

const SHAPE = 'uint256 nonce,uint48 deadline,bytes call', DOMAIN = 'uint256 chainId,address verifyingContract';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/, BYTES = /^0x([0-9a-fA-F]{2})*$/;
const ERC1967_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
/** A semi-modular account's owner key and whether it is disabled: getFallbackSignerData() returns (address, bool). */
const FALLBACK_SIGNER = toFunctionSelector('function getFallbackSignerData()'), INSTALL_VALIDATION = toFunctionSelector('function installValidation(bytes25,bytes4[],bytes,bytes[])');

/** A Modular Account v2 nonce: the validation it names and its options (ValidationLocatorLib.loadFromNonce). */
export function modularAccountNonce(nonce: bigint): { sequence: bigint; global: boolean; deferred: boolean; direct?: string; entityId?: number } {
  const key = nonce >> 64n, options = Number(key & 0xffn), direct = !!(options & 4);
  return { sequence: nonce & ((1n << 64n) - 1n), global: !!(options & 1), deferred: !!(options & 2),
    ...(direct ? { direct: `0x${((key >> 8n) & ((1n << 160n) - 1n)).toString(16).padStart(40, '0')}` } : { entityId: Number((key >> 8n) & 0xffffffffn) }) };
}

export const deferredActionAdapter: TypedAdapter = async (data, env) => {
  const shape = (name: string) => data.types[name]?.map(f => `${f.type} ${f.name}`).join(',');
  if (data.primaryType !== 'DeferredAction' || shape('DeferredAction') !== SHAPE) return null;
  const m = data.message as Record<string, unknown>;
  const account = str(data.domain.verifyingContract).toLowerCase(), nonce = big(m.nonce), deadline = big(m.deadline), call = str(m.call).toLowerCase() as Hex;
  // (Anything that doesn't read is shown field by field, as any typed data is.)
  if (!ADDRESS.test(account) || nonce === null || deadline === null || !BYTES.test(call) || nonce >= 1n << 256n || deadline >= 1n << 48n) return null;
  const chainId = domainChainId(data) ?? env.context.chainId ?? null;
  const signer = env.signer?.toLowerCase() ?? null, mine = !!signer && sameAddress(signer, account);
  const b = new PreviewBuilder();
  const network = chainId !== null ? { kind: 'evm' as const, chainId, name: chainName(chainId) } : null;
  const at = modularAccountNonce(nonce), now = Math.floor(env.now / 1000);
  // (A deadline too far off to be a date, or more than a year away, is none in effect.)
  const never = deadline === 0n, beyond = deadline > 253_402_300_799n, distant = !never && deadline > BigInt(Math.floor(env.now / 1000)) + 366n * 86_400n;
  const when = never ? 'no deadline' : beyond ? 'a time that will not come' : formatTimestamp(Number(deadline) * 1000), until = never || beyond ? '' : ` until ${when}`;
  const by = at.direct ? `the direct-call validation of ${at.direct}` : `the account's validation ${at.entityId}`;

  b.detail('Kind', 'a deferred action: a call the account makes on itself at the start of a user operation that carries this signature (Modular Account v2)');
  b.detail('Account', mine ? `${account} (the address asked to sign)` : account, account);
  if (chainId !== null) b.detail('Chain', chainName(chainId), String(chainId));
  b.detail('Valid until', when, deadline.toString());
  b.detail('Carried by', `the user operation with nonce 0x${nonce.toString(16)}: sequence ${at.sequence}, validated by ${by}${at.global ? ' as a global validation' : ''}`, nonce.toString());

  // The format: the account's own domain, of the chain and the account alone.
  const domainType = shape('EIP712Domain'), others = Object.keys(data.domain).filter(k => !['chainId', 'verifyingContract'].includes(k));
  if ((domainType !== undefined && domainType !== DOMAIN) || others.length || data.domain.chainId === undefined || data.domain.chainId === null)
    b.warn('caution', 'deferred_action_domain', `It is signed under a domain ${others.length ? `that also has ${others.map(o => `"${o}"`).join(', ')}` : domainType !== undefined && domainType !== DOMAIN ? `whose fields aren't Modular Account v2's (${domainType})` : 'that names no chain'}: a Modular Account v2 computes the hash over the chain and the account alone, and wouldn't take this signature for a deferred action. What contract takes it, and what it does with it, isn't known.`);
  if (chainId !== null && env.context.chainId && chainId !== env.context.chainId) b.warn('caution', 'chain_mismatch', `The signature is for ${chainName(chainId)}, but the wallet is on ${chainName(env.context.chainId)}.`);
  if (!at.deferred) b.warn('info', 'deferred_action_no_flag', "The nonce it names doesn't carry the deferred-action flag: the account reads no deferred action from an operation with that nonce, so as it is this signature has no use.");
  if (never || distant) b.warn('caution', 'deferred_action_no_deadline', `${never ? 'It has no deadline' : beyond ? 'Its deadline is a time that will not come' : `Its deadline is more than a year away (${when})`}: whoever holds it can use it whenever an operation with that nonce can run (while sequence ${at.sequence} is the next of its key).`);
  else if (deadline < BigInt(now)) b.warn('info', 'deferred_action_expired', 'Its deadline has passed: the EntryPoint refuses an operation that carries it.');

  // What the chain says: the account runs Modular Account v2, and who its owner key is.
  // (`known`: an account whose own code is a delegation to it, or the proxy its factory deploys, with it behind. Other
  // code that keeps its address in the ERC-1967 slot says it runs it, which is told and not taken as read.)
  let known: string | undefined, runsNone = false, runs: string | null | undefined, existing: ValidationState | undefined, directContract: boolean | undefined;
  const rpc = chainId !== null && env.deps.rpc?.has(chainId) ? env.deps.rpc : undefined;
  if (rpc && chainId !== null) {
    try {
      const code = String(await rpc.call(chainId, 'eth_getCode', [account, 'latest'])).toLowerCase(), delegated = /^0xef0100[0-9a-f]{40}$/.test(code);
      runs = delegated ? `0x${code.slice(8)}` : code === '0x' ? null : `0x${String(await rpc.call(chainId, 'eth_getStorageAt', [account, ERC1967_SLOT, 'latest'])).slice(-40)}`.toLowerCase();
      const says = runs ? MODULAR_ACCOUNTS_V2[runs] : undefined, sure = delegated || isModularAccountProxy(code);
      known = sure ? says : undefined;
      runsNone = code === '0x';
      if (runsNone) b.warn('caution', 'deferred_action_no_code', `${shortAddress(account)} runs no code now, so nothing takes this signature yet: it takes effect once a Modular Account v2 is deployed there (or the address is delegated to one), which the operation that carries it can do.`);
      else if (says && !sure) {
        b.detail('Account code', `${says}, as its ERC-1967 slot says: its own code isn't a proxy known here, so that isn't confirmed`);
        b.warn('caution', 'deferred_action_other_code', `${shortAddress(account)} keeps a Modular Account v2's address where a proxy keeps its implementation, but its own code isn't a proxy this previewer knows: whether it runs Modular Account v2, and what it does with this signature, isn't confirmed. The call is read as a Modular Account v2 would take it.`);
      } else if (!known) b.warn('caution', 'deferred_action_other_code', `${shortAddress(account)} doesn't run a Modular Account v2 this format was read from${runs && !/^0x0{40}$/.test(runs) ? ` (it runs ${shortAddress(runs)})` : ''}: the request is shaped like its deferred action, but what code takes this signature, and what it does with it, isn't known.`);
      else {
        b.detail('Account code', known);
        const owner = String(await rpc.call(chainId, 'eth_call', [{ to: account, data: FALLBACK_SIGNER }, 'latest']).catch(() => '0x'));
        if (/^0x[0-9a-f]{128}$/i.test(owner)) {
          const key = `0x${owner.slice(26, 66)}`.toLowerCase(), disabled = BigInt(`0x${owner.slice(66)}`) !== 0n;
          b.detail('Owner key', disabled ? `${key} (disabled)` : key, key);
          if (signer && !disabled && !sameAddress(signer, key)) b.note(`${shortAddress(signer)}, asked to sign, isn't the account's owner key (${shortAddress(key)}): the account takes this signature only from a validation installed on it that signs for it.`);
        }
        // What the account already has under the entity the call installs on, or removes.
        const query = modularAccountQuery(call);
        if (query) existing = modularAccountAnswer(await rpc.call(chainId, 'eth_call', [{ to: account, data: query }, 'latest']).catch(() => undefined));
      }
    } catch { b.note("Whether the account runs Modular Account v2, and who its owner key is, wasn't read."); }
    // A direct-call validation the call installs: whether the address it names has code.
    const direct = directCallAddress(call);
    if (direct) directContract = await rpc.call(chainId, 'eth_getCode', [direct, 'latest']).then(code => (typeof code === 'string' && /^0x[0-9a-fA-F]*$/.test(code) ? code.length > 2 : undefined), () => undefined);
  } else b.note("Whether the account runs Modular Account v2 wasn't checked (no RPC for this chain).");

  // ("Your account" only for one read to run Modular Account v2: beside a warning that it runs other code, or none,
  // or with nothing read of it, it is the account named.)
  const who = known ? 'your account' : `the account ${shortAddress(account)}`, its = known ? 'your' : "the account's";
  // The call. One of the account's own functions that changes who acts for it is read as that; anything else is a
  // call the account makes on itself (execute, executeBatch: decoded and simulated as its own).
  let title: string | null = null, status: 'full' | 'partial' | 'opaque' = 'partial', also = '';
  let assetChanges: AssetChange[] | undefined, approvals: ApprovalChange[] | undefined;
  const selector = call.slice(0, 10);
  const asSigned = () => { b.detail('Call', call.length >= 10 ? `${selector} on the account itself` : 'no calldata'); if (call.length > 10) b.detail('Calldata', call.length > 4098 ? `${call.slice(0, 4098)}… (${(call.length - 2) / 2} bytes in all)` : call); };
  if (call.length < 10) {
    asSigned();
    b.warn('caution', 'deferred_action_unread', 'Its call is shorter than a function selector: the account refuses it.');
    status = 'opaque';
  } else if (MODULAR_ACCOUNT_ADMIN.has(selector)) {
    const read: { partial?: boolean } = {};
    title = modularAccountAdmin(call, b, '', chainId ?? 0, { whose: who, now: env.now, account, runs: runs ?? undefined, existing, self: true, read, directContract });
    // (Read whole only for an account known to run Modular Account v2, with nothing of the call left unread.)
    if (title) status = known && !read.partial ? 'full' : 'partial';
    else { asSigned(); status = 'opaque'; b.warn('danger', 'deferred_action_unread', `Its call is one of the account's own functions that change who controls it (${selector}), with arguments that couldn't be read: what it installs or changes can't be shown, and it may be full control of the account. Don't sign it unless you know what it does.`); }
    // Who signs the operation that carries it: the validation it installs, in the usual case.
    if (title && selector === INSTALL_VALIDATION && at.entityId !== undefined) {
      // (Its first argument's word: the module's 20 bytes, then the entity ID's four.)
      const installed = parseInt(call.slice(50, 58), 16);
      if (Number.isFinite(installed) && installed === at.entityId) b.note(`The operation that carries this is validated by the validation it installs (entity ${at.entityId}): its key signs that operation, and ${its} owner key signs nothing more.`);
      else b.note(`The operation that carries this is validated by ${by}, not by the validation it installs (entity ${Number.isFinite(installed) ? installed : '?'}).`);
    }
  } else if (chainId === null) {
    asSigned();
    b.warn('caution', 'deferred_action_unread', "Which chain it is for isn't part of what is signed, nor known to the wallet: its call can't be read for a chain. The account runs it on itself with the account's own authority.");
  } else if (runsNone) {
    // An account not deployed yet: the operation that carries this deploys it first, so the call is read for what it
    // says (it can't be run on an address with no code: read as a call to one, a batch was "nothing would happen").
    try {
      const d = await decodeTransaction({ chainId, from: account, to: account, data: call, value: 0n, codeInPlace: true }, env.deps, { ...env.context, chainId, account: undefined, block: undefined, pinned: undefined, replay: undefined });
      for (const x of d.b.details) if (x.label !== 'Account') b.detail(x.label, x.value, x.raw);
      for (const w of d.b.warnings) b.also(w.severity, w.code, w.message);
      for (const note of d.b.notes) b.note(note);
      b.note("Not simulated: the account has no code yet. What is shown is what the call says, once the account is deployed.");
      assetChanges = d.assetChanges;
      title = d.title;
      also = d.summary;
    } catch {
      asSigned();
      b.warn('caution', 'deferred_action_unread', "The call couldn't be decoded here: it is shown as signed. The account runs it on itself with the account's own authority.");
      status = 'opaque';
    }
  } else try {
    const context = { ...env.context, chainId, account: undefined, block: undefined, pinned: undefined, replay: undefined };
    const p: Preview = await previewTransaction(normalizeTransaction({ from: account, to: account, value: '0x0', data: call }, context, account, chainId), env.deps, context, 'eth_sendTransaction');
    for (const d of p.details) if (!TX_DETAILS.test(d.label) && d.label !== 'Account') b.detail(d.label, d.value, d.raw);
    const failing = p.simulation?.status === 'reverted' || p.warnings.some(w => w.code === 'simulation_reverted');
    if (failing && !runsNone) b.warn('caution', 'deferred_action_call_fails', `The call would fail if the account made it now${p.simulation?.revertReason ? ` (${p.simulation.revertReason})` : ''}: an operation carrying it would be rejected now. The signature stays usable${until || ' with no deadline'}: what the call moves then is what it says, not what is simulated now.`);
    for (const w of p.warnings) if (!TX_ONLY.has(w.code) && !FAILS.has(w.code)) b.also(w.severity, w.code, w.message);
    if (p.simulation?.status === 'success') b.note('Simulated as the account making the call on itself, on the current state.');
    for (const note of p.decoding.notes) b.note(note);
    if (p.trace && !b.trace) b.trace = p.trace;
    assetChanges = p.assetChanges;
    approvals = failing ? undefined : p.approvals;
    status = known ? p.decoding.status : 'partial';
    title = p.title.replace(/^(Send|Sign|Submit) (a )?transaction: /i, '').replace(/^\d+ actions: /, '');
    also = p.summary;
  } catch {
    asSigned();
    b.warn('caution', 'deferred_action_unread', "The call couldn't be decoded here: it is shown as signed. The account runs it on itself with the account's own authority.");
    status = 'opaque';
  }

  b.note(`An off-chain signature: it costs nothing now. Whoever holds it can put it in a user operation with that nonce${until}, once (the nonce is then used): the account runs the call on itself, and then validates that operation with ${by}. Before then, only using that nonce for something else voids it.`);
  return {
    // ("Your Modular Account" only for one known to run it: beside a warning that it runs other code, or none, it isn't said.)
    title: `Sign a deferred action for ${known ? 'your Modular Account' : 'the account'} ${shortAddress(account)}: ${title ?? `a call that isn't read (${call.length >= 10 ? selector : 'no selector'})`}`,
    summary: `A Modular Account v2 deferred action: a user operation carrying this signature has ${shortAddress(account)} make this call on itself before the operation is validated${until ? `,${until}` : ''}.${also ? ` ${also}` : ''}`,
    decoder: 'modular_account_deferred_action', status, b, network, ...(assetChanges && { assetChanges }), ...(approvals?.length && { approvals }),
  };
};
