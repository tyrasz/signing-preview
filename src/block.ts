// The block a simulation runs in. By default a node simulates on its latest block with a header of its own making
// (geth: twelve seconds on, no base fee, no fee recipient). A simulation that has to be the same in two places (the
// node's eth_simulateV1 and a local EVM that traces it), or that looks back at a past block, names the block instead:
// the block whose state it starts from, and the header of the block it runs in.
import type { Hex } from 'viem';
import { pause } from './deadline.ts';
import type { RpcClient } from './rpc.ts';

/** The block to simulate on top of (a number in hex, or a tag) and the simulated block's header. */
export interface BlockAt {
  block: string;
  header: {
    number: bigint; timestamp: bigint; coinbase: string; gasLimit: bigint; baseFeePerGas: bigint;
    /** What opcode 0x44 returns (PREVRANDAO; on chains whose blocks still carry a difficulty, that). */
    prevRandao: Hex;
    /** The block's difficulty, where the chain's nodes take it apart from prevRandao (Polygon, BNB Chain). */
    difficulty?: bigint;
    /**
     * The milliseconds of the block's time, on a chain whose blocks carry them (BNB Chain: its mixHash, BEP-520):
     * what its MILLI_TIMESTAMP precompile adds to the time, from its fork of 2026-12-08. A simulated next block has
     * none, as the chain's node simulates it. The node isn't given them: it would answer opcode 0x44 with them.
     */
    milliseconds?: bigint;
    /** A block run a second late's own milliseconds (afterParent), for a run at its own time (ownTimestamp). */
    ownMilliseconds?: bigint;
    /** Arbitrum: the chain's own block number (`number` is then the L1 block the chain last saw, which NUMBER returns). */
    arbBlockNumber?: bigint;
    /**
     * EIP-4788: the beacon root the block's start writes into its contract (BEACON_ROOT_CHAINS), which beacon-proof
     * contracts read at the block's own time (EigenLayer's EigenPod.startCheckpoint). A block as it was has its
     * header's parentBeaconBlockRoot; a simulated next block has the one the chain's node writes: zero on Ethereum and
     * Sepolia, the parent's on OP Stack. The node is given it (nodeOverrides): without it, a replay of an EigenPod
     * checkpoint on Ethereum read a zero root (71,644 gas against its receipt's 76,444), and with it matched.
     */
    beaconRoot?: Hex;
    /** The block's blob base fee (BLOBBASEFEE), on chains with blobs: a rollup's batch poster reads it. */
    blobBaseFee?: bigint;
    /**
     * The block is one of Amsterdam's (Glamsterdam): the header it follows carries a block access list hash
     * (EIP-7928), which headers have from that fork on. The local EVM then runs Amsterdam's rules.
     */
    amsterdam?: boolean;
    /**
     * The block's own time, where `timestamp` had to be a later one for the chain's node (afterParent: a replayed
     * block in its parent's second). The local EVM, which takes any time, runs at this one. Set only for a run
     * that is to be at the block's own time: the block's earlier transactions still run on the node at the later
     * one, and a run at the same time as theirs is the better match for most transactions.
     */
    ownTimestamp?: bigint;
    /**
     * The gas limit the chain's node is to run the block on (nodeOverrides), where it isn't the one the block had: a
     * replay's block merged with the earlier blocks of its second (src/replay.ts, sameSecond) holds their
     * transactions too, and is given their limits together.
     */
    nodeGasLimit?: bigint;
    /**
     * With nodeGasLimit: the limit the one block had, which a node that won't run a block on more than its own
     * blocks' limit is given instead (BNB Chain's public node; RpcSimulator).
     */
    ownGasLimit?: bigint;
    /**
     * The beacon slot the block is in (SLOTNUM, EIP-7843), from Amsterdam on. A block simulated after another is
     * taken to be in the next slot, as the chain's node takes it whatever time it is given.
     */
    slotNumber?: bigint;
  };
  /**
   * The block was asked for (a past block, a replay), not named only so that two runs match: a node that can't serve
   * it is an error, never a reason to simulate on the latest block instead.
   */
  required?: boolean;
  /**
   * Calls that run first in the simulated block, in order, whose results aren't reported: the transactions before
   * a replayed one in its block. (The calls of a request's own batch are all reported.)
   */
  before?: import('./types.ts').SimulationRequest[];
  /**
   * The gas each of `before` used on the chain, in order, read when asked for (the block's receipts). A node that
   * adds up the gas limits of a simulated block's calls and refuses when they pass the block's is asked again with
   * those calls given less gas each, sized by what they used (fitGas). Undefined where it can't be read.
   */
  beforeUsed?: () => Promise<bigint[] | undefined>;
  /**
   * Which of `before` to run where the node can't run them all: indexes into it, in order, read when asked for
   * (replay.ts, relatedEarlier). A node allows one simulation so much gas, and a block's earlier transactions can
   * have used more (Ethereum's public node allows 50 million, in two simulated blocks as in one; its blocks hold 60).
   * Undefined where it can't be worked out.
   */
  related?: () => Promise<number[] | undefined>;
  /**
   * What the simulated block has already changed when the calls run, as differences from `block`'s state: a replayed
   * transaction's block as its earlier transactions left it, read from the block's access list (stateBefore) in
   * place of running them (`before`). Simulators start from it; a request's own state overrides go on top.
   */
  state?: StateChanges;
}

/**
 * State as differences from a block's, in the form eth_simulateV1's state overrides take: balances and nonces in
 * hex, storage as 32-byte slots and values.
 */
export type StateChanges = Record<string, { balance?: string; nonce?: string; code?: string; stateDiff?: Record<string, string> }>;

/**
 * The state a transaction met in its block, as differences from the parent block's, from the block's access list
 * (EIP-7928, from Amsterdam on): every balance, nonce, code and storage slot the block changed, each with the entry
 * that changed it. Entry 0 is what the block does before its transactions (the beacon root and the parent's hash
 * written to their contracts), entry i + 1 is transaction i. So what transaction `index` met is each item's last
 * change among entries 0 to `index`.
 *
 * Undefined where the node doesn't serve the list (eth_getBlockAccessListByBlockNumber: measured on Sepolia's
 * public RPC, where some of the backends behind it lack it, hence the tries after the first), or serves something
 * that doesn't read as one: the caller then runs the earlier transactions instead.
 */
export async function stateBefore(client: RpcClient, chainId: number, block: string, index: number): Promise<StateChanges | undefined> {
  const list = await blockAccessList(client, chainId, block);
  return list && accessListChanges(list, 0, index);
}

/**
 * A block's access list as its node serves it (eth_getBlockAccessListByBlockNumber); undefined where it doesn't.
 * Asked for up to six times, over two seconds: behind Sepolia's public RPC some backends lack the method, and three
 * tries in a row had reached only those.
 */
export async function blockAccessList(client: RpcClient, chainId: number, block: string, deps?: { until?: number }): Promise<unknown[] | undefined> {
  let list: unknown;
  for (let attempt = 0; attempt < 6 && !Array.isArray(list); attempt++) {
    if (attempt) await pause(150 * attempt, deps);
    list = await client.call(chainId, 'eth_getBlockAccessListByBlockNumber', [block]).catch(() => undefined);
  }
  return Array.isArray(list) ? list : undefined;
}

/**
 * What a block's access list says its entries `from` to `to` left: each balance, nonce, code and storage slot they
 * changed, as it stood after the last of them. Entries 0 to a transaction's index are the state it met; entry
 * index + 1 alone is what the transaction itself changed. Undefined for a list that doesn't read as one.
 */
export function accessListChanges(list: unknown[], from: number, to: number): StateChanges | undefined {
  const hex = (v: unknown): string => { if (typeof v !== 'string' || !/^0x[0-9a-fA-F]*$/.test(v)) throw new Error('not hex'); return v; };
  const word = (v: unknown) => `0x${BigInt(hex(v) === '0x' ? '0x0' : hex(v)).toString(16).padStart(64, '0')}`;
  /** An item's last change among the entries: `field` of it. */
  const last = (changes: unknown, field: 'value' | 'code'): string | undefined => {
    if (!Array.isArray(changes)) throw new Error('not a list');
    let found: string | undefined, at = -1;
    for (const c of changes as Record<string, unknown>[]) {
      const i = Number(BigInt(hex(c.index)));
      if (i >= from && i <= to && i >= at) { found = hex(c[field]); at = i; }
    }
    return found;
  };
  try {
    const out: StateChanges = {};
    for (const a of list as Record<string, unknown>[]) {
      const entry: StateChanges[string] = {};
      const balance = last(a.balanceChanges, 'value'), nonce = last(a.nonceChanges, 'value'), code = last(a.codeChanges, 'code');
      if (balance !== undefined) entry.balance = `0x${BigInt(balance === '0x' ? '0x0' : balance).toString(16)}`;
      if (nonce !== undefined) entry.nonce = `0x${BigInt(nonce === '0x' ? '0x0' : nonce).toString(16)}`;
      if (code !== undefined) entry.code = code.toLowerCase();
      if (!Array.isArray(a.storageChanges)) throw new Error('not a list');
      for (const s of a.storageChanges as Record<string, unknown>[]) {
        const value = last(s.changes, 'value');
        if (value !== undefined) (entry.stateDiff ??= {})[word(s.key)] = word(value);
      }
      if (Object.keys(entry).length) out[hex(a.address).toLowerCase()] = entry;
    }
    return out;
  } catch { return undefined; }
}

/**
 * How each chain's next block follows from its latest: the seconds between blocks, in whole seconds (chains that
 * make several blocks a second get the next second, BNB Chain, or the same one, Arbitrum); what opcode 0x44
 * returns, the block's mixHash unless said (its difficulty on BNB Chain and Polygon, 1 on Arbitrum); and Arbitrum's
 * two block numbers.
 */
export const NEXT_BLOCK: Record<number, { blockTime: number; /** What COINBASE returns where it isn't the header's miner: Polygon's blocks name none, and every one pays its fees to one address (measured on its node; an override of the fee recipient is ignored). */ coinbase?: string; /** The chain carries blobs (EIP-4844), so its blocks have a blob base fee. */ blobs?: boolean; randomness?: 'difficulty' | 'one'; arbitrum?: boolean; /** The chain's nodes take the difficulty as an override of its own (Polygon, BNB Chain). */ difficultyOverride?: boolean; /** The block's mixHash carries the milliseconds of its time (BNB Chain): BlockAt's `milliseconds`. */ milliseconds?: boolean }> = {
  1: { blockTime: 12, blobs: true }, 11155111: { blockTime: 12, blobs: true },
  42161: { blockTime: 0, randomness: 'one', arbitrum: true }, 421614: { blockTime: 0, randomness: 'one', arbitrum: true },
  // Base makes about five blocks a second (32 of 40 shared their parent's second on 2026-11-11), and its node will
  // simulate a block at its parent's time, as Arbitrum's does: the next block is taken to be in the same second, and
  // a replayed one keeps its own time. OP Mainnet's blocks are two seconds apart, and its node refuses the same time.
  8453: { blockTime: 0 }, 10: { blockTime: 2 },
  137: { blockTime: 2, randomness: 'difficulty', difficultyOverride: true, coinbase: '0x7ee41d8a25641000661b1ef5e6ae8a00400466b0' },
  // BNB Chain's mixHash carries the milliseconds of the block's time (BEP-520): its node takes a prevRandao override
  // as them, and answers opcode 0x44 with it too, where a mined block answers with its difficulty (measured: 2, its
  // mixHash 50, 400, 750 and 100 in four blocks). So its node is given the difficulty, as a difficulty.
  56: { blockTime: 1, randomness: 'difficulty', difficultyOverride: true, milliseconds: true },
  999: { blockTime: 1 }, 998: { blockTime: 1 },
};

/** A block header as eth_getBlockByNumber returns it (the fields used here). */
export interface RpcHeader { number: string; timestamp: string; miner: string; mixHash?: string; gasLimit: string; baseFeePerGas?: string; difficulty?: string; l1BlockNumber?: string; /** EIP-7928: present from Amsterdam (Glamsterdam) on. */ blockAccessListHash?: string; /** EIP-7843: the beacon slot, from Amsterdam on. */ slotNumber?: string; /** EIP-4788, from Cancun on. */ parentBeaconBlockRoot?: string }

/**
 * The chains whose blocks start by writing a beacon root (EIP-4788) that their nodes' simulations write too, and how a
 * simulated next block's is chosen: Ethereum's and Sepolia's nodes write zero, OP Stack's the parent's (measured
 * 2026-11-16: a contract reading the root at the block's own time). Arbitrum, Polygon, BNB Chain and HyperEVM don't.
 */
const BEACON_ROOT_CHAINS: Record<number, 'zero' | 'parent'> = { 1: 'zero', 11155111: 'zero', 10: 'parent', 8453: 'parent' };

const word = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}` as Hex;

/** The milliseconds a BNB Chain block's mixHash carries (BEP-520: under 1,000), or none where it carries other. */
export const millisecondsOf = (mixHash?: string) => { const ms = BigInt(mixHash ?? '0x0'); return ms < 1000n ? ms : 0n; };

/** The header of the block after `h`: the next number and time, the same fee recipient, base fee and gas limit, and the chain's own answer to opcode 0x44. */

export function headerAfter(chainId: number, h: RpcHeader): BlockAt['header'] {
  const rules = NEXT_BLOCK[chainId] ?? { blockTime: 12 };
  const difficulty = BigInt(h.difficulty ?? '0x0');
  return {
    // On Arbitrum NUMBER is the L1 block the chain last saw, which the next block all but always shares.
    number: rules.arbitrum && h.l1BlockNumber ? BigInt(h.l1BlockNumber) : BigInt(h.number) + 1n,
    ...(rules.arbitrum && { arbBlockNumber: BigInt(h.number) + 1n }),
    timestamp: BigInt(h.timestamp) + BigInt(rules.blockTime),
    coinbase: rules.coinbase ?? h.miner.toLowerCase(), gasLimit: BigInt(h.gasLimit), baseFeePerGas: h.baseFeePerGas ? BigInt(h.baseFeePerGas) : 0n,
    prevRandao: rules.randomness === 'one' ? word(1n) : rules.randomness === 'difficulty' ? word(difficulty) : (h.mixHash ?? word(0n)) as Hex,
    ...(rules.difficultyOverride && { difficulty }),
    // (The next block's milliseconds aren't known: none, as its node simulates it.)
    ...(rules.milliseconds && { milliseconds: 0n }),
    ...(h.blockAccessListHash !== undefined && { amsterdam: true }),
    ...(h.slotNumber !== undefined && { slotNumber: BigInt(h.slotNumber) + 1n }),
    ...(BEACON_ROOT_CHAINS[chainId] === 'zero' ? { beaconRoot: word(0n) } : BEACON_ROOT_CHAINS[chainId] === 'parent' && h.parentBeaconBlockRoot ? { beaconRoot: h.parentBeaconBlockRoot as Hex } : {}),
  };
}

/**
 * The header of a block as it was, for running a call in that very block (a replay): `h` is the block, simulated on
 * top of its parent.
 */
export function headerOf(chainId: number, h: RpcHeader): BlockAt['header'] {
  const rules = NEXT_BLOCK[chainId] ?? { blockTime: 12 };
  const difficulty = BigInt(h.difficulty ?? '0x0');
  return {
    number: rules.arbitrum && h.l1BlockNumber ? BigInt(h.l1BlockNumber) : BigInt(h.number),
    ...(rules.arbitrum && { arbBlockNumber: BigInt(h.number) }),
    timestamp: BigInt(h.timestamp), coinbase: rules.coinbase ?? h.miner.toLowerCase(), gasLimit: BigInt(h.gasLimit), baseFeePerGas: h.baseFeePerGas ? BigInt(h.baseFeePerGas) : 0n,
    prevRandao: rules.randomness === 'one' ? word(1n) : rules.randomness === 'difficulty' ? word(difficulty) : (h.mixHash ?? word(0n)) as Hex,
    ...(rules.difficultyOverride && { difficulty }),
    ...(rules.milliseconds && { milliseconds: millisecondsOf(h.mixHash) }),
    ...(h.blockAccessListHash !== undefined && { amsterdam: true }),
    ...(h.slotNumber !== undefined && { slotNumber: BigInt(h.slotNumber) }),
    ...(BEACON_ROOT_CHAINS[chainId] && h.parentBeaconBlockRoot && { beaconRoot: h.parentBeaconBlockRoot as Hex }),
  };
}

/**
 * The blob base fee of the block after `block` (a number in hex), on chains with blobs: eth_feeHistory gives it,
 * whatever the fork's formula. Where that fails (a public RPC's backends differ), the node is asked the other way:
 * BLOBBASEFEE run in a block simulated after `block`, which is the figure its own simulations use. Undefined
 * elsewhere, or when the node says neither; a local run then takes the fee to be the lowest there is, 1 wei, which
 * it was on Sepolia until its blobs filled (2 wei on 2026-11-11, where a local run then read 1).
 */
export async function blobBaseFeeAfter(rpc: RpcClient, chainId: number, block: string): Promise<bigint | undefined> {
  if (!NEXT_BLOCK[chainId]?.blobs) return undefined;
  const quantity = (v: unknown) => (typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v) ? BigInt(v) : undefined);
  try {
    const fees = await rpc.call(chainId, 'eth_feeHistory', ['0x1', block, []]) as { baseFeePerBlobGas?: string[] } | null;
    const next = quantity(fees?.baseFeePerBlobGas?.[1]);
    if (next !== undefined) return next;
  } catch { /* asked the other way */ }
  try {
    const out = await rpc.call(chainId, 'eth_simulateV1', [{ blockStateCalls: [{ stateOverrides: { [BLOB_FEE_PROBE]: { code: '0x4a60005260206000f3' } }, calls: [{ to: BLOB_FEE_PROBE }] }] }, block]) as { calls?: { status?: string; returnData?: string }[] }[] | null;
    const call = out?.[0]?.calls?.[0];
    return call?.status === '0x1' ? quantity(call.returnData) : undefined;
  } catch { return undefined; }
}
/** An unused address given code that returns BLOBBASEFEE, for blobBaseFeeAfter. */
const BLOB_FEE_PROBE = '0x00000000000000000000000000000000b10bfee0';

/** The chain's latest block by number, and the block after it to simulate in. Undefined when it can't be read. */
export async function pinLatest(rpc: RpcClient | undefined, chainId: number): Promise<BlockAt | undefined> {
  if (!rpc?.has(chainId)) return undefined;
  try {
    const h = await rpc.call(chainId, 'eth_getBlockByNumber', ['latest', false]) as RpcHeader | null;
    if (!h?.number) return undefined;
    const blobBaseFee = await blobBaseFeeAfter(rpc, chainId, h.number);
    return { block: h.number, header: { ...headerAfter(chainId, h), ...(blobBaseFee !== undefined && { blobBaseFee }) } };
  } catch { return undefined; }
}

/**
 * Whether the chain's node answers a read of block `number`'s state from that block's state. HyperEVM's public RPC
 * doesn't: it answers every state read from its latest state, whatever block is named (by number or by hash, three
 * blocks back or a million), and says nothing of it. A replay there ran on today's state under the old block's
 * header: 0 of 12 matched their receipts.
 *
 * The test is a nonce, which only goes up: an account that sent a transaction with nonce n in a later block had at
 * most n at this one. `witness` is such a transaction where the caller has one (a replay's own); otherwise the
 * first transaction of one of the chain's latest blocks is. True when the node kept to the block, false when it
 * answered from a later state, undefined when it can't be told (no later transaction, or the node didn't answer:
 * a node that refuses a past block says so itself).
 */
export async function keepsToBlock(rpc: RpcClient, chainId: number, number: bigint, witness?: { from: string; nonce: bigint }): Promise<boolean | undefined> {
  const tag = (n: bigint) => `0x${n.toString(16)}`;
  try {
    if (!witness) {
      const head = await rpc.call(chainId, 'eth_getBlockByNumber', ['latest', false]) as (RpcHeader & { transactions?: string[] }) | null;
      if (!head?.number) return undefined;
      for (let n = BigInt(head.number), tries = 0; n > number && tries < 4 && !witness; n--, tries++) {
        const block = tries ? await rpc.call(chainId, 'eth_getBlockByNumber', [tag(n), false]) as { transactions?: string[] } | null : head;
        // The chain's own transactions (an OP Stack deposit, a validator's system call) come first or last in a
        // block and may keep no ordinary nonce: one from the middle is an account's.
        const hash = block?.transactions?.[block.transactions.length >> 1];
        const tx = hash ? await rpc.call(chainId, 'eth_getTransactionByHash', [hash]) as { from?: string; nonce?: string; type?: string } | null : null;
        if (tx?.from && tx.nonce !== undefined && !OWN_TYPES.has(tx.type ?? '0x0')) witness = { from: tx.from, nonce: BigInt(tx.nonce) };
      }
      if (!witness) return undefined;
    }
    return BigInt(await rpc.call(chainId, 'eth_getTransactionCount', [witness.from, tag(number)]) as string) <= witness.nonce;
  } catch { return undefined; }
}
/** Transaction types that are a chain's own (OP Stack deposits, Arbitrum's internal and retryable kinds): not sent by an account with a nonce of its own. */
const OWN_TYPES = new Set(['0x7e', '0x64', '0x65', '0x66', '0x68', '0x69', '0x6a']);
/** What a preview says where a node doesn't keep to the block asked for (keepsToBlock). */
export const LATEST_ONLY = "answers every read from its latest state, whatever block is asked for (at this block, an account already has a later transaction of its own behind it), so nothing can be run on a past block's state there: a replay or a past-block simulation takes a node that serves past blocks' state.";

/**
 * A past block to simulate on: the state after block `number`, in the block that followed it (its real header), or
 * for the chain's latest block the one that would. Throws when the chain can't be read or has no such block yet.
 * `time` is when the state's block was made, in seconds.
 */
export async function pinBlock(rpc: RpcClient | undefined, chainId: number, number: bigint): Promise<{ at: BlockAt; time: number; shifted?: boolean }> {
  if (!rpc?.has(chainId)) throw new Error('No RPC is configured for this chain, so a past block can\'t be read.');
  const tag = (n: bigint) => `0x${n.toString(16)}`;
  const [h, next, blobBaseFee] = await Promise.all([...[number, number + 1n].map(n => rpc.call(chainId, 'eth_getBlockByNumber', [tag(n), false]).then(r => r as RpcHeader | null, () => null)), blobBaseFeeAfter(rpc, chainId, tag(number))]) as [RpcHeader | null, RpcHeader | null, bigint | undefined];
  if (!h?.number) throw new Error(`Block ${number.toLocaleString('en-US')} isn't on this chain (yet), or its node doesn't serve it.`);
  if (await keepsToBlock(rpc, chainId, number) === false) throw new Error(`This chain's node ${LATEST_ONLY}`);
  const { header, shifted } = afterParent(chainId, next?.number ? headerOf(chainId, next) : headerAfter(chainId, h), BigInt(h.timestamp));
  return { at: { block: tag(number), header: { ...header, ...(blobBaseFee !== undefined && { blobBaseFee }) }, required: true }, time: Number(BigInt(h.timestamp)), ...(shifted && { shifted }) };
}

/**
 * A block's header given a time its chain's node will simulate: nodes refuse a simulated block that isn't later
 * than the one it follows, and BNB Chain's blocks, several a second, often share their second with their parent.
 * Such a block is given one second later than it was (`shifted`). Arbitrum's node takes the same second.
 */
export function afterParent(chainId: number, header: BlockAt['header'], parentTime: bigint): { header: BlockAt['header']; shifted: boolean } {
  const earliest = parentTime + ((NEXT_BLOCK[chainId] ?? { blockTime: 12 }).blockTime > 0 ? 1n : 0n);
  // (A BNB Chain block run a second late runs as its node simulates it, with no milliseconds; its own are kept for a
  // run at its own time, ownTimestamp.)
  return header.timestamp >= earliest ? { header, shifted: false } : { header: { ...header, timestamp: earliest, ...(header.milliseconds !== undefined && { milliseconds: 0n, ownMilliseconds: header.milliseconds }) }, shifted: true };
}

/** A block number as PreviewContext.block gives it: a number, or one in decimal or hex. Throws when it is neither. */
export function parseBlock(v: unknown): bigint {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v)) return BigInt(v);
  throw new Error('"block" must be a block number');
}

/** A past block named for a preview, as read from the chain. */
export interface Pinned { at: BlockAt; number: bigint; time: number; /** The block that followed shares its second with this one, and runs a second later (afterParent). */ shifted?: boolean }

/**
 * The block a preview's context names (PreviewContext.block), read once per preview and chain: `context.pinned`
 * keeps the read for the preview's other simulations and for prices as of that block. Undefined when none is named.
 */
export function namedBlock(context: { block?: number | string; pinned?: Map<number, Promise<Pinned>> }, rpc: RpcClient | undefined, chainId: number): Promise<Pinned> | undefined {
  if (context.block === undefined) return undefined;
  let pinned = context.pinned?.get(chainId);
  if (!pinned) {
    const number = parseBlock(context.block);
    pinned = pinBlock(rpc, chainId, number).then(r => ({ ...r, number }));
    pinned.catch(() => { /* whoever awaits it reports it */ });
    context.pinned?.set(chainId, pinned);
  }
  return pinned;
}

/** "block 23,456,789 (2026-11-10 08:12:35 UTC)". */
export function blockText(number: bigint, time: number): string {
  return `block ${number.toLocaleString('en-US')} (${new Date(time * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC)`;
}

/**
 * A request's price as eth_simulateV1 call fields: its gas price, or that price as both fee cap and tip, which comes
 * to the same (the price paid is the lesser of the cap and the base fee plus the tip), for
 * - a blob transaction, whose blob hashes nodes take only with EIP-1559 fees and a blob fee cap;
 * - an EIP-7702 transaction (authorizations signed or yet to be): reth nodes (Ethereum's, Base's, OP Mainnet's and
 *   BNB Chain's public ones, and Sepolia's public endpoint when a reth backend answers: it is part reth, part Geth;
 *   2026-11-15) build a call with an authorization list as a type-4 transaction, which has no gasPrice field, and
 *   leave that out: the call ran at no price, its sender paid no gas and GASPRICE read 0 (Arbitrum's, Polygon's and
 *   Geth nodes charged it). Priced so, every one of them charges the price.
 */
export function priceFields(req: { gasPrice?: bigint; blobVersionedHashes?: string[]; maxFeePerBlobGas?: bigint; authorizationList?: unknown[]; unsignedAuthorizations?: unknown[] }): Record<string, unknown> {
  const hex = (v: bigint) => `0x${v.toString(16)}`;
  const capAndTip = req.gasPrice !== undefined ? { maxFeePerGas: hex(req.gasPrice), maxPriorityFeePerGas: hex(req.gasPrice) } : {};
  if (req.blobVersionedHashes?.length) return { blobVersionedHashes: req.blobVersionedHashes, maxFeePerBlobGas: hex(req.maxFeePerBlobGas ?? 1n), ...capAndTip };
  if (req.authorizationList?.length || req.unsignedAuthorizations?.length) return capAndTip;
  return req.gasPrice !== undefined ? { gasPrice: hex(req.gasPrice) } : {};
}

/**
 * eth_simulateV1's blockOverrides for this header. The number is left to the node (the block after the one it starts
 * from; on Arbitrum the node maps it to the L1 block itself), and the gas limit too: public nodes refuse a simulated
 * block above their own cap. Polygon's and BNB Chain's nodes take opcode 0x44 from a difficulty override; BNB Chain's
 * isn't given prevRandao, which it would take as the block's milliseconds (BEP-520) and answer 0x44 with too.
 * Arbitrum's is left alone: its headers keep the ArbOS version in that field (overridden, the node runs the block by
 * the first version's rules, without PUSH0), and opcode 0x44 is 1 there whatever it holds.
 */
export function nodeOverrides(h: BlockAt['header']): Record<string, string> {
  return {
    time: `0x${h.timestamp.toString(16)}`, feeRecipient: h.coinbase, ...(h.arbBlockNumber === undefined && h.milliseconds === undefined && { prevRandao: h.prevRandao }), baseFeePerGas: `0x${h.baseFeePerGas.toString(16)}`,
    ...(h.difficulty !== undefined && { difficulty: `0x${h.difficulty.toString(16)}` }),
    ...(h.beaconRoot !== undefined && { beaconRoot: h.beaconRoot }),
    ...(h.nodeGasLimit !== undefined && { gasLimit: `0x${h.nodeGasLimit.toString(16)}` }),
  };
}
