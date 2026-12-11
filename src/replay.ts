// A mined transaction, run again where it ran: on its parent block's state, after the transactions before it in its
// block, in a block with its own header, at the price it paid. The result is a preview like any other (what it
// called, what moved, the approvals it left, its trace when asked for), with the run compared against the receipt:
// the same outcome, the same events in order and the same gas say the replay is what happened.
//
// The chain's node has to keep the parent block's state. Most keep recent blocks only (minutes to hours); an archive
// node keeps all of them.
import type { Hex } from 'viem';
import { authorityOf } from './authorization.ts';
import { accessListChanges, afterParent, blobBaseFeeAfter, blockAccessList, headerOf, keepsToBlock, LATEST_ONLY, type BlockAt, type RpcHeader } from './block.ts';
import { chainName, CHAINS, OP_STACK } from './chains.ts';
import { pause } from './deadline.ts';
import { withheld } from './upstream.ts';
import { formatUnits } from './format.ts';
import { previewRequest } from './preview.ts';
import type { Dependencies, Preview, PreviewContext, ReplayContext, SimulationRequest } from './types.ts';

export { compareWithReceipt } from './evm/trace.ts';

type Auth = { address: string; chainId: string; nonce: string; r: string; s: string; yParity: string };
type RpcTx = {
  hash: string; from: string; to: string | null; input: Hex; value: string; transactionIndex: string; type: string; gas: string; gasPrice?: string; nonce: string; blockNumber: string | null;
  maxFeePerGas?: string; maxPriorityFeePerGas?: string; accessList?: { address: string; storageKeys: string[] }[]; authorizationList?: Auth[]; blobVersionedHashes?: string[]; maxFeePerBlobGas?: string;
  /** An OP Stack deposit's: the coin the chain mints to its sender before it runs. */
  mint?: string;
};
type RpcBlock = RpcHeader & { transactions: RpcTx[] };
type RpcReceipt = {
  status: string; gasUsed: string; gasUsedForL1?: string; l1Fee?: string; operatorFeeScalar?: string; operatorFeeConstant?: string; effectiveGasPrice?: string; blobGasUsed?: string; blobGasPrice?: string;
  logs: { address: string; topics: string[]; data: string }[];
};

// What a node's answers have to be for what reads them here. They are typed as the JSON-RPC specification gives them
// and were read as typed: a receipt with no `gasUsed`, a block whose `transactions` is no list or holds hashes where
// transactions were asked for, a quantity that is no number, was a TypeError where it was read, the server's own
// failure (`500`), for what is the node's (`503 UNAVAILABLE`). Each is held to its shape where it arrives.
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A number as BigInt takes one: a quantity in hex, which is what the specification says, or in decimal. */
const numeric = (v: unknown): boolean => (typeof v === 'string' && /^(?:0x[0-9a-f]{1,64}|\d{1,78})$/i.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
const addressLike = (v: unknown): boolean => typeof v === 'string' && /^0x[0-9a-f]{40}$/i.test(v);
const word32 = (v: unknown): boolean => typeof v === 'string' && /^0x[0-9a-f]{64}$/i.test(v);
const bytesLike = (v: unknown): boolean => typeof v === 'string' && /^0x(?:[0-9a-f]{2})*$/i.test(v);
const absentOr = (v: unknown, is: (v: unknown) => boolean): boolean => v === undefined || v === null || is(v);
const everyOf = (v: unknown, is: (v: unknown) => boolean): boolean => Array.isArray(v) && v.every(is);
const isTx = (t: unknown): t is RpcTx => isObject(t) && word32(t.hash) && addressLike(t.from) && absentOr(t.to, addressLike) && bytesLike(t.input) && numeric(t.value) && numeric(t.gas) && numeric(t.nonce)
  && absentOr(t.blockNumber, numeric) && absentOr(t.transactionIndex, numeric) && absentOr(t.gasPrice, numeric) && absentOr(t.maxFeePerGas, numeric) && absentOr(t.maxPriorityFeePerGas, numeric) && absentOr(t.maxFeePerBlobGas, numeric)
  && absentOr(t.accessList, l => everyOf(l, e => isObject(e) && addressLike(e.address) && everyOf(e.storageKeys, word32)))
  && absentOr(t.blobVersionedHashes, l => everyOf(l, word32))
  && absentOr(t.authorizationList, l => everyOf(l, a => isObject(a) && addressLike(a.address) && numeric(a.chainId) && numeric(a.nonce) && numeric(a.r) && numeric(a.s) && absentOr(a.yParity, numeric)));
const isHeader = (h: unknown): h is RpcHeader => isObject(h) && numeric(h.number) && numeric(h.timestamp) && numeric(h.gasLimit) && addressLike(h.miner) && absentOr(h.baseFeePerGas, numeric) && absentOr(h.difficulty, numeric)
  && absentOr(h.l1BlockNumber, numeric) && absentOr(h.mixHash, word32) && absentOr(h.slotNumber, numeric) && absentOr(h.parentBeaconBlockRoot, word32);
/** What is read of every transaction of a block: where it is in it and whose it is (isSystem). */
const isPlaced = (t: unknown): boolean => isObject(t) && word32(t.hash) && addressLike(t.from) && absentOr(t.to, addressLike) && numeric(t.transactionIndex) && absentOr(t.gasPrice, numeric);
/**
 * A block with its transactions in full. Those that are run are held to a transaction's whole shape where they are
 * picked (`isTx`): a chain's own kinds, which aren't run, need not have what an account's transaction has.
 */
const isBlock = (b: unknown): b is RpcBlock => isHeader(b) && everyOf((b as { transactions?: unknown }).transactions, isPlaced);
const isReceipt = (r: unknown): r is RpcReceipt & { transactionHash?: string } => isObject(r) && numeric(r.gasUsed) && absentOr(r.status, numeric) && absentOr(r.transactionHash, word32)
  && everyOf(r.logs, l => isObject(l) && addressLike(l.address) && everyOf(l.topics, word32) && bytesLike(l.data))
  && ['gasUsedForL1', 'l1Fee', 'operatorFeeScalar', 'operatorFeeConstant', 'effectiveGasPrice', 'blobGasUsed', 'blobGasPrice'].every(k => absentOr(r[k], numeric));
/** A block's receipts as a node gave them: those that are receipts and say whose (nothing, where it gave no list). */
const receiptsOf = (all: unknown): (RpcReceipt & { transactionHash: string })[] => (Array.isArray(all) ? all.filter((r): r is RpcReceipt & { transactionHash: string } => isReceipt(r) && typeof r.transactionHash === 'string') : []);

/** The shapes above, for what checks them against chains' own nodes. */
export const NODE_SHAPES = { tx: isTx, header: isHeader, block: isBlock, receipt: isReceipt };

/** Why a transaction can't be replayed: `code` is INVALID_REQUEST, NOT_FOUND, PENDING, UNSUPPORTED or UNAVAILABLE. */
export class ReplayError extends Error {
  code: 'INVALID_REQUEST' | 'NOT_FOUND' | 'PENDING' | 'UNSUPPORTED' | 'UNAVAILABLE';
  constructor(code: ReplayError['code'], message: string) { super(message); this.code = code; this.name = 'ReplayError'; }
}

const ZERO = '0x0000000000000000000000000000000000000000';
/** Arbitrum's own transaction types (ArbOS's deposits, retryables and internal calls). */
const ARBOS_TYPES = new Set(['0x64', '0x65', '0x66', '0x68', '0x69', '0x6a']);
/** An OP Stack block's first transaction, from this address, sets the L1 values its other transactions are priced with. */
const L1_INFO_DEPOSITOR = '0xdeaddeaddeaddeaddeaddeaddeaddeaddead0001';

/**
 * Transactions a chain makes itself, which aren't calls from an account and aren't replayed: ArbOS's on Arbitrum,
 * deposits on OP Stack chains, the validator's own calls at the end of a BNB Chain block, Polygon's state syncs.
 */
function isSystem(chainId: number, t: RpcTx, b: RpcHeader): boolean {
  if (chainId === 42161 || chainId === 421614) return ARBOS_TYPES.has(t.type);
  if (OP_STACK.has(chainId)) return t.type === '0x7e';
  if (chainId === 56) return t.from.toLowerCase() === b.miner.toLowerCase() && BigInt(t.gasPrice ?? '0x0') === 0n;
  if (chainId === 137) return t.from.toLowerCase() === ZERO && (t.to ?? '').toLowerCase() === ZERO;
  return false;
}

/** An OP Stack deposit that neither mints nor sends coin: it runs as a call from its sender at no price (replayContext). */
const coinlessDeposit = (chainId: number, t: RpcTx): boolean => {
  const none = (v: string | undefined) => { try { return BigInt(v ?? '0x0') === 0n; } catch { return false; } };
  return OP_STACK.has(chainId) && t.type === '0x7e' && !!t.to && none(t.value) && none(t.mint);
};

/** A function's result, worked out the first time it is asked for. */
function once<T>(f: () => Promise<T>): () => Promise<T> {
  let out: Promise<T> | undefined;
  return () => (out ??= f());
}

/**
 * A block in its parent's second, run at its own time (ReplayContext.sameSecond). BNB Chain makes two or three
 * blocks a second, and its node won't simulate a block in its parent's second: a replay runs there a second late,
 * and one in ten of the transactions in such blocks then comes out otherwise than its receipt (a pool that writes once
 * a second writes again; a deadline of that second has passed). The node will take the second's earlier blocks and
 * this one's earlier transactions as one block at the right time, on the state of the last block of the second
 * before: of 260 such transactions it could run so on 2026-11-11, 255 came out as their receipts, among them every
 * one the run a second late had wrong. What the block's NUMBER reads is the merged block's (that block's plus one).
 * Up to three earlier blocks in the second; their own transactions (a validator's system calls) are left out, as
 * the block's are. Asked for only where the run a second late isn't what the receipt says.
 * Where the node takes no gas limit above its own blocks' (BNB Chain's public node from 2026-12-01, which gave
 * every merged block "Client adjustable limit reached"), the merged block runs on this block's limit, its
 * transactions on less gas each; and where two or three blocks' transactions don't fit a block so, those of them
 * that bear on the transaction (`own`: its sender, its target and what it logged) and the latest of the rest run
 * first, as in a replay at the parent block (BlockAt.related).
 */
async function sameSecond(chainId: number, block: RpcBlock, index: number, header: BlockAt['header'], own: { from: string; to: string | null; logs: Logged[] }, deps: Dependencies): Promise<{ at: BlockAt; before: SimulationRequest[]; blocks: number } | undefined> {
  const rpc = deps.rpc!, tag = (n: bigint) => `0x${n.toString(16)}`, time = BigInt(block.timestamp);
  const earlierBlocks: RpcBlock[] = [];
  let n = BigInt(block.number) - 1n;
  for (;; n--) {
    const b = await rpc.call(chainId, 'eth_getBlockByNumber', [tag(n), true]) as unknown;
    if (!isBlock(b)) return undefined;
    if (BigInt(b.timestamp) !== time) break;
    if (earlierBlocks.length === 3) return undefined;
    earlierBlocks.unshift(b);
  }
  if (!earlierBlocks.length) return undefined;
  const base = tag(n);
  // What a replay runs of a block (the chain's own transactions left out, but an OP Stack block's L1 info deposit).
  const runs = (t: RpcTx, b: RpcBlock) => !isSystem(chainId, t, b) || t.from.toLowerCase() === L1_INFO_DEPOSITOR;
  const of = (b: RpcBlock, ts: RpcTx[]) => ts.filter(t => runs(t, b)).map(t => ({ t, own: isSystem(chainId, t, b) }));
  const kept = [...earlierBlocks.flatMap(b => of(b, b.transactions)), ...of(block, block.transactions.filter(t => Number(BigInt(t.transactionIndex)) < index))];
  const txs = kept.map(k => k.t);
  if (!txs.every(isTx)) return undefined;
  // The blocks' receipts, read once: what each transaction used and logged.
  const receipts = once(async () => {
    const all = await Promise.all([...earlierBlocks, block].map(b => rpc.call(chainId, 'eth_getBlockReceipts', [b.number]).catch(() => null)));
    const byHash = new Map(all.flatMap(receiptsOf).map(r => [r.transactionHash.toLowerCase(), r]));
    return txs.map(t => byHash.get(t.hash.toLowerCase()));
  });
  // What each used, for a node that adds up a block's gas limits (BlockAt.beforeUsed).
  const beforeUsed = once(async () => {
    const used = (await receipts()).map(r => r && BigInt(r.gasUsed) - BigInt(r.gasUsedForL1 ?? 0));
    return used.every(u => u !== undefined) ? used as bigint[] : undefined;
  });
  // And those to run first where the node's gas allowance for one simulation doesn't hold them all (relatedEarlier).
  const related = once(async () => {
    const rows = (await receipts()).map((r, i) => r && { from: txs[i].from, to: txs[i].to ?? null, gasUsed: BigInt(r.gasUsed) - BigInt(r.gasUsedForL1 ?? 0), logs: r.logs, always: kept[i].own });
    const budget = BigInt(block.gasLimit ?? header.gasLimit) / 2n;
    return rows.every(r => r !== undefined) ? relatedEarlier(rows as EarlierRow[], own, budget < RELATED_BUDGET ? budget : RELATED_BUDGET) : undefined;
  });
  // (Their transactions in one block: on the gas limits of the blocks it stands for, together. On one block's, the
  // node refused a block of 162 transactions from three, BNB Chain, 2026-11-18: "Block gas limit exceeded".)
  const limit = [...earlierBlocks, block].reduce((sum, b) => sum + BigInt(b.gasLimit ?? header.gasLimit), 0n);
  // (And where the node takes no limit above its own blocks', on this block's: RpcSimulator, ownGasLimit.)
  const at: BlockAt = { block: base, header: { ...header, number: n + 1n, gasLimit: limit, nodeGasLimit: limit, ownGasLimit: BigInt(block.gasLimit ?? header.gasLimit) }, required: true, beforeUsed, related };
  const before = await Promise.all(txs.map(async t => ({ ...await requestOf(chainId, t, base, deps), at })));
  return { at, before, blocks: earlierBlocks.length };
}

/** How long a replay waits before asking a node again for a transaction, block or receipt it didn't have. */
export const REREAD_MS = 1_000;

/**
 * Replays a mined transaction and previews what it did. `context.trace` adds its call trace. Throws a ReplayError
 * when there is no such transaction, it isn't mined yet, it is the chain's own, or the chain has no RPC here.
 */
export async function replayTransaction(input: { chainId: number; hash: string }, context: Pick<PreviewContext, 'trace' | 'now'>, deps: Dependencies): Promise<Preview> {
  const { tx, replay } = await replayContext(input, deps);
  const request = {
    method: 'eth_sendTransaction',
    params: [{
      from: tx.from, ...(tx.to && { to: tx.to }), data: tx.input, value: tx.value, gas: tx.gas, nonce: tx.nonce, chainId: `0x${input.chainId.toString(16)}`,
      ...(tx.maxFeePerGas !== undefined ? { maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? '0x0' } : tx.gasPrice !== undefined && { gasPrice: tx.gasPrice }),
      ...(tx.accessList?.length && { accessList: tx.accessList }), ...(tx.authorizationList?.length && { authorizationList: tx.authorizationList }),
    }],
  };
  return previewRequest(request as never, { chainId: input.chainId, account: tx.from, ...(context.trace && { trace: true }), ...(context.now !== undefined && { now: context.now }), replay }, deps);
}

/**
 * Where a mined transaction ran, as a preview is to run it again (ReplayContext): its parent block's state, its
 * block's header and the block's earlier transactions (or what they left), with its receipt. The transaction too,
 * as the node has it. A harness that previews what a mined transaction's signer signed, on the state the
 * transaction met, starts here (scripts/accuracy-safe.ts).
 */
export async function replayContext(input: { chainId: number; hash: string }, deps: Dependencies): Promise<{ tx: RpcTx; replay: ReplayContext }> {
  const { chainId, hash } = input;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new ReplayError('INVALID_REQUEST', '"chainId" must be a chain\'s number');
  if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new ReplayError('INVALID_REQUEST', '"hash" must be a transaction hash (32 bytes in hex)');
  const rpc = deps.rpc;
  if (!rpc?.has(chainId) || !deps.simulator) throw new ReplayError('UNAVAILABLE', `No RPC is configured for ${chainName(chainId)}, so its transactions can't be replayed.`);
  const read = async <T>(method: string, params: unknown[]): Promise<T> => {
    // (Given up on at the replay's own deadline, src/deadline.ts: said as that, not as the node's silence.)
    try { return await rpc.call(chainId, method, params) as T; } catch (e) { if (e instanceof Error && e.name === 'PreviewTimeout') throw e; throw new ReplayError('UNAVAILABLE', `${chainName(chainId)}'s node didn't answer ${method}: ${withheld(e instanceof Error ? e.message : String(e))}`); }
  };
  /** The same, held to its shape: nothing (the node has none) or `what`. */
  const readAs = async <T>(method: string, params: unknown[], is: (v: unknown) => v is T, what: string): Promise<T | null> => {
    const answer = await read<unknown>(method, params);
    if (answer === null || answer === undefined) return null;
    if (!is(answer)) throw new ReplayError('UNAVAILABLE', `${chainName(chainId)}'s node answered ${method} with something that isn't ${what}, so the transaction can't be replayed from it.`);
    return answer;
  };
  // A public node is often several behind a load balancer, one of them a moment behind the others: a transaction
  // just mined, or its block or receipt, is asked for once more before it is said not to be there (two replays in 18
  // at Arbitrum One's tip were told there was no such transaction).
  const again = () => pause(REREAD_MS, deps);
  const tx = await readAs('eth_getTransactionByHash', [hash], isTx, 'a transaction') ?? await again().then(() => readAs('eth_getTransactionByHash', [hash], isTx, 'a transaction'));
  if (!tx) throw new ReplayError('NOT_FOUND', `No transaction ${hash} on ${chainName(chainId)}.`);
  if (!tx.blockNumber || tx.transactionIndex === null || tx.transactionIndex === undefined) throw new ReplayError('PENDING', 'The transaction isn\'t mined yet: there is nothing to replay. Preview it as a request instead.');
  // Some public nodes refuse eth_getTransactionReceipt: the block's receipts have it too.
  const receiptOf = async () => {
    let one: unknown;
    try { one = await rpc.call(chainId, 'eth_getTransactionReceipt', [hash]); } catch {
      return receiptsOf(await read<unknown>('eth_getBlockReceipts', [tx.blockNumber])).find(r => r.transactionHash.toLowerCase() === hash.toLowerCase()) ?? null;
    }
    if (one === null || one === undefined) return null;
    if (!isReceipt(one)) throw new ReplayError('UNAVAILABLE', `${chainName(chainId)}'s node answered eth_getTransactionReceipt with something that isn't a receipt, so the transaction can't be replayed from it.`);
    return one as RpcReceipt;
  };
  const both = () => Promise.all([readAs('eth_getBlockByNumber', [tx.blockNumber, true], isBlock, 'a block with its transactions'), receiptOf()]);
  let [block, receipt] = await both();
  if (!block?.transactions || !receipt) [block, receipt] = await again().then(both);
  if (!block?.transactions || !receipt) throw new ReplayError('UNAVAILABLE', `${chainName(chainId)}'s node has the transaction but not its block or receipt.`);
  if (isSystem(chainId, tx, block)) throw new ReplayError('UNSUPPORTED', `This is one of ${chainName(chainId)}'s own transactions (a deposit or a system call), not a call from an account, so it isn't replayed.`);

  const number = BigInt(tx.blockNumber), index = Number(BigInt(tx.transactionIndex));
  const parent = `0x${(number - 1n).toString(16)}`;
  // The node has to answer from the parent block's state. One that answers from its latest whatever block is named
  // (HyperEVM's public RPC) would run the transaction on today's state without a word: its own sender tells, whose
  // nonce before the block can't be past the transaction's.
  if (await keepsToBlock(rpc, chainId, number - 1n, { from: tx.from, nonce: BigInt(tx.nonce) }) === false) throw new ReplayError('UNAVAILABLE', `${chainName(chainId)}'s node ${LATEST_ONLY}`);
  // The block's blob base fee, for a call that reads it: what follows from its parent (a blob transaction's receipt has it too).
  const blobBaseFee = await blobBaseFeeAfter(rpc, chainId, parent) ?? (receipt.blobGasPrice !== undefined ? BigInt(receipt.blobGasPrice) : undefined);
  // A block in the same second as its parent (BNB Chain's often are) runs one second later: nodes take no other.
  const before_ = await readAs('eth_getBlockByNumber', [parent, false], isHeader, 'a block');
  const { header, shifted } = afterParent(chainId, headerOf(chainId, block), BigInt(before_?.timestamp ?? '0x0'));
  // What the block had changed before this transaction. From Amsterdam on a block carries the list of it (its
  // access list, EIP-7928), so the state the transaction met is read, exactly, whatever came before it. Otherwise,
  // and where the node doesn't serve the list, the block's earlier transactions are run first, as they ran: with
  // their own gas limits and prices (the chain's own left out, except an OP Stack block's L1 info deposit).
  const accessList = block.blockAccessListHash !== undefined ? await blockAccessList(rpc, chainId, tx.blockNumber, deps) : undefined;
  const state = accessList && accessListChanges(accessList, 0, index);
  // The list also has what the transaction itself changed (its own entry): a trace is checked against it.
  const own = state && accessList && accessListChanges(accessList, index + 1, index + 1);
  const at = { block: parent, header: { ...header, ...(blobBaseFee !== undefined && { blobBaseFee }) }, required: true, ...(state && { state }) };
  // (And an OP Stack block's other deposits that carry no coin, an L1 message relayed to the chain: they run as calls
  // from their senders at no price. OP Mainnet, 2026-12-11, block 160690636: a bridge deposit relayed through the
  // L2CrossDomainMessenger was the block's second transaction, and two transactions after it, replayed without it,
  // came out reverted at 129,939 gas for a receipt that succeeded on 282,669, and at 35,947 gas for 498,006; with
  // it run first, both as their receipts to the gas. A deposit that mints or sends coin is still left out: its
  // sender is given that coin by the chain, which a call from it isn't.)
  const earlier = block.transactions.filter(t => Number(BigInt(t.transactionIndex)) < index && (!isSystem(chainId, t, block) || t.from.toLowerCase() === L1_INFO_DEPOSITOR || coinlessDeposit(chainId, t)));
  // Where the gas limits of the transactions up to this one add up to more than the block's (BNB Chain's blocks:
  // each is given far more than it uses), a node that adds them up won't run them as they are. What each earlier
  // one used can then be asked for (the block's receipts, read once and only then), to size a run on less gas each
  // (BlockAt.beforeUsed).
  if (!state && !earlier.every(isTx)) throw new ReplayError('UNAVAILABLE', `${chainName(chainId)}'s node answered eth_getBlockByNumber with a transaction, before this one in its block, that isn't one that can be run, so the transaction can't be replayed from it.`);
  const over = !state && earlier.reduce((sum, t) => sum + BigInt(t.gas), BigInt(tx.gas)) > BigInt(block.gasLimit);
  let used: Promise<bigint[] | undefined> | undefined;
  const beforeUsed = () => used ??= rpc.call(chainId, 'eth_getBlockReceipts', [tx.blockNumber]).then(r => {
    const byHash = new Map(receiptsOf(r).map(r => [r.transactionHash.toLowerCase(), r]));
    const all = earlier.map(t => { const r = byHash.get(t.hash.toLowerCase()); return r && BigInt(r.gasUsed) - BigInt(r.gasUsedForL1 ?? 0); });
    return all.every(u => u !== undefined) ? all as bigint[] : undefined;
  }, () => undefined);
  if (over) Object.assign(at, { beforeUsed });
  // And where the node can't run them all within the gas it allows one simulation, those to run (relatedEarlier):
  // worked out from the block's receipts, when asked for.
  const related = once(async () => {
    const all = await rpc.call(chainId, 'eth_getBlockReceipts', [tx.blockNumber]).catch(() => undefined);
    const byHash = new Map(receiptsOf(all).map(r => [r.transactionHash.toLowerCase(), r]));
    const rows = earlier.map(t => { const r = byHash.get(t.hash.toLowerCase()); return r && { from: t.from, to: t.to ?? null, gasUsed: BigInt(r.gasUsed) - BigInt(r.gasUsedForL1 ?? 0), logs: r.logs, always: isSystem(chainId, t, block) }; });
    const limit = BigInt(block.gasLimit) / 2n;
    return rows.every(r => r !== undefined) ? relatedEarlier(rows as EarlierRow[], { from: tx.from, to: tx.to ?? null, logs: receipt.logs }, limit < RELATED_BUDGET ? limit : RELATED_BUDGET) : undefined;
  });
  if (!state && earlier.length) Object.assign(at, { related });
  const before = state ? [] : await Promise.all(earlier.map(async t => ({ ...await requestOf(chainId, t, parent, deps), at })));

  const gasUsed = BigInt(receipt.gasUsed), gasForL1 = receipt.gasUsedForL1 !== undefined ? BigInt(receipt.gasUsedForL1) : undefined;
  const gasPrice = BigInt(receipt.effectiveGasPrice ?? tx.gasPrice ?? '0x0');
  // What the sender paid: the gas at its price, on OP Stack chains the L1 data fee and the operator's, and a blob
  // transaction's blob gas.
  const extra = BigInt(receipt.blobGasUsed ?? 0) * BigInt(receipt.blobGasPrice ?? 0) + BigInt(receipt.l1Fee ?? 0) + (receipt.operatorFeeScalar || receipt.operatorFeeConstant ? gasUsed * BigInt(receipt.operatorFeeScalar ?? 0) / 1_000_000n + BigInt(receipt.operatorFeeConstant ?? 0) : 0n);
  const chain = CHAINS[chainId];
  const time = Number(BigInt(block.timestamp));
  const replay: ReplayContext = {
    at, before, earlier: earlier.length, call: { from: tx.from.toLowerCase(), to: tx.to?.toLowerCase() ?? null, data: tx.input.toLowerCase() }, gasPrice, ...(tx.blobVersionedHashes?.length && { blobVersionedHashes: tx.blobVersionedHashes, maxFeePerBlobGas: BigInt(tx.maxFeePerBlobGas ?? '0x1') }),
    receipt: { status: receipt.status === '0x1' ? 'success' : 'reverted', gasUsed: gasUsed - (gasForL1 ?? 0n), ...(gasForL1 !== undefined && { gasForL1 }), logs: receipt.logs.map(l => ({ address: l.address.toLowerCase(), topics: l.topics, data: l.data })) },
    info: {
      hash: tx.hash, block: number.toString(), index, time: new Date(time * 1000).toISOString(),
      receipt: { status: receipt.status === '0x1' ? 'success' : 'reverted', gasUsed: gasUsed.toString(), fee: `${formatUnits(gasUsed * gasPrice + extra, chain?.nativeDecimals ?? 18)} ${chain?.nativeSymbol ?? 'native'}` },
    },
    when: { block: tx.blockNumber, time }, ...(shifted && { shifted, ownTimestamp: BigInt(block.timestamp), ...(!state && { sameSecond: once(() => sameSecond(chainId, block, index, { ...header, timestamp: BigInt(block.timestamp), ...(blobBaseFee !== undefined && { blobBaseFee }) }, { from: tx.from, to: tx.to ?? null, logs: receipt.logs }, deps)) }) }),
    ...(own && { recorded: { changes: own, sender: tx.from.toLowerCase(), nonce: BigInt(tx.nonce), coinbase: header.coinbase.toLowerCase(), fee: gasUsed * gasPrice + extra, tip: gasUsed * (gasPrice > header.baseFeePerGas ? gasPrice - header.baseFeePerGas : 0n) } }),
  };
  return { tx, replay };
}

type Logged = { address: string; topics: string[] };
type EarlierRow = { from: string; to: string | null; gasUsed: bigint; logs: Logged[]; /** One of the chain's own that a replay keeps (an OP Stack block's L1 info deposit). */ always?: boolean };
/** The most gas (as the chain counted it) of earlier transactions a narrowed replay runs first: under what public nodes allow one simulation (50 million on Ethereum's). */
const RELATED_BUDGET = 30_000_000n;
/** Events any transaction moving a token logs (Transfer, Approval, ApprovalForAll; a wrapper's Deposit and Withdrawal): no sign that two transactions bear on each other. */
const PLAIN_EVENTS = new Set(['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925', '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31',
  '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c', '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65']);
/**
 * Which of a block's earlier transactions to run before one of its transactions where the node can't run them all:
 * what a node allows one simulation can be under what they used (Ethereum's public node allows 50 million gas, its
 * blocks hold 60; a transaction late in a full block then couldn't be replayed at all). Those that can bear on it,
 * and the latest of the rest, within `budget` gas as the chain counted it:
 * - the sender's own (its nonce and balance follow from them) and the chain's own that a replay keeps: always;
 * - those sent to the contract this one is sent to, and those whose receipts log an event this one's receipt logs
 *   from the same contract (a pool's Swap and Sync, a market's accrual; not PLAIN_EVENTS), the latest first;
 * - then the latest of the others.
 * Indexes into `earlier`, in order. What is left out can still be what the transaction met, so the replay says how
 * many ran and is compared with its receipt as any other.
 */
export function relatedEarlier(earlier: EarlierRow[], own: { from: string; to: string | null; logs: Logged[] }, budget: bigint): number[] {
  const key = (l: Logged) => `${l.address.toLowerCase()} ${l.topics[0]}`;
  const mine = new Set(own.logs.filter(l => l.topics[0] && !PLAIN_EVENTS.has(l.topics[0])).map(key));
  const from = own.from.toLowerCase(), to = own.to?.toLowerCase();
  const rank = earlier.map(t => (t.always || t.from.toLowerCase() === from ? 0 : (to !== undefined && t.to?.toLowerCase() === to) || t.logs.some(l => mine.has(key(l))) ? 1 : 2));
  const keep = new Set<number>();
  let used = 0n;
  for (const r of [0, 1, 2]) {
    for (let i = earlier.length - 1; i >= 0; i--) {
      if (rank[i] !== r || (r > 0 && used + earlier[i].gasUsed > budget)) continue;
      keep.add(i);
      used += earlier[i].gasUsed;
    }
  }
  return [...keep].sort((a, b) => a - b);
}

/** A mined transaction as a simulation request: its call, its gas limit and price, its access list and authorizations. */
export async function requestOf(chainId: number, t: RpcTx, tag: string, deps: Dependencies): Promise<SimulationRequest> {
  const stateOverrides = await delegations(chainId, t, tag, deps);
  return {
    chainId, from: t.from.toLowerCase(), to: t.to, data: t.input, value: BigInt(t.value), gas: BigInt(t.gas), gasPrice: BigInt(t.gasPrice ?? '0x0'),
    ...(t.accessList?.length && { accessList: t.accessList }), ...(t.blobVersionedHashes?.length && { blobVersionedHashes: t.blobVersionedHashes, maxFeePerBlobGas: BigInt(t.maxFeePerBlobGas ?? '0x1') }),
    ...(stateOverrides && { stateOverrides }), ...(t.authorizationList?.length && { authorizationList: t.authorizationList }),
  };
}

/**
 * An earlier transaction's EIP-7702 authorizations as code overrides, for simulators that don't apply them
 * themselves: each valid one (this chain or every chain, a readable signature, the authority's nonce at the parent
 * block, counting the transaction's own when the authority sends it) gives the authority its delegation.
 */
async function delegations(chainId: number, t: RpcTx, tag: string, deps: Dependencies): Promise<Record<string, { code: string }> | undefined> {
  if (!t.authorizationList?.length) return undefined;
  const out: Record<string, { code: string }> = {};
  for (const a of t.authorizationList) {
    try {
      if (![0, chainId].includes(Number(a.chainId))) continue;
      const authority = await authorityOf(a);
      if (!authority) continue;
      const nonce = BigInt(String(await deps.rpc!.call(chainId, 'eth_getTransactionCount', [authority, tag]))) + (authority === t.from.toLowerCase() ? 1n : 0n);
      if (BigInt(a.nonce) === nonce) out[authority] = { code: /^0x0{40}$/.test(a.address) ? '0x' : `0xef0100${a.address.slice(2).toLowerCase()}` };
    } catch { /* an unreadable authorization is skipped, as the chain skips it */ }
  }
  return Object.keys(out).length ? out : undefined;
}
