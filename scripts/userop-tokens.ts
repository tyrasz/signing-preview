// The token side of scripts/accuracy-4337.ts: what an operation's part of its receipt moved, account by account,
// set against what its preview shows moving.
import { NATIVE_LOG_ADDRESS, parseLogs } from '../src/simulation.ts';
import { afterParent, headerOf, type BlockAt, type RpcHeader } from '../src/block.ts';

/**
 * The block a replay runs, for the chain's node and for the local EVM alike: its header, the time the node is given,
 * and whether that is later than the block's own (`late`). BNB Chain's node refuses a simulated block in its parent's
 * second (its blocks come several a second), and such a block runs one second later. Both runs take it from here:
 * the local EVM asks the node for the state after the block's earlier transactions in a block of this header, and
 * with the block's own time that was refused too ("block timestamps must be in order"), so its run wasn't had.
 * `parentTime` is given where the chain's node is known to refuse the same second.
 */
export function replayedBlock(chainId: number, block: RpcHeader, parentTime?: bigint): { header: BlockAt['header']; time: string; late: boolean } {
  const own = headerOf(chainId, block), { header, shifted } = parentTime === undefined ? { header: own, shifted: false } : afterParent(chainId, own, parentTime);
  return { header, time: `0x${header.timestamp.toString(16)}`, late: shifted };
}

export const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
/** WETH-style wrappers' Deposit(dst, wad) and Withdrawal(src, wad): their balance changes without a Transfer. */
export const DEPOSIT = '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c', WITHDRAWAL = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';

export type Log = { address: string; topics: readonly string[]; data: string };
/** An asset change as a preview reports it (src/types.ts AssetChange), the fields compared here. */
export type Shown = { account?: string; asset?: string; raw?: string; direction: string; basis?: string; /** An NFT's: its standard and token ID. */ standard?: string; tokenId?: string };
/**
 * Where a run's events first part from a receipt's, in a line: which event, whose it is, and the words of its data
 * that differ (three at most). The events of `skip` are left out of both (the EntryPoint's own, whose gas figures
 * are never the same), as are the chain's own logs of native transfers. Undefined where the two don't part.
 * A run that moves another amount than its receipt moved it somewhere first: a pool's fee, a price, a share.
 */
export function firstDifference(receipt: readonly Log[], run: readonly Log[], skip: string): string | undefined {
  const keep = (logs: readonly Log[]) => logs.filter(l => l.address.toLowerCase() !== skip.toLowerCase() && l.address.toLowerCase() !== NATIVE_LOG_ADDRESS);
  const a = keep(receipt), b = keep(run), kind = (l: Log) => `${l.address.toLowerCase()} ${(l.topics[0] ?? 'no topic').slice(0, 10)}`;
  const show = (word: string | undefined) => { if (word === undefined) return 'nothing'; const v = BigInt(`0x${word}`); return v < 1n << 128n ? v.toString() : `0x${word.replace(/^0+/, '')}`; };
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (!x || !y) return `event ${i + 1}: only the ${x ? 'receipt' : 'run'} has it (${kind(x ?? y)}); the receipt has ${a.length} events, the run ${b.length}`;
    if (kind(x) !== kind(y)) return `event ${i + 1}: ${kind(x)} in the receipt, ${kind(y)} in the run`;
    if (x.topics.length !== y.topics.length || x.topics.some((t, k) => t.toLowerCase() !== y.topics[k].toLowerCase())) return `event ${i + 1} (${kind(x)}): its indexed values differ`;
    if (x.data.toLowerCase() === y.data.toLowerCase()) continue;
    const words = (data: string) => data.slice(2).toLowerCase().match(/.{1,64}/g) ?? [], wx = words(x.data), wy = words(y.data), parts: string[] = [];
    for (let k = 0; k < Math.max(wx.length, wy.length) && parts.length < 3; k++) if (wx[k] !== wy[k]) parts.push(`word ${k + 1} is ${show(wx[k])} in the receipt and ${show(wy[k])} in the run`);
    return `event ${i + 1} of ${a.length} (${kind(x)}): ${parts.join('; ')}`;
  }
  return undefined;
}

/** A compared token: the account's (`account` only for another than the operation's), what moved, what the preview has. */
export type Compared = { token: string; actual: string; simulated: string; account?: string; /** For an ERC-1155 token: the ID the amounts are of (each ID is an asset of its own). */ id?: string };

/**
 * Whose the difference is, where a preview's token amounts differ from the receipt's and the mined operation, run
 * with the preview's stand-ins in the block, has the preview's amounts (`under`), and without them the receipt's
 * (`own`): null where it hasn't. The stand-ins are the whole simulated block's, so either the block's earlier
 * transactions ran otherwise under them and left the operation another state ('earlier': a replay's artefact, which
 * a wallet's preview, with nothing before it, hasn't), or they change what the operation itself moves ('own': the
 * preview's error, which a wallet's would have too). The mined operation alone, with none of the block's earlier
 * transactions, tells them apart: the same amounts with the stand-ins as without ('earlier'), or not ('own').
 * Where it doesn't run alone (it needs what the earlier transactions did), 'untold'.
 */
export function standInsEffect(diffs: readonly Compared[], own: ReadonlyMap<string, bigint> | undefined, under: ReadonlyMap<string, bigint> | undefined,
  alone?: { plain?: ReadonlyMap<string, bigint>; under?: ReadonlyMap<string, bigint> }): 'earlier' | 'own' | 'untold' | null {
  const of = (moved: ReadonlyMap<string, bigint>, t: Compared) => moved.get(t.token.toLowerCase()) ?? 0n;
  if (!own || !under || !diffs.length || !diffs.every(t => of(under, t) === BigInt(t.simulated) && of(own, t) === BigInt(t.actual))) return null;
  if (!alone?.plain || !alone.under) return 'untold';
  return diffs.every(t => of(alone.plain!, t) === of(alone.under!, t)) ? 'earlier' : 'own';
}

/**
 * A replay run a second after its block (BNB Chain's node won't simulate a block in its parent's second), whose
 * preview differs from the receipt in the account's tokens: whether the mined operation, with its own signature and
 * from its own bundler, run where the preview ran (`own`: what it moved there of each token), has the preview's
 * amount in every token that differs, and so not the receipt's. Then what the operation met there is what differs
 * (the second, most often: a price or a fee that turns on the time), and the preview shows what the operation does
 * with it. False where the run wasn't made, or a token that differs is another account's (its events aren't read).
 */
export function lateAsMined(diffs: readonly Compared[], own: ReadonlyMap<string, bigint> | undefined): boolean {
  return !!own && diffs.length > 0 && diffs.every(t => !t.account && t.simulated !== t.actual && (own.get(t.token.toLowerCase()) ?? 0n) === BigInt(t.simulated));
}

const topicAddress = (topic: string) => `0x${topic.slice(26)}`.toLowerCase();

/**
 * An account's token movements in an operation's part of its receipt: its Transfers, and the Deposit and Withdrawal
 * of a WETH-style wrapper (only a token's, which `isToken` says: a staking contract's or vault's
 * Deposit(address,uint256) has WETH9's signature too, and moves no token of the account's). Not the chain's own log
 * of a native transfer, from Glamsterdam on: tokens are what is compared.
 */
export async function movedBy(own: readonly Log[], account: string, isToken: (address: string) => Promise<boolean>): Promise<Map<string, bigint>> {
  const moved = new Map<string, bigint>();
  for (const l of own) {
    const token = l.address.toLowerCase();
    if (l.topics[0] === TRANSFER && l.topics.length === 3 && token !== NATIVE_LOG_ADDRESS) {
      const v = BigInt(l.data);
      if (topicAddress(l.topics[1]) === account) moved.set(token, (moved.get(token) ?? 0n) - v);
      if (topicAddress(l.topics[2]) === account) moved.set(token, (moved.get(token) ?? 0n) + v);
    } else if ((l.topics[0] === DEPOSIT || l.topics[0] === WITHDRAWAL) && l.topics.length === 2 && topicAddress(l.topics[1]) === account && await isToken(token)) {
      const v = BigInt(l.data.slice(0, 66));
      moved.set(token, (moved.get(token) ?? 0n) + (l.topics[0] === DEPOSIT ? v : -v));
    }
  }
  for (const [k, v] of moved) if (v === 0n) moved.delete(k);
  return moved;
}

/**
 * An account's NFT movements in a receipt's logs, read as the previewer reads a run's (parseLogs): an ERC-721
 * collection's by how many of its tokens came or went (keyed by the collection: which one a mint makes can follow
 * from what ran before it), an ERC-1155 token's by ID (`collection#id`: each ID is an asset of its own, an amount of
 * it moving).
 */
export function nftsMovedBy(own: readonly Log[], account: string): Map<string, bigint> {
  const moved = new Map<string, bigint>();
  for (const t of parseLogs(own.map(l => ({ address: l.address, topics: [...l.topics], data: l.data }))).nftTransfers) {
    const key = t.standard === 'erc1155' ? `${t.collection}#${t.tokenId}` : t.collection;
    if (t.from.toLowerCase() === account) moved.set(key, (moved.get(key) ?? 0n) - t.amount);
    if (t.to.toLowerCase() === account) moved.set(key, (moved.get(key) ?? 0n) + t.amount);
  }
  for (const [k, v] of moved) if (v === 0n) moved.delete(k);
  return moved;
}
/** An account's token movements in a receipt's logs, fungible and not: movedBy's and nftsMovedBy's, under the keys compareTokens compares by (keyOf). */
export async function allMovedBy(own: readonly Log[], account: string, isToken: (address: string) => Promise<boolean>): Promise<Map<string, bigint>> {
  return new Map([...await movedBy(own, account, isToken), ...nftsMovedBy(own, account)]);
}
/** What a compared token's movements are kept under: the token, and for an ERC-1155 token its ID too. */
export const keyOf = (t: Pick<Compared, 'token' | 'id'>): string => (t.id === undefined ? t.token.toLowerCase() : `${t.token.toLowerCase()}#${t.id}`);

/**
 * What the preview shows moving, account by account, against what the receipt moved for each: the operation's
 * account's (`sender`), and any other account's the preview shows (a Safe the account sends a transaction to: the
 * Safe's changes, as a Safe execution's preview has them). Only simulated movements: a preview whose calls revert
 * shows what they ask for (basis 'requested'), with a warning.
 * NFTs are compared as the receipt logs them. A preview's ERC-1155 changes were once summed under their contract
 * and set against the receipt's ERC-20 Transfers alone, of which such a contract logs none: a batch on Polygon
 * (2026-12-04) redeeming two outcome tokens of a prediction market, 3,636,364 of one ID and 17,507,143 of another,
 * was a difference for what its preview showed going against nothing. (Its state was gone by the time it was looked
 * at; a batch of the same kind replayed live after, compared by ID, has the receipt's amount for each.)
 */
export async function compareTokens(own: readonly Log[], sender: string, changes: readonly Shown[], isToken: (address: string) => Promise<boolean>): Promise<Compared[]> {
  const shown = changes.filter(c => c.asset && c.asset !== 'native' && c.raw && c.basis !== 'requested');
  const accountOf = (c: Shown) => (c.account ?? sender).toLowerCase();
  const accounts = [sender, ...new Set(shown.map(accountOf).filter(a => a !== sender))];
  const tokens: Compared[] = [];
  for (const account of accounts) {
    const moved = await allMovedBy(own, account, isToken), simulated = new Map<string, bigint>();
    for (const c of shown.filter(x => accountOf(x) === account)) {
      const key = keyOf({ token: c.asset!, ...(c.standard === 'erc1155' && c.tokenId !== undefined && { id: BigInt(c.tokenId).toString() }) });
      simulated.set(key, (simulated.get(key) ?? 0n) + (c.direction === 'out' ? -1n : 1n) * BigInt(c.raw!));
    }
    for (const k of new Set([...moved.keys(), ...simulated.keys()])) {
      const [token, id] = k.split('#');
      tokens.push({ token, ...(id !== undefined && { id }), actual: (moved.get(k) ?? 0n).toString(), simulated: (simulated.get(k) ?? 0n).toString(), ...(account !== sender && { account }) });
    }
  }
  return tokens;
}

/**
 * A token's logs moving an account's balance, in order, as movedBy counts them: its Transfers to and from the account
 * (`from>to:value`), and a WETH-style wrapper's Deposit and Withdrawal of the account's (`deposit>account:value`,
 * `account>withdrawal:value`). Whether two runs moved it alike.
 */
export const transfersOf = (logs: readonly Log[], token: string, account: string): string => logs
  .filter(l => l.address.toLowerCase() === token)
  .flatMap(l => l.topics[0] === TRANSFER && l.topics.length === 3 && (topicAddress(l.topics[1]) === account || topicAddress(l.topics[2]) === account) ? [`${topicAddress(l.topics[1])}>${topicAddress(l.topics[2])}:${BigInt(l.data)}`]
    : (l.topics[0] === DEPOSIT || l.topics[0] === WITHDRAWAL) && l.topics.length === 2 && topicAddress(l.topics[1]) === account ? [l.topics[0] === DEPOSIT ? `deposit>${account}:${BigInt(l.data.slice(0, 66))}` : `${account}>withdrawal:${BigInt(l.data.slice(0, 66))}`]
    : []).join(',');

/**
 * Whether a run of the operation (the replay, as mined) moved a token for an account as its receipt did: the same
 * logs for both (transfersOf), and some. A receipt logging nothing for them gives nothing to tell the runs apart by:
 * any run would pass.
 */
export const movedAlike = (run: readonly Log[], receipt: readonly Log[], token: string, account: string): boolean => {
  const mined = transfersOf(receipt, token, account);
  return mined !== '' && transfersOf(run, token, account) === mined;
};

const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const APPROVAL_FOR_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';

/**
 * The fee an operation paid in a token (its account's: it pays for the operation), for the rounding a gas-priced
 * fee is allowed (scripts/accuracy-4337.ts). `own` is the operation's part of its receipt.
 *
 * What the paymaster took (`charged`): sent to it, or, followed by the paymaster's own event (its postOp's), to
 * where it keeps its fees, a treasury (Pimlico's singleton paymaster: its charge to the treasury in its data, then
 * UserOperationSponsored). Else the smallest transfer out. An operation on Ethereum sent 0.1 USDC into a swap and
 * paid 0.39 USDC to the treasury: the swap, taken as the fee, left a quarter of the rounding allowed.
 *
 * A token that logs the allowance a `transferFrom` leaves (Polygon's USDT, as OpenZeppelin's tokens did before
 * 5.0) puts its Approval between the transfer and the paymaster's event: passed over, where it is that token's, for
 * the account and the paymaster. Unseen, the charge wasn't the paymaster's but the smallest transfer out, which is
 * held to 1%: on Polygon (2026-12-05, 0xb97d1675…15cf) a ZeroDev passkey account whose verifier the preview said it
 * didn't know paid Pimlico's paymaster 26,072 base units of USDT where the preview, 36.1% short in gas for that
 * verifier, showed 16,667: 36.1% short, the allowance such a fee has, and reported as a difference in its tokens.
 */
export function feesIn(own: readonly Log[], sender: string, paymaster: string | null): { fees: Map<string, bigint>; charged: Set<string> } {
  const fees = new Map<string, bigint>(), charged = new Set<string>();
  const account = sender.toLowerCase(), by = paymaster?.toLowerCase();
  own.forEach((l, i) => {
    if (l.topics[0] !== TRANSFER || l.topics.length !== 3 || l.address.toLowerCase() === NATIVE_LOG_ADDRESS || topicAddress(l.topics[1]) !== account) return;
    const to = topicAddress(l.topics[2]), token = l.address.toLowerCase(), v = BigInt(l.data);
    // (A transfer of nothing is no fee: an operation on Arbitrum One sent 0 USDT and paid its paymaster 8,025 base
    // units of it for gas, which the preview had at 8,039 with its gas 0.17% high. The 0 was taken for the fee, a
    // fee of nothing has no rounding, and the run failed on 14 base units.)
    if (v === 0n) return;
    let next = own[i + 1];
    if (by && next?.topics[0] === APPROVAL && next.topics.length === 3 && next.address.toLowerCase() === token && topicAddress(next.topics[1]) === account && topicAddress(next.topics[2]) === by) next = own[i + 2];
    if (by && (to === by || next?.address.toLowerCase() === by)) { fees.set(token, charged.has(token) ? fees.get(token)! + v : v); charged.add(token); }
    else if (!charged.has(token) && (!fees.has(token) || v < fees.get(token)!)) fees.set(token, v);
  });
  return { fees, charged };
}
/**
 * Which of a block's earlier transactions a replay runs before a bundle, where it runs no more than `max` of them
 * (scripts/accuracy-4337.ts): every one whose receipt logs an event the bundle's own receipt logs, from the same
 * contract (a pool's Sync and Swap, a singleton's Swap: Uniswap v4's PoolManager's for any pool, wider than needed,
 * never narrower; another bundle's EntryPoint events), and as many of the latest others as the rest of `max` holds.
 * Not a token's Transfer or Approval, nor a wrapper's Deposit or Withdrawal, which any transaction moving the token
 * logs. Indexes into `earlier`, in order. On Ethereum (2026-11-19) an operation 689th in its block swapped through a
 * pool the block's 91st transaction had traded in: with only the last 400 run before it, it met the pool without that
 * trade and came out 0.4% short in USDC and 6% over in gas, and was judged as if it had met the block.
 */
export function keptEarlier(earlier: readonly { hash: string }[], receipts: ReadonlyMap<string, { logs: readonly Log[] }>, own: readonly Log[], max: number): number[] {
  if (earlier.length <= max) return earlier.map((_, i) => i);
  const plain = new Set([TRANSFER, APPROVAL, APPROVAL_FOR_ALL, DEPOSIT, WITHDRAWAL]);
  const key = (l: Log) => `${l.address.toLowerCase()} ${l.topics[0]}`;
  const mine = new Set(own.filter(l => l.topics[0] && !plain.has(l.topics[0])).map(key));
  const related = earlier.map((t, i) => (receipts.get(t.hash.toLowerCase())?.logs.some(l => mine.has(key(l))) ? i : -1)).filter(i => i >= 0);
  // The latest `last` of them, and the related ones before those, together no more than `max`.
  let last = max;
  while (last > 0 && related.filter(i => i < earlier.length - last).length + last > max) last--;
  const from = earlier.length - last;
  return [...related.filter(i => i < from).slice(-max), ...Array.from({ length: last }, (_, j) => from + j)];
}

/** Whether a compared token's amounts differ by more than a share token's rounding (a base unit or two). */
export const offBy = (t: Compared): boolean => { const d = BigInt(t.actual) - BigInt(t.simulated); return (d < 0n ? -d : d) > 2n; };

/**
 * Compared tokens whose logs say another amount than the preview, held to the account's balance instead (`balance`
 * is then set: its change across the block). A token whose balance grows by itself (Aave's aTokens and debt tokens)
 * logs the interest since its holder's last movement with the next one: a deposit of 9 logged 9.00057, a withdrawal
 * of 0.02 logged 0.0141. A preview shows what the balance does. Within the interest a block adds to the whole
 * balance (a millionth of it: a position of a million at 4% a year grows 0.015 in twelve seconds, whatever moved).
 * Where the balance can't say (another transaction of the block moved the token for the account, `others` being
 * their receipts; or the node no longer has it), the token is `unjudged`, with why: not a difference.
 *
 * Each token to the balance of the account it is compared for: the previewed one (`account`), or another the
 * preview shows (the token's own `account`), which `balanceOf` is told. Only the previewed account's were read until
 * 2026-12-07: a Safe on Ethereum that day moved its owner's Aave position to another market (repaying the owner's
 * debt and withdrawing the owner's collateral, on the owner's approvals), and its preview showed the owner's debt
 * token falling 30,104.787905 and aLINK 8,001.334040646035837194, which is what the owner held of each; the logs
 * said 30,097.692743 and 8,001.327177967130522083, less the interest each logged with it (7.095162 and
 * 0.006862678905315110), and the Safe's step was a difference.
 */
export async function heldToBalance(tokens: (Compared & { balance?: string; unjudged?: string })[], account: string, others: readonly { logs: readonly Log[] }[], balanceOf: (token: string, when: 'before' | 'after', account: string) => Promise<bigint>): Promise<void> {
  const abs = (x: bigint) => (x < 0n ? -x : x);
  for (const t of tokens.filter(t => offBy(t) && t.id === undefined)) {
    const holder = (t.account ?? account).toLowerCase();
    if (others.some(r => r.logs.some(l => l.address.toLowerCase() === t.token && l.topics[0] === TRANSFER && l.topics.slice(1).some(x => `0x${x.slice(26)}`.toLowerCase() === holder)))) { t.unjudged = 'another transaction of the block moved the token for the account'; continue; }
    try {
      const [b0, b1] = await Promise.all([balanceOf(t.token, 'before', holder), balanceOf(t.token, 'after', holder)]);
      // Where the balance moved as the logs say, the logs stand, and a preview that says another amount differs:
      // only a balance that says something else than its token's logs is the one to hold the preview to. (Within
      // the tolerance alone, a preview half a token off both the logs and the balance of a large holder passed.)
      if (abs(b1 - b0 - BigInt(t.actual)) <= 2n) continue;
      // And only where it is nearer the preview than its logs are: a preview half a token off both, for a holder of
      // a million whose balance drifted three base units from its logs, passed within the interest on a million.
      const held = b0 > b1 ? b0 : b1, interest = held / 1_000_000n > 2n ? held / 1_000_000n : 2n;
      const off = abs(b1 - b0 - BigInt(t.simulated));
      if (off <= interest && off < abs(b1 - b0 - BigInt(t.actual))) t.balance = (b1 - b0).toString();
    } catch (e) {
      // (Only state the node says it no longer has: a token that doesn't answer balanceOf, or answers nothing, is
      // no reason to let the difference go.)
      if (stateGone(e)) t.unjudged = "its balance across the block isn't served by the node any more";
    }
  }
}

/**
 * An account's balance of a token on a block's state, as a block at another time would find it: the parent block's
 * state at the time of the block a transaction ran in, which is the balance the transaction met. For heldToBalance's
 * `before`, of a balance that moves with time alone. Read at the parent's own time, twelve seconds earlier, the
 * difference across the block held those seconds' worth too: a batch on Ethereum (2026-11-24) repaid a loan on
 * Inverse's FiRM, whose borrowing-rights token (DBR, 0xad03…d710) a debt wears away by the second and logs as burned
 * at the borrower's next movement (11,495.6 here, for more than a year of it). The preview showed no DBR moving,
 * as the balance says; across the block it fell 0.019, twelve seconds of a debt of 50,000, seven millionths of the
 * 2,617 held, and the batch was a difference.
 *
 * Asked of the node's simulation (eth_simulateV1, a block with that time on that state). Where the node won't say
 * so, the balance at the block's own time, as before.
 */
export async function balanceAtTime(call: (method: string, params: unknown[]) => Promise<unknown>, token: string, account: string, block: string, time: number): Promise<bigint> {
  const data = `0x70a08231${account.slice(2).toLowerCase().padStart(64, '0')}`;
  try {
    const r = await call('eth_simulateV1', [{ blockStateCalls: [{ blockOverrides: { time: `0x${time.toString(16)}` }, calls: [{ to: token, data }] }] }, block]) as { calls?: { status?: string; returnData?: string }[] }[] | undefined;
    const c = r?.[0]?.calls?.[0];
    if (c?.status === '0x1' && /^0x[0-9a-f]{64}$/i.test(c.returnData ?? '')) return BigInt(c.returnData!);
  } catch (e) { if (stateGone(e)) throw e; }
  return BigInt(String(await call('eth_call', [{ to: token, data }, block])));
}

/** Whether a read failed because the node no longer has the block's state (not because the call reverted, or answered nothing). */
export const stateGone = (e: unknown): boolean => /missing trie node|header not found|block not found|pruned|historical state|state (is |at .* is )?(not available|unavailable|not found)|no state available|unknown block/i.test(e instanceof Error ? e.message : String(e));

/** Whether a compared token is a difference: its amounts apart, and neither its balance nor a reason not to judge it says otherwise. */
export const differsIn = (t: Compared & { balance?: string; unjudged?: string }): boolean => offBy(t) && t.balance === undefined && !t.unjudged;
/**
 * The amounts a preview has otherwise than its receipt, for the line of a run's log that names it (six at most): the
 * log is what is at hand once the state is gone, and "tokens" alone left a batch's difference to be worked out from
 * its receipt.
 */
export const differingTokens = (tokens: readonly (Compared & { balance?: string; unjudged?: string })[]): string => {
  const off = tokens.filter(differsIn);
  return `${off.slice(0, 6).map(t => `${t.token}${t.id === undefined ? '' : ` #${t.id}`}${t.account ? ` of ${t.account}` : ''}: the receipt ${t.actual}, the preview ${t.simulated}`).join('; ')}${off.length > 6 ? `; and ${off.length - 6} more` : ''}`;
};

/** Reasons, each with how many times it was given, the most given first: `2 "a", 1 "b"`. */
export function tally(reasons: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const r of reasons) counts.set(r, (counts.get(r) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${n} "${r}"`).join(', ');
}

/**
 * The summary's lines on previews the node ran a second after their block (a block in its parent's second, which
 * BNB Chain's node takes no block at) and on those the replay itself couldn't place:
 *   - `late`: how many came out otherwise than their receipts a second late, and how many of those were then
 *     previewed at the block's own time (the run judged);
 *   - `control`: each whose mined transaction, run where the preview ran, comes out as the preview and not as its
 *     receipt (controlAgrees), which is reported and not judged.
 */
export function replayLines(rows: readonly { hash: string; late?: { differed: string[]; ownTime: boolean }; control?: { agrees: string[] } }[]): string[] {
  const late = rows.filter(r => r.late), placed = rows.filter(r => r.control);
  return [
    ...(late.length ? [`  previewed a second after their block (it shares its parent's second, a time the node takes no block at) and not as the receipt so: ${late.length}, of which previewed again at the block's own time, on its second's earlier blocks, and judged on that: ${late.filter(r => r.late!.ownTime).length}`] : []),
    ...(placed.length ? [`  not judged: ${placed.length} whose mined transaction, run where the preview ran, comes out as the preview and not as its receipt (the state or the time the replay ran on isn't what the transaction met):`, ...placed.map(r => `    ${r.hash}: ${r.control!.agrees.join(' and ')}`)] : []),
  ];
}

/**
 * Whether the mined transaction itself, run where a preview ran (`logs`: what that run logged), moves the preview's
 * amount of every token the preview has otherwise than the receipt, counted as the receipt's are (movedBy). Then
 * what differs is the replay: the state or the time it ran on isn't what the transaction met on the chain (its
 * block's earlier transactions came out otherwise when run again, or the node ran the block a second late), and
 * the preview said what the transaction does there. On BNB Chain, 2026-12-01, a Safe's swap was previewed 0.003%
 * over its receipt a second late and 0.14% over at the block's own time; the mined transaction came out the same
 * as the preview both times.
 */
export async function controlAgrees(tokens: readonly (Compared & { balance?: string; unjudged?: string })[], logs: readonly Log[], account: string, isToken: (address: string) => Promise<boolean>): Promise<boolean> {
  const off = tokens.filter(differsIn), moved = new Map<string, Map<string, bigint>>();
  for (const t of off) {
    const who = (t.account ?? account).toLowerCase();
    if (!moved.has(who)) moved.set(who, await allMovedBy(logs, who, isToken));
    const d = (moved.get(who)!.get(keyOf(t)) ?? 0n) - BigInt(t.simulated);
    if ((d < 0n ? -d : d) > 2n) return false;
  }
  return off.length > 0;
}

/**
 * The chain's head, for a run's first read: asked again every fifteen seconds, for two minutes, where the node refuses
 * or fails it. A run read it once, behind its client's own retries (about 25 seconds of them): HTTP 429 from Polygon's
 * public node, straight after the same job's transaction replays, ended the batch replays of 2026-12-08 there with a
 * stack trace before a block was read. Throws what the node last said once the time is up.
 */
export async function firstHead(read: () => Promise<unknown>, options: { forMs?: number; everyMs?: number; wait?: (ms: number) => Promise<void>; say?: (line: string) => void } = {}): Promise<number> {
  const { forMs = 120_000, everyMs = 15_000, wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms)), say = (line: string) => console.error(line) } = options;
  for (let waited = 0; ; waited += everyMs) {
    try {
      // (A quantity, as the node writes it: null, or an empty string, is 0 to Number.)
      const answer = await read(), head = typeof answer === 'number' || (typeof answer === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(answer)) ? Number(answer) : NaN;
      if (!Number.isSafeInteger(head) || head < 0) throw new Error(`the node gave no block number (${JSON.stringify(answer) ?? String(answer)})`);
      return head;
    } catch (e) {
      if (waited + everyMs > forMs) throw e;
      say(`the node didn't give its block number (${((e as Error)?.message ?? String(e)).slice(0, 120)}): asked again in ${everyMs / 1000} seconds`);
      await wait(everyMs);
    }
  }
}

/**
 * Why a run could not look, which is not a pass: the node answered for fewer of the blocks asked of it than it
 * failed (ten or more of them), or what failed (a read or a preview that erred, a block's receipts, state the node
 * no longer serves, a replay the node couldn't serve, a preview that wasn't simulated) is three or more of the
 * transactions found and more than those compared. Reasons that are a transaction's own (not a batch, not a Safe,
 * used earlier in its block) are not failures. Null where it looked.
 */
export function couldNotLook(skipped: Readonly<Record<string, number>>, compared: number, blocks?: { read: number; unread: number }): string | null {
  if (blocks?.unread && !blocks.read) return `none of the ${blocks.unread} block${blocks.unread === 1 ? '' : 's'} asked for could be read`;
  if (blocks && blocks.unread >= 10 && blocks.unread > blocks.read) return `${blocks.unread} of the ${blocks.unread + blocks.read} blocks asked for could not be read`;
  const failed = Object.entries(skipped).filter(([why]) => /^error: |could not be read|no longer served|^a read of |^not simulated|^not replayable \(UNAVAILABLE\)/.test(why)).reduce((n, [, count]) => n + count, 0);
  return failed >= 3 && failed > compared ? `${failed} transactions could not be looked at (a read, a replay, a preview or a simulation that failed), against ${compared} compared` : null;
}
