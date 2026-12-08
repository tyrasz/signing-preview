import { attentionOf, formatUnits, MAX_UINT256, PreviewBuilder, sameAddress, shortAddress } from '../format.ts';
import { CHAINS, chainName, HYPERLIQUID, nodeRuns } from '../chains.ts';
import { withheld } from '../upstream.ts';
import type { ApprovalChange, AssetChange, Dependencies, Preview, PreviewContext, PreviewTrace, ReplayInfo, SimulationRequest, SimulationResult, SimulationSummary } from '../types.ts';
import { blockText, namedBlock, pinLatest, type BlockAt, type Pinned } from '../block.ts';
import { batchRefusal, OVER_THE_CAP_LOCALLY, withoutRefused } from '../simulation.ts';
import { compareWithReceipt, noTrace, sameRun, tracePreviews, type TraceEnv } from './trace.ts';
import { approvalChanges, approvalWarnings, codeless, effectOf, netChanges, nftChanges, noNodeFor, noNodeNote, pricedNote, roomFor, uncovered } from './effects.ts';
import { nativeAmount, type Adapter, type AuthorizationRequest, type Decoded, type Tx } from './common.ts';
import { delegatedAbis, delegationEffects, ownDelegateAfter, SUPPORTS_7702 } from './eip7702.ts';
import { expectedGasPrice, transactionChecks } from './tx-checks.ts';
import { erc20Adapter, nativeAdapter, unknownCallAdapter } from './erc20.ts';
import { abiAdapter } from './abi-adapter.ts';
import { textCalldataAdapter } from './text.ts';
import { accountCallAdapter, modularAccountCallAdapter, modularModuleAdapter, smartAccountAdapter } from './smart-account.ts';
import { entryPointAdapter } from './entry-point.ts';
import { seaportTxAdapter } from './seaport.ts';
import { safeExecAdapter } from './safe.ts';
import { seaDropAdapter } from './seadrop.ts';
import { lifiAdapter } from './lifi.ts';
import { relayAdapter, relayProxyAdapter, relayRouterAdapter } from './relay.ts';
import { binanceWalletAdapter } from './binance-wallet.ts';
import { rangoAdapter } from './rango.ts';
import { bscFeeRouterAdapter } from './bsc-fee-router.ts';
import { hyperlendIsolatedAdapter } from './hyperlend-isolated.ts';
import { beaconDepositAdapter } from './beacon-deposit.ts';
import { validatorRequestAdapter } from './validator-requests.ts';
import { uniswapV4PositionAdapter } from './uniswap-v4-positions.ts';
import { merkleClaimAdapter } from './merkle-claim.ts';
import { lendingManagerAdapter } from './lending-managers.ts';
import { eip3009TxAdapter } from './eip3009.ts';
import { thorchainAdapter } from './thorchain.ts';
import { callAttribution } from '../attribution.ts';
import { orbitInboxAdapter } from './orbit-inbox.ts';
import { aggregatorAdapters } from './aggregators.ts';
import { uniswapForkAdapter, uniswapRoutersAdapter } from './uniswap-routers.ts';
import { universalRouterAdapter } from './universal-router.ts';
import { kinetiqAdapter } from './kinetiq.ts';
import { creditDelegationAdapter, hyperlendGatewayAdapter, hyperlendPoolAdapter } from './hyperlend.ts';
import { cctpAdapter, cctpExtensionAdapter } from './cctp.ts';
import { bridge2Adapter, coreDepositWalletAdapter, coreWriterAdapter, hyperCoreSystemTransferAdapter, simulatedCoreActions } from './hyperliquid.ts';

/** Order matters: specific routes before generic ERC-20 shapes. */
export const ADAPTERS: Adapter[] = [
  smartAccountAdapter,
  entryPointAdapter,
  seaportTxAdapter,
  safeExecAdapter,
  seaDropAdapter,
  lifiAdapter,
  relayAdapter,
  relayProxyAdapter,
  relayRouterAdapter,
  binanceWalletAdapter,
  rangoAdapter,
  bscFeeRouterAdapter,
  hyperlendIsolatedAdapter,
  beaconDepositAdapter,
  validatorRequestAdapter,
  uniswapV4PositionAdapter,
  lendingManagerAdapter,
  orbitInboxAdapter,
  ...aggregatorAdapters,
  uniswapRoutersAdapter,
  uniswapForkAdapter,
  coreDepositWalletAdapter,
  hyperCoreSystemTransferAdapter,
  nativeAdapter,
  bridge2Adapter,
  cctpAdapter,
  cctpExtensionAdapter,
  coreWriterAdapter,
  kinetiqAdapter,
  hyperlendPoolAdapter,
  hyperlendGatewayAdapter,
  creditDelegationAdapter,
  eip3009TxAdapter,
  thorchainAdapter,
  merkleClaimAdapter,
  erc20Adapter,
  universalRouterAdapter,
  accountCallAdapter,
  modularAccountCallAdapter,
  modularModuleAdapter,
  abiAdapter,
  textCalldataAdapter,
  unknownCallAdapter,
];

export class RequestError extends Error {
  code = 'INVALID_REQUEST';
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX = /^0x([0-9a-fA-F]{2})*$/;

/**
 * A transaction's number. None is wider than 256 bits (a value is at most that, and gas, fees, nonce and chain ID
 * less), and one that is isn't read: a `value` of 250,000 digits came back as a preview with megabytes of digits
 * in it. Zeros before the number don't count.
 */
export function quantity(value: unknown, field: string): bigint {
  if (value === undefined || value === null || value === '') return 0n;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value)) {
    const digits = value.slice(2).replace(/^0+/, '');
    if (digits.length > 64) throw new RequestError(`${field} is wider than 256 bits`);
    return BigInt(`0x${digits || '0'}`);
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const digits = value.replace(/^0+/, '');
    if (digits.length > 78 || (digits.length === 78 && BigInt(digits) > MAX_UINT256)) throw new RequestError(`${field} is wider than 256 bits`);
    return BigInt(digits || '0');
  }
  throw new RequestError(`${field} must be a hex or decimal quantity`);
}

/** EIP-7702 `authorizationList` entries ({ address | contractAddress, chainId, nonce, r?, s?, yParity? | v? }). */
function authorizationList(raw: unknown): AuthorizationRequest[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new RequestError('"authorizationList" must be an array');
  return raw.map((entry, i) => {
    const field = `authorizationList[${i}]`;
    if (!entry || typeof entry !== 'object') throw new RequestError(`${field} must be an object`);
    const a = entry as Record<string, unknown>;
    const address = a.address ?? a.contractAddress;
    if (typeof address !== 'string' || !ADDRESS.test(address)) throw new RequestError(`${field}.address must be an address`);
    const out: AuthorizationRequest = { address: address.toLowerCase() };
    if (a.chainId !== undefined) out.chainId = Number(quantity(a.chainId, `${field}.chainId`));
    if (a.nonce !== undefined) out.nonce = quantity(a.nonce, `${field}.nonce`);
    if (a.r !== undefined || a.s !== undefined) {
      const word = (v: unknown, k: string) => {
        if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new RequestError(`${field}.${k} must be a 32-byte hex value`);
        return `0x${v.slice(2).padStart(64, '0')}` as `0x${string}`;
      };
      // Without the parity the signer can't be recovered, and guessing could attribute your own delegation to someone else.
      if (a.yParity === undefined && a.v === undefined) throw new RequestError(`${field} is signed but has no yParity`);
      const parity = Number(quantity(a.yParity ?? a.v, `${field}.yParity`));
      const yParity = parity >= 27 ? parity - 27 : parity;
      if (yParity !== 0 && yParity !== 1) throw new RequestError(`${field}.yParity must be 0 or 1`);
      out.signature = { r: word(a.r, 'r'), s: word(a.s, 's'), yParity };
    }
    return out;
  });
}

/** Normalises one eth_sendTransaction / wallet_sendCalls call object. */
export function normalizeTransaction(raw: unknown, context: PreviewContext, fallbackFrom?: string, fallbackChainId?: number): Tx {
  if (!raw || typeof raw !== 'object') throw new RequestError('Transaction must be an object');
  const t = raw as Record<string, unknown>;
  const from = (t.from ?? fallbackFrom ?? context.account) as string | undefined;
  if (typeof from !== 'string' || !ADDRESS.test(from)) throw new RequestError('Transaction is missing a valid "from" address');
  const to = t.to === undefined || t.to === null || t.to === '' ? null : t.to;
  if (to !== null && (typeof to !== 'string' || !ADDRESS.test(to))) throw new RequestError('"to" must be an address');
  const data = (t.data ?? t.input ?? '0x') as string;
  if (typeof data !== 'string' || !HEX.test(data)) throw new RequestError('"data" must be hex bytes');
  const chainId = t.chainId !== undefined ? Number(quantity(t.chainId, 'chainId')) : fallbackChainId ?? context.chainId;
  if (!chainId) throw new RequestError('Chain ID is unknown: include chainId in the transaction or the preview context');
  const authorizations = authorizationList(t.authorizationList);
  // Optional fields the wallet may already have filled in: kept only when present.
  const optional = (field: string) => t[field] === undefined || t[field] === null || t[field] === '' ? undefined : quantity(t[field], field);
  const fees = { gas: optional('gas') ?? optional('gasLimit'), gasPrice: optional('gasPrice'), maxFeePerGas: optional('maxFeePerGas'), maxPriorityFeePerGas: optional('maxPriorityFeePerGas'), nonce: optional('nonce') };
  // An access list in the standard shape ({ address, storageKeys }[]); anything else is left out.
  const accessList = Array.isArray(t.accessList) && t.accessList.length && t.accessList.every(a => a && typeof a === 'object' && ADDRESS.test(String((a as { address?: unknown }).address)) && Array.isArray((a as { storageKeys?: unknown }).storageKeys) && ((a as { storageKeys: unknown[] }).storageKeys).every(k => typeof k === 'string' && /^0x[0-9a-fA-F]{64}$/.test(k)))
    ? (t.accessList as { address: string; storageKeys: string[] }[]).map(a => ({ address: a.address.toLowerCase(), storageKeys: a.storageKeys.map(k => k.toLowerCase()) })) : undefined;
  return { chainId, from: from.toLowerCase(), to: to ? (to as string).toLowerCase() : null, data: data.toLowerCase() as `0x${string}`, value: quantity(t.value, 'value'), ...(authorizations?.length && { authorizations }), ...(authorizations && !authorizations.length && { emptyAuthorizations: true as const }),
    ...Object.fromEntries(Object.entries(fees).filter(([, v]) => v !== undefined)), ...(accessList && { accessList }) };
}

/**
 * A simulation outcome computed by the caller, e.g. a batch simulated in order. `result: null` means not covered;
 * `skipped` explains why this call was deliberately not simulated.
 */
export type PresetSimulation = { result: SimulationResult | null } | { error: string } | { skipped: string };

/** A token's own calls, and an NFT collection's: none of them takes the chain's coin. */
const TOKEN_CALLS = new Set(['erc20_transfer', 'erc20_transfer_from', 'erc20_approve', 'set_approval_for_all', 'weth_withdraw', 'permit2_approve', 'erc721_approve', 'erc721_transfer']);
/** Decoders that say themselves what data sent where there is no code does (text; the sender's own account), or have none to send. */
const READS_NO_CODE = new Set(['calldata_text', 'smart_account', 'account_call', 'native_transfer', 'contract_creation']);

/**
 * Whether the transaction's data goes to an address with no contract, where it runs nothing: the transaction
 * succeeds, the coin it carries goes to that address, and nothing of what the data spells happens. Asked of the
 * chain as it is now, so not for a past block; not of an address the chain's node runs itself (a precompile, Base's
 * own contracts), nor of one this run gives code (the transaction's own EIP-7702 authorizations, the caller's
 * state overrides). False where the chain can't be asked.
 */
async function noContractAt(tx: Tx, d: Decoded, deps: Dependencies, context: PreviewContext, delegated: Record<string, string> | undefined): Promise<boolean> {
  const to = tx.to;
  if (!to || tx.data === '0x' || READS_NO_CODE.has(d.decoder) || sameAddress(to, tx.from)) return false;
  if (context.replay || context.block !== undefined || BigInt(to) <= 0xffffn || nodeRuns(tx.chainId, to)) return false;
  if ([...Object.keys(delegated ?? {}), ...Object.keys(context.stateOverrides ?? {})].some(a => sameAddress(a, to))) return false;
  return codeless(deps, tx.chainId, to);
}

/** Runs the decoders; the generic unknown-call decoder always answers, so this always resolves. */
export async function decodeTransaction(tx: Tx, deps: Dependencies, context: PreviewContext): Promise<Decoded> {
  // A call to your own account in the transaction that delegates it runs the new delegate's code: decode against that.
  const delegate = tx.to && sameAddress(tx.to, tx.from) && deps.abis ? await ownDelegateAfter(tx) : undefined;
  const env = { deps: delegate ? { ...deps, abis: delegatedAbis(deps.abis!, tx.from, delegate) } : deps, context };
  const run = async (t: Tx) => { for (const adapter of ADAPTERS) { const result = await adapter(t, env); if (result) return result; } throw new Error('no decoder answered'); };
  const full = await run(tx);
  // An ERC-8021 attribution at the end is the app's or wallet's, which the contract ignores. The call is read whole
  // first (bytes that only look like one are the call's own); where that reads nothing, without it.
  const attribution = tx.to && full.status === 'opaque' ? callAttribution(tx.data) : undefined;
  if (!attribution) return full;
  const stripped = await run({ ...tx, data: tx.data.slice(0, tx.data.length - attribution.bytes * 2) as `0x${string}` });
  return stripped.status === 'opaque' ? full : stripped;
}

/** `decoded`: the result of decodeTransaction when the caller already has it (batches decode before simulating). */
export async function previewTransaction(tx: Tx, deps: Dependencies, context: PreviewContext, method: string, preset?: PresetSimulation, decoded?: Decoded): Promise<Preview> {
  const d = decoded ?? await decodeTransaction(tx, deps, context);
  const b = d.b;
  // What the decoder said of the call, before anything is added to it (taken back where the call runs nothing, below).
  const read = { details: [...b.details], warnings: [...b.warnings], notes: [...b.notes] };
  // Who the app or wallet says brought it (ERC-8021): a suffix the contract ignores.
  const attribution = tx.to ? callAttribution(tx.data) : undefined;
  if (attribution) b.detail('Attribution (ERC-8021)', attribution.parts.join('; '));
  if (!CHAINS[tx.chainId]) b.warn('caution', 'unsupported_chain', `Chain ${tx.chainId} is not one of the supported networks (${Object.values(CHAINS).map(c => c.name).join(', ')}). Token names and routes were not checked for it.`);
  if (context.account && !sameAddress(context.account, tx.from)) b.warn('danger', 'sender_mismatch', `The transaction's sender (${tx.from}) is not the connected account (${context.account}).`);
  if (context.chainId && context.chainId !== tx.chainId) b.warn('caution', 'chain_mismatch', `The transaction targets ${chainName(tx.chainId)}, but the wallet is on ${chainName(context.chainId)}.`);
  if (tx.value > 0n && tx.data !== '0x' && !['weth_deposit', 'kinetiq_stake', 'thorchain_deposit'].includes(d.decoder)) {
    const chain = CHAINS[tx.chainId];
    b.detail('Native value attached', `${formatUnits(tx.value, chain?.nativeDecimals ?? 18)} ${chain?.nativeSymbol ?? ''}`.trim(), tx.value.toString());
  }

  // EIP-7702: the authorization list can hand the account to a contract, whatever the call itself does.
  let { title, summary } = d;
  let { decoder, status } = d;
  const delegation = await delegationEffects(tx, deps, b);
  // Data sent to an address with no contract (noContractAt). transfer(…) sent to a plain address with 1 ETH read
  // as "Send 1,000,000 base units of token …", the ETH a detail; so does a contract's address on a chain it isn't
  // deployed on. Said as what it is: a send of the coin, or nothing. A batch's call, or a transaction with others
  // pending before it, is only warned of: one before it can create the contract.
  const coin = nativeAmount(tx.chainId, tx.value);
  const coinOut = (): AssetChange => ({ direction: 'out', account: tx.from, amount: coin.slice(0, coin.indexOf(' ')), symbol: coin.slice(coin.indexOf(' ') + 1), raw: tx.value.toString(), asset: 'native', basis: 'requested' });
  const bare = await noContractAt(tx, d, deps, context, delegation?.codeOverrides);
  const before = method === 'wallet_sendCalls' ? 'an earlier call of the batch' : context.pendingTransactions?.length ? 'a transaction pending before this one' : undefined;
  if (bare && before) {
    b.warn('caution', 'call_to_no_code', `${tx.to} has no contract on ${chainName(tx.chainId)} now. Unless ${before} creates one there, this call's data runs nothing${tx.value > 0n ? `, and the ${coin} it carries goes to that address as a plain transfer` : ''}.`);
  } else if (bare) {
    const short = shortAddress(tx.to!);
    b.warn(tx.value > 0n ? 'danger' : 'caution', 'call_to_no_code', `${tx.to} has no contract on ${chainName(tx.chainId)}: the data this transaction carries runs nothing there, whatever it spells${tx.value > 0n ? `, and the ${coin} sent with it goes to that address as a plain transfer` : '. Nothing moves, and the network fee is still paid'}.`);
    // What the decoder said is of a contract that isn't there: its details, warnings and notes (a token's name
    // unverified, an unlimited allowance, a call nothing reads) are taken back, and what it read is one detail.
    for (const [all, those] of [[b.details, read.details], [b.warnings, read.warnings], [b.notes, read.notes]] as [unknown[], unknown[]][]) for (const x of those) { const i = all.indexOf(x); if (i !== -1) all.splice(i, 1); }
    b.detail('Address', tx.to!).detail('Data', `${(tx.data.length - 2) / 2} bytes, which run nothing`).detail('The data reads as', title);
    title = tx.value > 0n ? `Send ${coin} to ${short}` : `Call ${short}, where there is no contract`;
    summary = tx.value > 0n ? `Sends ${coin} to ${short}, an address with no contract: the data sent with it runs nothing.` : `Sends data to ${short}, an address with no contract: nothing runs, and only the network fee is spent.`;
    decoder = 'call_to_no_code';
    status = 'full';
  }
  if (delegation) {
    const own = delegation.ownDelegate, nothingElse = tx.value === 0n && tx.data === '0x';
    if (own && nothingElse) {
      // By its address: the name its source gives it is its author's to choose, and this hands the account over.
      title = `Delegate your account to ${shortAddress(own.address)} (EIP-7702)`;
      summary = `Sets your account's code to delegate to ${own.address}${own.name ? ` (named ${own.name} in its published source)` : ''}: that contract's code will run as your account.`;
    } else if (delegation.ownRevoke && nothingElse) {
      title = "Remove your account's EIP-7702 delegation";
      summary = 'Clears the code your account delegates to, so it becomes a plain account again.';
    } else {
      summary = `${summary.replace(/\.$/, '')}. It also ${delegation.clause}.`;
    }
  }

  let assetChanges = bare && !before ? (tx.value > 0n ? [coinOut()] : []) : d.assetChanges;
  // The chain's coin sent with a token's own call: it read as "Send 1 USDC", the coin a detail. No standard token
  // takes it (the transaction fails), and a contract that does keeps it.
  if (tx.value > 0n && TOKEN_CALLS.has(d.decoder) && !(bare && !before)) {
    b.warn('caution', 'value_with_token_call', `This call also sends ${coin} to the contract it calls (${shortAddress(tx.to!)}). A token's own call takes none: a standard token refuses the transaction for it, and a contract that accepts it keeps the ${coin}.`);
    assetChanges = [...assetChanges, coinOut()];
  }
  let approvals: ApprovalChange[] = [];
  let simulation: SimulationSummary | undefined;
  let outcome = preset;
  // The account the transaction has act, where it isn't the sender (Decoded.account): what is decoded is that
  // account's, and so is what matters of the simulation.
  const subject = d.account && !sameAddress(d.account, tx.from) ? { chainId: tx.chainId, from: d.account.toLowerCase() } : undefined;
  // And the accounts its calls hand calls on to (Decoded.actors), the first three: read for too.
  const actors = [...new Set((d.actors ?? []).map(a => a.toLowerCase()))].filter(a => !sameAddress(a, tx.from) && a !== subject?.from).slice(0, 3);
  // Whether the run shown is the local EVM's, not the node's: another account's reading of it is then the local EVM's too.
  let localEvm = false;
  // What was simulated for the result shown (the wallet's pending transactions, then this one), for tracing it.
  let ran: SimulationRequest[] | undefined;
  // A replay shown as the local EVM ran it, where the node's run wasn't what the receipt says: why (see below).
  let localRun: string | undefined;
  let trace: PreviewTrace | undefined;
  // A mined transaction replayed where it ran (src/replay.ts), or a past block named for the simulation
  // (PreviewContext.block); else the latest block, named only when a trace has to run on the same one.
  const replay = context.replay;
  let named: Pinned | undefined;
  let at: BlockAt | undefined;
  let replayed: ReplayInfo | undefined;
  // Simulating without the delegation would run the call against the account's old code, so it would show nothing
  // about what the delegate does.
  // With the delegations applied as code overrides, the simulation runs the transaction as it will be: calls to the
  // account run the delegate's code. Only on chains that apply EIP-7702.
  // A batch's call, simulated with the batch on the block its context names: the same block, read once.
  if (outcome && 'result' in outcome && !replay && context.block !== undefined) named = await namedBlock(context, deps.rpc, tx.chainId)?.catch(() => undefined);
  // A simulator that says it has no node for the chain simulates nothing on it, and the preview says so (a null
  // from one that doesn't say is the decoded request alone, as it was; so is a batch's call with no result of its
  // own, on a chain there is a node for).
  if (uncovered(deps, tx.chainId) && (!outcome || ('result' in outcome && !outcome.result))) outcome = { error: noNodeFor(tx.chainId) };
  if (!outcome && delegation && deps.simulator && !SUPPORTS_7702.has(tx.chainId)) outcome = { skipped: "This chain doesn't apply EIP-7702 authorizations, so the transaction was not simulated." };
  if (!outcome && deps.simulator) {
    try {
      const request = simulationRequest(tx, d);
      if (delegation && Object.keys(delegation.codeOverrides).length) {
        request.stateOverrides = Object.fromEntries(Object.entries(delegation.codeOverrides).map(([a, code]) => [a, { code }]));
        const signed = (tx.authorizations ?? []).filter(a => a.signature);
        const hex = (v: bigint | number) => `0x${v.toString(16)}`;
        if (signed.length) request.authorizationList = signed.map(a => ({ address: a.address, chainId: hex(a.chainId ?? tx.chainId), nonce: hex(a.nonce ?? 0n), r: a.signature!.r, s: a.signature!.s, yParity: hex(a.signature!.yParity) }));
        const unsigned = (tx.authorizations ?? []).filter(a => !a.signature);
        if (unsigned.length) request.unsignedAuthorizations = unsigned.map(a => ({ address: a.address, chainId: a.chainId ?? tx.chainId }));
        b.note('Simulated with the EIP-7702 authorizations applied: the delegated accounts run their new code.');
      }
      // A trace is run apart, in a local EVM: the block is named (the latest, and the header of the one after it), so
      // that both simulations run in the same one.
      // State the caller set for the simulation (PreviewContext.stateOverrides), under the request's own.
      if (context.stateOverrides && !replay) request.stateOverrides = withOverrides(context.stateOverrides, request.stateOverrides);
      named = replay ? undefined : await namedBlock(context, deps.rpc, tx.chainId);
      // A gas limit over the cap on ordinary gas, on Ethereum or its testnet: the block is named too, to know whether
      // its rules are Amsterdam's (see below).
      const overCap = !replay && tx.gas !== undefined && tx.gas > ORDINARY_GAS_CAP && (tx.chainId === 1 || tx.chainId === 11155111);
      at = replay?.at ?? named?.at ?? (context.trace || overCap ? await pinLatest(deps.rpc, tx.chainId) : undefined);
      if (at) request.at = at;
      // A replay runs at the price the transaction paid, after the transactions before it in its block (named with
      // the block: they run first, and only this one is reported).
      if (replay) { request.gasPrice = replay.gasPrice; request.at = { ...replay.at, before: replay.before }; if (replay.receipt.gasForL1) request.gasForL1 = replay.receipt.gasForL1; if (replay.blobVersionedHashes) { request.blobVersionedHashes = replay.blobVersionedHashes; request.maxFeePerBlobGas = replay.maxFeePerBlobGas; } }
      const pending = replay ? [] : pendingRequests(tx, context).map(p => (at ? { ...p, at } : p));
      ran = [...pending, request];
      // What the transaction would pay now (or in the block named), read while the simulation runs (see the priced run below).
      const pricing = replay ? Promise.resolve(undefined) : expectedGasPrice(tx, deps, named?.at.header.baseFeePerGas).catch(() => undefined);
      if (pending.length && deps.simulator.simulateBatch) {
        // On top of the wallet's pending transactions, in order: this one is the last call of the batch.
        // (A node refuses the lot where one of them is a transaction the network wouldn't take, without saying
        // which: after a pending transfer of everything the account holds, a transaction sending 1 wei was "could
        // not be simulated", with no warning. Found as in a batch (withoutRefused): a pending one is said to fail,
        // and this one is run without it; this one is refused, with why.)
        const all = [...pending, request];
        const results = await deps.simulator.simulateBatch(all).catch(async (e: unknown) => {
          const message = e instanceof Error ? e.message : String(e), why = batchRefusal(message, all);
          const recovered = why ? await withoutRefused(all, deps.simulator!, why.first, why.overBlock).catch(() => null) : null;
          // (With more refused than are looked for, this one, the last, wasn't got to: nothing to say of it.)
          if (!recovered || recovered.unknown.includes(all.length - 1)) throw e;
          ran = recovered.live.map(i => all[i]);
          return recovered.results;
        });
        const failed = results ? results.slice(0, -1).findIndex(r => r.status === 'reverted') : -1;
        if (failed !== -1) b.warn('caution', 'pending_transaction_fails', `Your pending transaction #${failed + 1} is expected to fail${results![failed].revertReason ? ` (${results![failed].revertReason})` : ''}, so this one was simulated after a failed transaction.`);
        b.note(`Simulated after your ${pending.length} pending transaction${pending.length === 1 ? '' : 's'}, in order, as they will run before it.`);
        outcome = { result: results ? results[results.length - 1] : null };
      } else {
        if (pending.length) b.note("Your pending transactions couldn't be simulated before this one on this chain, so the simulation runs on the latest state without them.");
        outcome = { result: await deps.simulator.simulate(request) };
        // A replay has its receipt to go by. Where the node's run isn't what the receipt says, the local EVM runs
        // the transaction too, and if its run is what happened, it is the one shown, and the one a trace is of.
        // Two ways a node's run is known to go wrong: a block in its parent's second (BNB Chain's often are) runs
        // a second later on the node, which takes no other time, so a transaction that reads the time comes out
        // differently (the local EVM runs it at the block's own); and from Amsterdam on, a gas limit over 16,777,216
        // holds the rest back for new state, which Sepolia's node doesn't do when it simulates (a transaction that
        // failed on a 70,000,000 limit used 16,777,216 on the chain and 50,000,000 in the node's simulation).
        if (replay && outcome.result && deps.simulator.trace) {
          const nodes = compareWithReceipt(outcome.result, replay.receipt);
          let shifted: { request: SimulationRequest; result: SimulationResult } | null = null;
          // A block in its parent's second: first the node again, at the right time, with the second's earlier
          // blocks merged into one (ReplayContext.sameSecond).
          const second = !nodes.matches && replay.sameSecond ? await replay.sameSecond().catch(() => undefined) : undefined;
          const together: SimulationRequest | undefined = second && { ...request, at: { ...second.at, before: second.before } };
          const merged = together && await deps.simulator.simulate(together).catch(() => null);
          if (second && together && merged && compareWithReceipt(merged, replay.receipt).matches) {
            outcome = { result: merged }; ran = [together];
            localRun = `${SAME_SECOND} It was run instead with the ${second.before.length} transactions before it in that second (${second.blocks === 1 ? 'those of the block before and' : `those of the ${second.blocks} blocks before and`} its own block's), as one block at the block's own time on the state of block ${(second.at.header.number - 1n).toLocaleString('en-US')}, and came out as its receipt says (there the block's number reads ${second.at.header.number.toLocaleString('en-US')}).`;
          } else if (!nodes.matches && (shifted = await l1Shifted(request, outcome.result, replay.receipt, deps))) {
            outcome = { result: shifted.result }; ran = [shifted.request];
            localRun = `${L1_SHIFTED} Run again with the gas limit moved by what the node charged over the receipt's L1 gas (${(shifted.request.gas! - request.gas!).toLocaleString('en-US')} gas), so that the call started with the gas it had on-chain, it came out as its receipt says.`;
          } else if (!nodes.matches) {
            const exact: SimulationRequest = replay.ownTimestamp !== undefined ? { ...request, at: { ...request.at!, header: { ...request.at!.header, ownTimestamp: replay.ownTimestamp } } } : request;
            const own = (await deps.simulator.trace([exact], { budgetMs: REPLAY_TRACE_MS }).catch(() => null))?.[0];
            if (own && compareWithReceipt(own, replay.receipt).matches) { outcome = { result: { ...own, source: LOCAL_RUN } }; ran = [exact]; localEvm = true; localRun = replay.ownTimestamp !== undefined ? OWN_TIME : `The chain's node ran this transaction differently from its receipt (${nodes.differences!.join('; ')}). The run shown is the local EVM's, which is what the receipt says.`; }
          }
        }
      }
      // From Amsterdam on, what a gas limit holds over 16,777,216 is kept back for new state: the code has the cap
      // to run on, and a transaction that burns all its gas burns that much. Sepolia's node doesn't simulate that
      // (it gives the whole limit as ordinary gas), so for such a request the local EVM runs it too, and where the
      // two come out differently, the local EVM's run is the one shown.
      // (RpcSimulator hands such a request to the local EVM itself where it has one, and its result says so: then
      // there is no run of the node's to set it beside.)
      if (overCap && at?.header.amsterdam && outcome.result?.source.includes(OVER_THE_CAP_LOCALLY)) {
        localEvm = true;
        b.note(`The gas limit (${tx.gas!.toLocaleString('en-US')}) is over what a transaction has to run on here (${ORDINARY_GAS_CAP.toLocaleString('en-US')}): the rest only pays for new state. The chain's node doesn't simulate that (it gives the whole limit as ordinary gas), so the run shown is the local EVM's.`);
      } else if (overCap && at?.header.amsterdam && outcome.result && deps.simulator.trace) {
        const own = (await deps.simulator.trace([...pending, request]).catch(() => null))?.at(-1);
        if (own && (!sameRun(own, outcome.result) || own.gasUsed !== outcome.result.gasUsed)) {
          outcome = { result: { ...own, source: LOCAL_RUN } };
          localEvm = true;
          b.note(`The gas limit (${tx.gas!.toLocaleString('en-US')}) is over what a transaction has to run on here (${ORDINARY_GAS_CAP.toLocaleString('en-US')}): the rest only pays for new state. The chain's node doesn't simulate that and its run came out differently, so the run shown is the local EVM's.`);
        }
      }
      // Contracts read the price the transaction pays (tx.gasprice, and the base fee): a pool taxing swaps by the
      // priority fee, a refund paid at the gas price. The first run is at no price (a price needs a gas limit the
      // sender can afford, which isn't known before it); the transaction then runs again at the price it would pay
      // now, with room over the gas it used, and if that changes what it does, the priced run is the one shown.
      const first = outcome.result;
      const price = first?.status === 'success' && !first.limited && first.gasUsed !== undefined ? await pricing : undefined;
      if (first && price) {
        try {
          const priced: SimulationRequest = { ...request, gas: tx.gas ?? roomFor(first.gasUsed!), ...(tx.gas === undefined && { gasRoom: true }), gasPrice: price.gasPrice, baseFee: price.baseFee };
          const again = pending.length && deps.simulator.simulateBatch ? (await deps.simulator.simulateBatch([...pending, priced]))?.at(-1) : await deps.simulator.simulate(priced);
          // (Not a priced run whose balances couldn't be read, where the first run's were: what differs may be only that.
          // Nor one that was refused before it ran, by the node or by the local EVM (`refused`; the node's is
          // `limited` too): an account with no coin for the fee, as a gasless wallet's has none, was shown failing a
          // transfer it could make, "can't cover the value it sends", where it sent none. Whether the sender can
          // pay the fee is the fee check's.)
          // (What it does for the account that acts in the sender's place, and for those handed calls, counts as
          // what it does for the sender: by the runs' events, the balances read being the sender's.)
          const changed = [tx.from, ...(subject ? [subject.from] : []), ...actors].some(account => effectOf(again!, account) !== effectOf(first, account));
          // (Nor one that saw less than the first: the probe's answer after the local EVM's, whose run this time
          // went over its budget. What it lacks would read as what the price changed.)
          if (again && !again.limited && !again.refused && changed && !(again.stateReadError && !first.stateReadError) && !(again.partial && !first.partial)) {
            outcome = { result: again };
            ran = [...pending, priced];
            b.note(pricedNote('transaction', price));
          }
        } catch { /* the node refused the priced run (the balance doesn't cover its gas, say): the first stands */ }
      }
    } catch (error) {
      // (A failure's text goes into the preview, which its caller reads: without where a node is, src/upstream.ts.)
      outcome = { error: withheld(error instanceof Error ? error.message : String(error)) };
    }
  }
  // A call that runs code (calldata, or a contract's creation) and wasn't run is unchecked, and says so at caution:
  // whoever wrote the code can also see to it that it isn't run here (a contract that outlasts the simulation's
  // time), and "could not be simulated" at info read as nothing to see. A plain send runs no code of the sender's
  // choosing, and what it moves is its value.
  const runsCode = !tx.to || (tx.data !== undefined && tx.data !== '0x');
  if (outcome && 'skipped' in outcome) {
    simulation = { status: 'unavailable', source: 'simulator', error: outcome.skipped };
    b.warn(runsCode ? 'caution' : 'info', 'simulation_skipped', outcome.skipped);
  } else if (outcome && 'error' in outcome) {
    simulation = { status: 'unavailable', source: 'simulator', error: outcome.error };
    // (With why, where it is the node's doing and passes: a public RPC limiting requests, or not answering.)
    const why = outcome.error === noNodeFor(tx.chainId) ? noNodeNote(tx.chainId)
      // (src/node-chain.ts: a node that answers as another chain is not read from.)
      : /^the node configured for .* says it is on /.test(outcome.error) ? ` The node this previewer was given for ${chainName(tx.chainId)} is on another chain, so nothing is read from it: that is the previewer's configuration to fix.`
      : /\b429\b|rate limit|too many requests/i.test(outcome.error) ? " The chain's node is limiting requests (a public RPC's limits): try again in a moment, or use an RPC of your own."
      : /the preview's time \(/.test(outcome.error) ? ` The simulation hadn't finished when ${outcome.error.replace(/ before this finished$/, '')}.`
      : /timed? ?out|timeout|aborted|fetch failed|ECONN|ENOTFOUND|socket/i.test(outcome.error) ? " The chain's node didn't answer: try again in a moment." : '';
    b.warn(runsCode ? 'caution' : 'info', 'simulation_unavailable', `The transaction could not be simulated, so balance changes are based on the decoded request only${runsCode ? ': what the code it runs would do was not checked' : ''}.${why}`);
  } else if (outcome?.result) {
    // A null result means this simulator does not cover the call: show the decoded request only.
    let sim = outcome.result;
    // A revert under the request's own gas limit: run it again without the limit to see whether the limit is why.
    // (Not one refused for a limit that is too high: without the limit it runs, and too little gas isn't why.)
    // (Nor a local run of a limit over Amsterdam's cap: the node, asked with no limit, runs the code on its whole
    // allowance, where the chain gives it the cap whatever the limit. Set beside the local run that stopped at the
    // cap, it read "the gas limit (36,147,392) is below the 20,000,000 gas this call needs". What stops it is the
    // cap, and that is said.)
    // Only on a chain whose blocks are Amsterdam's (a replay's local run on any other chain has no such cap), and
    // only where the run used up exactly the cap: one that ran out paying for new state stopped short of it or past
    // it, and a higher limit does help that (a creation of 12,000 bytes of code ran out on 17,000,000 and runs on
    // 19,500,000). That one is left as it failed: the node's run on no limit says nothing of it either.
    const capped = !!at?.header.amsterdam && tx.gas !== undefined && tx.gas > ORDINARY_GAS_CAP && (sim.source.includes(OVER_THE_CAP_LOCALLY) || sim.source === LOCAL_RUN);
    if (capped && sim.status === 'reverted' && /out of gas/i.test(sim.revertReason ?? '') && sim.gasUsed === ORDINARY_GAS_CAP) {
      // Whether a higher limit helps: new state is paid for from what a limit holds over the cap, and from the gas
      // the code runs on once that is gone, so a run that used up the cap may only have had too small a limit. The
      // same call on all a block holds says (a limit over the cap is run in the local EVM: OVER_THE_CAP_LOCALLY).
      const most = at!.header.gasLimit;
      const roomy = deps.simulator && most > tx.gas! && !context.pendingTransactions?.length && !replay
        ? await deps.simulator.simulate({ ...simulationRequest(tx, d), gas: most, at, ...(context.stateOverrides && { stateOverrides: context.stateOverrides }) }).catch(() => null) : null;
      const local = !!roomy && roomy.source.includes(OVER_THE_CAP_LOCALLY);
      const limit = tx.gas!.toLocaleString('en-US'), cap = ORDINARY_GAS_CAP.toLocaleString('en-US');
      sim = { ...sim, revertReason: local && roomy!.status === 'success' && roomy!.gasUsed !== undefined
        ? `out of gas: the gas limit (${limit}) is below the ${roomy!.gasUsed.toLocaleString('en-US')} gas this call needs, new state included (what a limit holds over ${cap} pays for new state alone, and the code runs on the rest)`
        : `out of gas: of its gas limit (${limit}) the code has ${cap} to run on here (the rest only pays for new state), and it needs more${local ? ": a higher limit doesn't help" : ''}` };
    }
    else if (sim.status === 'reverted' && tx.gas !== undefined && !capped && deps.simulator && !context.pendingTransactions?.length && !replay && !/^gas limit too high/.test(sim.revertReason ?? '')) {
      try {
        const unlimited = await deps.simulator.simulate({ ...simulationRequest(tx, d), gas: undefined, ...(at && { at }), ...(context.stateOverrides && { stateOverrides: context.stateOverrides }) });
        // (What it needs is its peak, before its refund, where the simulator says: a call clearing slots used 36,824
        // in the end and ran out on 40,000, having needed 46,030 on the way. Quoted as needing 36,824, the message
        // gave less than the limit it had just run out on.)
        const needs = unlimited?.gasPeak ?? unlimited?.gasUsed;
        if (unlimited?.status === 'success') sim = { ...sim, revertReason: `out of gas: the gas limit (${tx.gas.toLocaleString('en-US')}) is below the ${needs !== undefined ? `${needs.toLocaleString('en-US')} gas` : 'gas'} this call needs${unlimited.gasPeak !== undefined && unlimited.gasUsed !== undefined ? ` while it runs (${unlimited.gasUsed.toLocaleString('en-US')} in the end, after its refund)` : ''}` };
      } catch { /* keep the first answer */ }
    }
    if (context.stateOverrides && !replay && !preset) b.warn('caution', 'state_overridden', overriddenWarning(context.stateOverrides));
    const stateBlock = replay ? BigInt(replay.at.block) : named?.number;
    simulation = { status: sim.status, source: sim.source, ...(sim.gasUsed !== undefined && { gasUsed: sim.gasUsed.toString() }), ...(sim.revertReason && { revertReason: sim.revertReason }), ...(stateBlock !== undefined && { block: stateBlock.toString() }), ...(sim.stateReadError && { stateReadError: sim.stateReadError }) };
    if (sim.status === 'reverted') {
      // (One the network refuses before any of it runs, for what its sender can't pay or a gas limit under what its
      // calldata costs, isn't mined at all: no fee is paid for it.)
      b.warn('danger', 'simulation_reverted', replay ? `The transaction failed${sim.revertReason ? `: ${sim.revertReason}` : ''}. Its sender still paid the network fee.`
        : sim.refused ? `The network would refuse this transaction as it stands${sim.revertReason ? `: ${sim.revertReason}` : ''}. It would not be mined.`
        : `The transaction is expected to fail${sim.revertReason ? `: ${sim.revertReason}` : ''}. You would still pay the network fee.`);
    } else if (sim.limited) {
      b.note(sim.note ?? "Checked with eth_call: the call succeeds at the latest block. This chain's RPC can't simulate transfers, so balance changes are based on the decoded request.");
    } else {
      const basis = sim.basis === 'state' || sim.basis === 'fork' || sim.balancesRead ? 'simulated_state' as const : 'simulated_events' as const;
      const simulated = [...await netChanges(sim.transfers, tx, deps, b, basis), ...await nftChanges(sim.nftTransfers ?? [], tx, deps, b, basis)];
      const declared = (a: ApprovalChange) => !!d.declaredApprovals?.some(x => x.kind === a.kind && sameAddress(x.token, a.token) && sameAddress(x.spender, a.spender));
      // A simulation reads the balances of one account, the sender's: the same run again, read for the account that
      // acts in the sender's place (Decoded.account), and for the accounts the calls hand calls on to
      // (Decoded.actors). The acting account's changes come first; the sender's own (the coin sent with the call,
      // anything a call takes from or pays to the sender) after them; then the others', each under its account.
      const reads: { account: string; assetChanges: AssetChange[]; approvals: ApprovalChange[] }[] = [];
      const unread: string[] = [];
      for (const account of [...(subject ? [subject.from] : []), ...actors]) {
        const theirs = ran && deps.simulator ? await forAccount(ran, { chainId: tx.chainId, from: account }, deps, b, false, localEvm).catch(() => null) : null;
        if (theirs) reads.push({ account, ...theirs }); else unread.push(account);
      }
      // (What the request asks of an account whose run couldn't be read is kept, as it asks it.)
      const asked = (account: string) => assetChanges.filter(c => c.basis === 'requested' && sameAddress(c.account, account));
      const of = (account: string) => reads.find(r => r.account === account)?.assetChanges ?? asked(account);
      if (subject) {
        const short = shortAddress(subject.from), theirs = reads.find(r => r.account === subject.from);
        if (theirs) {
          for (const a of theirs.approvals) if (declared(a)) a.direct = true;
          b.note(`The run was read twice: for your own account, and for ${short}, whose balances and approvals are what the calls change.`);
        } else if (!preset) b.note(`What the calls move for ${short} is shown as they ask: the simulation read your own account's balances, not that account's.`);
        assetChanges = [...(theirs ? theirs.assetChanges : assetChanges.filter(c => !actors.some(a => sameAddress(a, c.account)))), ...simulated, ...actors.flatMap(of)];
        // What leaves the sender's own account beyond the coin it sends with the call isn't the account's doing
        // for itself: something the calls reach can spend the sender's tokens, or charges whoever submits it.
        const own = simulated.filter(c => c.direction === 'out' && !(c.asset === 'native' && c.raw !== undefined && BigInt(c.raw) <= tx.value));
        if (own.length) b.warn('caution', 'account_call_takes_yours', `The transaction also takes ${own.map(c => `${c.amount} ${c.symbol}`).join(', ')} out of your own account (${shortAddress(tx.from)}), not ${short}'s: something the calls reach can spend your tokens (an allowance you gave), or charges whoever submits it.`);
      } else if (actors.length) {
        // (The sender's own batch: what it moves itself as the run says, or as it asks where the run shows nothing.)
        const mine = assetChanges.filter(c => !actors.some(a => sameAddress(a, c.account)));
        assetChanges = [...(simulated.length || !mine.length ? simulated : mine), ...actors.flatMap(of)];
      } else if (simulated.length || !assetChanges.length) assetChanges = simulated;
      const handed = actors.filter(a => reads.some(r => r.account === a)), left = actors.filter(a => unread.includes(a));
      if (handed.length) b.note(`The run was read again for ${handed.map(a => shortAddress(a)).join(', ')}, the account${handed.length === 1 ? '' : 's'} the calls hand calls on to: ${handed.length === 1 ? 'its' : 'their'} balances and approvals are what those calls change.`);
      if (left.length && !preset && left.some(a => asked(a).length)) b.note(`What the calls move for ${left.map(a => shortAddress(a)).join(', ')} is shown as they ask: the simulation read your own account's balances, not ${left.length === 1 ? "that account's" : "those accounts'"}.`);
      const own = await approvalChanges((sim.approvals ?? []).map(approval => ({ approval, callTo: tx.to })), tx, deps, sim.approvalState);
      // Approvals the decoded request already shows (e.g. a router's Permit2 permit step) are not hidden.
      for (const a of own) if (!subject && declared(a)) a.direct = true;
      // The sender's own first, then what each other account grants along the way, said of it: told together where
      // they are of one kind (a preview carries each code once, and the account's alone would hide the sender's).
      approvalWarnings(b, own, context.now);
      for (const r of reads) accountApprovalWarnings(b, r.approvals, r.account, context.now);
      approvals = [...reads.filter(r => r.account === subject?.from).flatMap(r => r.approvals), ...own, ...reads.filter(r => r.account !== subject?.from).flatMap(r => r.approvals)];
      if (sim.coreActions?.length && !sameAddress(tx.to ?? '', HYPERLIQUID.coreWriter)) await simulatedCoreActions(sim.coreActions, tx.from, b, { deps, context });
      // A batch's call leaves the block to the batch's own note.
      b.note(replay || named ? pastNote(sim, preset ? undefined : named) : simulationNote(sim));
      // A simulation the local EVM ran itself, under rules that may not be the chain's: it says so.
      if (sim.rulesNote) b.note(sim.rulesNote);
      // And one that ran contracts the node runs itself (Base's B20 tokens) from their Solidity references.
      if (sim.standIns?.length) b.note(standInsNote(sim.standIns));
    }
    // A replay against its receipt: the same outcome, events and gas say the run shown is what happened.
    if (replay) {
      const compared = compareWithReceipt(sim, replay.receipt);
      replayed = { ...replay.info, ...compared };
      // (Not all of them, where the node couldn't run them all within the gas it allows one simulation: BlockAt.related.)
      const leftOut = sim.earlierLeftOut ?? 0;
      const after = leftOut ? `after ${replay.earlier - leftOut} of the ${replay.earlier} transactions before it in the block (the chain's node couldn't run them all within the gas it allows one simulation: those from the same sender, to the same contract or with the same contracts' events ran, and the latest of the rest)`
        : `after the ${replay.earlier} transaction${replay.earlier === 1 ? '' : 's'} before it in the block${replay.at.state ? " (the state they left read from the block's access list)" : ''}`;
      const where = `Replayed where it ran: in ${blockText(BigInt(replay.info.block), Date.parse(replay.info.time) / 1000)}, ${replay.earlier ? after : 'first in the block'}, at the price it paid.`;
      if (localRun) b.note(localRun); else if (replay.shifted) b.note(SHIFTED);
      if (compared.matches) b.note(`${where} The run has the same outcome, events and gas as its receipt.`);
      else {
        b.note(where);
        b.warn('caution', 'replay_differs', `The replay doesn't match the transaction's receipt (${compared.differences!.join('; ')}), so what is shown here may not be what happened.${leftOut ? ` ${leftOut} of the block's earlier transactions didn't run before it (the node's limit), and one of them may be why.` : ''}`);
      }
    }
  }
  if (replay && !replayed) replayed = replay.info;
  // The trace of what was shown (PreviewContext.trace): the calls the transaction makes and the state it changes.
  if (context.trace && ran && outcome && 'result' in outcome && outcome.result && !outcome.result.limited) {
    // A replay's trace runs the block's earlier transactions first, in the local EVM: it is given longer.
    const env: TraceEnv = { chainId: tx.chainId, account: tx.from, deps, ...(replay && { budgetMs: REPLAY_TRACE_MS, ...(replay.recorded && { recorded: replay.recorded }) }) };
    const traced = await tracePreviews(ran, [...ran.slice(0, -1).map(() => null), outcome.result], env);
    trace = traced?.at(-1);
    if (trace?.stateAgrees) b.note("The state the trace shows changing is what the block's access list records for this transaction: every storage slot, balance, nonce and code.");
    if (!trace) b.note(traced ? "No trace: the run that would trace this transaction didn't produce one." : noTrace(env));
  }
  // What the network checks before including it, and the fee. A batch call's fee belongs to the whole batch.
  // A replay shows what was paid instead; a past block's preview has nothing to say about inclusion now.
  if (replay) {
    if (replay.info.receipt.fee) b.detail('Network fee paid', `${replay.info.receipt.fee} (${BigInt(replay.info.receipt.gasUsed).toLocaleString('en-US')} gas)`);
  } else if (method !== 'wallet_sendCalls' && context.block === undefined) {
    const gasUsed = outcome && 'result' in outcome && outcome.result ? outcome.result.gasUsed : undefined;
    try { await transactionChecks(tx, gasUsed, deps, context, b); } catch { /* no checks */ }
  }
  return {
    schema: 'signing-preview/1', method, kind: 'transaction',
    network: { kind: 'evm', chainId: tx.chainId, name: chainName(tx.chainId) },
    title, summary, details: b.details, assetChanges, ...(approvals.length ? { approvals } : {}), warnings: b.warnings, attention: attentionOf(b.warnings),
    decoding: { status, decoder, notes: b.notes },
    ...(simulation && { simulation }),
    ...((trace ?? b.trace) && { trace: trace ?? b.trace }),
    ...(replayed && { replay: replayed }),
  };
}

/**
 * The run a preview shows, read for another account than its sender (Decoded.account): that account's balance
 * changes and the approvals it leaves. The requests are the ones that ran: for a transaction, the wallet's pending
 * transactions first (a replay's place and price), the last of them reporting for the account; for a batch's calls
 * (`batch`), each of them reporting for it, their changes netted. Null where the run doesn't come out the same way
 * or can't say.
 */
export async function forAccount(ran: SimulationRequest[], account: { chainId: number; from: string }, deps: Dependencies, b: PreviewBuilder, batch = false, local = false): Promise<{ assetChanges: AssetChange[]; approvals: ApprovalChange[] } | null> {
  if (!deps.simulator || !ran.length) return null;
  const requests = ran.map((q, i) => (batch || i === ran.length - 1 ? { ...q, account: account.from } : q));
  // (Where the run shown is the local EVM's, the node's having come out otherwise, so is this reading of it.)
  const all = local ? (deps.simulator.trace ? await deps.simulator.trace(requests, { budgetMs: REPLAY_TRACE_MS }) : null)
    : requests.length > 1 ? (deps.simulator.simulateBatch ? await deps.simulator.simulateBatch(requests) : null) : [await deps.simulator.simulate(requests[0])];
  const rs = (batch ? all : all?.slice(-1))?.filter((r): r is SimulationResult => !!r);
  if (!rs?.length || (batch && rs.length !== requests.length) || rs.some(r => r.status !== 'success' || r.limited)) return null;
  // (A simulator that reads the sender's balances whatever account is named says nothing of this one: the probe.)
  if (rs.some(r => r.basis === 'state')) return null;
  const basis = rs[0].basis === 'fork' || rs.every(r => r.balancesRead) ? 'simulated_state' as const : 'simulated_events' as const;
  return {
    assetChanges: [...await netChanges(rs.flatMap(r => r.transfers), account, deps, b, basis), ...await nftChanges(rs.flatMap(r => r.nftTransfers ?? []), account, deps, b, basis)],
    approvals: await approvalChanges(rs.flatMap(r => (r.approvals ?? []).map(approval => ({ approval, callTo: null }))), account, deps, rs[rs.length - 1].approvalState),
  };
}

/** The note of a run that ran contracts the node runs itself (Base's B20 tokens) from their Solidity references. */
export const standInsNote = (standIns: string[]): string => `The simulation ran ${standIns.length === 1 ? `${standIns[0]}, which this chain's node runs itself,` : `${standIns.length} contracts this chain's node runs itself (${standIns.join(', ')})`} from the Base Standard Library's Solidity reference, which keeps its state where the node does, charged the gas the node charges.`;

/** What an account that isn't the sender grants along the way (forAccount), said of it and not of the sender. */
export function accountApprovalWarnings(b: PreviewBuilder, approvals: ApprovalChange[], account: string, now?: number): void {
  const said = new PreviewBuilder();
  approvalWarnings(said, approvals, now);
  for (const w of said.warnings) b.also(w.severity, w.code, `For the account ${shortAddress(account)}: ${w.message.replace(/NFT you hold/g, 'NFT it holds').replace(/from your account/g, 'from that account').replace(/\byour\b/g, 'its')}`);
}

/** A simulated block given a later second than the real one had (src/block.ts, afterParent). */
const L1_SHIFTED = "On Arbitrum the chain's node works out the transaction's L1 gas itself (at its own estimate of the L1 price) and takes it out of the gas limit before the call runs, as the chain took the receipt's: a call that measures its own gas (a keeper's fee) started with a little more or less than on-chain, and didn't come out as its receipt says.";
/**
 * Arbitrum: the replay run again on the node with its gas limit moved by what the node charged for L1 gas over the
 * receipt's (its run's gas used, less the receipt's L2 part), where that charge is between none and twice the receipt's and
 * the run then comes out as the receipt says. The node estimates the L1 gas (70-126% of the receipt's) and takes it out
 * of the limit, so a call measuring its gas left (GMX's keepers: their execution fee) started off by that difference:
 * a MultichainOrderRouter call on 2026-11-18 paid its keeper a fee in WETH the receipt's didn't.
 */
async function l1Shifted(request: SimulationRequest, first: SimulationResult, receipt: NonNullable<PreviewContext['replay']>['receipt'], deps: Dependencies): Promise<{ request: SimulationRequest; result: SimulationResult } | null> {
  const own = receipt.gasForL1;
  if (!own || request.gas === undefined || first.gasUsed === undefined || !deps.simulator) return null;
  // (The receipt's gasUsed here is its L2 part: the node's run used that and its own L1 charge.)
  const charged = first.gasUsed - receipt.gasUsed;
  if (charged < 0n || charged > 2n * own || charged === own) return null;
  const again: SimulationRequest = { ...request, gas: request.gas + charged - own };
  const result = await deps.simulator.simulate(again).catch(() => null);
  return result && compareWithReceipt(result, receipt).matches ? { request: again, result } : null;
}
const SAME_SECOND = "The block shares its second with the one before it, which this chain's node won't simulate: run a second later there, the transaction didn't come out as its receipt says.";
const OWN_TIME = "The block shares its second with the one before it, which this chain's node won't simulate: run a second later there, the transaction didn't come out as its receipt says. The run shown is the local EVM's, at the block's own time.";
/** EIP-7825: the most ordinary gas one transaction has; from Amsterdam on, what its gas limit holds beyond pays for new state only. */
const ORDINARY_GAS_CAP = 16_777_216n;
/** What ran a simulation shown in place of the node's (the local EVM's own source says the RPC has no eth_simulateV1, which isn't why here). */
const LOCAL_RUN = "the local EVM, over the chain's state";
const SHIFTED = "The block shares its second with the one before it, which this chain's node won't simulate: it was run one second later than it was, so anything that reads the block's time saw a second more.";

/** How long a replay's tracing run may take: it runs the block's earlier transactions too. */
const REPLAY_TRACE_MS = 60_000;

/** The note for a simulation on a past block's state: a block the context names, or (without one) a replay's. */
function pastNote(sim: Pick<SimulationResult, 'basis' | 'balancesRead'>, named: Pinned | undefined): string {
  const how = sim.basis === 'state' || sim.basis === 'fork' || sim.balancesRead ? 'Balance changes were read from the state before and after.' : 'Balance changes are derived from transfer events.';
  return named
    ? `Simulated on the state after ${blockText(named.number, named.time)}, as the first transaction of the block that followed: what it would have done then, not now. ${how} The decoder's own lookups (names, balances and positions it describes) are of the latest block.${named.shifted ? ` ${SHIFTED}` : ''}`
    : how;
}

/** The simulation request for a call, with the tokens its decoder knows it changes (for state-reading simulators). */
export function simulationRequest(tx: Tx, d?: Decoded): SimulationRequest {
  const watch = new Set<string>(d?.watch ?? []);
  for (const c of d?.assetChanges ?? []) if (/^0x[0-9a-fA-F]{40}$/.test(c.asset ?? '')) watch.add(c.asset!.toLowerCase());
  for (const a of d?.declaredApprovals ?? []) { watch.add(a.token.toLowerCase()); watch.add(a.spender.toLowerCase()); }
  // The request's gas limit, so a limit too low for the call shows as running out of gas.
  return { chainId: tx.chainId, from: tx.from, to: tx.to, data: tx.data, value: tx.value, ...(watch.size && { watch: [...watch] }), ...(tx.gas !== undefined && { gas: tx.gas }), ...(tx.accessList && { accessList: tx.accessList }) };
}

/**
 * State overrides as a caller gives them (PreviewContext.stateOverrides), checked and in the form simulators take:
 * lowercase addresses, a hex balance, hex code, 32-byte slots and values. Throws RequestError when malformed.
 */
export function normalizeOverrides(raw: unknown): NonNullable<SimulationRequest['stateOverrides']> {
  const bad = (what: string): never => { throw new RequestError(`context.stateOverrides: ${what}`); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('must be an object keyed by address');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 32) bad('at most 32 accounts');
  const word = (v: unknown, what: string) => (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? `0x${v.slice(2).toLowerCase().padStart(64, '0')}` : bad(`${what} must be hex of at most 32 bytes`));
  const out: NonNullable<SimulationRequest['stateOverrides']> = {};
  for (const [address, value] of entries) {
    if (!ADDRESS.test(address)) bad(`"${address.slice(0, 50)}" is not an address`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) bad(`${address} must be an object`);
    const o = value as Record<string, unknown>, entry: NonNullable<SimulationRequest['stateOverrides']>[string] = {};
    for (const key of Object.keys(o)) if (!['balance', 'code', 'stateDiff'].includes(key)) bad(`${address}.${key} isn't something that can be set (balance, code, stateDiff)`);
    if (o.balance !== undefined) {
      if (typeof o.balance !== 'string' || !/^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(o.balance)) bad(`${address}.balance must be an amount in wei (hex, or a decimal string)`);
      entry.balance = `0x${BigInt(o.balance as string).toString(16)}`;
    }
    if (o.code !== undefined) {
      if (typeof o.code !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(o.code) || o.code.length > 2 + 2 * 24_576) bad(`${address}.code must be hex, of at most 24,576 bytes`);
      entry.code = (o.code as string).toLowerCase();
    }
    if (o.stateDiff !== undefined) {
      if (!o.stateDiff || typeof o.stateDiff !== 'object' || Array.isArray(o.stateDiff)) bad(`${address}.stateDiff must be an object of slots`);
      const slots = Object.entries(o.stateDiff as Record<string, unknown>);
      if (slots.length > 256) bad(`${address}.stateDiff: at most 256 slots`);
      entry.stateDiff = Object.fromEntries(slots.map(([slot, v]) => [word(slot, `${address}.stateDiff slot`), word(v, `${address}.stateDiff value`)]));
    }
    out[address.toLowerCase()] = entry;
  }
  return out;
}

/** A request's own overrides (an EIP-7702 delegation's code) over the caller's, account by account. */
export function withOverrides(given: SimulationRequest['stateOverrides'], own: SimulationRequest['stateOverrides']): SimulationRequest['stateOverrides'] {
  if (!given) return own;
  const out: NonNullable<SimulationRequest['stateOverrides']> = { ...given };
  for (const [a, o] of Object.entries(own ?? {})) out[a.toLowerCase()] = { ...out[a.toLowerCase()], ...o };
  return out;
}

/** What a preview says when the caller set state for the simulation. */
export function overriddenWarning(overrides: NonNullable<SimulationRequest['stateOverrides']>): string {
  const n = Object.keys(overrides).length, kinds = ['balance', 'code', 'stateDiff'].filter(k => Object.values(overrides).some(o => (o as Record<string, unknown>)[k] !== undefined)).map(k => (k === 'stateDiff' ? 'storage' : k));
  return `Simulated with state set by whoever asked for this preview (${kinds.join(', ')} of ${n} account${n === 1 ? '' : 's'}), not the chain's own: it shows what would happen if the chain were in that state.`;
}

/**
 * The state the caller set (PreviewContext.stateOverrides) for the simulations a preview runs beyond the
 * transaction's own: a UserOperation's, a SafeOp's, a Safe transaction's. None for a replay, which runs on the
 * chain's state as it was.
 */
export function callerOverrides(context: PreviewContext): SimulationRequest['stateOverrides'] {
  return !context.replay && context.stateOverrides && Object.keys(context.stateOverrides).length ? context.stateOverrides : undefined;
}

/** The caution that what the preview shows was simulated with the caller's state (once, however many runs used it). */
export function warnOverridden(b: PreviewBuilder, overrides: SimulationRequest['stateOverrides']): void {
  if (overrides) b.warn('caution', 'state_overridden', overriddenWarning(overrides));
}

/** The wallet's own transactions still waiting to be mined, as simulation requests run before this one. */
export function pendingRequests(tx: Tx, context: PreviewContext): SimulationRequest[] {
  return (context.pendingTransactions ?? []).filter(p => p && typeof p === 'object').map(p => ({
    chainId: tx.chainId, from: tx.from, to: typeof p.to === 'string' && ADDRESS.test(p.to) ? p.to.toLowerCase() : null,
    data: (typeof p.data === 'string' && HEX.test(p.data) ? p.data.toLowerCase() : '0x') as `0x${string}`, value: quantity(p.value, 'pendingTransactions[].value'),
  }));
}

/** How the simulated balance changes were found, for the preview's notes. */
export function simulationNote(sim: Pick<SimulationResult, 'basis' | 'tokensRead' | 'balancesRead' | 'stateReadError'> & { source?: string }): string {
  if (sim.basis === 'state') return stateBasisNote(sim);
  // (A run that is local for another reason, which its own note gives (a gas limit over Amsterdam's cap), isn't
  // said to be so for want of eth_simulateV1: the chain's node has it.)
  if (sim.basis === 'fork') return `Simulated in a local EVM over this chain's latest state${sim.source === undefined || sim.source.includes('has no eth_simulateV1') ? ' (its RPC has no eth_simulateV1)' : ''}, in the next block. Balance changes were read from the state before and after, for every token the transaction's events touch; the final result can differ if state changes before inclusion.`;
  if (sim.balancesRead) return 'Simulated at the latest block. Balance changes were read from the state before and after, for every token the transaction\'s events or calldata mention; the final result can differ if state changes before inclusion.';
  // (Where the node didn't answer the reads of balances after the run, which would have given them, its answer.)
  return `Simulated balance changes are derived from transfer events at the latest block${sim.stateReadError ? ` (the balances couldn't be read after it: ${sim.stateReadError})` : ''}; the final result can differ if state changes before inclusion.`;
}

/**
 * What a preview says where a simulation couldn't see all that calls running a contract's code do
 * (SimulationResult.partial): of the results it was given that are so.
 */
export function partialWarning(partial: readonly Pick<SimulationResult, 'basis' | 'tokensRead' | 'partial'>[]): string {
  const read = partial.every(r => r.basis === 'state') ? Math.max(0, ...partial.map(r => r.tokensRead ?? 0)) : undefined;
  const localEvm = partial.some(r => r.partial?.localEvm === 'pending') ? 'pending' : partial.some(r => r.partial?.localEvm === 'failed') ? 'failed' : undefined;
  const why = `This chain's node can't simulate a transaction itself${localEvm === 'pending' ? ", and the local EVM that runs it in full hadn't finished when this preview was made" : localEvm === 'failed' ? ", and the local EVM that runs it in full couldn't" : ''}`;
  const seen = read !== undefined ? `balances were read before and after for the native coin and ${read} token${read === 1 ? '' : 's'} only (those the request names and this chain's well-known ones)` : "the calls were only checked to succeed: what they move wasn't measured";
  // (The probe's run has the probe's code at the account, on the node, where nothing can keep a contract from reading
  // it: said, since it can't be hidden. A bare eth_call's run has nothing there.)
  const placed = read !== undefined ? " The run was made with the simulation's own code at this account, which a contract can read, and act on, where really sent it finds none." : '';
  return `The simulation couldn't see everything this request does. ${why}, so ${seen}. A token it doesn't name could leave the account without showing here (taken through an approval given earlier, say).${placed}${localEvm === 'pending' ? ' Previewed again, the full run has likely finished.' : ''}`;
}

/**
 * What a preview says where code its simulation ran inspected an address the simulation had given a stand-in's code
 * (SimulationResult.inspected), and how gravely: looking for code at a precompile's address is how a contract tells
 * a simulation that stands in for a signature from the real thing, and nothing ordinary does it (a danger); reading
 * the hash or the bytes of code the simulation replaced (an EntryPoint's) could be for the same (a caution), and so
 * could calling a function that only a simulation's code there answers as it does (an EntryPoint's
 * simulateValidation, from inside an operation: `told`). Asking only how much code a contract that has code either
 * way holds is what any call to it does first: nothing is said. And an address the simulation made up (where it
 * moves a precompile, or an account's code, for the run: `madeUp`) is one nothing on the chain knows: code that calls
 * it or reads it is looking for a simulation, whatever it does next (a danger).
 */
export function inspectedWarning(inspected: NonNullable<SimulationResult['inspected']>): { severity: 'danger' | 'caution'; message: string } | null {
  // (A contract's code size is asked before any call a compiler doesn't expect an answer from, and a balance read
  // says little: both were shown what the chain has, and neither is said.)
  // (Nor is an account's own code reading the account's code, under code the simulation placed there: `own`. Nor a
  // call of a function that ordinary code calls too, an EntryPoint's supportsInterface: answered by the chain's code.)
  // (Anything done with an address the simulation made up is said, a balance read too: nothing ordinary knows of it.)
  // (A signature's stand-in asked with the other v, its twin or another message was answered as a real signature's
  // is, and nothing is said. Asked with its r and another s, arithmetic on its numbers, it can't be: said.)
  const sums = (l: (typeof inspected)[number]) => l.asked === 'numbers';
  // (Code that stands for code not known here, the code a wallet will give a plain account for an all-or-nothing
  // batch: a contract that reads its hash or bytes was shown the stand-in, and what it does on reading the wallet's
  // own isn't shown. Said apart, and with whatever else is.)
  const unknown = inspected.filter(l => l.unknown && !l.own && !l.madeUp && (l.how === 'EXTCODEHASH' || l.how === 'EXTCODECOPY'));
  const told = inspected.filter(l => !unknown.includes(l) && !l.own && (l.madeUp || sums(l) || (l.how === 'CALL' ? l.told : l.precompile || l.how === 'EXTCODEHASH' || l.how === 'EXTCODECOPY')));
  const named = (addresses: string[]) => `${addresses.length === 1 ? 'A contract this request reaches' : 'Contracts this request reaches'} (${addresses.slice(0, 3).map(a => shortAddress(a)).join(', ')}${addresses.length > 3 ? ` and ${addresses.length - 3} more` : ''})`;
  const at = (looks: typeof told) => [...new Set(looks.map(l => shortAddress(l.address)))].join(', ');
  const readers = [...new Set(unknown.map(l => l.by))];
  const notKnown = unknown.length ? `${named(readers)} read${readers.length === 1 ? 's' : ''} the code at ${at(unknown)}, which for this run is a stand-in: the batch is all-or-nothing, which a wallet makes of a plain account's calls by giving the account code of its own (EIP-7702) and running them as one transaction. Which code that is is the wallet's choice and isn't known here, so what ${readers.length === 1 ? 'the contract does' : 'they do'} on reading the wallet's own may not be what is shown.` : '';
  if (!told.length) return unknown.length ? { severity: 'caution', message: notKnown } : null;
  const also = notKnown && ` ${notKnown}`;
  const grave = told.some(l => l.precompile || l.madeUp || sums(l)), by = [...new Set(told.filter(l => !grave || l.precompile || l.madeUp || sums(l)).map(l => l.by))];
  const one = by.length === 1, who = named(by);
  if (grave) {
    const precompiles = told.filter(l => l.precompile), made = told.filter(l => l.madeUp && !l.precompile), summed = told.filter(sums);
    // (A made-up address in full: shortened, the one ecrecover is moved to reads as ecrecover's own.)
    const does = [precompiles.length && `look${one ? 's' : ''} for code at a precompile's address (${at(precompiles)}), where a simulation puts a stand-in for a signature that doesn't exist yet`,
      made.length && `reach${one ? 'es' : ''} for an address that only this simulation uses (${[...new Set(made.map(l => l.address))].join(', ')}), where the chain has nothing`,
      summed.length && `ask${one ? 's' : ''} ecrecover about the numbers of the stand-in for a signature that doesn't exist yet as no check of a signature does (its r with another s): arithmetic that only the signature itself satisfies`].filter(Boolean).join(', and ');
    // (What arithmetic on a signature answers can't be shown before the signature exists: the run is not as it will be.)
    const shown = summed.length ? "What it was answered is the precompile's answer for the stand-in's numbers, not the one the signature will give: what is shown may not be what it does when really run."
      : `What is shown is a run in which it ${precompiles.length ? 'saw what the chain has there (no code)' : 'found what the chain has there (nothing)'}, as it will.`;
    return { severity: 'danger', message: `${who} ${does}. Nothing ordinary does that: it is how code tells a simulation from the real thing, to act differently when really run. ${shown}${also}` };
  }
  const reads = told.filter(l => l.how !== 'CALL'), calls = told.filter(l => l.how === 'CALL');
  const did = [reads.length && `read${one ? 's' : ''} the code at an address this simulation runs other code at (${at(reads)})`, calls.length && `call${one ? 's' : ''} a function that only a simulation's code answers so${reads.length ? '' : ', at an address this simulation runs other code at'} (${at(calls)})`].filter(Boolean).join(', and ');
  const shown = [reads.length && 'read what the chain has there', calls.length && "was answered by the chain's code there"].filter(Boolean).join(' and ');
  return { severity: 'caution', message: `${who} ${did}: code that does so can tell a simulation from the real thing. What is shown is a run in which it ${shown}.${also}` };
}

/** For results measured from balances (SimulationProbe) rather than logs. */
export const stateBasisNote = (sim: Pick<SimulationResult, 'tokensRead'>) =>
  `Simulated at the latest block by running the transaction from your address in an eth_call (this chain's RPC has no eth_simulateV1). Balance changes were read for ${sim.tokensRead ?? 0} token${sim.tokensRead === 1 ? '' : 's'}: those the transaction names and this chain's well-known tokens, so a change in another token wouldn't show.`;
