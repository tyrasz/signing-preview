// npm run accuracy -- [--chain 1|42161|8453|10|137|56] [--blocks 30 | --block 123 | --follow 300] [--max 600] [--strict] [--summary-md file] [--per-block 3] [--max-index 8] [--only-type 0x4] [--unsigned-7702] [--simulators eth_simulateV1,fork] [--out report.json]
//
// How accurate simulation is, measured against what actually happened. Recent Ethereum transactions from one-off
// senders are replayed at their exact pre-state: on top of the parent block, after the earlier transactions of their
// own block, with the real block's header. Each goes through both simulators the previewer uses:
//   - RpcSimulator: eth_simulateV1, with balances and approvals read back from state;
//   - ForkSimulator: a local EVM over the chain's state (what HyperEVM, which has no eth_simulateV1, uses).
// and is compared with the receipt: outcome, every token movement of the sender, the native coin change (balance
// before and after the block, net of the fee), approvals by the sender, and gas. Any difference is listed.
// Public RPCs keep only recent state (Ethereum about 128 blocks, ~25 minutes; Arbitrum about 30 seconds), so only
// the latest blocks can be replayed. --follow <seconds> keeps up with the chain instead: each new block is replayed as
// it arrives, while its parent's state is still there (skipping blocks it can't keep up with), and senders already
// seen are left out, so bots don't fill the sample. That is what makes long Arbitrum runs possible.
// Chains' own transactions are skipped: ArbOS's on Arbitrum, OP Stack deposits (type 0x7e) on Base and OP Mainnet,
// and BNB Chain's validator system transactions (sent by the block's validator at no gas price). On OP Stack chains
// the fee the sender pays includes the receipt's L1 data fee, and the preview's estimate of it (the GasPriceOracle's
// getL1Fee for the unsigned transaction, at the block's L1 prices) is compared with the receipt's.
// On Arbitrum, ArbOS's own transactions are skipped. Given a base fee (the replayed block's), the node's eth_simulateV1
// also charges the L1 data part, which it estimates for the unsigned transaction at a price that moves: gas matches
// when it is the receipt's L2 part (gasUsed less gasUsedForL1) plus an L1 charge between none and twice the
// receipt's (the charge is reported). The fork simulator doesn't model ArbOS, so it runs on Ethereum only.
// --strict exits with 1 when a transaction's preview differs from its receipt: its outcome, a token movement of the
// sender beyond 2 base units (a share token's rounding) and a millionth (an interest-bearing token's accrual), its native coin change or an approval it gave, or its gas by
// 10% or more (smaller gas differences are listed, not failed: a node's eth_simulateV1 can differ from its own chain by
// a few percent on some EIP-7702 transactions; and a BNB Chain block sharing its parent's second runs a second later,
// so its transactions' gas isn't judged, and its token movements within a ten-thousandth). --summary-md appends the results as Markdown; --max stops after that
// many transactions.
// --unsigned-7702 replays the sender's own EIP-7702 authorizations as if the wallet had yet to sign them (code
// overrides and the request's unsignedAuthorizations), which is how a preview before signing sees them.
import { appendFileSync, writeFileSync } from 'node:fs';
import { ForkSimulator } from '../src/fork-simulator.ts';
import { headerOf, type RpcHeader } from '../src/block.ts';
import { NATIVE_LOG_ADDRESS, parseLogs, RpcSimulator } from '../src/simulation.ts';
import { JsonRpcClient } from '../src/rpc.ts';
import type { SimulationRequest, SimulationResult, Simulator } from '../src/types.ts';
import { recoverAuthorizationAddress } from 'viem/utils';
import { encodeFunctionData, parseAbi } from 'viem';
import { chainName, OP_STACK, rpcUrlFor } from '../src/chains.ts';
import { l1FeeInput } from '../src/evm/tx-checks.ts';
import { blockReceipts, retryingTransport } from './replay-reads.ts';
import { firstHead } from './userop-tokens.ts';

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const CHAIN = Number(arg('chain', '1'));
const URL_: string = rpcUrlFor(CHAIN, process.env) ?? (() => { throw new Error(`no RPC for chain ${CHAIN}`); })();
const SYSTEM = CHAIN === 42161 ? new Set(['0x64', '0x65', '0x66', '0x68', '0x69', '0x6a']) : OP_STACK.has(CHAIN) ? new Set(['0x7e']) : new Set<string>();
/** BNB Chain's system transactions: the block's validator, at no gas price, to its system contracts. */
const isSystem = (t: T, b: B) => SYSTEM.has(t.type) || (CHAIN === 56 && t.from.toLowerCase() === b.miner.toLowerCase() && BigInt(t.gasPrice) === 0n);
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000f';
const L1_INFO_DEPOSITOR = '0xdeaddeaddeaddeaddeaddeaddeaddeaddead0001';
const GET_L1_FEE = parseAbi(['function getL1Fee(bytes _data) view returns (uint256)']);
const FOLLOW = Number(arg('follow', '0'));
const MAX = Number(arg('max', '0')) || Infinity, STRICT = process.argv.includes('--strict'), SUMMARY_MD = arg('summary-md', '');
const BLOCKS = Number(arg('blocks', '30')), PER_BLOCK = Number(arg('per-block', '3')), MAX_INDEX = Number(arg('max-index', '8'));
const UNSIGNED = process.argv.includes('--unsigned-7702');
// The fork simulator (a local EVM) runs beside the node's on Ethereum by default, and on any chain with --simulators
// eth_simulateV1,fork: it runs each chain's EVM rules, with what the chain adds around them (ArbOS's precompiles,
// answered by the chain; the L1 data fees, charged outside the EVM) left to the comparison below.
const ONLY_TYPE = arg('only-type', ''), SIMULATORS = arg('simulators', CHAIN === 1 ? 'eth_simulateV1,fork' : 'eth_simulateV1').split(',');
// (A read that timed out, or got no answer otherwise, is asked again once: scripts/replay-reads.ts.)
const rpc = retryingTransport(new JsonRpcClient({ [CHAIN]: URL_ }, { timeoutMs: 20_000, retries: CHAIN === 42161 ? 8 : 4, retryDelayMs: CHAIN === 42161 ? 1000 : 400 }));
type Hex = `0x${string}`;
type Auth = { address: Hex; chainId: Hex; nonce: Hex; r: Hex; s: Hex; yParity: Hex };
type T = { hash: string; from: string; to: string | null; input: Hex; value: string; transactionIndex: string; type: string; gas: string; gasPrice: string; nonce: string; mint?: string; maxFeePerGas?: string; maxPriorityFeePerGas?: string; accessList?: { address: string; storageKeys: string[] }[]; authorizationList?: Auth[] };
type B = { number: Hex; hash: Hex; timestamp: Hex; miner: string; mixHash: Hex; gasLimit: Hex; baseFeePerGas: Hex; transactions: T[] };
type R = { transactionHash: string; status: string; gasUsed: string; gasUsedForL1?: string; l1Fee?: string; operatorFeeScalar?: string; operatorFeeConstant?: string; effectiveGasPrice: string; logs: { address: string; topics: string[]; data: string }[] };
/** What the sender paid beyond gas × price: an OP Stack chain's L1 data fee and operator fee (Isthmus). */
const extraFee = (r: R) => BigInt(r.l1Fee ?? 0) + (r.operatorFeeScalar || r.operatorFeeConstant ? BigInt(r.gasUsed) * BigInt(r.operatorFeeScalar ?? 0) / 1_000_000n + BigInt(r.operatorFeeConstant ?? 0) : 0n);

const head = await firstHead(() => rpc.call(CHAIN, 'eth_blockNumber', []));
const blocks: B[] = [];
const txsBySender = new Map<string, number>();
const count = (b: B) => { for (const t of b.transactions) txsBySender.set(t.from.toLowerCase(), (txsBySender.get(t.from.toLowerCase()) ?? 0) + 1); };
// --block <n>: that block alone (to look again at one of its transactions while the node still has its state).
const ONE_BLOCK = arg('block', '');
if (!FOLLOW) {
  for (let i = 0; i < (ONE_BLOCK ? 1 : BLOCKS); i++) blocks.push(await rpc.call(CHAIN, 'eth_getBlockByNumber', ['0x' + (ONE_BLOCK ? BigInt(ONE_BLOCK) : BigInt(head - 1 - i)).toString(16), true]) as B);
  for (const b of blocks) count(b);
}
/**
 * EIP-7702 authorizations as code overrides, the way the previewer applies them: each one that is valid (this chain
 * or every chain, a readable signature, and the authority's nonce, counting the transaction's own when the authority
 * sends it) sets the authority's code to the delegation designator.
 */
async function delegations(t: T, tag: string): Promise<Record<string, { code: string }> | undefined> {
  if (!t.authorizationList?.length) return undefined;
  const out: Record<string, { code: string }> = {};
  for (const a of t.authorizationList) {
    if (![0, CHAIN].includes(Number(a.chainId))) continue;
    let authority: string;
    try { authority = (await recoverAuthorizationAddress({ authorization: { address: a.address, chainId: Number(a.chainId), nonce: Number(a.nonce) }, signature: { r: a.r, s: a.s, yParity: Number(a.yParity) } })).toLowerCase(); } catch { continue; }
    const nonce = BigInt(String(await rpc.call(CHAIN, 'eth_getTransactionCount', [authority, tag]))) + (authority === t.from.toLowerCase() ? 1n : 0n);
    if (BigInt(a.nonce) !== nonce) continue;
    out[authority] = { code: /^0x0{40}$/.test(a.address) ? '0x' : `0xef0100${a.address.slice(2).toLowerCase()}` };
  }
  return Object.keys(out).length ? out : undefined;
}
const authorityOf = async (a: Auth) => { try { return (await recoverAuthorizationAddress({ authorization: { address: a.address, chainId: Number(a.chainId), nonce: Number(a.nonce) }, signature: { r: a.r, s: a.s, yParity: Number(a.yParity) } })).toLowerCase(); } catch { return null; } };
/** Whether every authorization of the transaction is the sender's own (what a wallet would sign for its account). */
const selfSigned = async (t: T) => !!t.authorizationList?.length && (await Promise.all(t.authorizationList.map(authorityOf))).every(a => a === t.from.toLowerCase());
const reqOf = async (t: T, tag: string, unsigned = false): Promise<SimulationRequest> => {
  const stateOverrides = await delegations(t, tag);
  const auths = unsigned ? { unsignedAuthorizations: t.authorizationList!.map(a => ({ address: a.address.toLowerCase(), chainId: Number(a.chainId) })) }
    : t.authorizationList?.length ? { authorizationList: t.authorizationList } : {};
  return { chainId: CHAIN, from: t.from.toLowerCase(), to: t.to, data: t.input, value: BigInt(t.value), gas: BigInt(t.gas), gasPrice: BigInt(t.gasPrice), accessList: t.accessList, ...(stateOverrides && { stateOverrides }), ...auths };
};
const net = (transfers: { asset: string; from: string; to: string; raw: bigint }[], who: string) => {
  const m = new Map<string, bigint>();
  for (const x of transfers) { if (x.from === who) m.set(x.asset, (m.get(x.asset) ?? 0n) - x.raw); if (x.to === who) m.set(x.asset, (m.get(x.asset) ?? 0n) + x.raw); }
  return new Map([...m].filter(([, v]) => v !== 0n));
};

const rows: Record<string, unknown>[] = [];
/**
 * What the run left out, and why: a block whose receipts the node didn't have, or a transaction a read of which
 * failed (after the client's retries). Logged as each happens, and counted in the summary.
 */
const skipped: { block: number; hash?: string; why: string }[] = [];
const skip = (block: number, e: unknown, hash?: string) => {
  const why = (e instanceof Error ? e.message : String(e)).slice(0, 160);
  skipped.push({ block, ...(hash && { hash }), why });
  console.log(`  ${hash ? `transaction ${hash} of block ${block}` : `block ${block}`} skipped: ${why}`);
};
/** Replays one block's eligible transactions. `seen`: in follow mode, senders seen before this block (left out). */
async function replay(b: B, seen?: Set<string>) {
  const n = Number(b.number), parent = '0x' + (n - 1).toString(16);
  // Base and BNB Chain make blocks faster than one a second, so a block can share its parent's timestamp (in
  // seconds). Base's node simulates such a block at that time; BNB Chain's refuses it ("block timestamps must be in
  // order"), and the block then runs a second later (bumped below). A contract can work differently a second later:
  // one on Base wrote 23,578 gas more of storage.
  let time = b.timestamp;
  // The block's DIFFICULTY (opcode 0x44), which MEV bots check: on BNB Chain and Polygon the block's difficulty (2 on
  // BNB Chain when its validator was in turn), which both nodes take as a difficulty override. BNB Chain's isn't
  // given prevRandao: it would take one as the block's milliseconds (its mixHash holds them, BEP-520) and answer
  // 0x44 with it (src/block.ts). Elsewhere 0x44 is PREVRANDAO, the block's mixHash.
  const difficulty = (b as B & { difficulty?: Hex }).difficulty ?? '0x0';
  const randomness: Record<string, string> = CHAIN === 56 ? { difficulty } : CHAIN === 137 ? { prevRandao: b.mixHash, difficulty } : { prevRandao: b.mixHash };
  // Every transaction's receipt, waited for while the node's view lags the block's (scripts/replay-reads.ts).
  const receipts = await blockReceipts<R>(rpc, CHAIN, b);
  // The local EVM's block, as the previewer makes a replayed block's (src/block.ts, which the UserOperation replays
  // use too): opcode 0x44 as the chain answers it (above; 1 on Arbitrum); on Arbitrum NUMBER as the L1 block the
  // chain had seen, with the chain's own number for ArbSys; BNB Chain's milliseconds; an Amsterdam block's rules and
  // slot; the beacon root the block wrote; and COINBASE as the chain answers it, which on Polygon is not the header's
  // miner. (Polygon's headers name the zero address, and every block's COINBASE is one fee address. This header was
  // made here by hand until 2026-12-07 and took the miner: the local EVM then held the zero address warm, and a
  // bundle whose UserOperation called it came out 2,500 gas under its receipt.)
  const header = headerOf(CHAIN, b as unknown as RpcHeader);
  const forkAt = (trace = false) => new ForkSimulator({ [CHAIN]: URL_ }, { block: () => parent, header: () => header, timeoutMs: 120_000, trace });
  // The block's earlier transactions for the node's run of one transaction alone (below), as a replay's `before`.
  let ranBefore: SimulationRequest[] | undefined;
  const simulators = ([
    // Not the block's gas limit: public nodes refuse a simulated block above their RPC gas cap (50M on publicnode,
    // below Ethereum's 60M); the parent's, the node's default, is all but the same.
    // (With the local EVM beside it, as the previewer has it: what RpcSimulator hands over to it is run there. From
    // Amsterdam on that is a transaction on a gas limit over the cap, which the chain's node simulates otherwise:
    // two of 73 on Sepolia on 2026-11-27, both mined and both failing in the node's simulation alone.)
    ['eth_simulateV1', new RpcSimulator({ [CHAIN]: URL_ }, { replay: () => ({ block: parent, blockOverrides: { number: b.number, time, feeRecipient: header.coinbase, ...randomness, baseFeePerGas: b.baseFeePerGas }, ...(ranBefore && { before: ranBefore }) }), fork: forkAt() })],
    ['fork', forkAt()],
  ] as [string, Simulator][]).filter(([name]) => SIMULATORS.includes(name));
  let taken = 0;
  /** One transaction of the block: its row, unless it isn't one to replay. */
  const transaction = async (t: T) => {
    const from = t.from.toLowerCase(), index = Number(t.transactionIndex);
    // Not the block's fee recipient: its balance also takes the block's fees, so its own change can't be told apart.
    if (taken >= PER_BLOCK || !t.to || index > MAX_INDEX || txsBySender.get(from)! > 1 || seen?.has(from) || t.type === '0x3' || isSystem(t, b) || from === b.miner.toLowerCase() || (ONLY_TYPE && t.type !== ONLY_TYPE)) return;
    // Senders without code (EOAs; for type-4 transactions the code can be a delegation, which is what they set).
    const code = String(await rpc.call(CHAIN, 'eth_getCode', [from, parent]));
    if (code !== '0x' && !code.startsWith('0xef0100')) return;
    taken++;
    const r = receipts.find(x => x.transactionHash === t.hash)!;
    const logs = parseLogs(r.logs);
    const logged = net(logs.transfers, from);
    // A chain that logs its native transfers itself (EIP-7708, from Glamsterdam on) has them among the receipt's
    // transfers: the native coin is compared apart, by the sender's balance.
    logged.delete('native');
    // What actually moved: the sender's balance of each token across the block (it sent nothing else in it), which
    // for share-based tokens can differ from the Transfer events by a unit; the events where balanceOf can't be read.
    const balanceAt = async (token: string, tag: string) => { try { return BigInt(String(await rpc.call(CHAIN, 'eth_call', [{ to: token, data: `0x70a08231${from.slice(2).padStart(64, '0')}` }, tag]))); } catch { return undefined; } };
    const actual = new Map<string, bigint>(), held = new Map<string, bigint>();
    const actualOf = async (a: string) => {
      if (!actual.has(a)) {
        const x = await balanceAt(a, parent), y = await balanceAt(a, b.number);
        actual.set(a, x !== undefined && y !== undefined ? y - x : (logged.get(a) ?? 0n));
        if (x !== undefined && y !== undefined) held.set(a, x);
      }
      return actual.get(a)!;
    };
    // What the block's other transactions moved for the sender (a token it gets back later in the block, say), from
    // their receipts: not this transaction's doing.
    const others = net(receipts.filter(x => x.transactionHash !== t.hash).flatMap(x => parseLogs(x.logs).transfers), from);
    const actualOfThis = async (a: string) => (await actualOf(a)) - (others.get(a) ?? 0n);
    for (const a of logged.keys()) await actualOf(a);
    // Native: the sender's balance across the block, plus the fee it paid (it sent nothing else in this block), less
    // what other transactions of the block paid it directly (a bot funded just before it acts, say).
    const bal = async (tag: string) => BigInt(String(await rpc.call(CHAIN, 'eth_getBalance', [from, tag])));
    const paidIn = b.transactions.filter(x => x.hash !== t.hash && x.to?.toLowerCase() === from && receipts.find(y => y.transactionHash === x.hash)?.status === '0x1').reduce((sum, x) => sum + BigInt(x.value), 0n);
    // A chain that logs its native transfers itself (EIP-7708: Sepolia, from Glamsterdam on) has every one the block's
    // other transactions made to or from the sender in their receipts, a contract's as well as a transaction's own
    // value: those are left out instead (a smart account handing back the wei the sender had just sent it, from a
    // bundle later in the block: Sepolia, 2026-11-13), and the simulated reruns below aren't needed.
    const nativeLogged = receipts.some(x => x.logs.some(l => l.address.toLowerCase() === NATIVE_LOG_ADDRESS));
    const nativeActual = (await bal(b.number)) - (await bal(parent)) + BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice) + extraFee(r) - (nativeLogged ? others.get('native') ?? 0n : paidIn);
    const approvals = logs.approvals.filter(a => a.owner === from && !(a.kind === 'erc721' && /^0x0{40}$/.test(a.spender))).map(a => `${a.kind}:${a.token}:${a.spender}`);
    const row: Record<string, unknown> = { hash: t.hash, block: n, index, to: t.to, selector: t.input.slice(0, 10), receipt: r.status === '0x1' ? 'success' : 'reverted', receiptGas: (BigInt(r.gasUsed) - BigInt(r.gasUsedForL1 ?? 0)).toString(), receiptTotal: BigInt(r.gasUsed).toString(), receiptL1: BigInt(r.gasUsedForL1 ?? 0).toString() };
    // The block's earlier transactions, the chain's own left out, except an OP Stack block's L1 info deposit (its
    // first transaction, from the L1 attributes depositor to the L1Block predeploy): the L1 values it sets for the
    // block are what a contract pricing L1 data (a paymaster, a bridge) reads, and as a plain call it runs as on-chain.
    // (Arbitrum: each with the gas its receipt says the chain took for its L1 data before running it, which the local
    // EVM takes out of its gas limit as the chain did: given none, a call ran on more gas than it had on-chain.)
    const l1Of = (x: T) => { const rc = receipts.find(y => y.transactionHash === x.hash); return rc?.gasUsedForL1 !== undefined ? BigInt(rc.gasUsedForL1) : undefined; };
    const withL1 = (q: SimulationRequest, x: T): SimulationRequest => (CHAIN === 42161 && l1Of(x) !== undefined ? { ...q, gasForL1: l1Of(x) } : q);
    // (And its other deposits that carry no coin, as the previewer's replay runs them, src/replay.ts: an L1 message
    // relayed through the L2CrossDomainMessenger, which transactions after it in the block can act on.)
    const coinless = (x: T) => OP_STACK.has(CHAIN) && x.type === '0x7e' && !!x.to && BigInt(x.value) === 0n && BigInt(x.mint ?? '0x0') === 0n;
    const beforeTxs = b.transactions.slice(0, index).filter(x => !SYSTEM.has(x.type) || x.from.toLowerCase() === L1_INFO_DEPOSITOR || coinless(x));
    const before = await Promise.all(beforeTxs.map(async x => withL1(await reqOf(x, parent), x)));
    // OP Stack: the preview's L1 data fee for this transaction, at the block's L1 prices (set by its first, deposit
    // transaction, so read after the block), against the receipt's.
    if (OP_STACK.has(CHAIN) && r.l1Fee) {
      try {
        const input = l1FeeInput({ chainId: CHAIN, from, to: t.to, data: t.input, value: BigInt(t.value), ...(t.maxFeePerGas === undefined && { gasPrice: BigInt(t.gasPrice) }), ...(t.accessList?.length && { accessList: t.accessList }),
          ...(t.authorizationList?.length && { authorizations: t.authorizationList.map(a => ({ address: a.address, chainId: Number(a.chainId), nonce: BigInt(a.nonce), signature: { r: a.r, s: a.s, yParity: Number(a.yParity) } })) }) },
          { nonce: BigInt(t.nonce), gas: BigInt(t.gas), maxFeePerGas: BigInt(t.maxFeePerGas ?? t.gasPrice), maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas ?? 0) });
        const est = BigInt(String(await rpc.call(CHAIN, 'eth_call', [{ to: GAS_PRICE_ORACLE, data: encodeFunctionData({ abi: GET_L1_FEE, functionName: 'getL1Fee', args: [input] }) }, b.number])));
        row.l1Fee = { receipt: BigInt(r.l1Fee).toString(), estimate: est.toString(), percent: Number((est - BigInt(r.l1Fee)) * 100_000n / BigInt(r.l1Fee)) / 1000 };
      } catch (e) { row.l1Fee = { error: String(e).slice(0, 120) }; }
    }
    const unsigned = UNSIGNED && await selfSigned(t);
    if (UNSIGNED && !unsigned) { taken--; return; }
    const target = withL1(await reqOf(t, parent, unsigned), t);
    row.type = t.type;
    for (const [name, sim] of simulators) {
      const t0 = Date.now();
      try {
        let out: SimulationResult[];
        try { out = (await sim.simulateBatch!([...before, target]))!; } catch (e) {
          if (!/timestamps must be in order/.test(String(e)) || time !== b.timestamp) throw e;
          time = `0x${(BigInt((await rpc.call(CHAIN, 'eth_getBlockByNumber', [parent, false]) as { timestamp: Hex }).timestamp) + 1n).toString(16)}` as Hex;
          out = (await sim.simulateBatch!([...before, target]))!;
        }
        // Arbitrum: the node works out each transaction's L1 gas itself (for its unsigned form, at its own estimate of
        // the L1 price: 70-126% of the receipt's) and takes it out of the gas limit before the call runs, as the chain
        // took the receipt's. A call that measures its own gas then gets a gas unit or two more or less than on-chain:
        // a GMX keeper's execution fee (from gasleft(), less a 63rd of it) came out 2 gas at its price off the
        // receipt's, now and then (2026-11-16, -17). Where what moved differs, the block is run again with each
        // transaction's gas limit moved by what the node charged over its receipt's L1 gas, so that each call starts
        // with the gas it had on-chain. Of eight such keeper transactions caught live (2026-11-17), the node came out
        // exact on seven, five of them after this second run, and the local EVM, given the receipt's L1 gas, on all
        // eight.
        if (name === 'eth_simulateV1' && CHAIN === 42161 && r.gasUsedForL1) {
          const first = net(out[out.length - 1].transfers, from);
          let off = (first.get('native') ?? 0n) !== nativeActual;
          for (const a of new Set([...logged.keys(), ...first.keys()])) if (!off && a !== 'native') off = (await actualOfThis(a)) !== (first.get(a) ?? 0n);
          if (off) {
            const shifted = [...before, target].map((q, i) => {
              const x = i < beforeTxs.length ? beforeTxs[i] : t, rc = receipts.find(y => y.transactionHash === x.hash), used = out[i]?.gasUsed;
              if (rc?.gasUsedForL1 === undefined || used === undefined || q.gas === undefined) return q;
              const charged = used - (BigInt(rc.gasUsed) - BigInt(rc.gasUsedForL1)), own = BigInt(rc.gasUsedForL1);
              return charged >= 0n && charged <= 2n * own ? { ...q, gas: q.gas + charged - own } : q;
            });
            try { const again = await sim.simulateBatch!(shifted); if (again?.length === out.length) { out = again; row.l1Shifted = true; } } catch { /* the first run stands */ }
          }
        }
        // The node's run reads balances around every call of the batch it is given, for every sender in it: after n
        // earlier transactions that is some n senders by up to 48 tokens at n + 1 points, in one request. Ethereum's
        // public node answers such a request HTTP 503 at once, each time asked: for the 19th transaction of block
        // 26605840 it held 16,770 calls in 3.2 MB (2026-12-11), and of 80 transactions followed that day (eight blocks,
        // up to index 26) 19 went unread and so unjudged on their tokens: every one from its block's 10th to 14th
        // transaction on, none before, put down to rate limiting in the summary. Where the reads got no answer, the
        // transaction is run again alone, after the earlier ones as the replay's own (its `before`: what the
        // previewer's replay of a mined transaction does), where the reads are of its sender alone (36 calls for that
        // one, answered). Its result is taken where it ran as the first did: the same outcome on the same gas. That
        // block's first 20 one-off transactions were then all read (12 of 13 token movements, the other an aToken's
        // accrual).
        if (name === 'eth_simulateV1' && before.length && out[out.length - 1].stateReadError) {
          const first = out[out.length - 1];
          ranBefore = before;
          try {
            const alone = (await sim.simulateBatch!([target]))?.[0];
            if (alone && !alone.stateReadError && alone.status === first.status && alone.gasUsed === first.gasUsed) { out = [...out.slice(0, -1), alone]; row.readAlone = true; }
          } catch { /* the first run stands, unread */ } finally { ranBefore = undefined; }
        }
        // Run a second after its block (BNB Chain): what depends on the second (a pool's price observation, written
        // once a second; a reward accruing) can differ, so its gas isn't judged (see below).
        if (time !== b.timestamp) row.timeBumped = true;
        const res: SimulationResult = out[out.length - 1];
        const got = net(res.transfers, from);
        const nativeGot = got.get('native') ?? 0n;
        got.delete('native');
        // Tokens either side saw (a wrap's WETH has no Transfer event, so only the simulation names it).
        const tokenRows = [];
        for (const a of new Set([...logged.keys(), ...got.keys()])) {
          const want = await actualOfThis(a);
          // A token whose balance moved across the block by other than the block's events for the sender say is one
          // that accrues (Aave's aTokens: a Transfer leaves out the interest since the holder's last action, and
          // the balance grows each block with none at all). What the sender held is kept, to judge it by (below).
          const moved = (logged.get(a) ?? 0n) + (others.get(a) ?? 0n), across = actual.get(a) ?? 0n, gap = across > moved ? across - moved : moved - across;
          const accrues = held.has(a) && gap > 2n;
          if (want !== 0n || got.has(a)) tokenRows.push({ token: a, actual: want.toString(), simulated: (got.get(a) ?? 0n).toString(), ...(accrues && { held: held.get(a)!.toString() }) });
        }
        row[name] = {
          outcome: res.status === row.receipt, status: res.status, revert: res.revertReason,
          tokens: tokenRows.filter(x => x.actual === x.simulated).length, tokenTotal: tokenRows.length, tokenDiffs: tokenRows.filter(x => x.actual !== x.simulated),
          native: nativeGot === (res.status === 'success' ? nativeActual : 0n) || (res.status !== 'success' && row.receipt !== 'success'), nativeActual: nativeActual.toString(), nativeSimulated: nativeGot.toString(),
          approvals: approvals.filter(a => (res.approvals ?? []).some(x => `${x.kind}:${x.token}:${x.spender}` === a)).length, approvalTotal: approvals.length,
          // Arbitrum: the receipt's L2 part, plus the node's own L1 charge (between none and twice the receipt's).
          gas: String(res.gasUsed) === row.receiptGas || (!!r.gasUsedForL1 && res.gasUsed !== undefined && res.gasUsed >= BigInt(row.receiptGas as string) && res.gasUsed - BigInt(row.receiptGas as string) <= 2n * BigInt(r.gasUsedForL1)),
          l1Charge: r.gasUsedForL1 && BigInt(r.gasUsedForL1) > 0n && res.gasUsed !== undefined ? Number(res.gasUsed - BigInt(row.receiptGas as string)) / Number(BigInt(r.gasUsedForL1)) : undefined,
          gasUsed: String(res.gasUsed), ms: Date.now() - t0,
          // The node's reads of balances and allowances after the call got no answer (a public node rate limiting):
          // its amounts are the events', so they aren't judged.
          ...(res.stateReadError && { unread: res.stateReadError }),
        };
        // A native change that differs: what the block's other transactions sent the sender through a contract (a
        // builder's rebate, a contract paying it out) moves its balance too, with no log to show it (on a chain that
        // doesn't log native transfers: nativeLogged above has them from the receipts). The block's
        // earlier transactions were simulated with it, and the rest of the block is simulated after it; what those
        // calls moved for the sender (traceTransfers, their own values included, so not paidIn as well) is left out of
        // the actual change.
        const cell = row[name] as Record<string, any>;
        // OP Stack: the receipt names an L1 data fee the sender's balance didn't pay (two swaps through one contract
        // on Base, 2026-11-10: the balance moved by the payout less the L2 gas, to the wei). The simulation is then
        // right, and the harness's adding of the fee back is what's off.
        if (!cell.native && OP_STACK.has(CHAIN) && r.l1Fee && res.status === 'success' && nativeGot === nativeActual - BigInt(r.l1Fee)) { cell.native = true; cell.l1FeeNotCharged = true; }
        if (!cell.native && name === 'eth_simulateV1' && res.status === 'success' && !nativeLogged) {
          const earlier = out.slice(0, -1).reduce((sum, x) => sum + (net(x.transfers, from).get('native') ?? 0n), 0n);
          if (earlier !== 0n) { cell.nativeEarlier = earlier.toString(); cell.native = nativeGot === nativeActual + paidIn - earlier; }
        }
        if (!cell.native && name === 'eth_simulateV1' && res.status === 'success' && !nativeLogged) {
          const earlier = BigInt(cell.nativeEarlier ?? 0);
          let rest: SimulationRequest[] | undefined;
          const laterTxs = b.transactions.slice(index + 1).filter(x => !SYSTEM.has(x.type));
          try { rest = await Promise.all(laterTxs.map(async x => withL1(await reqOf(x, parent), x))); } catch (e) { cell.nativeLaterError = String(e).slice(0, 120); }
          // First, those of them that name the sender: sent by it or to it, or with its address in their calldata or
          // in their receipt's logs. A builder's rebate is such a one, and it is paid at the end of the block, where
          // Ethereum's public node doesn't run every block again whole (it allows one simulation 50 million gas,
          // where a block holds 60, and a request about 1 MB). Both transactions the scheduled run of 2026-12-11
          // failed for their native change were so: the builder sent each sender the difference to the wei
          // (2,468,672,995,473,064 and 10,081,331,504,850) in the block's third-last and second-last transactions,
          // 24 bytes of calldata naming the sender, in blocks that used 59.1 million gas (one of them 1.3 MB as a
          // request: "Request body size limit reached"; the other refused "intrinsic gas too low", where a block
          // that had used 22.8 million ran again whole the same evening). A run of the few that name the sender is
          // a small request, and what it finds counts only where it accounts for the difference to the wei; where it
          // doesn't, the whole rest is run as before. (A block caught an hour later: the one of 286 later
          // transactions that named the sender was the rebate, 216,678,087,463,191 wei, the difference to the wei.)
          const me = from.slice(2);
          const names = (x: T) => x.from.toLowerCase() === from || x.to?.toLowerCase() === from || x.input.toLowerCase().includes(me)
            || !!receipts.find(y => y.transactionHash === x.hash)?.logs.some(l => l.topics.some(topic => topic.toLowerCase().includes(me)) || l.data.toLowerCase().includes(me));
          const naming = rest ? rest.filter((_, i) => names(laterTxs[i])) : [];
          // The rest of the block as it was mined, each transaction on its own gas limit and price: what a contract
          // pays out can go by the price of the transaction that calls it. (A searcher's contract on Ethereum pays one
          // address on every call, whoever sends it: 3,306,438,324,188,067 wei in a call run at its price, which is
          // that address's change over the block to the wei, and 1,582,732,130,048,116 in the same call given none;
          // 2026-12-07, block 26579293.) Where the node refuses that block (one of six did, "intrinsic gas too low"),
          // or it doesn't account for the difference, the rest is run without gas limits and prices, as it was
          // before that day: only what they send the sender matters there, not their fees.
          const runs: { how: string; after: () => SimulationRequest[] }[] = !rest ? [] : [
            ...(naming.length && naming.length < rest.length ? [{ how: `as mined, the ${naming.length} of ${rest.length} that name the sender`, after: () => naming }] : []),
            { how: 'as mined', after: () => rest! },
            { how: 'without gas limits and prices', after: () => rest!.map(({ gasForL1: _l1, ...q }) => ({ ...q, gas: undefined, gasPrice: undefined })) },
          ];
          for (const { how, after } of runs) {
            try {
              const whole = (await sim.simulateBatch!([...before, target, ...after()]))!.slice(before.length + 1);
              const later = whole.reduce((sum, x) => sum + (net(x.transfers, from).get('native') ?? 0n), 0n);
              if (later === 0n) continue;
              const accounts = nativeGot === nativeActual + paidIn - earlier - later;
              if (accounts || cell.nativeLater === undefined) { cell.nativeLater = later.toString(); cell.nativeLaterRun = how; }
              // (Accounted for: a run that failed on the way there is no longer why anything differs.)
              if (accounts) { cell.native = true; delete cell.nativeLaterError; break; }
            } catch (e) { cell.nativeLaterError = [cell.nativeLaterError, `${how}: ${String(e).slice(0, 120)}`].filter(Boolean).join('; '); }
          }
        }
        // The local EVM reads each call's own sender's balance only, so what the node's run found the block's other
        // transactions moved for this sender is left out the same way (a contract created just before that
        // selfdestructs to the sender: OP Mainnet, 2026-11-12, 31,579,834,178 wei, no log on the node either; its
        // run reads the balances now).
        const node = row.eth_simulateV1 as Record<string, any> | undefined;
        if (!cell.native && name === 'fork' && res.status === 'success' && (node?.nativeEarlier || node?.nativeLater)) {
          cell.native = nativeGot === nativeActual + paidIn - BigInt(node.nativeEarlier ?? 0) - BigInt(node.nativeLater ?? 0);
        }
        // A fork gas difference: keep the call's storage writes, each with its slot's value before the block, to
        // find the one priced differently (while the RPC still has the state).
        if (name === 'fork' && String(res.gasUsed) !== row.receiptGas) {
          try {
            const traced = forkAt(true);
            await traced.simulateBatch([...before, target]);
            const writes = traced.last!.trace!.filter(w => w.call === before.length && w.op === 'SSTORE');
            (row[name] as Record<string, unknown>).writes = await Promise.all(writes.map(async w => ({ ...w, atParent: String(await rpc.call(CHAIN, 'eth_getStorageAt', [w.address, '0x' + BigInt(w.slot).toString(16).padStart(64, '0'), parent])) })));
          } catch (e) { (row[name] as Record<string, unknown>).traceError = String(e).slice(0, 120); }
        }
      } catch (e) {
        row[name] = { error: (e as Error).message.slice(0, 160), ms: Date.now() - t0 };
      }
    }
    rows.push(row);
  };
  for (const t of b.transactions) {
    const takenBefore = taken;
    // A read for this transaction that failed (a node a block behind for longer than the client waits, one that
    // didn't answer twice) leaves out this transaction, not the rest of its block; another of the block is taken.
    try { await transaction(t); } catch (e) { taken = takenBefore; skip(n, e, t.hash); }
  }
}

if (!FOLLOW) for (const b of blocks) { if (rows.length >= MAX) break; try { await replay(b); } catch (e) { skip(Number(b.number), e); } }
else {
  // Each new head block, as soon as it's there: its parent's state is then seconds old. A block that took too long
  // to get to is skipped (Arbitrum keeps about 30 seconds of state).
  const seen = new Set<string>();
  const deadline = Date.now() + FOLLOW * 1000;
  let last = head;
  // A read that fails (a connection reset, the node unreachable for a moment) is tried again a second later: over a
  // long run one did, and it ended the run.
  const read = async <X>(method: string, params: unknown[]): Promise<X | undefined> => {
    try { return await rpc.call(CHAIN, method, params) as X; } catch (e) { console.log(`  ${method} failed: ${(e as Error).message.slice(0, 100)}`); await new Promise(r => setTimeout(r, 1000)); return undefined; }
  };
  while (Date.now() < deadline && rows.length < MAX) {
    const latest = await read<string>('eth_blockNumber', []);
    if (latest === undefined) continue;
    const now = Number(latest);
    if (now <= last) { await new Promise(r => setTimeout(r, 250)); continue; }
    // A node behind the one that answered eth_blockNumber may not have the block yet: try again.
    const b = await read<B | null>('eth_getBlockByNumber', ['0x' + now.toString(16), true]);
    if (!b) { await new Promise(r => setTimeout(r, 250)); continue; }
    last = now;
    txsBySender.clear();
    count(b);
    blocks.push(b);
    const before = rows.length;
    try { await replay(b, seen); } catch (e) { skip(now, e); }
    for (const t of b.transactions) seen.add(t.from.toLowerCase());
    if (rows.length > before) console.log(`  block ${now}: ${rows.length - before} replayed (${rows.length} in all)`);
  }
}

// What the harness finds the preview got wrong, per simulator (see --strict above).
const GAS_FAIL_PERCENT = 10;
/** Chains whose nodes log no transfer for a SELFDESTRUCT's payout (src/simulation.ts reads native balances for it). */
const NATIVE_UNLOGGED = new Set([10, 8453, 56]);
for (const row of rows) for (const name of SIMULATORS) {
  const r = row[name] as Record<string, any> | undefined;
  if (!r || r.error) continue;
  const receiptGas = BigInt(CHAIN === 42161 ? row.receiptTotal as string : row.receiptGas as string);
  r.gasPercent = receiptGas > 0n && r.gasUsed !== 'undefined' ? Number((BigInt(r.gasUsed) - receiptGas) * 100_000n / receiptGas) / 1000 : undefined;
  // A token movement within 2 base units (a share token's rounding), or within a millionth (an interest-bearing
  // token, whose balance at the block's end includes what later transactions accrued), is the receipt's; for a
  // transaction run a second after its block (timeBumped), within a ten-thousandth (a second's accrual).
  // The millionth is of what moved or, for a token that accrues (`held`, above), of what the sender held: interest
  // is earned on the whole balance, whatever part of it the transaction moves. (Ethereum, 2026-12-06: an Aave
  // withdrawal of 0.01148 WETH by an account holding some 340 aWETH. The simulation had the withdrawal to the wei,
  // as the receipt's WETH Transfer and Withdraw event have it; the balance across the block was 2.6e12 wei short of
  // it, twelve seconds' interest on the 340, which is 0.02% of the amount and a hundred-millionth of the balance.)
  const share = row.timeBumped ? 10_000n : 1_000_000n;
  const near = (by: bigint) => (d: { actual: string; simulated: string; held?: string }) => {
    const abs = (v: bigint) => (v < 0n ? -v : v), a = BigInt(d.actual), x = a - BigInt(d.simulated), of = d.held !== undefined && abs(BigInt(d.held)) > abs(a) ? abs(BigInt(d.held)) : abs(a);
    return abs(x) <= 2n || abs(x) * by <= of;
  };
  const close = near(share);
  // An outcome that differs for a transaction run a second after its block is reported, not failed: what it checks
  // can be that second (a deadline of the block's own timestamp).
  if (!r.outcome && row.timeBumped) r.warned = 'outcome (run a second after its block)';
  // A run whose balance reads the node didn't answer (r.unread) has its events' amounts: its token movements are
  // reported, not judged, and its native ones only where the node's own transfers leave some out (a SELFDESTRUCT's,
  // NATIVE_UNLOGGED); elsewhere they are all there, read or not. Its approvals are judged: the reads only take away
  // ones the state doesn't confirm, so without them none is missing that they would have found.
  const tokensDiffer = r.tokenDiffs.some((d: { actual: string; simulated: string }) => !close(d));
  const unreadTokens = !!r.unread && tokensDiffer, unreadNative = !!r.unread && !r.native && NATIVE_UNLOGGED.has(CHAIN);
  // Run a second after its block, a native change or a token movement can be that second's (a reward accruing, a
  // price that moves with the time) by more than the allowance above. Where the same transaction run at its block's
  // own time has the receipt's (the local EVM's run, when both simulators ran), the second is what moved it:
  // reported, not failed. On BNB Chain (2026-11-20) one transaction of 199 failed the scheduled run on its native
  // change alone, on the node a second late; the local EVM had it exactly. Its approvals the same way: a run that
  // fails a second late (a deadline of the block's own timestamp, its outcome reported above) sets none, where the
  // receipt has them and so has the run at its own time (BNB Chain, 2026-11-26: one transaction's node run reverted
  // a second late and was failed on its approvals alone, its outcome and token movements already put down to the
  // second).
  const own = row.timeBumped && name !== 'fork' ? row.fork as Record<string, any> | undefined : undefined;
  const ownHas = (right: (cell: Record<string, any>) => boolean) => !!own && !own.error && own.outcome === true && right(own);
  const lateNative = !r.native && !unreadNative && ownHas(c => c.native === true);
  const lateTokens = !r.unread && tokensDiffer && ownHas(c => !c.unread && !c.tokenDiffs.some((d: { actual: string; simulated: string }) => !near(1_000_000n)(d)));
  // (Only for a run that failed that second late: one that succeeded and still set fewer approvals has missed them.)
  const lateApprovals = !r.outcome && r.approvals < r.approvalTotal && ownHas(c => c.approvals === c.approvalTotal);
  if (lateNative || lateTokens || lateApprovals) r.warned = [r.warned, `${[lateNative && 'native change', lateTokens && 'token movements', lateApprovals && 'approvals'].filter(Boolean).join(' and ')} (run a second after its block; at its own time, in the local EVM, as the receipt)`].filter(Boolean).join('; ');
  const differs = [!r.outcome && !row.timeBumped && 'outcome', !r.unread && tokensDiffer && !lateTokens && 'tokens',
    !r.native && !unreadNative && !lateNative && 'native', r.approvals < r.approvalTotal && !lateApprovals && 'approvals', !r.gas && !row.timeBumped && r.gasPercent !== undefined && Math.abs(r.gasPercent) >= GAS_FAIL_PERCENT && 'gas'].filter(Boolean);
  if (unreadTokens || unreadNative) r.warned = [r.warned, `amounts from events (the node's reads got no answer: ${r.unread})`].filter(Boolean).join('; ');
  if (differs.length) r.differs = differs;
}
const out = arg('out', '');
if (out) writeFileSync(out, JSON.stringify(rows, null, 1));
/**
 * What the block's other transactions were found to pay the sender, beside a native difference that stays: the
 * amounts the reruns counted, and why one couldn't be made (the report's rows have them too, but a log is what is
 * left to read of a scheduled run).
 */
const othersPaid = (r: Record<string, any>) => {
  const said = [r.nativeEarlier && `${r.nativeEarlier} from earlier ones`, r.nativeLater && `${r.nativeLater} from later ones run ${r.nativeLaterRun}`, r.nativeLaterError && `a run of the later ones failed (${r.nativeLaterError})`].filter(Boolean);
  return said.length ? ` (the block's other transactions paid the sender ${said.join(', ')})` : '';
};
const pct = (a: number, b: number) => b ? `${(100 * a / b).toFixed(1)}%` : '-';
const numbers = blocks.map(b => Number(b.number));
const md: string[] = [];
const say = (line: string) => { console.log(line); md.push(line); };
console.log(`${rows.length} ${chainName(CHAIN)} transactions from ${FOLLOW ? 'senders not seen earlier in the run' : 'one-off senders'} (blocks ${Math.min(...numbers)}-${Math.max(...numbers)}${FOLLOW ? `, ${blocks.length} followed over ${FOLLOW} s` : ''}), replayed at their exact pre-state:`);
for (const name of SIMULATORS) {
  const rs = rows.map(r => r[name] as Record<string, any>), ok = rs.filter(r => !r.error);
  const sum = (k: string) => ok.reduce((s, r) => s + r[k], 0);
  const l1 = ok.filter(r => r.gas && r.l1Charge !== undefined).map(r => r.l1Charge as number).sort((a, b) => a - b);
  if (CHAIN === 42161 && l1.length) console.log(`  ${name}: its L1 charge was ${Math.round(100 * l1[0])}–${Math.round(100 * l1[l1.length - 1])}% of the receipt's (median ${Math.round(100 * l1[l1.length >> 1])}%) where gas matches`);
  const within1 = ok.filter(r => r.gas || (r.gasPercent !== undefined && Math.abs(r.gasPercent) < 1)).length;
  say(`  ${name.padEnd(15)} outcome ${ok.filter(r => r.outcome).length}/${ok.length} | token movements ${sum('tokens')}/${sum('tokenTotal')} | native ${ok.filter(r => r.native).length}/${ok.length} | approvals ${sum('approvals')}/${sum('approvalTotal')} | gas exact ${ok.filter(r => r.gas).length}/${ok.length}, within 1% ${within1} | differing ${ok.filter(r => r.differs).length} | errors ${rs.length - ok.length}`);
  console.log(`  ${name.padEnd(15)} outcome ${pct(ok.filter(r => r.outcome).length, ok.length)} | token movements ${sum('tokens')}/${sum('tokenTotal')} (${pct(sum('tokens'), sum('tokenTotal'))}) | native ${pct(ok.filter(r => r.native).length, ok.length)} | approvals ${sum('approvals')}/${sum('approvalTotal')} | gas exact ${pct(ok.filter(r => r.gas).length, ok.length)} | errors ${rs.length - ok.length} | median ${ok.map(r => r.ms).sort((a, b) => a - b)[ok.length >> 1]} ms`);
  for (const [i, r] of rs.entries()) {
    if (r.error) { console.log(`    error ${rows[i].hash}: ${r.error}`); continue; }
    const issues = [!r.outcome && `outcome ${r.status} (${r.revert}) vs ${rows[i].receipt}`, r.tokenDiffs.length && `tokens ${JSON.stringify(r.tokenDiffs)}`, !r.native && `native ${r.nativeSimulated} vs ${r.nativeActual}${othersPaid(r)}`,
      r.approvals < r.approvalTotal && `approvals ${r.approvals}/${r.approvalTotal}`, !r.gas && `gas ${r.gasUsed} vs ${rows[i].receiptGas}`].filter(Boolean);
    if (issues.length) (r.differs ? say : console.log)(`    ${rows[i].hash} ${rows[i].selector}: ${issues.join('; ')}${r.differs ? '' : ' (reported, not failed)'}`);
  }
}
const differing = rows.filter(r => SIMULATORS.some(n => (r[n] as Record<string, any> | undefined)?.differs)).length;
const notCharged = rows.filter(r => SIMULATORS.some(n => (r[n] as Record<string, any> | undefined)?.l1FeeNotCharged)).length;
const unread = rows.filter(r => SIMULATORS.some(n => (r[n] as Record<string, any> | undefined)?.unread)).length;
// Why, in the node's own words and how often: it isn't always a node turning requests away for now. (BNB Chain,
// 2026-12-11: 15 of 60 transactions replayed up to 21 deep in their blocks, each one "RPC HTTP 503", which was the
// public node refusing the read request for its size. This line said "a public node rate limiting".) The words are
// a node's: cut to 80 characters, and without the backticks and line ends that would end the summary's code block.
const unreadWhy = new Map<string, number>();
for (const r of rows) for (const n of SIMULATORS) {
  const why = (r[n] as Record<string, any> | undefined)?.unread;
  if (typeof why !== 'string' || !why) continue;
  const said = why.replace(/[`\r\n]/g, ' ').slice(0, 80);
  unreadWhy.set(said, (unreadWhy.get(said) ?? 0) + 1);
}
if (unread) say(`  ${unread} whose balances the node didn't answer the reads of (${[...unreadWhy].map(([why, n]) => `${n}: ${why}`).join('; ')}): their token amounts${NATIVE_UNLOGGED.has(CHAIN) ? ' and native ones' : ''} are the events', reported and not judged`);
if (notCharged) say(`  ${notCharged} whose receipt names an L1 data fee their sender's balance didn't pay`);
const bumped = rows.filter(r => r.timeBumped).length;
// What wasn't replayed, by why (a block number or hash in the reason left out, so that alike ones count together).
if (skipped.length) {
  const why = new Map<string, number>();
  for (const s of skipped) { const k = `${s.hash ? 'transaction' : 'block'}: ${s.why.replace(/0x[0-9a-f]+/gi, '0x…')}`; why.set(k, (why.get(k) ?? 0) + 1); }
  say(`  not replayed: ${[...why].map(([k, count]) => `${count} ${k.replace(/^(\w+)/, count > 1 ? '$1s' : '$1')}`).join('; ')}`);
}
if (bumped) say(`  ${bumped} run a second after their block, which shared its parent's second (the node refuses that): gas not judged for them`);
const l1Rows = rows.map(r => r.l1Fee as { percent?: number } | undefined).filter(x => x?.percent !== undefined).map(x => x!.percent!);
if (l1Rows.length) say(`  L1 data fee estimate, of ${l1Rows.length}: exact ${l1Rows.filter(x => x === 0).length}, within 1% ${l1Rows.filter(x => Math.abs(x) < 1).length}, within 5% ${l1Rows.filter(x => Math.abs(x) < 5).length}; never under the receipt's: ${l1Rows.every(x => x >= 0)}`);
if (SUMMARY_MD) appendFileSync(SUMMARY_MD, `### ${chainName(CHAIN)}${differing ? ` — ${differing} differing from the receipts` : ''}\n\n${rows.length} transactions (blocks ${Math.min(...numbers)}-${Math.max(...numbers)}${FOLLOW ? `, ${blocks.length} followed` : ''}), replayed at their exact pre-state:\n\n\`\`\`\n${md.join('\n')}\n\`\`\`\n\n`);
if (STRICT && differing) process.exitCode = 1;
