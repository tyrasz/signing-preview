import { attentionOf, PreviewBuilder, sameAddress, shortAddress } from './format.ts';
import { chainName } from './chains.ts';
import { withheld } from './upstream.ts';
import { presentable, shown } from './names.ts';
import type { ApprovalChange, AssetChange, Dependencies, Preview, PreviewContext, SigningRequest, SimulationRequest, SimulationResult, SimulationSummary, Simulator, Warning } from './types.ts';
import { accountApprovalWarnings, decodeTransaction, forAccount, normalizeTransaction, quantity, standInsNote, previewTransaction, RequestError, simulationNote, simulationRequest, type PresetSimulation, normalizeOverrides, overriddenWarning, partialWarning, inspectedWarning } from './evm/transaction.ts';
import { expectedGasPrice } from './evm/tx-checks.ts';
import { blockText, namedBlock, parseBlock, pinLatest, type Pinned } from './block.ts';
import { batchRefusal, decodeRevert, withoutRefused } from './simulation.ts';
import { addUsdValues } from './prices.ts';
import { deadline, DEADLINE_GRACE_MS, PreviewTimeout } from './deadline.ts';
import { leftOutMessage, namedAtTop, notReadMessage, sparing } from './allowance.ts';
import { noTrace, tracePreviews, type TraceEnv } from './evm/trace.ts';
import type { Decoded } from './evm/common.ts';
import { approvalChanges, approvalWarnings, effectOf, netChanges, nftChanges, pricedNote, roomFor } from './evm/effects.ts';
import { simulatedCoreActions } from './evm/hyperliquid.ts';
import { domainChainId, domainName, malformedTypes, mismatch, parseTypedData, signedPart, str, typedDataDigestOrWhy, type TypedAdapter } from './typed-data/common.ts';
import { hyperliquidL1Adapter, hyperliquidUserSignedAdapter } from './typed-data/hyperliquid.ts';
import { genericTypedDataAdapter, permitAdapter } from './typed-data/permit.ts';
import { eip3009Adapter } from './typed-data/eip3009.ts';
import { userOperationAdapter } from './typed-data/user-operation.ts';
import { circle7702OperationAdapter } from './typed-data/circle-7702.ts';
import { seaportAdapter } from './typed-data/seaport.ts';
import { safeTxAdapter } from './typed-data/safe.ts';
import { cowOrderAdapter, veloraDeltaAdapter, oneInchOrderAdapter } from './typed-data/orders.ts';
import { creditDelegationTypedAdapter } from './typed-data/credit-delegation.ts';
import { kernelEnableAdapter } from './typed-data/kernel-enable.ts';
import { deferredActionAdapter } from './typed-data/modular-account.ts';
import { delegationAdapter } from './typed-data/delegation.ts';
import { spendPermissionAdapter } from './typed-data/spend-permission.ts';
import { polymarketAdapter } from './typed-data/polymarket.ts';
import { morphoAuthorizationAdapter } from './typed-data/morpho.ts';
import { cometAuthorizationAdapter } from './typed-data/comet.ts';
import { snapshotAdapter } from './typed-data/snapshot.ts';
import { governanceAdapter } from './typed-data/governance.ts';
import { relayMulticallAdapter } from './typed-data/relay.ts';
import { previewMessage } from './message.ts';
import { readAttribution } from './attribution.ts';
import { previewSignedOperation } from './userop-hash.ts';
import { previewSupertransaction, previewTypedSupertransaction } from './supertransaction.ts';
import { previewPermissionRequests } from './permissions.ts';
import { metaTransactionAdapter } from './typed-data/meta-transaction.ts';
import { authorizedExecutionsAdapter } from './typed-data/authorized-executions.ts';
import { walletCoreSessionAdapter } from './typed-data/wallet-core-session.ts';
import { caliburSignedBatchAdapter } from './typed-data/calibur.ts';
import { CALIBUR_CODES } from './evm/smart-account.ts';
import { asOneTransaction, asOneTransactionOfPlain, failedCall } from './evm/one-transaction.ts';

export const TYPED_DATA_ADAPTERS: TypedAdapter[] = [hyperliquidL1Adapter, hyperliquidUserSignedAdapter, eip3009Adapter, creditDelegationTypedAdapter, userOperationAdapter, circle7702OperationAdapter, safeTxAdapter, seaportAdapter, cowOrderAdapter, oneInchOrderAdapter, veloraDeltaAdapter, permitAdapter, kernelEnableAdapter, deferredActionAdapter, delegationAdapter, spendPermissionAdapter, polymarketAdapter, morphoAuthorizationAdapter, cometAuthorizationAdapter, snapshotAdapter, governanceAdapter, relayMulticallAdapter, metaTransactionAdapter, authorizedExecutionsAdapter, caliburSignedBatchAdapter, walletCoreSessionAdapter, genericTypedDataAdapter];

/** Methods that ask the user to sign something. Everything else passes through an interceptor untouched. */
export const SIGNING_METHODS = ['eth_sendTransaction', 'eth_signTransaction', 'wallet_sendCalls', 'eth_signTypedData_v4', 'eth_signTypedData_v3', 'eth_signTypedData', 'personal_sign', 'eth_sign', 'wallet_requestExecutionPermissions'] as const;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * Turns any EIP-1193 signing request into a human-readable Preview.
 * Throws RequestError (code INVALID_REQUEST) when the request is malformed.
 *
 * With `options.timeoutMs`, within that time: when it is up, what the preview was waiting on is given up on
 * (withDeadline, src/deadline.ts) and the preview says what it has, a simulation among what it couldn't do. One
 * that still isn't ready DEADLINE_GRACE_MS later is not given: PreviewTimeout.
 *
 * With `options.signal`, until it is aborted: the preview is given up on then (its promise rejects with the signal's
 * reason), what it was waiting on is too, nothing more is asked, and a run in the local EVM stops. For a caller
 * that no longer wants the answer: a dialog closed, a connection gone.
 *
 * A preview looks up 64 contracts and 64 function selectors, and says so of a request that names more
 * (`lookups_limited`, src/allowance.ts). It reads 64 addresses on the chain for itself besides the request's own
 * account and target, 512 times in all, and says so of one that takes more (`reads_limited`). `options.lookups` is another allowance (of contracts, selectors and
 * addresses, with eight reads for each); Infinity for none.
 */
export async function previewRequest(request: SigningRequest, context: PreviewContext = {}, deps: Dependencies = {}, options: { timeoutMs?: number; signal?: AbortSignal; lookups?: number } = {}): Promise<Preview> {
  const ms = options.timeoutMs, signal = options.signal;
  const timed = ms !== undefined && ms > 0 && Number.isFinite(ms);
  if (!timed && !signal) return previewInTime(request, context, deps, options.lookups);
  const abandoned = () => signal!.reason ?? new Error('The preview was given up on');
  if (signal?.aborted) throw abandoned();
  const held = deadline(deps, timed ? ms : Infinity);
  let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
  const work = previewInTime(request, context, held.deps, options.lookups);
  const up = new Promise<never>((_, reject) => { if (timed) timer = setTimeout(() => reject(new PreviewTimeout(ms)), ms + DEADLINE_GRACE_MS); });
  const gone = new Promise<never>((_, reject) => { if (signal) signal.addEventListener('abort', onAbort = () => { held.cancel(); reject(abandoned()); }, { once: true }); });
  try { return await Promise.race([work, up, gone]); } finally {
    clearTimeout(timer);
    if (onAbort) signal!.removeEventListener('abort', onAbort);
    work.catch(() => { /* given up on, or already thrown above */ });
  }
}

async function previewInTime(request: SigningRequest, context: PreviewContext, deps: Dependencies, lookups?: number): Promise<Preview> {
  // The context's own account, chain, time and origin are an address, a chain ID, a number and text where they are
  // given. (The server keeps of a request's context only what is. As a library, an account that was an object was
  // a TypeError from wherever first read it.)
  if (context === null || typeof context !== 'object' || Array.isArray(context)) throw new RequestError('context must be an object');
  const given = (v: unknown) => v !== undefined && v !== null;
  if (given(context.account) && !(typeof context.account === 'string' && ADDRESS.test(context.account))) throw new RequestError('context.account must be an address');
  // (A whole number that is no chain's, -1, is left to what reads it: an operation's hash that can't be over it is a
  // mismatch, a danger, which says more than a refusal would.)
  if (given(context.chainId) && !(typeof context.chainId === 'number' && Number.isSafeInteger(context.chainId))) throw new RequestError('context.chainId must be a chain ID, a whole number');
  if (given(context.now) && !(typeof context.now === 'number' && Number.isFinite(context.now))) throw new RequestError('context.now must be a time, a number');
  if (given(context.origin) && typeof context.origin !== 'string') throw new RequestError('context.origin must be text');
  // What a request names is looked up to an allowance (src/allowance.ts), and names others chose (a token's symbol,
  // a contract's name) are read fit to show (src/names.ts).
  const spared = sparing(deps, lookups, { own: namedAtTop(request, context) });
  deps = presentable(spared.deps);
  // A past block named for the simulation (PreviewContext.block) is read once, by whichever simulation needs it first.
  let ctx = context;
  // State the caller sets for the simulation: checked once, here.
  if (context.stateOverrides !== undefined) ctx = { ...ctx, stateOverrides: normalizeOverrides(context.stateOverrides) };
  if (context.block !== undefined && !context.replay) {
    try { parseBlock(context.block); } catch (e) { throw new RequestError(`context: ${(e as Error).message}`); }
    ctx = { ...ctx, pinned: new Map<number, Promise<Pinned>>() };
  }
  // Runs that couldn't see all the calls do (SimulationResult.partial), and runs in which code inspected a stand-in
  // of the simulation's (SimulationResult.inspected), whichever part of the preview asked for them.
  const partial: SimulationResult[] = [], inspected: NonNullable<SimulationResult['inspected']> = [], uninspected: string[] = [];
  const preview = await previewOf(request, ctx, deps.simulator ? { ...deps, simulator: notingRuns(deps.simulator, partial, inspected, uninspected) } : deps);
  // (Said as a note: the chain's node ran the calls, and nothing says a contract looked. As a warning, a node slow
  // to answer the local EVM's reads would put one on every such preview.)
  if (uninspected.length) preview.decoding.notes.push(`The simulation puts code of its own on the chain's state (a stand-in for a signature that doesn't exist yet; the code that runs a batch as one transaction), which a contract could look for to tell it from the real thing. The check that none does (the same calls in a local EVM, which shows such code the chain's own state) wasn't made: ${uninspected[0]}.`);
  const looked = inspected.length ? inspectedWarning(inspected) : null;
  if (looked && !preview.warnings.some(w => w.code === 'simulation_inspected')) {
    preview.warnings.push({ severity: looked.severity, code: 'simulation_inspected', message: looked.message });
    if (preview.attention !== 'danger' && (looked.severity === 'danger' || preview.attention !== 'caution')) preview.attention = looked.severity;
  }
  // Said once, at caution, whatever the preview made of them: a run that came back "success" with nothing moved,
  // from a simulator that couldn't have seen a token the request doesn't name move, is not a preview of no change.
  if (partial.length && !preview.warnings.some(w => w.code === 'simulation_partial')) {
    preview.warnings.push({ severity: 'caution', code: 'simulation_partial', message: partialWarning(partial) });
    if (preview.attention === 'none' || preview.attention === 'info') preview.attention = 'caution';
  }
  // What wasn't looked up, for a request that names more than a preview looks up. Each call or token it was missing
  // for says what it lacks as it always does (an unknown function, an unknown token): this says why. At caution:
  // which contracts go unread is in the hands of whoever wrote the request, and few honest ones name so many.
  const left = spared.left();
  if (left.contracts + left.selectors > 0) {
    preview.warnings.push({ severity: 'caution', code: 'lookups_limited', message: leftOutMessage(left) });
    if (preview.attention === 'none' || preview.attention === 'info') preview.attention = 'caution';
  }
  // And what wasn't read of the chain, for one whose preview takes more reads than a preview makes. A check that
  // rests on a read says for itself that it wasn't made, as when a node fails: this says the request is why.
  if (left.reads > 0) {
    preview.warnings.push({ severity: 'caution', code: 'reads_limited', message: notReadMessage(left) });
    if (preview.attention === 'none' || preview.attention === 'info') preview.attention = 'caution';
  }
  // Prices as of then: a replay's block, or the block named.
  let when = context.replay?.when;
  if (ctx.pinned) {
    const pinned = preview.network?.kind === 'evm' ? await ctx.pinned.get(preview.network.chainId)?.catch(() => undefined) : undefined;
    if (pinned) when = { block: pinned.at.block, time: pinned.time };
    // Only transactions and batches are simulated on a named block.
    else if (preview.kind === 'typed_data' || preview.kind === 'message') preview.decoding.notes.push('A past block (context.block) applies to transactions and batches: this request was previewed against the latest block.');
  }
  // State overrides reach whatever a preview simulates: transactions and batches, and the UserOperations, SafeOps and
  // Safe transactions a signature authorizes (each says so with its 'state_overridden' caution). Anything else signed
  // isn't simulated, and nothing here was simulated with them.
  if (ctx.stateOverrides && (preview.kind === 'typed_data' || preview.kind === 'message') && !preview.warnings.some(w => w.code === 'state_overridden')) preview.decoding.notes.push('State overrides (context.stateOverrides) apply to what a preview simulates (transactions, batches, and the UserOperations, SafeOps and Safe transactions a signature authorizes), and nothing in this request was simulated with them: it was previewed against the chain\'s own state.');
  // What the balance changes are worth (now, or then), where the dependencies have prices (src/prices.ts).
  return addUsdValues(preview, deps, when);
}

/**
 * The simulator, with every result it gives that is marked as not having seen all its calls do
 * (SimulationResult.partial) kept in `partial`, and what its results say inspected a stand-in
 * (SimulationResult.inspected) in `inspected`. Whatever asks it (a transaction's preview, a batch's, the runs a
 * signature's preview makes) is given the results as they are.
 */
function notingRuns(simulator: Simulator, partial: SimulationResult[], inspected: NonNullable<SimulationResult['inspected']>, uninspected: string[]): Simulator {
  const note = <T extends SimulationResult | SimulationResult[] | null>(r: T): T => {
    for (const x of Array.isArray(r) ? r : r ? [r] : []) {
      if (x?.partial && x.status === 'success') partial.push(x);
      if (x?.uninspected && !uninspected.includes(x.uninspected)) uninspected.push(x.uninspected);
      for (const l of x?.inspected ?? []) if (!inspected.some(k => k.by === l.by && k.address === l.address && k.how === l.how && k.selector === l.selector)) inspected.push(l);
    }
    return r;
  };
  const noted = new Set<string | symbol>(['simulate', 'simulateBatch', 'trace']);
  return new Proxy(simulator, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== 'function') return value;
      return noted.has(key) ? async (...args: unknown[]) => note(await (value as (...a: unknown[]) => Promise<SimulationResult | SimulationResult[] | null>).apply(target, args)) : value.bind(target);
    },
  });
}

async function previewOf(request: SigningRequest, context: PreviewContext, deps: Dependencies): Promise<Preview> {
  if (!request || typeof request.method !== 'string') throw new RequestError('Request must have a "method"');
  const params = Array.isArray(request.params) ? request.params : request.params === undefined ? [] : [request.params];
  const method = request.method;
  switch (method) {
    case 'eth_sendTransaction':
    case 'eth_signTransaction':
      return previewTransaction(normalizeTransaction(params[0], context), deps, context, method);
    case 'wallet_sendCalls':
      return previewBatch(params[0], context, deps);
    case 'eth_signTypedData_v4':
    case 'eth_signTypedData_v3':
    case 'eth_signTypedData':
      return previewTypedData(method, params, context, deps);
    case 'wallet_requestExecutionPermissions':
      // ERC-7715: permissions granted by a delegation the wallet signs (src/permissions.ts).
      return previewPermissionRequests(method, params, context, deps);
    case 'personal_sign':
    case 'eth_sign':
      // A message and an account are each text (hex, or the message as it reads): anything else is not a request to
      // sign one, and was the server's error where it couldn't be made text ({ "toString": 1 }).
      if (!params.slice(0, 2).some(p => typeof p === 'string') || !params.slice(0, 2).every(p => p === undefined || p === null || typeof p === 'string')) throw new RequestError(`${method} takes a message and an address, each a string`);
      // A supertransaction's hash, with its operations (context.meeOperations); an operation's own hash (context.userOperation).
      return await previewSupertransaction(method, params, context, deps) ?? await previewSignedOperation(method, params, context, deps) ?? previewMessage(method, params, context);
  }
  // A method nothing here reads. "Not a signing request, so there is nothing to preview", at info, was the answer for
  // every one of them, eth_sendUserOperation and eth_decrypt among them: read as nothing to see, of a request that
  // signs. One that signs, sends, grants or decrypts by its name is said not to have been checked, at danger.
  const b = new PreviewBuilder();
  if (signsUnread(method)) {
    b.warn('danger', 'unread_method', `${method} asks the wallet to sign, send, grant or decrypt something, and this previewer doesn't read it: nothing here says what approving it would do. Reject it unless you know exactly what it is.`);
    let raw: string;
    try { raw = JSON.stringify(request.params) ?? 'none'; } catch { raw = 'not shown: it is not JSON'; }
    return { schema: 'signing-preview/1', method, kind: 'unsupported', network: null, title: method, summary: 'This request was not checked.', details: [{ label: 'Raw request', value: raw.length > RAW_SHOWN ? `${raw.slice(0, RAW_SHOWN)}… (the first ${RAW_SHOWN.toLocaleString('en-US')} of ${raw.length.toLocaleString('en-US')} characters)` : raw }], assetChanges: [], warnings: b.warnings, attention: 'danger', decoding: { status: 'opaque', decoder: 'none', notes: [] } };
  }
  b.warn('info', 'not_a_signing_request', `${method} is not a signing request this previewer knows, so nothing of it is previewed.`);
  return { schema: 'signing-preview/1', method, kind: 'unsupported', network: null, title: method, summary: 'Not a signing request this previewer knows.', details: [], assetChanges: [], warnings: b.warnings, attention: 'info', decoding: { status: 'opaque', decoder: 'none', notes: [] } };
}

/** How much of a request that wasn't read is shown as it is: enough to recognise. */
const RAW_SHOWN = 4000;
/** Requests wallets answer by signing, sending, granting or decrypting, that nothing here reads. */
const UNREAD_SIGNING = new Set(['eth_signTypedData_v1', 'eth_sendUserOperation', 'eth_signUserOperation', 'wallet_grantPermissions', 'wallet_sign', 'wallet_sendPreparedCalls', 'eth_decrypt']);
/**
 * Whether a method this previewer doesn't read signs, sends, grants or decrypts: one of those known to, or one named
 * as they are (`wallet_signTransaction`, `personal_sendTransaction`, a wallet's own `…_signMessage`). Sending what is
 * already signed (`eth_sendRawTransaction`) asks a wallet for nothing.
 */
export function signsUnread(method: string): boolean {
  return UNREAD_SIGNING.has(method) || /^[a-z0-9]+_(?:sign|send(?!Raw)|grant|decrypt)/i.test(method);
}

async function previewTypedData(method: string, params: unknown[], context: PreviewContext, deps: Dependencies): Promise<Preview> {
  // v3/v4 params are [address, data]; tolerate the reversed order some dApps use.
  let [signer, raw] = params as [unknown, unknown];
  if (!(typeof signer === 'string' && ADDRESS.test(signer)) && typeof raw === 'string' && ADDRESS.test(raw)) [signer, raw] = [raw, signer];
  if (method === 'eth_signTypedData' && Array.isArray(signer ?? raw)) {
    throw new RequestError('Legacy eth_signTypedData (v1) is not supported; use eth_signTypedData_v4');
  }
  let data, unsigned: string[], unsignedCount: number;
  try {
    // What a signature covers, and nothing the request says beside it, is what is read from here on (signedPart).
    ({ data, unsigned, count: unsignedCount } = signedPart(parseTypedData(raw)));
  } catch (error) {
    throw new RequestError(error instanceof RangeError ? "The typed data's message doesn't match its types: the message is nested too deeply to follow" : error instanceof Error ? error.message : String(error));
  }
  const env = { deps, context, signer: typeof signer === 'string' && ADDRESS.test(signer) ? signer.toLowerCase() : null, now: context.now ?? Date.now() };
  // Types that declare a field twice are not followed down the message by anything (malformedTypes says why): the
  // request is shown as what it is, with nothing read from it but its domain.
  const malformed = malformedTypes(data);
  if (malformed) {
    const b = new PreviewBuilder(), chainId = domainChainId(data), brief = (text: string) => (text.length > 80 ? `${text.slice(0, 80)}…` : text);
    if (domainName(data)) b.detail('Application (self-named)', domainName(data));
    if (data.domain.verifyingContract) b.detail('Contract', brief(str(data.domain.verifyingContract)));
    if (chainId !== null) b.detail('Chain', chainName(chainId), String(chainId));
    b.warn('danger', 'typed_data_malformed', `This message's types are not well formed: ${malformed}. No struct has two fields of one name, so what a signature over this would be taken to mean can't be shown, and none of its contents are.`);
    if (env.signer && context.account && env.signer !== context.account.toLowerCase()) b.warn('danger', 'signer_mismatch', `The request asks ${env.signer} to sign, but the connected account is ${context.account}.`);
    return {
      schema: 'signing-preview/1', method, kind: 'typed_data', network: chainId !== null ? { kind: 'evm', chainId, name: chainName(chainId) } : null,
      title: `Sign ${shown(data.primaryType, 80) || 'typed data'} (types not well formed)`, summary: 'A structured (EIP-712) signature request whose types cannot be followed.', details: b.details, assetChanges: [], warnings: b.warnings, attention: attentionOf(b.warnings),
      decoding: { status: 'opaque', decoder: 'eip712_malformed', notes: b.notes },
    };
  }
  // A Biconomy MEE 3 supertransaction (src/supertransaction.ts), previewed with the operations it covers.
  const superTx = await previewTypedSupertransaction(method, data, env.signer, context, deps);
  if (superTx) return superTx;
  let result = null;
  for (const adapter of TYPED_DATA_ADAPTERS) {
    try {
      result = await adapter(data, env);
    } catch (error) {
      // An adapter reads the message as its types describe it. A message that isn't an instance of its types (a
      // struct given as a list, a field left out: `mismatch`) can trip one, which is the message's doing, not a
      // fault here: the next adapter that takes it shows it, the plain one at the last, and the digest's note says
      // what is wrong with it. An adapter that fails on a message that is one stays a fault.
      if (error instanceof RequestError || error instanceof PreviewTimeout || mismatch(data) === null) throw error;
      result = null;
    }
    if (result) break;
  }
  if (!result) throw new RequestError(`The typed data's message doesn't match its types: ${mismatch(data) ?? 'it could not be read'}`);
  const d = result;
  if (env.signer && context.account && env.signer !== context.account.toLowerCase()) d.b.warn('danger', 'signer_mismatch', `The request asks ${env.signer} to sign, but the connected account is ${context.account}.`);
  if (unsignedCount) {
    const more = unsignedCount - unsigned.length;
    d.b.note(`The request carries ${unsignedCount === 1 ? 'a field' : `${unsignedCount} fields`} its types don't declare (${unsigned.join(', ')}${more > 0 ? ` and ${more} more` : ''}). A signature doesn't cover ${unsignedCount === 1 ? 'it' : 'them'}, so nothing shown here is read from ${unsignedCount === 1 ? 'it' : 'them'}.`);
  }
  // Types that declare no EIP712Domain. The digest here is under the domain's fields as they are given (viem's and
  // ethers' reading, and the chain and contract shown are that domain's). MetaMask's signing library takes an
  // undeclared domain type for one with no fields, and signs under an empty domain, whatever the request's domain
  // holds: a signature tied to no chain and no contract, under another digest than the one shown.
  if (!Object.hasOwn(data.types, 'EIP712Domain') && Object.keys(data.domain).length)
    d.b.warn('caution', 'domain_undeclared', "The request's types don't declare its domain (they have no EIP712Domain). Wallets differ on what they sign then: some take the domain as it is given, which is what is shown here, and others (MetaMask's signing library among them) sign under an empty domain: a signature tied to no chain and no contract, with another digest than the one shown.");
  const hashed = typedDataDigestOrWhy(data);
  if (hashed.digest) d.b.detail('EIP-712 digest', hashed.digest);
  else {
    d.b.note(`The EIP-712 digest could not be computed: ${hashed.why}.`);
    // What a wallet signs for such a message, where it signs at all, is its encoder's choice and not the same in
    // each: a true-or-false field given as the text "false" is signed as true by ethers' and by MetaMask's. Said
    // in a note alone, a DAI permit so written read "Revoke DAI permission" with nothing to look at.
    d.b.warn('caution', 'typed_data_unfit', `This message isn't one its types describe (${hashed.why}), so what a wallet would sign for it isn't known here: wallets that sign such a message don't all read it the same way. What is shown is a reading of the request, not of what gets signed.`);
  }
  return {
    schema: 'signing-preview/1', method, kind: 'typed_data', network: d.network,
    title: d.title, summary: d.summary, details: d.b.details, assetChanges: d.assetChanges ?? [], ...(d.approvals?.length && { approvals: d.approvals }), warnings: d.b.warnings, attention: attentionOf(d.b.warnings),
    decoding: { status: d.status, decoder: d.decoder, notes: d.b.notes },
    ...(d.b.trace && { trace: d.b.trace }),
  };
}

/** A call after the last refused one found, where the batch has more refused calls than are looked for (withoutRefused). */
const NOT_LOOKED_AT = "This call was not simulated: the network would refuse others of this batch's calls as they stand, and the preview didn't get to this one (it stops asking the node after so many refused calls, or the node stopped answering).";
/** Call numbers as text: "call 13", "calls 12 to 15", "calls 12 to 15 and 17". */
function callSpans(indices: number[]): string {
  const spans: string[] = [];
  for (let i = 0; i < indices.length; i++) {
    let j = i;
    while (j + 1 < indices.length && indices[j + 1] === indices[j] + 1) j++;
    spans.push(j > i ? `${indices[i] + 1} to ${indices[j] + 1}` : `${indices[i] + 1}`);
    i = j;
  }
  return `call${indices.length === 1 ? '' : 's'} ${spans.length > 1 ? `${spans.slice(0, -1).join(', ')} and ${spans[spans.length - 1]}` : spans[0]}`;
}
const SKIPPED_IN_BATCH = "This call was not simulated: it may depend on the calls before it, and the simulator (or this chain's RPC) can only check one call at a time.";

/**
 * EIP-5792 wallet_sendCalls: preview each call, then summarise. Calls are simulated in order in one block, so a
 * call sees what the earlier ones did (an approval before a swap). Simulating them one by one would show the swap
 * as failing.
 */
export async function previewBatch(raw: unknown, context: PreviewContext, deps: Dependencies): Promise<Preview> {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as Record<string, unknown>).calls)) throw new RequestError('wallet_sendCalls needs { calls: [...] }');
  const batch = raw as { chainId?: string; from?: string; atomicRequired?: boolean; calls: unknown[]; capabilities?: { dataSuffix?: { value?: unknown; optional?: boolean } } };
  if (batch.calls.length === 0 || batch.calls.length > 32) throw new RequestError('wallet_sendCalls must contain 1 to 32 calls');
  // (A chain ID is a number: one that isn't, an object or a word, was the server's error, not the request's.)
  const chainId = batch.chainId !== undefined && batch.chainId !== null && (batch.chainId as unknown) !== '' ? Number(quantity(batch.chainId, 'wallet_sendCalls chainId')) : context.chainId;
  // The dataSuffix capability (as viem sends a client's data suffix, ERC-8021 attributions among them): bytes a wallet
  // that supports it appends to each call's data, which the calls are previewed and simulated with.
  const suffix = batch.capabilities?.dataSuffix?.value;
  if (suffix !== undefined && (typeof suffix !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(suffix) || suffix.length > 2 + 2 * 1024)) throw new RequestError('capabilities.dataSuffix.value must be hex bytes (at most 1,024)');
  const given = batch.calls.map(call => normalizeTransaction(call, context, batch.from, chainId));
  // A call to the zero address with calldata. An account whose code follows ERC-7821 runs it as a call to itself
  // ("to: replaced with address(this) if address(0)"), which Calibur does: sent so, a key registered on the account
  // read "Call contract 0x0000…". Where the sender runs Calibur it is read, and simulated, as the call to the account
  // it is; where its code isn't known to take it so, it is said that it may be one.
  const toZero = given.flatMap((t, i) => (t.to && /^0x0{40}$/.test(t.to) && t.data.length >= 10 ? [i] : []));
  let zeroIsSelf = false;
  if (toZero.length && deps.rpc?.has(given[0].chainId)) {
    const code = await deps.rpc.call(given[0].chainId, 'eth_getCode', [given[0].from, 'latest']).catch(() => undefined);
    zeroIsSelf = typeof code === 'string' && code.toLowerCase().startsWith('0xef0100') && !!CALIBUR_CODES[`0x${code.slice(8, 48)}`.toLowerCase()];
  }
  if (zeroIsSelf) for (const i of toZero) given[i] = { ...given[i], to: given[i].from };
  // Appended only to a call with data, as viem does: a plain transfer stays one. Decoded as the wallet sends it (an
  // ERC-8021 attribution is read past, src/evm/transaction.ts; other bytes can be the call's own arguments).
  const txs = given.map(tx => suffix && suffix !== '0x' && tx.to && tx.data !== '0x' ? { ...tx, data: `${tx.data}${suffix.slice(2).toLowerCase()}` as `0x${string}` } : tx);
  // Decoded first: decoders name tokens the calls change without mentioning them, which state-reading simulators need.
  const decoded: Decoded[] = [];
  // (Where a call with the suffix reads as nothing, as a strict ABI decoder may, it is read as the dApp gave it.)
  const decodeCall = async (i: number): Promise<Decoded> => {
    const d = await decodeTransaction(txs[i], deps, context);
    return d.status === 'opaque' && txs[i] !== given[i] ? decodeTransaction(given[i], deps, context).then(g => g.status === 'opaque' ? d : g) : d;
  };
  for (const i of txs.keys()) decoded.push(await decodeCall(i));

  // The accounts the calls have act in the sender's place or hand calls on to (Decoded.account, Decoded.actors).
  const acting = [...new Set(decoded.flatMap(d => [...(d.account ? [d.account] : []), ...(d.actors ?? [])]).map(a => a.toLowerCase()))].filter(a => !txs.some(t => t.from.toLowerCase() === a));
  // Simulate the whole batch in order when the simulator can; otherwise only the first call is independent.
  let presets: (PresetSimulation | undefined)[] = txs.map(() => undefined);
  let results: SimulationResult[] | null = null;
  let priced: { gasPrice: bigint; tip: bigint } | undefined;
  // What was simulated for the results shown, for tracing them.
  let ran: SimulationRequest[] | undefined;
  // The calls run as one transaction, where that is what the sender's code makes of them and they go through so
  // (src/evm/one-transaction.ts): its result, and which call failed run one transaction each, and why.
  let whole: { result: SimulationResult; failed: number; reason?: string; plain?: boolean } | undefined;
  // An all-or-nothing batch of a plain account's, whose calls go through a transaction each and fail as the one
  // transaction a wallet makes of them (the account given code, EIP-7702): which call, and why.
  let asOneFails: { call?: number; reason?: string } | undefined;
  let requests: SimulationRequest[] | undefined;
  // Which calls `ran` holds, where it isn't all of them (the ones the network would refuse left out).
  let ranOf: number[] | undefined;
  // An all-or-nothing batch is one transaction (the account's own code, or the code a wallet gives a plain account
  // for it): a call in it that sends coin the account hasn't isn't a transaction the network refuses, it is a call
  // that fails inside one that is mined, reverts and pays its fee. So it isn't marked refused there (it read "the
  // network would refuse call 2… It would not be mined", and lost "You would still pay the network fee").
  const asOne = (r: SimulationResult): SimulationResult => {
    if (!batch.atomicRequired || !r.refused || !/^insufficient funds/.test(r.revertReason ?? '')) return r;
    const { refused: _refused, ...rest } = r;
    return rest;
  };
  /** Calls with no result of their own in `results`: the ones withoutRefused didn't get to. */
  let unlooked: number[] = [];
  let named: Pinned | undefined;
  /**
   * The calls as the one transaction the sender's code makes of them (src/evm/one-transaction.ts). `each`: their
   * results run a transaction each; `unpriced`: those as first run, at no price, where the two are to be compared.
   * Where the one transaction is what the batch does, it is what is shown (`whole`); where an all-or-nothing batch
   * fails as one, that is kept (`asOneFails`). `withCode`: only for an account that has code.
   */
  const runAsOne = async (each: SimulationResult[], unpriced: SimulationResult[] | undefined, requests: SimulationRequest[], at: SimulationRequest['at'], withCode = false): Promise<void> => {
    // A batch an account with code runs is one transaction, and what a call leaves for the transaction's length
    // the next one finds: where a call fails run one transaction each, they are run as the one they are.
    const failing = each.findIndex(r => r.status === 'reverted'), simulator = deps.simulator;
    // A plain account (no code) sends its calls a transaction each, as they were run above, unless the batch
    // must be all or nothing: a wallet makes that of them by giving the account code (EIP-7702) and running
    // them as one transaction. So such a batch is run as one too, on a stand-in for that code: where it fails
    // a transaction each and goes through as one, the one is what it does; where it goes through a transaction
    // each and fails as one (a contract that takes no caller with code), that is said.
    if (!simulator || !(failing !== -1 || batch.atomicRequired) || !txs.every(t => t.to && t.from === txs[0].from) || !deps.rpc?.has(txs[0].chainId)) return;
    try {
      // (As the run has it: on the block it is of, and what the caller's state overrides put there.)
      const given = Object.entries(context.stateOverrides ?? {}).find(([address]) => address.toLowerCase() === txs[0].from.toLowerCase())?.[1]?.code;
      const code = given ?? await deps.rpc.call(txs[0].chainId, 'eth_getCode', [txs[0].from, named ? `0x${named.number.toString(16)}` : 'latest']);
      const plain = code === '0x';
      if (plain && withCode) return;
      const one = typeof code !== 'string' ? null : !plain ? (failing !== -1 ? asOneTransaction(txs[0].from, code, txs) : null) : batch.atomicRequired ? asOneTransactionOfPlain(txs[0].from, txs) : null;
      if (one) {
        const watch = [...new Set(requests.flatMap(q => q.watch ?? []))], gas = txs.every(t => t.gas !== undefined) ? txs.reduce((sum, t) => sum + t.gas!, 0n) : undefined;
        const request: SimulationRequest = { chainId: txs[0].chainId, from: txs[0].from, to: txs[0].from, data: one.data, value: 0n, ...(watch.length && { watch }), ...(gas !== undefined && { gas }), ...(at && { at }),
          stateOverrides: { ...context.stateOverrides, ...one.overrides, [txs[0].from.toLowerCase()]: { ...context.stateOverrides?.[txs[0].from.toLowerCase()], ...one.overrides[txs[0].from.toLowerCase()] } } };
        const result = await simulator.simulate(request);
        const differ = (x: SimulationResult, y: SimulationResult) => [txs[0].from, ...acting].some(account => effectOf(x, account) !== effectOf(y, account));
        // The one transaction once more, at the price it would pay now, as the calls in order are run. (Null
        // where there is no price, the node refused the run, or it saw less than the first.)
        const repriced = async (result: SimulationResult) => {
          if (result.gasUsed === undefined) return null;
          try {
            const price = await expectedGasPrice(txs[0], deps, named?.at.header.baseFeePerGas);
            const at_ = price && { ...request, gas: gas ?? roomFor(result.gasUsed), ...(gas === undefined && { gasRoom: true }), gasPrice: price.gasPrice, baseFee: price.baseFee };
            const again = at_ && await simulator.simulate(at_);
            return price && at_ && again && !again.limited && !again.refused && !(again.stateReadError && !result.stateReadError) ? { price, request: at_, result: again } : null;
          } catch { return null; /* the node refused the priced run: the first stands */ }
        };
        const fails = (result: SimulationResult) => { const failed = failedCall(result.returnData); return { ...(failed && failed.index < txs.length && { call: failed.index + 1 }), reason: failed ? decodeRevert(failed.data) : result.revertReason }; };
        // The one transaction is what is shown (`failed`: the call that fails run a transaction each, or -1):
        // at the price it would pay where that changes what it does.
        // (Not where it fails at that price: then it isn't what goes through, and the calls' own results stand. It
        // was shown going through, as it does at no price: a call that reverts where the transaction pays a price
        // above a limit, "expected to fail" as a transaction of its own, read "goes through when your account's own
        // code makes it", and it fails at that price either way. Found in review, 2026-12-11.)
        const shown = async (result: SimulationResult, failed: number) => {
          const again = await repriced(result);
          if (again?.result.status === 'reverted') return;
          whole = { result, failed, ...(failed !== -1 && { reason: each[failed].revertReason }), ...(plain && { plain }) }; ran = [request];
          if (again && differ(again.result, result)) { whole = { ...whole, result: again.result }; priced = again.price; ran = [again.request]; }
        };
        if (failing !== -1) {
          if (result?.status === 'success' && !result.limited && !result.refused) await shown(result, failing);
        } else if (result?.status === 'reverted' && !result.limited && !result.refused) {
          asOneFails = fails(result);
        } else if (result?.status === 'success' && !result.limited && !result.refused && !(result.stateReadError && !each[0]?.stateReadError) && unpriced) {
          // They go through either way. Where they don't do the same for the account (a contract that treats
          // a caller with code differently: it was shown one with none, in a preview of a batch that will be
          // sent from one that has), the one transaction is the batch as it will be sent, and is what is shown.
          // Like is compared with like: both at no price, as each was first run; and where they differ there,
          // or the calls in order are shown at the price they would pay (what they do depends on it), the
          // one transaction at that price with them at it.
          const together = (rs: SimulationResult[]): SimulationResult => ({ ...rs[0], status: 'success', transfers: rs.flatMap(r => r.transfers), nftTransfers: rs.flatMap(r => r.nftTransfers ?? []), approvals: rs.flatMap(r => r.approvals ?? []) });
          const apart = differ(result, together(unpriced));
          if (apart || priced) {
            const again = await repriced(result);
            if (again?.result.status === 'reverted') asOneFails = fails(again.result);
            else if (again ? differ(again.result, together(each)) : apart) {
              // (At the price, where the calls in order are shown at it or it changes what the one does.)
              const at_ = again && (priced || differ(again.result, result)) ? again : undefined;
              whole = { result: at_?.result ?? result, failed: -1, ...(plain && { plain }) }; ran = [at_?.request ?? request]; priced = at_?.price;
            }
          }
        }
      }
    } catch { /* not run so: the calls' own results stand */ }
  };
  const sameChain = txs.every(t => t.chainId === txs[0].chainId);
  if (deps.simulator && txs.length > 1) {
    if (deps.simulator.simulateBatch && sameChain) {
      try {
        // For a trace, the block is named, so that the tracing run is of the same one (src/block.ts).
        named = await namedBlock(context, deps.rpc, txs[0].chainId);
        const at = named?.at ?? (context.trace ? await pinLatest(deps.rpc, txs[0].chainId) : undefined);
        requests = txs.map((tx, i) => ({ ...simulationRequest(tx, decoded[i]), ...(at && { at }), ...(context.stateOverrides && { stateOverrides: context.stateOverrides }) }));
        ran = requests;
        results = await deps.simulator.simulateBatch(requests);
        if (results) results = results.map(asOne);
        if (results && results.length !== txs.length) throw new Error(`the simulator returned ${results.length} results for ${txs.length} calls`);
        const unpriced = results;
        // Once more at the price the batch would pay now, as a single transaction is (src/evm/transaction.ts): if
        // that changes what a call does, the priced run is the one shown.
        if (results?.every(r => r.status === 'success' && !r.limited && r.gasUsed !== undefined)) {
          try {
            const price = await expectedGasPrice(txs[0], deps, named?.at.header.baseFeePerGas);
            const pricedRequests = requests.map((q, i) => ({ ...q, gas: txs[i].gas ?? roomFor(results![i].gasUsed!), ...(txs[i].gas === undefined && { gasRoom: true }), gasPrice: price?.gasPrice, baseFee: price?.baseFee }));
            const again = price && await deps.simulator.simulateBatch(pricedRequests);
            // (Not a priced run whose balances couldn't be read, where the first run's were: what differs may be only
            // that. Nor one with a call refused before it ran, as a single transaction's isn't: a batch from an
            // account with no coin for the fee, which a relayer or a paymaster pays, was shown failing.)
            const unread = again?.some((r, i) => (r.stateReadError && !results![i].stateReadError) || r.refused || r.limited);
            // (What it does for the accounts the calls have act counts as what it does for the sender: by the runs' events.)
            const parties = (i: number) => [txs[i].from, ...acting];
            if (price && again && again.length === txs.length && !unread && again.some((r, i) => parties(i).some(account => effectOf(r, account) !== effectOf(results![i], account)))) { results = again; priced = price; ran = pricedRequests; }
          } catch { /* the node refused the priced run: the first stands */ }
        }
        if (results) await runAsOne(results, unpriced ?? undefined, requests, at);
        // (Run as one, the calls have no results of their own: each is shown as it is decoded, the batch as it ran.)
        presets = txs.map((_, i) => ({ result: whole ? null : results?.[i] ?? null }));
      } catch (error) {
        results = null;
        const message = withheld(error instanceof Error ? error.message : String(error));
        presets = (error as Error)?.name === 'BatchSimulationUnsupported'
          ? txs.map((_, i) => (i === 0 ? undefined : { skipped: SKIPPED_IN_BATCH })) // e.g. HyperEVM: eth_call can check call 1 alone
          : txs.map(() => ({ error: message }));
        // A node refuses the whole request where one of its calls is one the network wouldn't take (the account
        // hasn't the coin it sends; a gas limit under what the calldata alone costs), without saying which: a batch
        // from an account with no coin, one call sending 1 wei, was "could not be simulated", as information, where
        // a transaction alone is refused with the reason. The calls it refuses are found, and the others run
        // without them (withoutRefused), as the local EVM runs such a batch.
        // (And a call that names a gas limit no block holds, which the node refuses the lot for too.)
        const why = (error as Error)?.name !== 'BatchSimulationUnsupported' && requests ? batchRefusal(message, requests) : null;
        const recovered = why && requests ? await withoutRefused(requests, deps.simulator, why.first, why.overBlock).catch(() => null) : null;
        if (recovered) { recovered.results = recovered.results.map(asOne); results = recovered.results; unlooked = recovered.unknown; presets = txs.map((_, i) => (recovered.unknown.includes(i) ? { skipped: NOT_LOOKED_AT } : { result: recovered.results[i] })); ran = recovered.live.map(i => requests![i]); ranOf = recovered.live; }
      }
    } else {
      presets = txs.map((_, i) => (i === 0 ? undefined : { skipped: SKIPPED_IN_BATCH }));
    }
  }
  const calls: Preview[] = [];
  for (const [i, tx] of txs.entries()) calls.push(await previewTransaction(tx, deps, context, 'wallet_sendCalls', presets[i], decoded[i]));
  // A batch of one call is the account's own code's to run too, where the account has code: what a wallet sends is
  // the account's batch (the account calling itself), not a transaction to the call's target. Mostly the two do
  // the same. Not where the call has the account paid on the 2,300 gas of a transfer (a wrapped coin's withdraw)
  // and the account's code is a proxy: its implementation is loaded by the time its own code makes the call, and
  // isn't in a transaction straight to the wrapped coin, where reading it takes more gas than the payment carries.
  // A batch on Ethereum (2026-12-09: an account running Coinbase's EIP-7702 proxy unwrapping 0.0324 WETH, one
  // call) was previewed "expected to fail: execution reverted" and was mined succeeding. So a single call that
  // fails as a transaction of its own is run as the one transaction too, and where it goes through so, that run is
  // the one shown, with a caution that says both.
  // Only where the call's own run was of the account as it is on the latest state, as the one transaction's is. Not
  // after the wallet's pending transactions, nor with an authorization of the call's own (EIP-7702) for the account's
  // code: the call's own run had those and the one transaction's hasn't, so a call that fails for what a pending
  // transaction did (a transfer of 5 USDC after a pending transfer of all the account holds), or for the code the
  // authorization gives the account, was shown going through. Found in review, 2026-12-11: its own result stands.
  const asItIs = !context.pendingTransactions?.length && !txs[0].authorizations?.length;
  if (txs.length === 1 && !results && asItIs && txs[0].to && calls[0].simulation?.status === 'reverted' && calls[0].warnings.some(w => w.code === 'simulation_reverted' && w.message.startsWith('The transaction is expected to fail'))) {
    const tx = txs[0], sole = calls[0].simulation;
    try {
      named = await namedBlock(context, deps.rpc, tx.chainId);
      const at = named?.at ?? (context.trace ? await pinLatest(deps.rpc, tx.chainId) : undefined);
      const request: SimulationRequest = { ...simulationRequest(tx, decoded[0]), ...(at && { at }), ...(context.stateOverrides && { stateOverrides: context.stateOverrides }) };
      const each: SimulationResult[] = [{ status: 'reverted', source: sole.source, transfers: [], ...(sole.revertReason && { revertReason: sole.revertReason }) }];
      await runAsOne(each, undefined, [request], at, true);
      // (Run as one, the call has no result of its own: it is shown as it is decoded, the batch as it ran.)
      // Decoded afresh: the first reading holds what the call's own run said of it, the failure among it.
      if (whole) { const again = await previewTransaction(tx, deps, context, 'wallet_sendCalls', { result: null }, await decodeCall(0)); results = each; calls[0] = again; }
    } catch { whole = undefined; ran = undefined; priced = undefined; /* not run so: the call's own result stands */ }
  }
  // Each call's trace (PreviewContext.trace), from the calls run in order where they can be traced.
  let untraced: string | undefined;
  let wholeTrace: Preview['trace'];
  if (context.trace && results && ran) {
    const env: TraceEnv = { chainId: txs[0].chainId, account: txs[0].from, deps };
    const traces = await tracePreviews(ran, whole ? [whole.result] : ranOf ? ranOf.map(i => results![i]) : results, env);
    // (Run as one transaction, the trace is the batch's: the account calling itself, and each call under that.)
    if (whole) wholeTrace = traces?.[0];
    else for (const [i, t] of (traces ?? []).entries()) if (t) calls[ranOf ? ranOf[i] : i].trace = t;
    if (!traces) untraced = noTrace(env);
  }

  const b = new PreviewBuilder();
  if (toZero.length) {
    const which = `Call${toZero.length === 1 ? '' : 's'} ${toZero.map(i => i + 1).join(', ')}`, is = toZero.length === 1 ? 'is' : 'are';
    if (zeroIsSelf) b.note(`${which} ${is} to the zero address, which your account's code (Calibur) takes to mean the account itself: ${toZero.length === 1 ? 'it is' : 'they are'} read, and simulated, as ${toZero.length === 1 ? 'a call' : 'calls'} to your own account.`);
    else b.warn('caution', 'zero_address_call', `${which} ${is} to the zero address with calldata: a wallet whose account code follows ERC-7821 (Calibur, Porto) runs that as a call into your own account, with the account's own authority (how its keys and settings are changed); other accounts call the zero address, where nothing runs. Which this account does isn't known here.`);
  }
  if (suffix && suffix !== '0x') {
    const attribution = readAttribution(suffix);
    b.detail(attribution ? 'Attribution (ERC-8021)' : 'Data suffix', attribution ? attribution.parts.join('; ') : suffix.length > 2 + 64 ? `${suffix.slice(0, 66)}… (${(suffix.length - 2) / 2} bytes)` : suffix, suffix);
    b.note(`The dApp asks the wallet to append ${attribution ? 'an ERC-8021 attribution' : `${(suffix.length - 2) / 2} bytes`} to each call's data (the dataSuffix capability${batch.capabilities?.dataSuffix?.optional ? ', optional' : ''}): each call with data is previewed and simulated with it.`);
  }
  let assetChanges: AssetChange[] = calls.flatMap(c => c.assetChanges);
  let approvals: ApprovalChange[] = [];
  let simulation: SimulationSummary | undefined;
  if (results && whole) {
    const r = whole.result, account = txs[0];
    simulation = { status: 'success', source: `${r.source}, ${txs.length === 1 ? "the call as the account's own code makes it" : `${txs.length} calls as one transaction`}`, ...(r.gasUsed !== undefined && { gasUsed: r.gasUsed.toString() }), ...(named && { block: named.number.toString() }), ...(r.stateReadError && { stateReadError: r.stateReadError }) };
    if (whole.failed === -1) {
      b.note("The batch is all-or-nothing, which a wallet makes of a plain account's calls by giving the account smart-account code (EIP-7702) and running them as one transaction. Run so, on a stand-in for that code (which code is the wallet's choice), the calls go through, as they do run a transaction each from the account as it is, but they don't do the same. What is shown is of the one transaction.");
      b.warn('caution', 'atomic_batch_differs_as_one', "This batch is all-or-nothing, which a wallet makes of a plain account's calls by giving the account smart-account code (EIP-7702) and running them as one transaction. Run so here, on a stand-in for that code, the calls do something else than they do sent a transaction each from the account as it is now: a contract can treat a caller that has code differently. What is shown is the one transaction, which is how the batch will be sent.");
    } else if (whole.plain) b.note(`Run one transaction each, call ${whole.failed + 1} fails${whole.reason ? ` (${whole.reason})` : ''}. The batch is all-or-nothing, which a wallet makes of a plain account's calls by giving the account smart-account code (EIP-7702) and running them as one transaction: run so, on a stand-in for that code (which code is the wallet's choice), they all go through, a call relying on what an earlier one leaves for the length of the transaction. What is shown is of the one transaction.`);
    else if (txs.length === 1) {
      b.note(`Sent as a transaction of its own, straight from your account to ${shortAddress(account.to!)}, the call fails${whole.reason ? ` (${whole.reason})` : ''}; made by your account's own code, as a batch from an account with code is sent (one transaction, the account calling itself), it goes through. What is shown is of that transaction.`);
      b.warn('caution', 'batch_call_fails_alone', `This call goes through when your account's own code makes it, which is how a wallet sends a batch from an account with code, and that is what is shown. Sent instead as a plain transaction from your account to ${shortAddress(account.to!)}, it fails${whole.reason ? ` (${whole.reason})` : ''}: the two differ in what is already loaded when the call runs (an account whose code is a proxy can't take a payment made on the 2,300 gas of a transfer, as a wrapped coin's withdraw makes it, unless its own code ran first). Which of the two your wallet does with a batch of one call isn't known here.`);
    } else b.note(`Run one transaction each, call ${whole.failed + 1} fails${whole.reason ? ` (${whole.reason})` : ''}; run as one transaction, as an account with code runs a batch, they all go through: a call relies on what an earlier one leaves for the length of the transaction. What is shown is of the one transaction, the account making the calls in order.`);
    if (named) b.note(`Simulated on the state after ${blockText(named.number, named.time)}, in the block that followed: what the calls would have done then, not now.`);
    if (context.stateOverrides) b.warn('caution', 'state_overridden', overriddenWarning(context.stateOverrides));
    if (untraced) b.note(untraced);
    if (r.basis === 'state' || r.basis === 'fork' || r.balancesRead) b.note(simulationNote({ basis: r.basis, tokensRead: r.tokensRead ?? 0, balancesRead: !!r.balancesRead, source: r.source }));
    const basis = r.basis === 'state' || r.basis === 'fork' || r.balancesRead ? 'simulated_state' as const : 'simulated_events' as const;
    assetChanges = [...await netChanges(r.transfers, account, deps, b, basis), ...await nftChanges(r.nftTransfers ?? [], account, deps, b, basis)];
    // (An approval a call makes on its own target is one the call names: the others were set along the way.)
    approvals = await approvalChanges((r.approvals ?? []).map(approval => ({ approval, callTo: txs.find(t => t.to?.toLowerCase() === approval.emitter.toLowerCase())?.to ?? null })), account, deps, r.approvalState);
    // Warned of as a call's own run warns: the calls have no runs of their own here, and a batch made to run as one
    // (a call that leans on what another leaves) showed no warning of an operator approval set along the way.
    const declared = decoded.flatMap(d => d.declaredApprovals ?? []);
    for (const a of approvals) if (declared.some(x => x.kind === a.kind && sameAddress(x.token, a.token) && sameAddress(x.spender, a.spender))) a.direct = true;
    approvalWarnings(b, approvals, context.now);
    if (r.coreActions?.length) await simulatedCoreActions(r.coreActions, account.from, b, { deps, context });
    if (r.rulesNote) b.note(r.rulesNote);
    if (r.standIns?.length) b.note(standInsNote(r.standIns));
    if (priced) b.note(pricedNote('calls', priced));
  } else if (results) {
    const failed = results.findIndex(r => r.status === 'reverted');
    const gasUsed = results.reduce((sum, r) => sum + (r.gasUsed ?? 0n), 0n);
    simulation = { status: failed === -1 ? 'success' : 'reverted', source: `${results[0].source}, ${results.length - unlooked.length} calls in order`, gasUsed: gasUsed.toString(),
      ...(failed !== -1 && results[failed].revertReason && { revertReason: `call ${failed + 1}: ${results[failed].revertReason}` }), ...(named && { block: named.number.toString() }),
      ...(results[0].stateReadError && { stateReadError: results[0].stateReadError }) };
    b.note('The calls were simulated in order in one block, each seeing the effects of the calls before it.');
    // (The calls not got to aren't always the last ones: a call naming a gas limit no block holds is found wherever
    // it is. It read "12 of the first 11 calls", with a call found refused among those "not simulated".)
    if (unlooked.length) b.note(`The network would refuse ${results.filter(r => r.refused).length} of this batch's calls as they stand, and the preview stopped looking for more: ${callSpans(unlooked)} ${unlooked.length === 1 ? 'was' : 'were'} not simulated.`);
    if (asOneFails) b.warn('caution', 'atomic_batch_fails_as_one', `This batch is all-or-nothing, which a wallet makes of a plain account's calls by giving the account smart-account code (EIP-7702) and running them as one transaction. Run so here, on a stand-in for that code (which code is the wallet's choice), ${asOneFails.call ? `call ${asOneFails.call}` : 'a call'} fails${asOneFails.reason ? ` (${asOneFails.reason})` : ''}, and with it the whole batch: a contract can refuse or treat differently a caller that has code. What is shown is the calls run a transaction each, which go through.`);
    if (named) b.note(`Simulated on the state after ${blockText(named.number, named.time)}, in the block that followed: what the calls would have done then, not now.`);
    if (context.stateOverrides) b.warn('caution', 'state_overridden', overriddenWarning(context.stateOverrides));
    if (untraced) b.note(untraced);
    if (priced) b.note(pricedNote('calls', priced));
    if (results[0].basis === 'state' || results[0].basis === 'fork' || results.some(r => r.balancesRead)) b.note(simulationNote({ basis: results[0].basis, tokensRead: Math.max(...results.map(r => r.tokensRead ?? 0)), balancesRead: results.some(r => r.balancesRead), source: results[0].source }));
    if (failed === -1) {
      // Net across the batch: an intermediate token received by one call and spent by the next nets out, and an
      // approval used up or revoked by a later call shows its final state. (Each call's warnings already cover
      // approvals set along the way.)
      if (txs.every(t => t.from === txs[0].from)) {
        const basis = results[0].basis === 'state' || results[0].basis === 'fork' || results.every(r => r.balancesRead) ? 'simulated_state' as const : 'simulated_events' as const;
        assetChanges = [...await netChanges(results.flatMap(r => r.transfers), txs[0], deps, b, basis), ...await nftChanges(results.flatMap(r => r.nftTransfers ?? []), txs[0], deps, b, basis)];
        // The state read after the last call covers every permission touched by the batch.
        approvals = await approvalChanges(results.flatMap((r, i) => (r.approvals ?? []).map(approval => ({ approval, callTo: txs[i].to }))), txs[0], deps, results[results.length - 1].approvalState);
      }
    } else if (results[failed].refused) {
      // (A call the network wouldn't take as it stands isn't one that fails once mined: no fee is paid for it.)
      const reason = results[failed].revertReason ? ` (${results[failed].revertReason})` : '';
      if (batch.atomicRequired) b.warn('danger', 'batch_will_fail', `This batch is all-or-nothing, and the network would refuse call ${failed + 1} as it stands${reason}, so none of the calls would take effect.`);
      else b.warn('caution', 'batch_partial_failure', `The network would refuse call ${failed + 1} as it stands${reason}. The batch is not marked all-or-nothing, so the wallet may still carry out the other calls, leaving them in effect without it.`);
    } else if (batch.atomicRequired) {
      b.warn('danger', 'batch_will_fail', `This batch is all-or-nothing, and call ${failed + 1} is expected to fail, so none of the calls would take effect. You would still pay the network fee.`);
    } else {
      b.warn('caution', 'batch_partial_failure', `Call ${failed + 1} is expected to fail. The batch is not marked all-or-nothing, so the wallet may still carry out the other calls, leaving them in effect without it.`);
    }
  }
  // A call that has another account act (src/evm/smart-account.ts, accountCallAdapter): the batch's run read the
  // sender's balances. It is read again for that account (for the first three such accounts), as a single
  // transaction's run is (src/evm/transaction.ts): its changes and the approvals it leaves, beside the sender's.
  // Where it can't be, what the call has the account move is kept as the call asks it, and that is said.
  if (results && (whole || results.every(r => r.status === 'success')) && txs.every(t => t.from === txs[0].from)) {
    const sender = txs[0].from.toLowerCase();
    const read = new Set<string>();
    for (const account of acting.slice(0, 3)) {
      const theirs = ran && deps.simulator ? await forAccount(ran, { chainId: txs[0].chainId, from: account }, deps, b, true).catch(() => null) : null;
      if (!theirs) continue;
      read.add(account);
      assetChanges = [...assetChanges, ...theirs.assetChanges];
      accountApprovalWarnings(b, theirs.approvals, account, context.now);
      approvals = [...approvals, ...theirs.approvals];
    }
    if (read.size) b.note(`The batch's run was read again for ${[...read].map(a => shortAddress(a)).join(', ')}, the account${read.size === 1 ? '' : 's'} its calls have act: ${read.size === 1 ? 'its' : 'their'} balances and approvals are what those calls change.`);
    const asked = calls.flatMap((c, i) => c.assetChanges.filter(x => x.basis === 'requested' && acting.includes(x.account.toLowerCase()) && !read.has(x.account.toLowerCase())).map(x => ({ i, x })));
    if (asked.length) {
      const which = [...new Set(asked.map(t => t.i + 1))], one = which.length === 1;
      assetChanges = [...assetChanges, ...asked.map(t => t.x)];
      b.note(`Call${one ? '' : 's'} ${which.join(', ')} ${one ? 'has' : 'have'} another account make calls: what ${one ? 'it moves' : 'they move'} for that account is shown as the call${one ? ' asks' : 's ask'}. The batch's simulation read your own account's balances, not that account's.`);
    }
  }
  // A call's own 'state_overridden' (from a run its decoder made with them, as for a Safe's execTransaction) is said
  // once, for the batch.
  if (context.stateOverrides && calls.some(c => c.warnings.some(w => w.code === 'state_overridden'))) b.warn('caution', 'state_overridden', overriddenWarning(context.stateOverrides));
  // One simulation, the batch's, that didn't run for one reason is said once for the batch, not once a call (a
  // batch of 32 said it 32 times): at caution where a call of it runs code.
  const unrun = calls.map(c => c.warnings.find(w => w.code === 'simulation_unavailable'));
  const SAID = /^The transaction could not be simulated, so balance changes are based on the decoded request only(: what the code it runs would do was not checked)?\./;
  const whys = new Set(unrun.map(w => (w && SAID.test(w.message) ? w.message.replace(SAID, '') : null)));
  const saidOnce = calls.length > 1 && whys.size === 1 && !whys.has(null);
  if (saidOnce) {
    const unchecked = unrun.some(w => w!.severity === 'caution');
    b.warn(unchecked ? 'caution' : 'info', 'simulation_unavailable', `The batch could not be simulated, so balance changes are based on the decoded calls only${unchecked ? ': what the code they run would do was not checked' : ''}.${[...whys][0]}`);
  }
  const warnings: Warning[] = [...b.warnings, ...calls.flatMap((c, i) => c.warnings.filter(w => w.code !== 'state_overridden' && !(saidOnce && w.code === 'simulation_unavailable')).map(w => ({ ...w, message: `Call ${i + 1}: ${w.message}` })))];
  const statuses = calls.map(c => c.decoding.status);
  return {
    schema: 'signing-preview/1', method: 'wallet_sendCalls', kind: 'batch',
    network: chainId ? { kind: 'evm', chainId, name: chainName(chainId) } : null,
    title: calls.length === 1 ? calls[0].title : `${calls.length} actions: ${calls.map(c => c.title).join(' → ')}`,
    summary: `Runs ${calls.length} call${calls.length === 1 ? '' : 's'} in order${batch.atomicRequired ? ', all or nothing' : ''}. ${calls.map((c, i) => `(${i + 1}) ${c.summary}`).join(' ')}`,
    details: b.details, assetChanges, ...(approvals.length ? { approvals } : {}), warnings, attention: attentionOf(warnings),
    decoding: { status: statuses.every(s => s === 'full') ? 'full' : statuses.every(s => s === 'opaque') ? 'opaque' : 'partial', decoder: 'batch', notes: b.notes },
    // (A batch of one call is that call: its simulation is the batch's.)
    ...(simulation ? { simulation } : calls.length === 1 && calls[0].simulation ? { simulation: calls[0].simulation } : {}),
    ...(wholeTrace && { trace: wholeTrace }),
    calls,
  };
}
