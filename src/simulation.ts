import { decodeAbiParameters, decodeErrorResult, encodeAbiParameters, keccak256, parseAbi, stringToBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { authorityOf } from './authorization.ts';
import { builtinTokens, CHAINS, PERMIT2 } from './chains.ts';
import { answered, NODE_ANSWER_MOST, readJson, unsaid, withheld, withhold } from './upstream.ts';
import { Lapsing } from './rpc.ts';
import { knownError } from './errors.ts';
import { NEXT_BLOCK, nodeOverrides, priceFields, type StateChanges } from './block.ts';
import { calldataCandidates, ProbeFailed, probeSimulate, ProbeUnsupported } from './simulation-probe.ts';
import type { SimulatedApproval, SimulatedNftTransfer, SimulatedTransfer, SimulationRequest, SimulationResult, Simulator } from './types.ts';

// Event topics (keccak256 of the signature).
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'; // Transfer(address,address,uint256), ERC-20 and ERC-721
const APPROVAL_TOPIC = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'; // Approval(address,address,uint256), ERC-20 and ERC-721
// WETH9's Deposit(address indexed dst, uint wad) and Withdrawal(address indexed src, uint wad): a wrap mints the
// wrapped token to dst and an unwrap burns it from src, with no Transfer event.
const DEPOSIT_TOPIC = '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c';
const WITHDRAWAL_TOPIC = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';
/**
 * Each chain's wrapped native token (WETH, WBNB, WPOL, WHYPE: WETH9 or its clones). Only theirs count: many other
 * contracts emit an event of the same signature (a vault's Deposit(address,uint256)) for something else.
 */
const WRAPPED_NATIVE = new Set(Object.entries(CHAINS).map(([id, c]) => builtinTokens(Number(id)).find(t => t.symbol === `W${c.nativeSymbol}`)?.address).filter((a): a is string => !!a));
const APPROVAL_FOR_ALL_TOPIC = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'; // ApprovalForAll(address,address,bool)
const TRANSFER_SINGLE_TOPIC = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62'; // ERC-1155 TransferSingle
const TRANSFER_BATCH_TOPIC = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb'; // ERC-1155 TransferBatch
const PERMIT2_APPROVAL_TOPIC = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b'; // Approval(owner,token,spender,uint160,uint48)
const PERMIT2_PERMIT_TOPIC = '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec'; // Permit(owner,token,spender,uint160,uint48,uint48)
const PERMIT2_LOCKDOWN_TOPIC = '0x89b1add15eff56b3dfe299ad94e01f2b52fbcb80ae1a3baea6ae8c04cb2b98a4'; // Lockdown(owner,token,spender)
/** HyperEVM's CoreWriter emits RawAction(msg.sender, data) for each HyperCore action sent through it. */
const CORE_WRITER = '0x3333333333333333333333333333333333333333';
const RAW_ACTION_TOPIC = '0x8c7f585fb295f7eb1e6aeb8fba61b23a4fe60beda405f0045073b185c74412e3'; // RawAction(address,bytes)
/** eth_simulateV1 with traceTransfers reports native transfers as ERC-20 logs from this address. */
const NATIVE_PSEUDO_TOKEN = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
/**
 * EIP-7708 (Amsterdam): the address a chain logs its own native transfers from, as ERC-20 Transfer events. They are
 * real logs (in receipts too), and a node that emits them adds no pseudo-logs for traceTransfers. They are the
 * native coin moving, not a token at that address.
 */
export const NATIVE_LOG_ADDRESS = '0xfffffffffffffffffffffffffffffffffffffffe';
/** Multicall3, at this address on every chain the previewer simulates on: getEthBalance(address) reads a native balance. */
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
/** The account takesGas asks a node about: made up, and given its coin and no code by the run that asks. */
const WITNESS = '0x00000000000000000000000000000000771e55ed';

type RawCallResult = { status: string; gasUsed: string; maxUsedGas?: string; returnData: Hex; logs?: { address: string; topics: string[]; data: string }[]; error?: { message?: string; data?: Hex } };

export interface RpcSimulatorOptions {
  fetchImpl?: typeof fetch;
  /**
   * On chains without eth_simulateV1, simulate with this first (ForkSimulator gives every log there). If it hasn't
   * finished within `forkBudgetMs` (default 3,500), the probe answers instead, while the fork run carries on in the
   * background, warming its caches for the next preview.
   */
  fork?: FallbackSimulator;
  forkBudgetMs?: number;
  /** How long a trace may take in the fork simulator (default 15,000 ms): a preview that asked for one waits that long at most. */
  traceBudgetMs?: number;
  /**
   * On chains whose node simulates (eth_simulateV1): how long to wait, after the node's answer, for the fork
   * simulator's run of calls that carry stand-ins (code put at ecrecover's address for a signature that doesn't
   * exist yet, an EntryPoint's simulation code), which says whether code inspected them (default 4,000 ms; 0: not
   * run). A node shows such code the stand-in; the fork simulator shows it what the chain has, and where code looked,
   * its run is the one given. Not for replays (blocks asked for by number).
   */
  inspectBudgetMs?: number;
  /**
   * Replays (accuracy checks): simulate on top of `block` instead of 'latest', with these simulated-block fields,
   * and (eth_simulateV1) after `before`, calls run first in the same simulated block (the replayed block's earlier
   * transactions) whose results are dropped. `warm`: what the replayed transaction had warm from its start (its
   * EIP-7702 authorities) or by its turn (what a bundle's earlier operations touched): addresses, or addresses with
   * storage slots, added to each request's access list.
   */
  replay?: (chainId: number) => { block: string; blockOverrides?: Record<string, string>; before?: SimulationRequest[]; warm?: (string | { address: string; storageKeys: string[] })[]; state?: StateChanges } | undefined;
}

/**
 * The counterparty given to a balance change read from state when the call's target is the account itself: the
 * change is real, but who is on the other side isn't known.
 */
export const ELSEWHERE = '0x0000000000000000000000000000000000000000';

/** Code overrides of all the calls (EIP-7702 delegations), applied from the start of the simulated block. */
const overridesOf = (reqs: SimulationRequest[]) => {
  const all: Record<string, { code?: string; balance?: string; stateDiff?: Record<string, string>; movePrecompileToAddress?: string }> = {};
  for (const r of reqs) for (const [a, o] of Object.entries(r.stateOverrides ?? {})) {
    const k = a.toLowerCase(), prev = all[k] ?? {};
    all[k] = { ...prev, ...(o.code !== undefined && { code: o.code }), ...(o.balance !== undefined && { balance: o.balance }), ...(o.stateDiff && { stateDiff: { ...prev.stateDiff, ...o.stateDiff } }), ...(o.movePrecompileToAddress && { movePrecompileToAddress: o.movePrecompileToAddress }) };
  }
  return Object.keys(all).length ? all : undefined;
};

/**
 * A request's own gas limit, gas price, access list and signed authorizations, as eth_simulateV1 call fields, with
 * stand-ins for the authorizations the wallet has yet to sign (see standIns).
 */
const simulationFields = async (req: SimulationRequest) => {
  const authorizationList = authorizationsForNode([...(req.authorizationList ?? []), ...await unsignedStandIns(req)]);
  return {
    ...(req.gas !== undefined && { gas: '0x' + req.gas.toString(16) }),
    ...priceFields(req),
    ...(req.accessList && { accessList: req.accessList }),
    ...(authorizationList.length && { authorizationList }),
  };
};

/**
 * The state overrides eth_simulateV1 needs. The code standing in for a signed authorization, which the node applies
 * itself, is left out, so an authority's account isn't made to exist or to be delegated beforehand (what the
 * authorization costs depends on that); a balance or storage set for the authority stays.
 */
async function simulateV1Overrides(reqs: SimulationRequest[], state?: StateChanges) {
  const all: Record<string, { code?: string; balance?: string; nonce?: string; stateDiff?: Record<string, string>; movePrecompileToAddress?: string }> = overridesOf(reqs) ?? {};
  // The stand-in for unsigned authorizations: an existing account, without code, at nonce 0.
  if (reqs.some(r => r.unsignedAuthorizations?.length)) all[UNSIGNED_STAND_IN.address] = { ...UNSIGNED_STAND_IN.state };
  for (const r of reqs) for (const a of r.authorizationList ?? []) {
    try {
      const authority = await authorityOf(a);
      if (!authority) continue;
      const own = all[authority];
      if (own) { delete own.code; if (!Object.keys(own).length) delete all[authority]; }
    } catch { /* unreadable: the chain skips it, and so does the override */ }
  }
  // Beneath them, what the simulated block had already changed (BlockAt.state: a replay's earlier transactions).
  for (const [a, s] of Object.entries(state ?? {})) all[a] = { ...s, ...all[a], ...((s.stateDiff || all[a]?.stateDiff) && { stateDiff: { ...s.stateDiff, ...all[a]?.stateDiff } }) };
  return Object.keys(all).length ? all : undefined;
}

/**
 * A replay's earlier transactions with gas limits that add up to no more than `room`, for a node that adds the
 * limits of a simulated block's calls up against the block's gas limit (BNB Chain's public node, reth-bsc: "Block
 * gas limit exceeded by the block's transactions"; it takes no higher block limit either; Ethereum's, Base's and OP
 * Mainnet's, on reth, don't add them up). The chain counts the gas used, and BNB Chain's transactions are given several times what they use: in every block
 * followed, the limits passed the block's 70 million somewhere in its last third, and nothing after that point
 * could be replayed.
 *
 * Each call gets what its transaction used and a margin: half as much again (a refund takes off at most a fifth of
 * what ran, and each call a transaction makes keeps a sixty-fourth back) and 50,000, then an equal share of what
 * room is left, never more than its own limit. What less gas can change is a call running short, so the caller
 * checks that none did (hadRoom) and takes nothing from a run where one might have. `used` is what each used on
 * the chain (BlockAt.beforeUsed). Undefined when that isn't known, or they can't fit.
 */
export function fitGas(earlier: SimulationRequest[], used: bigint[] | undefined, room: bigint): SimulationRequest[] | undefined {
  if (!earlier.length || used?.length !== earlier.length || earlier.some(r => r.gas === undefined)) return undefined;
  const needs = earlier.map((r, i) => { const need = used[i] * 3n / 2n + 50_000n; return need < r.gas! ? need : r.gas!; });
  const spare = room - needs.reduce((a, b) => a + b, 0n);
  if (spare < 0n) return undefined;
  const share = spare / BigInt(earlier.length);
  return earlier.map((r, i) => ({ ...r, gas: needs[i] + share < r.gas! ? needs[i] + share : r.gas! }));
}

/**
 * Whether every call given less gas than its transaction had (fitGas) finished with room to spare: what it used,
 * and three eighths more, within what it was given. A call that ran short anywhere inside would have used nearly
 * all of it (a call passes on all but a sixty-fourth). Not whether it came out as mined: on a node that runs a
 * same-second block a second late, calls differ from their receipts by a little on any gas limit.
 */
export function hadRoom(earlier: SimulationRequest[], fitted: SimulationRequest[], results: { gasUsed?: string }[] | undefined): boolean {
  // (A call on its own limit, or given more than it for the stand-ins' cost, roomForStandIns, has all it had.)
  return !!results && results.length >= fitted.length && fitted.every((r, i) => r.gas === undefined || earlier[i]?.gas === undefined || r.gas >= earlier[i].gas! || (results[i].gasUsed !== undefined && BigInt(results[i].gasUsed!) * 11n / 8n <= r.gas));
}

/** The gas an earlier call is given over its own limit where the calls' stand-ins made it fail (roomForStandIns). */
const STAND_IN_ROOM = 100_000n;
/** FailedOp(uint256,string), and "AA95 out of gas" as its reason's bytes: an EntryPoint's own check of the gas left for an operation (ranShort). */
/**
 * A node's refusal of a simulation for the gas it would take, in each client's words: geth's and its forks'
 * ("intrinsic gas too low", "gas required exceeds allowance", "out of gas") and bor's ("block gas limit reached").
 */
export const OVER_ALLOWANCE = /intrinsic gas too low|gas limit reached|out of gas|gas required exceeds/i;
/** Where the allowance probe's code is put for its one call (RpcSimulator.allowance), and the code: JUMPDEST, PUSH1 0, JUMP. */
const ALLOWANCE_PROBE = '0x00000000000000000000000000000000a110a11c', ENDLESS = '0x5b600056';
const FAILED_OP = '0x220266b6', AA95 = Array.from('AA95 out of gas', ch => ch.charCodeAt(0).toString(16)).join('');
/**
 * Whether a call that failed in a simulated block failed for want of gas. One that ran out used all it was given (a
 * revert gives the rest back); one whose inner call ran out, and that reverted on what it had kept back (a
 * sixty-fourth at each call), nearly all: within a sixteenth of its limit counts. On BNB Chain (block 135,185,849,
 * 2026-11-23) a transaction sent with 110,414 gas that used 108,387 reverted so, 109,188 used, once ecrecover was
 * moved. A bundle of UserOperations fails sooner, most of its gas unused: before it runs an
 * operation's calls its EntryPoint checks that the gas left covers what the operation asked for, and reverts with
 * FailedOp(index, "AA95 out of gas") where it doesn't. Bundlers send on just that much. On Base (block 60,397,164,
 * 2026-11-21) a bundle of 620,866 gas that used 240,585 failed so, 121,683 gas in, once ecrecover was moved; the
 * interest it had accrued in a Morpho market on the chain was then left for the operation after it, which came out
 * 8.8% over in gas.
 */
export function ranShort(c: { status: string; gasUsed?: string; returnData?: string; error?: { data?: string } }, limit: bigint | undefined): boolean {
  if (c.status === '0x1' || limit === undefined) return false;
  const data = (c.error?.data ?? c.returnData ?? '').toLowerCase();
  return BigInt(c.gasUsed ?? 0) * 16n >= limit * 15n || (data.startsWith(FAILED_OP) && data.includes(AA95));
}
/**
 * A replayed block's earlier calls with room for what the reported calls' stand-ins cost them, or undefined where none
 * needs it. State overrides hold for the whole simulated block, so a precompile moved to make room for a stand-in
 * (ecrecover, for a signature that doesn't exist yet: src/erc4337-sim.ts) is moved for the earlier calls as well:
 * each of their own calls to it goes on from the stand-in to the address it moved to, cold for them where the
 * precompile is always warm, about 2,700 gas more. A transaction sent on just the gas it needs then fails. On
 * Ethereum (block 26,454,693, 2026-11-20) a payout checked against one signature used 169,256 gas of a limit of
 * 191,339 that its contract's own check of the gas left holds it to: with the stand-in it ran out of gas (it runs
 * on 171,954 where nothing limits it), the transfer its sender made next had nothing to send, and the node refused
 * the block ("insufficient funds for gas * price + value").
 *
 * `failed`: the earlier calls that failed in a run for want of gas, as far as it shows (their indexes: ranShort), or 'unpaid' where the node refused the block for
 * one that couldn't pay (which isn't said). Those that succeeded on the chain (SimulationRequest.mined) on a gas limit
 * are given STAND_IN_ROOM more: what the stand-ins cost, not gas their code had on the chain to spend otherwise, so
 * one that still fails, or that failed on the chain, is left as it is.
 */
export function roomForStandIns(earlier: SimulationRequest[], reqs: SimulationRequest[], failed: number[] | 'unpaid'): SimulationRequest[] | undefined {
  if (!reqs.some(r => Object.values(r.stateOverrides ?? {}).some(o => o.movePrecompileToAddress))) return undefined;
  const short = (r: SimulationRequest, i: number) => !!r.mined?.succeeded && r.gas !== undefined && !r.roomy && (failed === 'unpaid' || failed.includes(i));
  return earlier.some(short) ? earlier.map((r, i) => (short(r, i) ? { ...r, gas: r.gas! + STAND_IN_ROOM, roomy: true } : r)) : undefined;
}

/**
 * EIP-7702 authorizations as a node takes them: every number without leading zeros. Wallets and signing libraries
 * write a signature's r and s as 32 padded bytes, and nodes built on go-ethereum refuse a number written so
 * ("cannot unmarshal hex number with leading zero digits": Arbitrum's and Polygon's did), which failed the whole
 * simulation whenever r or s happened to start with a zero: about one authorization in eight.
 */
export function authorizationsForNode<T extends { chainId: string; nonce: string; r: string; s: string; yParity: string }>(list: T[]): T[] {
  const quantity = (v: string) => { try { return `0x${BigInt(v).toString(16)}`; } catch { return v; } };
  return list.map(a => ({ ...a, chainId: quantity(a.chainId), nonce: quantity(a.nonce), r: quantity(a.r), s: quantity(a.s), yParity: quantity(a.yParity) }));
}

/** A throwaway account standing in for the sender in the gas of authorizations not signed yet (see unsignedStandIns). */
const STAND_IN = privateKeyToAccount(keccak256(stringToBytes('signing-preview: EIP-7702 gas stand-in')));
/** The stand-in's account as eth_simulateV1 is given it: an existing account, without code, at nonce 0 (see unsignedStandIns). */
export const UNSIGNED_STAND_IN = { address: STAND_IN.address.toLowerCase(), state: { balance: '0x1', nonce: '0x0', code: '0x' } } as const;
type AuthorizationJson = NonNullable<SimulationRequest['authorizationList']>[number];

/**
 * eth_simulateV1 can't apply an authorization nobody has signed yet: the code override stands in for its effect, and
 * for its gas, an authorization signed by a throwaway account set up the same way (it exists, its nonce matches) goes
 * in the call's list. The node charges 25,000 for it and refunds 12,500 within the refund cap, exactly as the chain
 * will for the wallet's own. One for another chain is signed for that chain, so it costs the same and doesn't apply.
 */
export async function unsignedStandIns(req: SimulationRequest): Promise<AuthorizationJson[]> {
  let nonce = 0;
  const out: AuthorizationJson[] = [];
  for (const a of req.unsignedAuthorizations ?? []) {
    const applies = a.chainId === 0 || a.chainId === req.chainId;
    const signed = await STAND_IN.signAuthorization({ address: ZERO_ADDRESS, chainId: applies ? req.chainId : a.chainId, nonce: applies ? nonce++ : 0 });
    out.push({ address: ZERO_ADDRESS, chainId: `0x${signed.chainId.toString(16)}`, nonce: `0x${signed.nonce.toString(16)}`, r: signed.r, s: signed.s, yParity: `0x${signed.yParity!.toString(16)}` });
  }
  return out;
}
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** Thrown by simulateBatch on chains whose RPC can't run calls in sequence (no eth_simulateV1 or state overrides). */
export class BatchSimulationUnsupported extends Error {
  constructor(chainId: number) { super(`The RPC for chain ${chainId} has neither eth_simulateV1 nor eth_call state overrides (or the calls have different senders), so batch calls can't be simulated in order`); this.name = 'BatchSimulationUnsupported'; }
}

/**
 * Simulates against a JSON-RPC node with eth_simulateV1 (traceTransfers on, validation off). Balance changes are
 * derived from Transfer events, so fee-on-transfer and rebasing tokens can differ. Batches run as consecutive calls
 * in one simulated block, so each call sees the previous calls' effects.
 *
 * An RPC without eth_simulateV1 (HyperEVM's public RPC) is simulated with SimulationProbe instead: eth_call with a
 * state override runs the calls from the sender and reads balances and permissions around each one (see
 * simulation-probe.ts). Only if the RPC ignores state overrides too is a single call merely checked with eth_call.
 */
/** A simulator that can stand in on chains without eth_simulateV1, e.g. ForkSimulator ('signing-preview/fork'). */
export interface FallbackSimulator extends Simulator {
  covers(chainId: number): boolean;
  /** The calls with their traces (ForkSimulator's): what RpcSimulator.trace runs. */
  trace?(requests: SimulationRequest[], options?: { budgetMs?: number }): Promise<SimulationResult[] | null>;
  simulateBatch(requests: SimulationRequest[]): Promise<SimulationResult[] | null>;
  /** Tokens a simulation still running has seen so far: passed on to the probe if it has to answer instead. */
  discovered?(requests: SimulationRequest[]): string[];
}

/** A simulation that failed on a block asked for: says so when the node no longer has that block's state. */
function unavailableState(error: unknown, block: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  const number = /^0x[0-9a-f]+$/i.test(block) ? BigInt(block).toLocaleString('en-US') : block;
  return /missing trie node|historical state|state .*(unavailable|not available|pruned)|is not available|pruned|header not found|unknown block|block not found|old data not available|distance to target block|archive/i.test(message)
    ? new Error(`This chain's node doesn't keep the state of block ${number} (most keep only recent blocks; an archive node keeps them all): ${message}`)
    : error instanceof Error ? error : new Error(message);
}

/** A node's answer when it is turning requests away. */
const RATE_LIMITED = /rate limit|too many requests|adjustable limit/i;
/**
 * A node's gateway refusing a request for its size, which asking again doesn't change. PublicNode's answers HTTP 503
 * "Request body size limit reached" to a body over about a megabyte (Base, 2026-12-11: 735,651 bytes answered,
 * 1,150,931 refused, five times over).
 */
const TOO_LARGE = /body size limit|request entity too large|payload too large/i;
/**
 * The most balance reads one pass asks for (readState, leanReads): each is 192 bytes of a request, so these are about
 * 3 MB of one, three times what the public nodes' gateway answers (TOO_LARGE; they refused a request from about 3,000
 * to 6,000 reads on, for its gas or for its size). A pass reads every sender's balance of every token between every
 * two calls, so its reads grow with the square of a batch's senders: a block's 199 transactions run again as one
 * batch, as scripts/accuracy.ts does, are up to 199 senders by 49 by 200, 1.95 million reads and 750 MB of calldata,
 * built and thrown away ("Invalid string length", where one JSON string ends) in six to ten seconds, the process's
 * memory 2.4 GB after one such run and 4.5 GB after four (Ethereum, 2026-12-11; on BNB Chain, blocks of 59 to 86
 * transactions, four to nine seconds each and up to 1 GB, the request sent and refused for its size). A pass over
 * this many isn't built: the lean pass is asked, under the same bound, and past it the amounts are the events',
 * which the results say. (Such reruns then took 0.1 to 0.4 seconds, at 160 to 170 MB.)
 */
const READS_MOST = 8_192;
const TOO_MANY_READS = 'the balance reads around the calls are more than one request holds';
/** What the read pass allows each read of gas, where the block's limit is raised for them (see readState). */
const READ_GAS_ROOM = 200_000n;
/** An OP Stack node's refusal of a simulated block whose calls exceed its DA footprint (see daRoom). */
const DA_FULL = /DA footprint exceeds/i;
/** OP Stack's L1Block predeploy, the slot holding its daFootprintGasScalar, and the scalar's getter. */
const L1_BLOCK = '0x4200000000000000000000000000000000000015', L1_BLOCK_DA_SLOT = `0x${'0'.repeat(63)}8`, DA_FOOTPRINT_GAS_SCALAR = '0xfe3d5710';

/**
 * The results of a run that can't see all a call does (the eth_call probe reads the balances of the tokens it knows
 * of; a bare eth_call says only whether the call succeeds), marked so where the calls run a contract's code
 * (SimulationResult.partial). `localEvm`: what became of the local EVM's run of them, where there is one.
 */
function partialOf(results: SimulationResult[], runsCode: boolean, localEvm?: 'pending' | 'failed'): SimulationResult[] {
  return runsCode ? results.map(r => (r.status === 'success' && (r.basis === 'state' || r.limited) ? { ...r, partial: { ...(localEvm && { localEvm }) } } : r)) : results;
}

/** The L1-attributes deposit's call (Jovian): 178 bytes of packed fields, the DA footprint scalar the last two. */
const SET_L1_BLOCK_VALUES_JOVIAN = '0x3db6be2b';

export class RpcSimulator implements Simulator {
  private urls: Record<number, string>;
  private fetchImpl: typeof fetch;
  private fork?: FallbackSimulator;
  private forkBudgetMs: number;
  private traceBudgetMs: number;
  private inspectBudgetMs: number;
  private replay?: RpcSimulatorOptions['replay'];
  /** How many of a replayed block's earlier calls a run of this simulator's was given room for the calls' stand-ins (roomForStandIns). */
  roomGiven = 0;
  /**
   * A replayed block's earlier calls with the room a run found them to need (roomForStandIns), by the list they came
   * from and the addresses that run's calls put code at (the moved precompiles' and any other stand-in's): the
   * block's next run with code at the same ones starts with it. A
   * replayed operation is simulated several times over (each signer tried, each form of stand-in), and on Polygon,
   * where every block carries USDC transfers by signature sent on about 2,000 gas more than they use, each of those
   * runs otherwise failed them first and was asked again.
   */
  private roomyFor = new WeakMap<SimulationRequest[], Map<string, SimulationRequest[]>>();
  /**
   * Chains whose RPC answered "method not found" for eth_simulateV1 (e.g. HyperEVM's public RPC). Each of these
   * three is asked of the node again after ten minutes (Lapsing): what it said once it may not say of every call.
   */
  private noSimulate = new Lapsing<number>();
  /** ...and that also ignore eth_call state overrides: only success or failure can be checked. */
  private noProbe = new Lapsing<number>();
  /** Chains whose node refused a call that names blob hashes (see buildable). */
  private noBlobCalls = new Lapsing<number>();
  /**
   * Chains whose node was asked whether it takes a priced call's gas from its sender (takesGas), and didn't, or did:
   * for a call's answer that doesn't show which (readState's unloggedNative). One that shows it is read by itself.
   */
  private gasUnpaid = new Lapsing<number>();
  private gasPaid = new Lapsing<number>();
  /** `urls`: an RPC per chain. See RpcSimulatorOptions for the fallback simulator and replays. */
  constructor(urls: Record<number, string>, options: RpcSimulatorOptions = {}) {
    this.urls = urls;
    withhold(...Object.values(urls));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.fork = options.fork;
    this.forkBudgetMs = options.forkBudgetMs ?? 3500;
    this.traceBudgetMs = options.traceBudgetMs ?? 15_000;
    this.inspectBudgetMs = options.inspectBudgetMs ?? 4000;
    this.replay = options.replay;
  }

  /**
   * The block to simulate on top of, and the simulated block's header fields: a replay's, else the requests' own
   * (SimulationRequest.at), else the latest block and a header of the node's making.
   */
  private at(chainId: number, reqs?: SimulationRequest[]): { tag: string; overrides?: Record<string, string> } {
    const r = this.replay?.(chainId);
    if (r) return { tag: r.block, overrides: r.blockOverrides };
    const at = reqs?.[0]?.at;
    return at ? { tag: at.block, overrides: nodeOverrides(at.header) } : { tag: 'latest' };
  }
  /**
   * The calls traced in the local EVM (Simulator.trace), within the budget given to it on chains it answers for;
   * null without one that covers the chain, or when it fails or runs out of time.
   */
  /** Whether a local EVM is set up to trace calls on that chain (Simulator.traces). */
  traces(chainId: number): boolean { return !!this.fork?.covers(chainId) && !!this.fork.trace; }
  async trace(reqs: SimulationRequest[], options?: { budgetMs?: number }): Promise<SimulationResult[] | null> {
    if (!reqs.length || !this.fork?.covers(reqs[0].chainId) || !this.fork.trace) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([this.fork.trace(reqs, options), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options?.budgetMs ?? this.traceBudgetMs); (timer as { unref?: () => void }).unref?.(); })]);
    } catch (e) {
      // Something a local EVM can't run (a contract the chain's node runs itself): the caller says so.
      if (e instanceof Error && e.name === 'ForkUnsupported') throw e;
      // A block that was asked for, whose state the node didn't serve the local EVM's reads (a public RPC can answer
      // a simulation from a backend that keeps it and a balance read from one that doesn't): said as that.
      const at = reqs[0].at;
      if (at?.required && unavailableState(e, at.block) !== e) {
        const number = /^0x[0-9a-f]+$/i.test(at.block) ? BigInt(at.block).toLocaleString('en-US') : at.block;
        throw Object.assign(new Error(`the local EVM reads the chain's state as it runs, and the chain's node didn't serve it block ${number}'s (most keep only recent blocks; an archive node keeps them all)`), { name: 'ForkUnsupported' });
      }
      // A node that kept refusing those reads for a rate limit (a public RPC's): said as that, not as a slow run.
      if (e instanceof Error && /HTTP 429|rate limit/i.test(e.message)) throw Object.assign(new Error("the local EVM reads the chain's state as it runs, and the chain's node rate limited those reads (a public RPC's limits: an RPC of your own has more room, or try again in a minute)"), { name: 'ForkUnsupported' });
      return null;
    } finally { clearTimeout(timer); }
  }
  /** The requests with a replay's warm addresses in their access lists (see RpcSimulatorOptions.replay). */
  private warmed(reqs: SimulationRequest[]): SimulationRequest[] {
    const warm = reqs.length ? this.replay?.(reqs[0].chainId)?.warm : undefined;
    return warm?.length ? reqs.map(r => ({ ...r, accessList: [...(r.accessList ?? []), ...warm.map(w => (typeof w === 'string' ? { address: w, storageKeys: [] } : w))] })) : reqs;
  }
  /** What the simulated block had already changed (a replay's, else the requests' own block's: BlockAt.state). */
  private stateOf(reqs: SimulationRequest[]): StateChanges | undefined {
    const r = reqs.length ? this.replay?.(reqs[0].chainId) : undefined;
    return r ? r.state : reqs[0]?.at?.state;
  }
  /** A replay's earlier calls (see RpcSimulatorOptions.replay), as eth_simulateV1 calls. */
  private async before(chainId: number, reqs?: SimulationRequest[], fitted?: SimulationRequest[]): Promise<unknown[]> {
    const before = fitted ?? this.replay?.(chainId)?.before ?? reqs?.[0]?.at?.before ?? [];
    return Promise.all(before.map(async req => ({ from: req.from, ...(req.to && { to: req.to }), data: req.data, value: '0x' + req.value.toString(16), ...await simulationFields(this.buildable(chainId, req)) })));
  }
  /**
   * Whether this chain's node takes a priced call's gas from its sender, asked with a call nothing of the request
   * has a hand in: an account made up for it and given coin sends itself nothing at the request's price, in a block
   * as the request's is made, and its balance is read after. Less than it was given: the node charges. The same: it
   * doesn't. Measured on 2026-12-11: Base's public node takes nothing, and Ethereum's, OP Mainnet's, BNB Chain's,
   * Polygon's, Sepolia's and Arbitrum One's each take the gas used at the price. Remembered for ten minutes either
   * way, so it is one request more in that time, and only for a chain where a call's own answer didn't say.
   * Undefined where the node didn't answer it so.
   */
  private async takesGas(url: string, tag: string, req: SimulationRequest, blockOverrides?: Record<string, string>): Promise<boolean | undefined> {
    const chain = req.chainId, price = req.gasPrice ?? 0n;
    if (this.gasUnpaid.has(chain)) return false;
    if (this.gasPaid.has(chain)) return true;
    // (Gas for more than a transfer's 21,000: Arbitrum One's node counts the data's cost on its parent chain in.)
    const gas = 200_000n, held = gas * price + 10n ** 18n, hex = (n: bigint) => `0x${n.toString(16)}`;
    const calls = [{ from: WITNESS, to: WITNESS, value: '0x0', gas: hex(gas), ...priceFields({ gasPrice: price, authorizationList: req.authorizationList, unsignedAuthorizations: req.unsignedAuthorizations }) },
      { from: READER, to: MULTICALL3, data: `0x4d2301cc${WITNESS.slice(2).padStart(64, '0')}` }];
    const reply = await this.post(url, 'eth_simulateV1', [{ blockStateCalls: [{ calls, ...(blockOverrides && { blockOverrides }), stateOverrides: { [WITNESS]: { balance: hex(held), code: '0x' } } }], validation: false }, tag]).catch(() => undefined);
    const [ran, read] = (reply?.result as { calls?: RawCallResult[] }[] | undefined)?.[0]?.calls ?? [];
    if (ran?.status !== '0x1' || read?.status !== '0x1' || !/^0x[0-9a-fA-F]{64}$/.test(read.returnData ?? '')) return undefined;
    const now = BigInt(read.returnData), taken = now === held ? false : now < held && now >= held - gas * price ? true : undefined;
    if (taken !== undefined) (taken ? this.gasPaid : this.gasUnpaid).add(chain);
    return taken;
  }
  /**
   * A call as this chain's node will take it. BNB Chain's node refuses any call that names blob hashes ("Transaction
   * is not buildable", whatever else it is given), so a block with a blob transaction in it couldn't be replayed
   * past that transaction. On such a node a blob transaction is sent as the plain call it also is, at its price:
   * what it does to the chain's state is the same (the blobs are data for elsewhere); only BLOBHASH reads nothing.
   */
  private buildable(chainId: number, req: SimulationRequest): SimulationRequest {
    return this.noBlobCalls.has(chainId) && req.blobVersionedHashes?.length ? { ...req, blobVersionedHashes: undefined, maxFeePerBlobGas: undefined } : req;
  }
  /**
   * eth_simulateV1's blockOverrides: the replayed block's header, and a base fee the calls ask for (see
   * SimulationRequest.baseFee). A block simulated on the latest state, whose header is the node's making, is given
   * what opcode 0x44 answers (liveRandomness).
   */
  private async blockOverrides(url: string, reqs: SimulationRequest[]): Promise<Record<string, string> | undefined> {
    const replayed = this.at(reqs[0].chainId, reqs).overrides ?? await this.liveRandomness(url, reqs);
    const baseFee = reqs.find(r => r.baseFee !== undefined)?.baseFee;
    if (baseFee === undefined || replayed?.baseFeePerGas) return replayed;
    return { ...replayed, baseFeePerGas: `0x${baseFee.toString(16)}` };
  }
  /** The randomness a run's simulated block was given, for the run's later passes (the reads' block, the lean pass): by its first request. */
  private randomness = new WeakMap<SimulationRequest, string>();
  /** The latest block's difficulty, read once, on the chains whose opcode 0x44 answers it. */
  private difficulty = new Map<number, Promise<string | undefined>>();
  /**
   * What opcode 0x44 (PREVRANDAO) answers in a block simulated on the latest state. A node left to make the header
   * answers 0, which no mined block does on these chains: `block.prevrandao == 0` told a contract it was being
   * simulated, on every node asked (Ethereum, Base, OP Mainnet, Sepolia, BNB Chain and Polygon, 2026-12-05), and one
   * that pays out when simulated and takes when mined needs no more than that.
   * - Where it is the beacon chain's randomness, the next block's can't be known, and any value will do that code
   *   can't tell from one: 32 random bytes, new for each run (one a server kept, or made from the time, a page could
   *   read out of a preview of its own contract and have that contract look for).
   * - Where it is the block's difficulty (Polygon, BNB Chain), the latest block's, read once.
   * Arbitrum's node answers 1 itself, as its blocks do. A chain not known here is left to its node.
   */
  private async liveRandomness(url: string, reqs: SimulationRequest[]): Promise<Record<string, string> | undefined> {
    const chainId = reqs[0].chainId, rules = NEXT_BLOCK[chainId];
    if (!rules || rules.randomness === 'one') return undefined;
    if (rules.randomness === 'difficulty') {
      if (!this.difficulty.has(chainId)) this.difficulty.set(chainId, this.post(url, 'eth_getBlockByNumber', ['latest', false]).then(r => { const d = (r.result as { difficulty?: string } | null)?.difficulty; return typeof d === 'string' && BigInt(d) > 0n ? d : undefined; }, () => undefined));
      const difficulty = await this.difficulty.get(chainId);
      if (difficulty === undefined) this.difficulty.delete(chainId);
      return difficulty === undefined ? undefined : { difficulty };
    }
    let prevRandao = this.randomness.get(reqs[0]);
    if (!prevRandao) this.randomness.set(reqs[0], prevRandao = `0x${[...globalThis.crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('')}`);
    return { prevRandao };
  }
  async simulate(req: SimulationRequest): Promise<SimulationResult | null> {
    return (await this.simulateBatch([req]))?.[0] ?? null;
  }
  async simulateBatch(reqs: SimulationRequest[]): Promise<SimulationResult[] | null> {
    const inspection = this.inspection(reqs);
    const results = await this.simulateOn(reqs);
    return inspection ? inspection(results) : results;
  }
  /**
   * Calls that carry stand-ins (StateOverride.standIn; a precompile given code), on a chain whose node simulates:
   * the local EVM runs them too, from now, and the node's results are given through what comes back. A node shows
   * code that inspects a stand-in's address the stand-in: a contract that pays out where `address(1)` has code and
   * takes the account's tokens where it has none previews as a gift. The local EVM shows it what the chain has
   * there and says who looked (SimulationResult.inspected): where anything did, its run is the one given, being what
   * the chain would do. Where nothing looked, the node's stands. Where the local run didn't finish in its time
   * (inspectBudgetMs) or failed, the node's stands and says so (SimulationResult.uninspected).
   * Not for a replay, or a block asked for by number: what ran there is known from its receipt.
   */
  private inspection(reqs: SimulationRequest[]): ((results: SimulationResult[] | null) => Promise<SimulationResult[] | null>) | undefined {
    const chainId = reqs[0]?.chainId;
    if (chainId === undefined || !this.inspectBudgetMs || !this.urls[chainId] || this.noSimulate.has(chainId) || !this.fork?.covers(chainId) || this.replay?.(chainId) || reqs[0].at?.required) return undefined;
    if (!reqs.some(r => Object.values(r.stateOverrides ?? {}).some(o => (o.standIn && o.code !== undefined) || o.movePrecompileToAddress))) return undefined;
    let failed: string | undefined;
    const local = this.fork.simulateBatch(reqs).catch((e: unknown) => { failed = e instanceof Error ? e.message : String(e); return null; });
    return async results => {
      // (Only a node's run that went through has anything to check: one that fails is a danger as it is, and one
      // the local EVM or the probe answered isn't the node's.)
      if (!results || results.some(r => r.status !== 'success' || r.basis === 'fork' || r.basis === 'state' || r.limited)) return results;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ran = await Promise.race([local, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), this.inspectBudgetMs); })]);
      clearTimeout(timer);
      // (The local EVM's own source says the RPC has no eth_simulateV1, which isn't why here.)
      if (ran && ran.length === results.length) return ran.some(r => r.inspected?.length) ? ran.map(r => ({ ...r, source: r.source.replace('(the RPC has no eth_simulateV1)', INSPECTED_LOCALLY) })) : results;
      const why = ran === undefined ? `the local EVM's run of the calls hadn't finished after ${(this.inspectBudgetMs / 1000).toLocaleString('en-US')} seconds` : `the local EVM couldn't run the calls${failed ? ` (${failed.slice(0, 160)})` : ''}`;
      return results.map(r => ({ ...r, uninspected: why }));
    };
  }
  private async simulateOn(reqs: SimulationRequest[]): Promise<SimulationResult[] | null> {
    // A block the requests name (SimulationRequest.at) that the node can't serve (a public node that keeps seconds
    // of state, a backend a block behind): the simulation runs on the latest block instead, as it would unasked.
    // Naming a block is for a second run to match this one; it mustn't cost the first.
    if (reqs[0]?.at && !this.replay?.(reqs[0].chainId)) {
      // A block that was asked for is the point: without its state there is no answer.
      if (reqs[0].at.required) {
        try { return await this.simulateAt(reqs); } catch (error) { throw unavailableState(error, reqs[0].at.block); }
      }
      try { return await this.simulateAt(reqs); } catch {
        const latest = await this.simulateAt(reqs.map(({ at: _at, ...r }) => r));
        return latest && latest.map(r => ({ ...r, traceNote: "The chain's node no longer served the block named for the trace, so the simulation shown ran on its latest block and the trace on the one named, a little earlier." }));
      }
    }
    return this.simulateAt(reqs);
  }
  /**
   * The calls after those of their block's earlier transactions that bear on them and the latest of the rest
   * (BlockAt.related), where the node's gas allowance for one simulation doesn't hold them all and the calls: each
   * result says how many were left out. Undefined where there is nothing to narrow to, or that run fails too.
   */
  private async afterRelated(reqs: SimulationRequest[], retried: boolean): Promise<SimulationResult[] | undefined> {
    const all = !this.replay?.(reqs[0].chainId) ? reqs[0]?.at?.before : undefined;
    const kept = all && await reqs[0].at!.related?.().catch(() => undefined);
    if (!all || !kept || kept.length >= all.length) return undefined;
    const part = kept.map(i => all[i]);
    // (What each of those used, for a node that adds up their gas limits: fitGas.)
    const used = reqs[0].at!.beforeUsed;
    const beforeUsed = used && (async () => { const each = await used(); return each && kept.map(i => each[i]); });
    const ran = await this.simulateAt(reqs.map(r => (r.at ? { ...r, at: { ...r.at, before: part, related: undefined, beforeUsed } } : r)), undefined, retried).catch(() => null);
    return ran?.map(r => ({ ...r, earlierLeftOut: all.length - kept.length }));
  }

  /** What each chain's node allows one simulation in gas, once measured (allowance). */
  private allowances = new Map<number, Promise<bigint | undefined>>();
  /**
   * The gas a chain's node allows one eth_simulateV1 request in all (geth's RPC gas cap, 50 million by default,
   * where Ethereum's blocks hold 60): what a call that never ends uses when it is given no limit of its own (the
   * block's limit, where that is the lower). Measured once for a chain, when a replay needs it; undefined where
   * the node doesn't answer so (asked again the next time).
   */
  private allowance(url: string, chainId: number): Promise<bigint | undefined> {
    let known = this.allowances.get(chainId);
    if (!known) {
      known = (this.post(url, 'eth_simulateV1', [{ blockStateCalls: [{ calls: [{ to: ALLOWANCE_PROBE }], stateOverrides: { [ALLOWANCE_PROBE]: { code: ENDLESS } } }], validation: false }, 'latest']) as Promise<{ result?: { calls?: RawCallResult[] }[] }>)
        // (An answer that doesn't read is no answer: thrown from here, it would be remembered as one and thrown again.)
        .then(body => { try { const c = body?.result?.[0]?.calls?.[0]; return c && c.status !== '0x1' && BigInt(c.gasUsed) > 0n ? BigInt(c.gasUsed) : undefined; } catch { return undefined; } }, () => undefined);
      this.allowances.set(chainId, known);
      void known.then(v => { if (v === undefined) this.allowances.delete(chainId); });
    }
    return known;
  }

  /**
   * A batch's calls, each that names no gas limit given one: a share of what the node allows one simulation, and no
   * more than a transaction may have where the chain caps it (CAPPED). A call that uses up a share smaller than
   * that isn't told from one that needed more by it: such calls are run once more on as much as a transaction may
   * have (or as the node's allowance leaves them), the calls that went through on what they used and half as much
   * again. Undefined where the node's allowance isn't known, or the calls don't run so either.
   */
  private async withSharedGas(reqs: SimulationRequest[], url: string, chainId: number): Promise<SimulationResult[] | undefined> {
    const measured = await this.allowance(url, chainId);
    if (measured === undefined) return undefined;
    // (A public RPC can be several nodes that allow different amounts: Sepolia's answered the measure with 100
    // million from one and ran the calls on another that allows 50, refusing them again. So on less, in turn.)
    for (const allowance of [measured, 50_000_000n, 25_000_000n].filter((a, i) => i === 0 || a < measured)) {
      const ran = await this.sharing(reqs, chainId, allowance);
      if (ran) return ran;
    }
    return undefined;
  }

  private async sharing(reqs: SimulationRequest[], chainId: number, allowance: bigint): Promise<SimulationResult[] | undefined> {
    const most = CAPPED.has(chainId) && TRANSACTION_GAS_CAP < allowance ? TRANSACTION_GAS_CAP : allowance, MARGIN = 100_000n;
    const free = reqs.filter(r => r.gas === undefined).length, named = reqs.reduce((sum, r) => sum + (r.gas ?? 0n), 0n);
    const room = allowance - named - MARGIN;
    if (room < BigInt(free) * 100_000n) return undefined;
    const share = room / BigInt(free) < most ? room / BigInt(free) : most;
    const limits = reqs.map(r => r.gas ?? share);
    const run = (ls: bigint[]) => this.simulateAt(reqs.map((r, i) => ({ ...r, gas: ls[i], ...(r.gas === undefined && { gasRoom: true }) })), undefined, false, true).catch(() => null);
    let ran = await run(limits);
    if (!ran || ran.length !== reqs.length) return undefined;
    // (Used up: within a sixty-fourth of its limit, what a call keeps back from one it makes.)
    const usedUp = (r: SimulationResult, limit: bigint) => r.status === 'reverted' && r.gasUsed !== undefined && r.gasUsed * 64n >= limit * 63n;
    const short = ran.flatMap((r, i) => (reqs[i].gas === undefined && limits[i] < most && usedUp(r, limits[i]) ? [i] : []));
    if (short.length) {
      const lean = ran.map((r, i) => (short.includes(i) || reqs[i].gas !== undefined ? limits[i] : r.status === 'success' && r.gasUsed !== undefined && r.gasUsed * 3n / 2n + 50_000n < limits[i] ? r.gasUsed * 3n / 2n + 50_000n : limits[i]));
      const left = (allowance - MARGIN - lean.reduce((sum, l, i) => (short.includes(i) ? sum : sum + l), 0n)) / BigInt(short.length);
      for (const i of short) lean[i] = left < most ? left : most;
      if (lean[short[0]] > limits[short[0]]) {
        const again = await run(lean);
        // (Kept where the calls before the first of them went as they had: on less gas one may have gone otherwise.)
        if (again && again.length === reqs.length && again.slice(0, short[0]).every((r, i) => r.status === ran![i].status)) ran = again;
      }
    }
    return ran;
  }

  /** Whether there is a node for the chain (Simulator.covers): without one nothing on it is simulated. */
  covers(chainId: number): boolean { return !!this.urls[chainId]; }

  private async simulateAt(reqs: SimulationRequest[], fitted?: SimulationRequest[], retried = false, shared = false): Promise<SimulationResult[] | null> {
    if (!reqs.length) return [];
    const chainId = reqs[0].chainId;
    if (reqs.some(r => r.chainId !== chainId)) throw new Error('A batch must be on one chain');
    const url = this.urls[chainId];
    if (!url) return null;
    if (this.noSimulate.has(chainId)) return this.withoutSimulateV1(url, chainId, reqs);
    // (Earlier calls a run of this block found to need room for these stand-ins start with it: roomyFor.)
    const earlier = this.replay?.(chainId)?.before ?? reqs[0]?.at?.before;
    // (By what the calls put code at, moved precompile or not: what an earlier call costs under them turns on each.)
    const standIns = [...new Set(reqs.flatMap(r => Object.entries(r.stateOverrides ?? {}).filter(([, o]) => o.movePrecompileToAddress || o.code !== undefined).map(([address]) => address.toLowerCase())))].sort();
    const moved = reqs.some(r => Object.values(r.stateOverrides ?? {}).some(o => o.movePrecompileToAddress)) ? standIns.join(',') : '';
    const known = !fitted && earlier && moved ? this.roomyFor.get(earlier)?.get(moved) : undefined;
    if (known) {
      const ran = await this.simulateAt(reqs, known, retried).catch(() => null);
      if (ran) { this.roomGiven = Math.max(this.roomGiven, known.filter(r => r.roomy).length); return ran; }
    }
    const calls = await Promise.all(this.warmed(reqs).map(async req => ({ from: req.from, ...(req.to && { to: req.to }), data: req.data, value: '0x' + req.value.toString(16), ...await simulationFields(this.buildable(chainId, req)) })));
    const stateOverrides = await simulateV1Overrides(reqs, this.stateOf(reqs));
    const blockOverrides = await this.blockOverrides(url, reqs);
    const before = await this.before(chainId, reqs, fitted);
    // A node that caps the calls of one simulation (Arbitrum One's public node: 30) answers more with HTTP 429,
    // every time: a batch of 32 calls there was "could not be simulated", after eight seconds of asking again.
    // Such a batch is run by the local EVM, where one is set up for the chain.
    if (PACKED_READS.has(chainId) && !before.length && calls.length > CALL_CAP && this.fork?.covers(chainId)) return this.withoutSimulateV1(url, chainId, reqs);
    // (A block asked for on more gas than its own limit, sameSecond: the node's "limit reached" is then about that.)
    const asked = reqs[0]?.at?.header, raised = asked?.nodeGasLimit !== undefined && asked.ownGasLimit !== undefined && asked.nodeGasLimit > asked.ownGasLimit;
    const body = await this.post(url, 'eth_simulateV1', [{ blockStateCalls: [{ calls: [...before, ...calls], ...(blockOverrides && { blockOverrides }), ...(stateOverrides && { stateOverrides }) }], traceTransfers: true, validation: false }, this.at(chainId, reqs).tag], raised) as { result?: { calls: RawCallResult[]; number?: string }[]; error?: { code?: number; message: string } };
    if (body.error?.code === -32601 || /method not found|does not exist|not supported/i.test(body.error?.message ?? '')) {
      this.noSimulate.add(chainId);
      return this.withoutSimulateV1(url, chainId, reqs);
    }
    // A node that won't run a block on a gas limit above its own blocks' (BNB Chain's public node, measured
    // 2026-12-01: a block of one plain transfer runs on 80 million, its blocks' limit, and on 100 million or more is
    // "Client adjustable limit reached", error -38026). A block given more (a second's blocks merged into one:
    // replay.ts, sameSecond) is run on the one block's limit instead, its transactions on less gas each where their
    // limits pass it (fitGas, below), and after fewer of them where that doesn't fit either (afterRelated).
    if (body.error && raised && /adjustable limit reached/i.test(body.error.message ?? '')) {
      const onOwn = (r: SimulationRequest): SimulationRequest => (r.at ? { ...r, at: { ...r.at, header: { ...r.at.header, gasLimit: asked!.ownGasLimit!, nodeGasLimit: undefined, ownGasLimit: undefined } } } : r);
      return this.simulateAt(reqs.map(onOwn), fitted, retried);
    }
    // A node that won't build a call with blob hashes (see buildable): asked again without them, from now on.
    if (/not buildable/i.test(body.error?.message ?? '') && !this.noBlobCalls.has(chainId) && [...reqs, ...(this.replay?.(chainId)?.before ?? reqs[0]?.at?.before ?? [])].some(r => r.blobVersionedHashes?.length)) {
      this.noBlobCalls.add(chainId);
      return this.simulateAt(reqs, fitted, retried);
    }
    // Refused so with the blob calls already plain: once, a backend's passing refusal (1 replay of 80 on BNB Chain;
    // it ran when asked again), so asked once more after a pause.
    if (/not buildable/i.test(body.error?.message ?? '') && this.noBlobCalls.has(chainId) && !retried) {
      await new Promise(r => setTimeout(r, 500));
      return this.simulateAt(reqs, fitted, true);
    }
    // The stand-ins the calls install can make an earlier transaction fail that succeeded on the chain, and the node
    // refuse the block for one after it that then can't pay: asked again with room for them (roomForStandIns).
    const earlierNow = fitted ?? earlier ?? [];
    const roomy = before.length ? roomForStandIns(earlierNow, reqs, body.error
      ? (/insufficient funds for gas \* price \+ value/i.test(body.error.message ?? '') ? 'unpaid' : [])
      // (Failed for want of gas, ranShort: any other revert is the transaction's own, and more gas wouldn't change it.)
      : (body.result?.[0]?.calls ?? []).slice(0, before.length).flatMap((c, i) => (ranShort(c, earlierNow[i]?.gas) ? [i] : []))) : undefined;
    // (Where the node won't run them so, a node that adds up the calls' gas limits for one, this run stands.)
    const again = roomy && await this.simulateAt(reqs, roomy, retried).catch(() => null);
    // (A run that came back after fewer of the block's transactions, the node's allowance: not this list's.)
    if (again?.some(r => r.earlierLeftOut)) return again;
    if (again) {
      this.roomGiven = Math.max(this.roomGiven, roomy!.filter(r => r.roomy).length);
      // Remembered where it is the block's own list with room and nothing else (not one cut to fit a node's gas,
      // fitGas), and no fuller one is: a rerun that found more calls short remembers its own before this one returns.
      const roomIn = (list: SimulationRequest[]) => list.filter(r => r.roomy).length;
      const ownWithRoom = !!earlier && roomy!.length === earlier.length && roomy!.every((r, i) => r.roomy || r.gas === earlier[i].gas);
      if (earlier && moved && ownWithRoom && roomIn(this.roomyFor.get(earlier)?.get(moved) ?? []) < roomIn(roomy!)) this.roomyFor.set(earlier, (this.roomyFor.get(earlier) ?? new Map<string, SimulationRequest[]>()).set(moved, roomy!));
      return again;
    }
    // A node that adds up the gas limits of the block's calls and won't have them pass the block's (fitGas): the
    // earlier transactions are asked again on less gas each, and none may have run short on it (hadRoom).
    if (/block gas limit exceeded/i.test(body.error?.message ?? '') && before.length) {
      const earlier = this.replay?.(chainId)?.before ?? reqs[0]?.at?.before ?? [], limit = reqs[0]?.at?.header.gasLimit;
      const fit = !fitted && limit !== undefined ? fitGas(earlier, await reqs[0].at?.beforeUsed?.(), limit - reqs.reduce((sum, r) => sum + (r.gas ?? 0n), 0n)) : undefined;
      if (fit) return this.simulateAt(reqs, fit);
      // More than fits on less gas each (two or three blocks' transactions as one block, sameSecond): after those of
      // them that bear on the calls, which the result says.
      const ran = !fitted ? await this.afterRelated(reqs, retried) : undefined;
      if (ran) return ran;
      throw new Error(`the chain's node won't run the ${before.length} transactions before this one in its block: it adds up their gas limits, which pass the block's, where the chain counts the gas they used (${body.error!.message}); a node that counts as the chain does can`);
    }
    if (fitted && !body.error && !hadRoom(this.replay?.(chainId)?.before ?? reqs[0]?.at?.before ?? [], fitted, body.result?.[0]?.calls)) {
      // Fewer of them have more room each: after those that bear on the calls (two merged blocks of 245 and of 166
      // transactions on BNB Chain, 2026-12-01, each had one that may have run short on its share of 80 million).
      const ran = await this.afterRelated(reqs, retried);
      if (ran) return ran;
      throw new Error(`the chain's node won't run the ${before.length} transactions before this one in its block on their own gas limits (it adds them up, and they pass the block's), and on less gas one of them may have run short`);
    }
    const results = body.result?.[0]?.calls?.slice(before.length);
    const source = `eth_simulateV1 @ chain ${chainId}`;
    // Errors that are the answer for a single transaction: the network would reject it the same way. Not when calls
    // ran before it (a replay's earlier transactions): the error may be about any of them, or about the node's own
    // allowance for one simulation, which a block's worth of transactions can use up (Sepolia's blocks hold 200
    // million gas, more than its public node allows one simulation).
    const rejected = body.error?.message && reqs.length === 1 && !before.length ? rejection(body.error.message, reqs[0]) : null;
    if (rejected) return [{ status: 'reverted', source, revertReason: rejected, transfers: [], limited: true, refused: true }];
    if (body.error && before.length && OVER_ALLOWANCE.test(body.error.message ?? '')) {
      // The node allows one simulation so much gas, and the block's earlier transactions used more: run again after
      // those of them that bear on the calls, and the latest of the rest (BlockAt.related), which the result says.
      const ran = !fitted ? await this.afterRelated(reqs, retried) : undefined;
      if (ran) return ran;
      throw new Error(`the chain's node couldn't run the ${before.length} transactions before this one in its block within its gas allowance for one simulation (${body.error.message}); a node with a higher allowance can`);
    }
    // A batch's call that uses up all the gas it is given, with no limit of its own, is given all the node allows one
    // simulation, and the calls after it none: the node then refuses the lot. An old contract's failed check does so
    // (an invalid opcode takes all the gas: Tether's USDT on a transfer of more than is held), and a batch of two USDT
    // transfers from an account without the USDT was "could not be simulated", as information, where its first call
    // fails. Asked again with a limit for each call that names none (withSharedGas).
    if (body.error && !before.length && !shared && reqs.length > 1 && reqs.some(r => r.gas === undefined) && OVER_ALLOWANCE.test(body.error.message ?? '')) {
      const ran = await this.withSharedGas(reqs, url, chainId).catch(() => undefined);
      if (ran) return ran;
    }
    if (body.error || !results || results.length !== reqs.length) throw new Error(`eth_simulateV1 failed: ${body.error?.message ?? 'unexpected result'}`);
    // A call whose sender can't cover the value it sends, which Base's public node now runs and fails where it used
    // to refuse the request, as the other six nodes do (unfunded, below): read as the refusal it is. One call's is
    // its result, as theirs is (above). A batch's, or a call's after its block's earlier transactions, is told in the
    // words a node refuses the lot in, naming whose funds fall short (aboutOthers), so whoever finds the calls of
    // such a refusal (withoutRefused) finds them here the same way.
    const short = results.findIndex(unfunded);
    if (short >= 0) {
      if (reqs.length === 1 && !before.length) return [{ status: 'reverted', source, revertReason: rejection('insufficient funds', { value: reqs[0].value })!, transfers: [], limited: true, refused: true }];
      throw new Error(`eth_simulateV1 failed: insufficient funds for gas * price + value: address ${reqs[short].from.toLowerCase()} (the node ran the call and failed it: ${results[short].error?.message})`);
    }
    // The same allowance, met without a word: what the block's earlier transactions used comes out of it, and a
    // call after them is given what is left where that is under its own limit. On Ethereum's public node a Safe
    // transaction with a limit of 8,964,428 ran on the 8,153,736 left after its block's 41,846,264, and its call
    // ran out (GS013) where on the chain it had succeeded (2026-11-23; run on the parent block alone it came out
    // as its receipt, to the gas). A call that ran out on less than it asked for is run again after the earlier
    // transactions that bear on it, as where the node refuses. Only one that ran out (ranShort, on what was left):
    // a call that fails on a fraction of its gas failed by itself, whatever the allowance had left, and after fewer
    // of the block's transactions it could come out as something that didn't happen. And the narrowed run is kept
    // only where such a call then runs: one that fails there too is shown as it failed after the whole block.
    if (before.length && reqs[0]?.at?.related && !this.replay?.(chainId) && results.some(r => r.status !== '0x1')) {
      const allowance = await this.allowance(url, chainId);
      let used = body.result![0].calls.slice(0, before.length).reduce((sum, c) => sum + BigInt(c.gasUsed), 0n);
      const short = allowance === undefined ? [] : results.flatMap((r, i) => {
        const left = allowance > used ? allowance - used : 1n;
        used += BigInt(r.gasUsed);
        return r.status !== '0x1' && (reqs[i].gas === undefined || reqs[i].gas! > left) && ranShort(r, left) ? [i] : [];
      });
      const ran = short.length ? await this.afterRelated(reqs, retried) : undefined;
      if (ran && short.some(i => ran[i]?.status === 'success')) return ran;
    }
    // From Amsterdam on (Glamsterdam: Sepolia), what a gas limit holds over 16,777,216 is kept back for new state:
    // code has the cap to run on, and new state is paid for from the rest first, which the 63/64 a call hands on
    // doesn't touch. The chain's node gives the whole limit as ordinary gas when it simulates
    // (scripts/rules-check.ts, OVER_THE_CAP), so a call on a limit over the cap can come out there as it wouldn't on
    // the chain, either way. A creation of 23 KB of code through the CREATE2 deployer, mined on a limit of
    // 36,147,392 (it used 35,861,609, most of it for the code's state), reverted in the node's simulation on that
    // limit and ran there on 60,000,000, for the receipt's gas; and code that needs more ordinary gas than the cap
    // runs there where the chain stops it at the cap. Such a call is run in the local EVM, which keeps the chain's
    // accounts (that creation: the receipt's gas to the unit), where one is set up for the chain. Only for a limit
    // the request names: one the previewer made up (room for a priced run, twice what the first used; a share of
    // the node's allowance for a batch's call; room for an earlier transaction) asks for no reservoir, and a
    // transaction with no limit that used over 8,388,608 gas, or a two-call batch on Sepolia, was handed over too.
    if (this.fork?.covers(chainId) && reqs.some(r => r.gas !== undefined && !r.gasRoom && !r.roomy && r.gas > TRANSACTION_GAS_CAP)
      && await this.amsterdam(url, reqs, this.at(chainId, reqs).tag, body.result?.[0] as { blockAccessListHash?: string } | undefined)) {
      const local = await this.fork.simulateBatch(reqs).catch(() => null);
      if (local?.length === reqs.length) return local.map(r => ({ ...r, source: r.source.replace('(the RPC has no eth_simulateV1)', OVER_THE_CAP_LOCALLY) }));
    }
    const parsed: SimulationResult[] = results.map(result => {
      const gasUsed = BigInt(result.gasUsed), peak = result.maxUsedGas ? BigInt(result.maxUsedGas) : undefined;
      const gasPeak = peak !== undefined && peak > gasUsed ? { gasPeak: peak } : {};
      return result.status !== '0x1'
        ? { status: 'reverted', source, gasUsed, ...gasPeak, revertReason: decodeRevert(result.error?.data ?? result.returnData) ?? faultReason(result.error?.message), transfers: [], ...((result.error?.data ?? result.returnData) && { returnData: result.error?.data ?? result.returnData }) }
        : { status: 'success', source, gasUsed, ...gasPeak, ...parseLogs(result.logs ?? []), ...(result.returnData && { returnData: result.returnData }),
          // Without the native transfers traceTransfers adds (logged by a pseudo-address).
          logs: (result.logs ?? []).filter(l => l.address.toLowerCase() !== NATIVE_PSEUDO_TOKEN).map(l => ({ address: l.address.toLowerCase(), topics: l.topics, data: l.data })) };
    });
    // The reads on the state the run had: a request not pinned to a block ran on whichever was the latest, and on a
    // chain of five blocks a second (Base) the next request's latest is often another (eth_simulateV1 says which
    // block it simulated).
    const ranOn = this.at(chainId, reqs).tag === 'latest' && body.result?.[0]?.number ? `0x${(BigInt(body.result[0].number) - 1n).toString(16)}` : undefined;
    // Whatever stops the reads, the event-based values stand, and the results say why.
    try { await this.readState(url, reqs, parsed, ranOn, fitted); } catch (e) { for (const p of parsed) p.stateReadError ??= String((e as Error)?.message ?? e).slice(0, 200); }
    // (After the reads, which match the calls' gas to the node's own figure.)
    await this.amsterdamStandIns(url, reqs, parsed, ranOn ?? this.at(chainId, reqs).tag, body.result?.[0] as { blockAccessListHash?: string } | undefined);
    return parsed;
  }

  /**
   * Under Amsterdam (Glamsterdam: Sepolia), what an unsigned authorization's stand-in costs isn't what the sender's
   * own will: the stand-in, another account, pays 9,000 for the first write to its account, which the sender's own
   * doesn't (the transaction has written the sender already), and it clears a delegation it hasn't, where the
   * sender's own, delegating an account not delegated yet, pays for the delegation's 23 bytes (35,190). Measured on
   * Sepolia (2026-11-16): 31,816 gas with the stand-in for a fresh sender where its own authorization took 58,006,
   * and for one already delegated 31,816 where its own took 22,816. Each request's gas is corrected by the difference,
   * from the sender's code before the block (an authorization for another chain doesn't apply, and isn't counted).
   */
  /**
   * Whether the requests' block runs Amsterdam's rules: as its header says where they name it, else by the block the
   * node simulated or the one it ran on (a header carries a block access list hash from that fork on).
   */
  private async amsterdam(url: string, reqs: SimulationRequest[], tag: string, simulated?: { blockAccessListHash?: string }): Promise<boolean> {
    return reqs[0].at?.header.amsterdam ?? (simulated?.blockAccessListHash !== undefined
      || !!((await this.post(url, 'eth_getBlockByNumber', [tag, false]).catch(() => undefined)) as { result?: { blockAccessListHash?: string } } | undefined)?.result?.blockAccessListHash);
  }

  private async amsterdamStandIns(url: string, reqs: SimulationRequest[], parsed: SimulationResult[], tag: string, simulated?: { blockAccessListHash?: string }) {
    const asked = reqs.map((r, i) => ({ r, i })).filter(({ r, i }) => parsed[i]?.gasUsed !== undefined && r.unsignedAuthorizations?.some(a => a.chainId === 0 || a.chainId === r.chainId));
    if (!asked.length) return;
    if (!await this.amsterdam(url, reqs, tag, simulated)) return;
    for (const { r, i } of asked) {
      // (The sender's code before the transaction: as the block's state beneath the request has it, else the chain's.
      // Not the request's own override, which is the authorization's effect standing in: its delegation.)
      const given = Object.entries(r.at?.state ?? {}).find(([k]) => k.toLowerCase() === r.from.toLowerCase())?.[1]?.code;
      const code = given ?? ((await this.post(url, 'eth_getCode', [r.from, tag]).catch(() => undefined)) as { result?: string } | undefined)?.result;
      if (typeof code !== 'string') continue;
      const delegated = /^0xef0100[0-9a-f]{40}$/i.test(code), applying = r.unsignedAuthorizations!.filter(a => a.chainId === 0 || a.chainId === r.chainId);
      const bytes = !delegated && applying.some(a => !/^0x0{40}$/i.test(a.address)) ? 23n * 1_530n : 0n;
      const p = parsed[i], fix = (g: bigint) => (g + bytes > 9_000n ? g + bytes - 9_000n : g);
      p.gasUsed = fix(p.gasUsed!);
      if (p.gasPeak !== undefined) p.gasPeak = fix(p.gasPeak);
    }
  }

  /**
   * One JSON-RPC request, retried when the node rate-limits: HTTP 429 or 5xx, or a rate-limit error inside an HTTP
   * 200 (Arbitrum's and HyperEVM's public RPCs do both). A rate limit is never mistaken for an answer. So is one
   * answered by a load-balanced node that hasn't the block asked for yet ("block not found", "header not found"),
   * three times: Ethereum's public node answered so for the parent of the block it had just served, and three
   * replays at their block's pre-state failed (2026-11-15). (A block that isn't there still fails, 3.5 seconds on.)
   */
  /**
   * `limitIsAnswer`: "Client adjustable limit reached" is the node's answer to this request, not its quota (which
   * PublicNode words the same and which is asked again): a block asked for on more gas than the node's own blocks
   * have (simulateAt).
   */
  private async post(url: string, method: string, params: unknown[], limitIsAnswer = false): Promise<{ result?: unknown; error?: { code?: number; message?: string; data?: Hex } }> {
    for (let attempt = 0; ; attempt++) {
      // (What a failure says is read without where the node is: src/upstream.ts.)
      const res = await this.fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20_000), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).catch((e: unknown) => { throw unsaid(e); });
      const retry = () => attempt < 4 && new Promise(r => setTimeout(r, 500 * 2 ** attempt)).then(() => true);
      // A node that refuses says why in the body (a public node asked for a block it counts as archive answers 403;
      // PublicNode's gateway puts it in `error` itself, a string). A request refused for its size (HTTP 413, or a
      // 5xx that says so: TOO_LARGE) isn't asked again: the same request is refused the same way, and the four tries
      // took 7.5 seconds of each replayed transaction deep in a block, on a node that keeps two minutes of state.
      const why = res.ok ? undefined : await readJson(res, 64 * 1024).then(b => { const e = (b as { error?: string | { message?: string } } | null)?.error; return typeof e === 'string' ? e : e?.message; }, () => undefined);
      const tooLarge = res.status === 413 || (!res.ok && typeof why === 'string' && TOO_LARGE.test(why));
      if ((res.status === 429 || res.status >= 500) && !tooLarge && await retry()) continue;
      if (!res.ok) throw new Error(`RPC HTTP ${res.status}${typeof why === 'string' ? `: ${withheld(why)}` : ''}`);
      const body = answered(await readJson(res, NODE_ANSWER_MOST).catch((e: unknown) => { throw unsaid(e); }) as { result?: unknown; error?: { code?: number; message?: string; data?: Hex } } | null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(`${method}: the node's answer is not a JSON-RPC answer`);
      if (body.error && (body.error.code === -32005 || body.error.code === 429 || (limitIsAnswer ? /rate limit|too many requests/i : RATE_LIMITED).test(body.error.message ?? '')) && await retry()) continue;
      if (body.error && /block not found|header not found|unknown block/i.test(body.error.message ?? '') && attempt < 3 && await retry()) continue;
      // An OP Stack block's transactions count against its DA footprint (Jovian), and a simulated block's calls do
      // too: a replay in a block that filled it can't fit the reads after its transaction ("transaction DA footprint
      // exceeds available block DA footprint", OP Mainnet, 2026-11-16). Asked again with room for them (daRoom).
      if (method === 'eth_simulateV1' && body.error && DA_FULL.test(body.error.message ?? '')) {
        const roomy = await this.daRoom(url, params);
        if (roomy) return this.post(url, method, roomy, limitIsAnswer);
      }
      return body;
    }
  }
  /**
   * eth_simulateV1's params with room in the simulated block's DA footprint: L1Block's daFootprintGasScalar (16 bits
   * of its slot 8, above the operator fee's scalar and constant, on OP Mainnet and Base) set to 0 for the run, the
   * slot's other fields kept, so no call counts against it. A replay's block starts with its L1-attributes deposit
   * (setL1BlockValuesJovian, whose calldata ends with the scalar), which would write it back before the calls after
   * it: its last two bytes are set to 0 too. Only where the slot holds the scalar the contract reports (read at the
   * run's block), and its blocks don't already set that slot.
   */
  private async daRoom(url: string, params: unknown[]): Promise<unknown[] | null> {
    const [opts, tag] = params as [{ blockStateCalls: { stateOverrides?: Record<string, { state?: Record<string, Hex>; stateDiff?: Record<string, Hex> }> }[] }, string];
    const first = opts?.blockStateCalls?.[0];
    if (!first || opts.blockStateCalls.some(b => { const o = b.stateOverrides?.[L1_BLOCK]; return !!o?.state || !!o?.stateDiff?.[L1_BLOCK_DA_SLOT]; })) return null;
    try {
      const [word, scalar] = await Promise.all([
        this.post(url, 'eth_getStorageAt', [L1_BLOCK, L1_BLOCK_DA_SLOT, tag]), this.post(url, 'eth_call', [{ to: L1_BLOCK, data: DA_FOOTPRINT_GAS_SCALAR }, tag])]);
      const w = BigInt(String(word.result)), s = BigInt(String(scalar.result));
      if (!s || ((w >> 96n) & 0xffffn) !== s) return null;
      const kept = `0x${(w & ~(0xffffn << 96n)).toString(16).padStart(64, '0')}` as Hex;
      const at = first.stateOverrides?.[L1_BLOCK], tail = s.toString(16).padStart(4, '0');
      const deposit = (c: { to?: string; data?: string }) => c.to?.toLowerCase() === L1_BLOCK && typeof c.data === 'string' && c.data.length === 2 + 178 * 2
        && c.data.toLowerCase().startsWith(SET_L1_BLOCK_VALUES_JOVIAN) && c.data.toLowerCase().endsWith(tail) ? { ...c, data: `${c.data.slice(0, -4)}0000` } : c;
      const blocks = opts.blockStateCalls.map(b => ({ ...b, ...((b as { calls?: unknown[] }).calls && { calls: (b as { calls: { to?: string; data?: string }[] }).calls.map(deposit) }) }));
      return [{ ...opts, blockStateCalls: [{ ...blocks[0], stateOverrides: { ...first.stateOverrides, [L1_BLOCK]: { ...at, stateDiff: { ...at?.stateDiff, [L1_BLOCK_DA_SLOT]: kept } } } }, ...blocks.slice(1)] }, ...params.slice(1)];
    } catch { return null; }
  }

  private async withoutSimulateV1(url: string, chainId: number, reqs: SimulationRequest[]): Promise<SimulationResult[]> {
    // Calls that must run first (a replay's earlier transactions) need a simulator that runs several in one block.
    if (reqs[0]?.at?.before?.length && !this.fork?.covers(chainId)) throw new Error("This chain's node has no eth_simulateV1 and no local EVM is set up for it, so the block's earlier transactions can't be run before this one.");
    // What the probe or a bare eth_call answers of calls that run a contract's code isn't all they do, and its
    // answer says so (SimulationResult.partial): asked for a call into a contract that walked 400 storage slots
    // before taking the sender's whole balance of a token, the local EVM was past its budget and the probe, which had
    // no way to know of the token, answered "success" with no balance change (2026-12-03).
    if (!this.fork?.covers(chainId)) { const code = this.runsCode(url, chainId, reqs); return partialOf(await this.probeOrCall(url, chainId, reqs), await code); }
    const forked = this.fork.simulateBatch(reqs);
    let localEvm: 'pending' | 'failed' = 'pending';
    forked.catch(() => { localEvm = 'failed'; /* a late failure only means the probe's answer stood */ });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([forked.then(r => ({ r }), () => null), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), this.forkBudgetMs); })]);
    clearTimeout(timer);
    if (first?.r) return first.r;
    // The probe answers; the tokens the fork run has seen so far are worth reading too. If the fork run, which
    // carries on, finishes while the probe is still out, its fuller answer is taken instead.
    const hints = this.fork.discovered?.(reqs) ?? [];
    const code = this.runsCode(url, chainId, reqs);
    const probed = this.probeOrCall(url, chainId, hints.length ? reqs.map(r => ({ ...r, watch: [...new Set([...(r.watch ?? []), ...hints])] })) : reqs).then(async rs => partialOf(rs, await code, localEvm));
    probed.catch(() => { /* the fork's answer may still come */ });
    // A batch the probe can't run (an RPC with no state overrides: HyperEVM's) has only the local EVM to run it:
    // its answer is waited for, to its own time limit. Past the budget above, a batch there came back with only its
    // first call simulated, the local EVM's run of all of them a moment from done.
    const answer = probed.catch(e => (e instanceof BatchSimulationUnsupported ? forked.then(r => r ?? Promise.reject(e), () => Promise.reject(e)) : Promise.reject(e)));
    answer.catch(() => { /* the fork's answer may still come */ });
    return Promise.race([answer, forked.then(r => r ?? answer, () => answer)]);
  }

  /**
   * Whether the calls run a contract's code that could do more than is read of it: one's target has code, as the
   * node says or the request's own state overrides put there, or one creates a contract (a later call may then be to
   * what an earlier one deployed, so it is said of them together). Taken to, where the node doesn't say.
   * Not a call made straight to one of the chain's well-known tokens (wrapping the coin, a transfer, an approval):
   * the token's own balance and allowances are read, and such a token moves no other.
   */
  private async runsCode(url: string, chainId: number, reqs: SimulationRequest[]): Promise<boolean> {
    if (reqs.some(r => !r.to || Object.entries(r.stateOverrides ?? {}).some(([a, o]) => a.toLowerCase() === r.to!.toLowerCase() && typeof o.code === 'string' && o.code !== '0x'))) return true;
    const known = new Set(builtinTokens(chainId).map(t => t.address)), tag = this.at(chainId, reqs).tag;
    try {
      const codes = await Promise.all([...new Set(reqs.map(r => r.to!.toLowerCase()))].filter(to => !known.has(to)).map(to => this.post(url, 'eth_getCode', [to, tag])));
      return codes.some(c => c.result !== '0x');
    } catch { return true; }
  }

  /** The probe's answer, or eth_call's where the probe can't run. */
  private async probeOrCall(url: string, chainId: number, reqs: SimulationRequest[]): Promise<SimulationResult[]> {
    // The probe takes over the sender's code, so it can't also apply code overrides (EIP-7702 delegations).
    // It also measures the sender, so a request about another account (a smart account called into) can't use it.
    const probeable = reqs.every(r => r.to && r.from.toLowerCase() === reqs[0].from.toLowerCase() && (!r.account || r.account.toLowerCase() === r.from.toLowerCase())) && !overridesOf(reqs);
    if (probeable && !this.noProbe.has(chainId)) {
      try {
        const results = await probeSimulate((method, params) => this.post(url, method, params), reqs, decodeRevert);
        // A contract that refuses senders with code fails under the probe; a plain eth_call says whether it would
        // really fail.
        if (reqs.length === 1 && results[0].status === 'reverted' && !results[0].revertReason?.startsWith('insufficient funds')) {
          const plain = (await this.ethCallFallback(url, chainId, reqs))[0];
          if (plain.status === 'success') return [{ ...plain, note: "The call succeeds, but its contract treats this simulation's sender differently (it refuses senders with code), so its balance changes couldn't be measured." }];
        }
        return results;
      } catch (e) {
        if (e instanceof ProbeUnsupported) this.noProbe.add(chainId);
        else if (!(e instanceof ProbeFailed)) throw e;
      }
    }
    return this.ethCallFallback(url, chainId, reqs);
  }

  /**
   * Without eth_simulateV1 or state overrides, eth_call still says whether a single call succeeds and why it would
   * revert, but nothing about transfers. Calls in a batch depend on each other, so only a single call is checked.
   */
  private async ethCallFallback(url: string, chainId: number, reqs: SimulationRequest[]): Promise<SimulationResult[]> {
    if (reqs.length > 1) throw new BatchSimulationUnsupported(chainId);
    const req = reqs[0];
    // (The overrides as a node takes them: without what only this library reads of them.)
    const overrides = req.stateOverrides && Object.fromEntries(Object.entries(req.stateOverrides).map(([a, { standIn: _, shownBalance: __, forwardingGas: ___, shownCode: ____, inside: _____, madeUp: ______, answers: _______, unknownCode: ________, ...o }]) => [a, o]));
    const body = await this.post(url, 'eth_call', [{ from: req.from, ...(req.to && { to: req.to }), data: req.data, value: '0x' + req.value.toString(16) }, this.at(chainId, reqs).tag, ...(overrides ? [overrides] : [])]);
    const source = `eth_call @ chain ${chainId} (the RPC has no eth_simulateV1)`;
    if (!body.error) return [{ status: 'success', source, transfers: [], limited: true }];
    // A revert comes back as an error carrying the revert data; anything else is a transport or node problem, except
    // a sender that can't cover the value, which fails just as surely.
    const message = body.error.message ?? '';
    if (/insufficient funds/i.test(message)) return [{ status: 'reverted', source, revertReason: "insufficient funds: the account can't cover the value it sends", transfers: [], limited: true, refused: true }];
    if (!/revert/i.test(message) && !body.error.data) throw new Error(`eth_call failed: ${message}`);
    const reason = decodeRevert(body.error.data) ?? (message.replace(/^execution reverted:?\s*/i, '') || undefined);
    return [{ status: 'reverted', source, revertReason: reason, transfers: [], limited: true }];
  }

  /**
   * Re-runs the calls in one simulated block with view calls around them, reading the actual state:
   * - the senders' balances of every token their Transfer logs mention or the calls name, before the first call and
   *   after each one, so amounts are what balances do (share-based tokens round; WETH-style wrappers emit Deposit and
   *   Withdrawal rather than Transfer, which logs alone miss);
   * - every permission the senders granted so far, after each call (many tokens spend allowances without an event).
   * The reads come from the zero address, so they don't move the senders' nonces, and are made as static calls, so
   * they can't change what the calls after them do (packReads). If the re-run's outcomes differ
   * from the first (the state moved on), the event-based values stand.
   *
   * BNB Chain's public node (reth-bsc) splits the block's gas evenly among the calls that set none: 22
   * such calls got 3.2 million each of a 70 million block, and the seventy-odd reads around a swap got about a
   * million each, which one token's balanceOf (1.37 million gas: Open Genesis, on BNB Chain) ran out of, so its
   * misleading events stood (they netted to one unit where the sender's balance went down by 4.56e18). Reads of a
   * token the logs show moving for a sender that fail, and a re-run whose outcomes differ, are asked again in a lean
   * pass (leanReads).
   */
  /** (`fitted`: the earlier transactions on the gas the run gave them, where the node wouldn't take their own: fitGas.) */
  private async readState(url: string, reqs: SimulationRequest[], parsed: SimulationResult[], tag = this.at(reqs[0].chainId, reqs).tag, fitted?: SimulationRequest[]) {
    const owners = [...new Set(reqs.map(r => (r.account ?? r.from).toLowerCase()))];
    const touched = new Map<string, SimulatedApproval>();
    const after: SimulatedApproval[][] = [];
    const unconfirmed = new Set<SimulatedApproval>(); // named approvals: kept only if the state read confirms them
    parsed.forEach((r, i) => {
      // A call that sets a permission by name is listed even if its token emits no Approval event.
      const named = r.status === 'success' ? namedApproval(reqs[i], (reqs[i].account ?? reqs[i].from).toLowerCase(), r.approvals ?? []) : undefined;
      if (named && !(r.approvals ?? []).some(a => approvalKey(a) === approvalKey(named))) { (r.approvals ??= []).push(named); unconfirmed.add(named); }
      for (const a of r.approvals ?? []) if (owners.includes(a.owner)) touched.set(approvalKey(a), a);
      after.push([...touched.values()].slice(0, 24));
    });
    // Tokens: from the senders' Transfer logs, then the ones the calls name, then the chain's well-known ones.
    const skip = (a: string) => owners.includes(a) || /^0x0{40}$/.test(a) || BigInt(a) < 0x10000n || a === NATIVE_PSEUDO_TOKEN || a === NATIVE_LOG_ADDRESS;
    const nftCollections = new Set(parsed.flatMap(r => (r.nftTransfers ?? []).map(t => t.collection)));
    const logged = parsed.flatMap(r => r.transfers.filter(t => t.asset !== 'native' && (owners.includes(t.from) || owners.includes(t.to))).map(t => t.asset));
    const named = reqs.flatMap(r => [...(r.watch ?? []), ...(r.to ? [r.to] : []), ...calldataCandidates(r.data).addresses]).map(a => a.toLowerCase());
    const tokens = [...new Set([...logged, ...named, ...builtinTokens(reqs[0].chainId).map(t => t.address.toLowerCase())])].filter(a => !skip(a) && !nftCollections.has(a)).slice(0, 48);
    const calls: SimCall[] = [];
    // (More reads than a pass asks for, READS_MOST: none is built, and the lean pass is asked, below.)
    const tooMany = (reqs.length + 1) * owners.length * (tokens.length + 1) + tokens.length > READS_MOST;
    const balanceReads = () => (tooMany ? [] : owners.flatMap(o => tokens.map(t => { calls.push({ from: READER, to: t, data: `0x70a08231${o.slice(2).padStart(64, '0')}` }); return { owner: o, token: t, index: calls.length - 1 }; })));
    // ERC-721 contracts count NFTs in balanceOf: those are shown per token ID instead.
    const nftChecks = tooMany ? [] : tokens.map(t => { calls.push({ from: READER, to: t, data: `0x01ffc9a780ac58cd${'00'.repeat(28)}` }); return calls.length - 1; });
    // The native coin too (Multicall3's getEthBalance): what moves it without a call isn't always logged. OP
    // Mainnet's, Base's and BNB Chain's nodes log no transfer for a SELFDESTRUCT (2026-11-12), so neither a payout
    // to a sender nor an account delegated (EIP-7702) to code that selfdestructs, its whole balance gone, showed.
    const nativeReads = () => (tooMany ? [] : owners.map(o => { calls.push({ from: READER, to: MULTICALL3, data: `0x4d2301cc${o.slice(2).padStart(64, '0')}` }); return calls.length - 1; }));
    const natives: number[][] = [nativeReads()];
    const balances: { owner: string; token: string; index: number }[][] = [balanceReads()];
    const reads: { call: number; approval: SimulatedApproval; index: number }[] = [];
    const callIndex: number[] = [];
    const fields = await Promise.all(this.warmed(reqs).map(simulationFields));
    reqs.forEach((req, i) => {
      calls.push({ from: req.from, ...(req.to && { to: req.to }), data: req.data, value: '0x' + req.value.toString(16), ...fields[i] });
      callIndex.push(calls.length - 1);
      for (const a of after[i]) { reads.push({ call: i, approval: a, index: calls.length }); calls.push({ from: READER, to: a.emitter, data: stateCall(a) }); }
      natives.push(nativeReads());
      balances.push(balanceReads());
    });
    const stateOverrides = await simulateV1Overrides(reqs, this.stateOf(reqs));
    const blockOverrides = await this.blockOverrides(url, reqs);
    const before = await this.before(reqs[0].chainId, reqs, fitted);
    // The native coin: what the balance moved beyond the logged transfers, and beyond the gas a priced run's sender
    // paid, is added as a transfer of its own, the logged ones kept for whom they name. Not for a blob call (its blob
    // gas is paid too), nor the block's fee recipient (paid the tips).
    // Whether the node took that gas from the sender, its answer says. Every node did, exactly the gas used at the
    // call's price (2026-11-12; an EIP-7702 call's too as priceFields prices it, 2026-11-15), and it was taken as
    // paid, until Base's public node (reth, base/v1.7.0; 2026-12-10) stopped charging a call it isn't asked to
    // validate: the sender's balance came back as the logged transfers left it, and with the fee counted as paid
    // every preview on Base showed its sender receiving what the gas costs (a wrap of 1 wei: "ETH in 166688016523").
    // So a balance that moved by the logged transfers less the fee says the node charged it, and one that moved by
    // the logged transfers alone that it didn't. One that moved otherwise (coin that came or went unlogged besides,
    // as a SELFDESTRUCT's does on some nodes) doesn't say: the node is asked with a call of this file's own
    // (takesGas), and where that doesn't say either it is read as the request's other calls said, else as charged.
    // (It was read as the request's other calls said, else as a call's answer last said of the chain, else as
    // charged. Both are the request's to steer, review found on 2026-12-11: on a node that takes no gas and with
    // nothing yet said of it, a contract that pays the sender 1 wei unlogged has the answer not say, and the preview
    // showed the fee coming in with the wei, 0.536030000000000001 ETH at a tip the request names; and on a node that
    // charges, a call that pays its sender back the fee to the wei read as a node that doesn't, for the next
    // sender's preview too.)
    const recipient = blockOverrides?.feeRecipient?.toLowerCase();
    let charges: boolean | undefined;
    const unsure: ((paid: boolean) => void)[] = [];
    const settle = async () => {
      if (!unsure.length) return;
      const priced = reqs.find(r => r.gasPrice !== undefined)!;
      const taken = await this.takesGas(url, tag, priced, blockOverrides);
      for (const add of unsure.splice(0)) add(taken ?? charges ?? true);
    };
    // (Whether the owner's native transfers now add up to what its balance did: a call that read it, its readAssets.)
    const unloggedNative = (p: SimulationResult, i: number, owner: string, x: bigint, y: bigint, gasUsed = p.gasUsed): boolean => {
      if (reqs[i].blobVersionedHashes?.length || owner === recipient) return false;
      const fee = reqs[i].gasPrice !== undefined && reqs[i].from.toLowerCase() === owner ? (gasUsed ?? 0n) * reqs[i].gasPrice! : 0n;
      const logged = p.transfers.reduce((sum, t) => t.asset !== 'native' ? sum : sum + (t.to === owner ? t.raw : 0n) - (t.from === owner ? t.raw : 0n), 0n);
      const moved = y - x - logged, says = fee === 0n ? undefined : moved === -fee ? true : moved === 0n ? false : undefined;
      // (Elsewhere, too, for an account that isn't the call's sender, a UserOperation's: its call's target is the
      // EntryPoint, and what the account pays the EntryPoint is for the operation's preview to tell apart, its
      // prefund from its deposits: withoutGas, in src/erc4337-sim.ts.)
      const to = (reqs[i].to ?? READER).toLowerCase(), target = to === owner || owner !== reqs[i].from.toLowerCase() || owners.includes(to) ? ELSEWHERE : to;
      const add = (paid: boolean) => {
        const unlogged = moved + (paid ? fee : 0n);
        if (unlogged < 0n) p.transfers.push({ asset: 'native', from: owner, to: target, raw: -unlogged });
        else if (unlogged > 0n) p.transfers.push({ asset: 'native', from: target, to: owner, raw: unlogged });
      };
      if (fee === 0n) add(true);
      else if (says === undefined) unsure.push(add);
      else { charges ??= says; add(says); }
      return true;
    };
    // (The reads between calls go packed, as static calls: packReads.)
    const pack = packReads(calls, PACKED_READS.has(reqs[0].chainId));
    const sentOverrides = { ...stateOverrides, [VIEW_READER]: { code: VIEW_READER_CODE } };
    // (`roomier`: the block's gas limit raised by what the reads use, where the node refused it for its gas: below.)
    const ask = (roomier?: Record<string, string>) => this.post(url, 'eth_simulateV1', [{ blockStateCalls: [{ calls: [...before, ...pack.calls], ...((roomier ?? blockOverrides) && { blockOverrides: roomier ?? blockOverrides }), stateOverrides: sentOverrides }], validation: false }, tag]);
    // (A public node that rate-limits for longer than post's quick retries, as Arbitrum One's does GitHub's runners:
    // asked once more after a pause, since without these reads the amounts are only the events'. It says so in an
    // error or with HTTP 429, which post throws once its own retries are spent. Once only: a preview waits on it.)
    const busy = (m?: string) => !!m && (RATE_LIMITED.test(m) || /HTTP 429/.test(m));
    // (A request the node's gateway refuses for its size is an answer too: the lean pass is asked instead, below.)
    const patiently = () => ask().catch((e: Error) => { if (busy(e.message) || TOO_LARGE.test(e.message)) return { error: { message: e.message } }; throw e; });
    let reply = tooMany ? { error: { message: TOO_MANY_READS } } : await patiently();
    if (busy(reply.error?.message)) { await new Promise(r => setTimeout(r, 3000)); reply = await patiently(); }
    // The node refuses a call where the block's gas used so far and the call's own limit pass the block's limit
    // (go-ethereum's simulation), and the reads before a replayed transaction use gas its block didn't: in a full
    // block its own limit no longer fits (OP Mainnet, 2026-11-18: "Block gas limit exceeded by the block's
    // transactions", 9 replays of 80). Asked again with the limit raised by the reads' gas: only GASLIMIT reads it,
    // and a call that went otherwise than in the run (its status or gas) has its reads asked again apart (below).
    if (/block gas limit exceeded/i.test(reply.error?.message ?? '') && before.length) {
      // (The simulated block's limit is its base block's, unless the replay names its own header.)
      const limit = reqs[0]?.at?.header.gasLimit ?? await this.post(url, 'eth_getBlockByNumber', [tag, false]).then(b => BigInt((b.result as { gasLimit: string }).gasLimit), () => undefined);
      const reads = BigInt(calls.length - callIndex.length);
      if (limit !== undefined) reply = await ask({ ...blockOverrides, gasLimit: `0x${(limit + reads * READ_GAS_ROOM).toString(16)}` }).catch((e: Error) => ({ error: { message: e.message } }));
    }
    const body = reply as { result?: { calls: RawCallResult[] }[] };
    const answered = body.result?.[0]?.calls?.slice(before.length), out = answered && pack.expand(answered);
    // Where the re-run didn't run, or didn't go the same way (its reads would describe a different execution), the
    // tokens the logs name are asked again in a lean pass (leanReads). On a node that splits the block's gas among
    // the calls that set none, a call that set none may have run short among the reads, and a batch's thousands of
    // reads can leave each less than a call's 21,000 ("intrinsic gas too low": BNB Chain's node, for 3,897 calls).
    // A call that set no gas must also have used the same gas: on such a node it can succeed on its share and still
    // have gone another way (an aggregator that catches a sub-swap running out).
    const differs = (ci: number, i: number) => (out![ci].status === '0x1') !== (parsed[i].status === 'success')
      || (reqs[i].gas === undefined && parsed[i].gasUsed !== undefined && BigInt(out![ci].gasUsed) !== parsed[i].gasUsed);
    // So is a pass the node's gateway refused for its size (TOO_LARGE), and one whose reads' gas, with the calls' own
    // limits, the node still counts past the block's ("Block gas limit exceeded", with no room made above or not
    // enough). A batch of many requests from as many senders, as a block's transactions replayed one after another
    // are, reads every sender's balance of every token between every two of them: 3,156 calls and more were refused
    // for the block's gas and 6,096 (1.15 MB) and more for their size. (Base and OP Mainnet's public nodes,
    // 2026-12-11: of 270 transactions replayed up to 60 deep in their blocks, the balances of 54 went unread for the
    // size and of 12 for the gas. In Base's block 68938010, 20 transactions up to index 40: 12 unread before and 8
    // with this, the lean passes of 611 to 1,184 calls answered and those of 1,359 and more refused for the block's
    // gas in their turn; a median 0.4 seconds a transaction for 8.6, the refused request asked once for five times.)
    const refusal = (body as { error?: { message?: string } }).error?.message ?? '';
    const starved = !out || out.length !== calls.length ? tooMany || /intrinsic gas too low|block gas limit exceeded/i.test(refusal) || TOO_LARGE.test(refusal)
      : callIndex.some(differs) ? reqs.some(r => r.gas === undefined) : undefined;
    if (starved !== undefined) {
      // (The native coin too, as below. And a whole UserOperation's EntryPoint: its request, run for the account from
      // a bundler, watches its target, whose balanceOf is the account's deposit, which no event says the change of and
      // the operation's preview counts as the account's coin: withoutGas, in src/erc4337-sim.ts.)
      const deposits = reqs.filter(r => r.account && r.account.toLowerCase() !== r.from.toLowerCase() && r.to && r.watch?.some(w => w.toLowerCase() === r.to!.toLowerCase())).map(r => r.to!.toLowerCase());
      const pairs = owners.flatMap(owner => [...[...new Set([...logged, ...deposits])].filter(t => !skip(t) && !nftCollections.has(t)), 'native'].map(token => ({ owner, token })));
      const again = starved && pairs.length ? await this.leanReads(url, reqs, parsed, pairs, tag, fitted).catch(() => undefined) : undefined;
      if (!again) {
        if (!out) { const why = (body as { error?: { message?: string } }).error?.message ?? 'no answer'; for (const p of parsed) p.stateReadError = why; }
        return;
      }
      parsed.forEach((p, i) => {
        if (p.status !== 'success') return;
        const own = (reqs[i].account ?? reqs[i].from).toLowerCase(), readAssets: string[] = [];
        for (const { owner, token } of pairs) {
          const x = again.get(`${i}:${owner}:${token}`), y = again.get(`${i + 1}:${owner}:${token}`);
          if (x === undefined || y === undefined) continue;
          if (token === 'native') { if (unloggedNative(p, i, owner, x, y) && owner === own) readAssets.push(token); continue; }
          if (owner === own) readAssets.push(token);
          const to = (reqs[i].to ?? READER).toLowerCase(), target = to === owner || owners.includes(to) ? ELSEWHERE : to;
          p.transfers = p.transfers.filter(t => t.asset !== token || (t.from !== owner && t.to !== owner));
          if (y < x) p.transfers.push({ asset: token, from: owner, to: target, raw: x - y });
          else if (y > x) p.transfers.push({ asset: token, from: target, to: owner, raw: y - x });
        }
        p.balancesRead = true;
        p.readAssets = readAssets;
      });
      await settle();
      return;
    }
    if (!out) return;
    for (const { call, approval, index } of reads) {
      const r = out[index];
      if (r.status !== '0x1') continue; // non-standard token: keep the event value
      const state = decodeState(approval, r.returnData);
      if (state) { (parsed[call].approvalState ??= []).push(state); unconfirmed.delete(approval); }
    }
    for (const p of parsed) if (p.approvals) p.approvals = p.approvals.filter(a => !unconfirmed.has(a));
    const word = (r: RawCallResult | undefined) => r && r.status === '0x1' && r.returnData.length >= 66 ? BigInt(r.returnData.slice(0, 66)) : undefined;
    const isNft = new Set(tokens.filter((_, j) => word(out[nftChecks[j]]) === 1n));
    // Reads that failed (reverted, as one that runs out of gas does) for a token the logs show moving for its owner:
    // asked again on their own (leanReads). One that answered nothing is a token without balanceOf, and stays so.
    const movedFor = new Set(parsed.flatMap(r => r.transfers.flatMap(t => [`${t.from}:${t.asset}`, `${t.to}:${t.asset}`])));
    const failed = balances[0].filter((b, j) => !isNft.has(b.token) && movedFor.has(`${b.owner}:${b.token}`) && balances.some(at => out[at[j].index].status !== '0x1'));
    const again = failed.length ? await this.leanReads(url, reqs, parsed, failed.map(b => ({ owner: b.owner, token: b.token })), tag).catch(() => undefined) : undefined;
    const read = (at: number, j: number) => again?.get(`${at}:${balances[at][j].owner}:${balances[at][j].token}`) ?? word(out[balances[at][j].index]);
    parsed.forEach((p, i) => {
      if (p.status !== 'success') return;
      const own = (reqs[i].account ?? reqs[i].from).toLowerCase(), readAssets: string[] = [];
      for (const [j, b] of balances[i + 1].entries()) {
        if (isNft.has(b.token)) continue;
        const x = read(i, j), y = read(i + 1, j);
        if (x === undefined || y === undefined) continue; // balanceOf unreadable: keep the logs
        if (b.owner === own) readAssets.push(b.token);
        // The balance difference replaces whatever the logs said about this token and owner.
        // A call to the account itself (an EIP-7702 account running its own batch) moved the tokens elsewhere. And
        // so did a call to another account whose balances are read here (a Safe its owner sends a transaction to,
        // both read): that account's own change is what its own reads say, and it isn't named as where this one's
        // went. (A Safe transaction that had the Safe pull 1,140 USDC from its owner and repay a loan with them
        // showed the Safe receiving 1,140 USDC, its balance unchanged: Arbitrum One, 2026-11-23.)
        const to = (reqs[i].to ?? READER).toLowerCase(), target = to === b.owner || owners.includes(to) ? ELSEWHERE : to;
        p.transfers = p.transfers.filter(t => t.asset !== b.token || (t.from !== b.owner && t.to !== b.owner));
        if (y < x) p.transfers.push({ asset: b.token, from: b.owner, to: target, raw: x - y });
        else if (y > x) p.transfers.push({ asset: b.token, from: target, to: b.owner, raw: y - x });
      }
      // The native coin (unloggedNative).
      owners.forEach((owner, j) => {
        const x = word(out[natives[i][j]]), y = word(out[natives[i + 1][j]]);
        if (x !== undefined && y !== undefined && unloggedNative(p, i, owner, x, y, BigInt(out[callIndex[i]].gasUsed)) && owner === own) readAssets.push('native');
      });
      p.balancesRead = true;
      p.readAssets = readAssets;
    });
    await settle();
  }

  /**
   * Balance reads asked again on their own (readState): the calls as before, with the given owners' balances of the
   * given tokens read before the first and after each, and nothing else. Each call is given its own gas (what it set,
   * else what it used and half as much again and 100,000, or its gasFloor if more), so a node that splits the block's gas among the calls that
   * set none (BNB Chain's) gives the few reads a large share. Every call must come out as it did the first time: the same
   * outcome and the same gas used, or nothing is read. The values by `${callsBefore}:${owner}:${token}`.
   */
  private async leanReads(url: string, reqs: SimulationRequest[], parsed: SimulationResult[], pairs: { owner: string; token: string }[], tag: string, fitted?: SimulationRequest[]): Promise<Map<string, bigint> | undefined> {
    const max = (a: bigint, b: bigint) => (a > b ? a : b);
    if ((reqs.length + 1) * pairs.length > READS_MOST) return undefined;
    const calls: SimCall[] = [], where: { key: string; index: number }[] = [], callIndex: number[] = [];
    const reads = (at: number) => { for (const { owner, token } of pairs) { where.push({ key: `${at}:${owner}:${token}`, index: calls.length }); calls.push(token === 'native' ? { from: READER, to: MULTICALL3, data: `0x4d2301cc${owner.slice(2).padStart(64, '0')}` } : { from: READER, to: token, data: `0x70a08231${owner.slice(2).padStart(64, '0')}` }); } };
    const fields = await Promise.all(this.warmed(reqs).map(simulationFields));
    reads(0);
    reqs.forEach((req, i) => {
      const used = parsed[i].gasUsed;
      if (req.gas === undefined && used === undefined) throw new Error('no gas to give the call');
      callIndex.push(calls.length);
      calls.push({ from: req.from, ...(req.to && { to: req.to }), data: req.data, value: '0x' + req.value.toString(16), ...fields[i], ...(req.gas === undefined && { gas: `0x${max(used! * 3n / 2n + 100_000n, req.gasFloor ?? 0n).toString(16)}` }) });
      reads(i + 1);
    });
    const stateOverrides = await simulateV1Overrides(reqs, this.stateOf(reqs));
    const blockOverrides = await this.blockOverrides(url, reqs);
    const before = await this.before(reqs[0].chainId, reqs, fitted);
    const pack = packReads(calls, PACKED_READS.has(reqs[0].chainId));
    const sentOverrides = { ...stateOverrides, [VIEW_READER]: { code: VIEW_READER_CODE } };
    const body = await this.post(url, 'eth_simulateV1', [{ blockStateCalls: [{ calls: [...before, ...pack.calls], ...(blockOverrides && { blockOverrides }), stateOverrides: sentOverrides }], validation: false }, tag]) as { result?: { calls: RawCallResult[] }[] };
    const answered = body.result?.[0]?.calls?.slice(before.length), out = answered && pack.expand(answered);
    if (!out || out.length !== calls.length) return undefined;
    if (callIndex.some((ci, i) => (out[ci].status === '0x1') !== (parsed[i].status === 'success') || (parsed[i].gasUsed !== undefined && BigInt(out[ci].gasUsed) !== parsed[i].gasUsed))) return undefined;
    const values = new Map<string, bigint>();
    for (const { key, index } of where) { const r = out[index]; if (r.status === '0x1' && r.returnData.length >= 66) values.set(key, BigInt(r.returnData.slice(0, 66))); }
    return values;
  }
}

/**
 * A reader for views, several static calls in one: ForkSimulator's runOnNode places it for the reads around a call
 * the chain's node runs, and readState for its reads on a node that caps the calls it runs (packReads). Its calldata
 * is 192 bytes for each (the address, the length of the calldata, the calldata in 128 bytes); it returns 160 bytes
 * for each: whether the call succeeded, the length of what it returned, and the first 96 bytes of that. Each call
 * gets 10 million gas (VIEW_GAS), as a view of its own did.
 *   PUSH1 0 PUSH1 0 [JUMPDEST DUP1 CALLDATASIZE GT ISZERO PUSH2 0x3c JUMPI
 *   DUP1 PUSH1 0x20 ADD CALLDATALOAD DUP1 DUP3 PUSH1 0x40 ADD CALLDATASIZE CALLDATACOPY
 *   PUSH1 0x60 DUP4 PUSH1 0x40 ADD DUP3 CALLDATASIZE DUP6 CALLDATALOAD PUSH3 10000000 STATICCALL DUP4 MSTORE POP
 *   RETURNDATASIZE DUP3 PUSH1 0x20 ADD MSTORE PUSH1 0xc0 ADD SWAP1 PUSH1 0xa0 ADD SWAP1 PUSH1 4 JUMP]
 *   JUMPDEST POP PUSH1 0 RETURN
 * (Each call's calldata is copied past the answers, at CALLDATASIZE, which is beyond them. No PUSH0.)
 */
export const VIEW_READER = '0x00000000000000000000000000000000ba1a9ce6';
export const VIEW_READER_CODE = '0x600060005b8036111561003c578060200135808260400136376060836040018236853562989680fa8352503d826020015260c0019060a001906004565b506000f3';
/** VIEW_READER's calldata for the views (address, calldata of at most 128 bytes). */
export const viewReads = (views: [string, Hex][]): Hex => `0x${views.map(([to, data]) => `${to.slice(2).toLowerCase().padStart(64, '0')}${((data.length - 2) / 2).toString(16).padStart(64, '0')}${data.slice(2).padEnd(256, '0')}`).join('')}`;
/** VIEW_READER's answer, as the `count` views' own results would have been (their status, and what they returned). */
export function viewResults(c: { status: string; returnData: Hex } | undefined, count: number): { status: string; returnData: Hex; gasUsed: Hex; logs: { address: string; topics: string[]; data: string }[] }[] {
  const out = c?.status === '0x1' ? c.returnData.slice(2) : '';
  return Array.from({ length: count }, (_, k) => {
    const e = out.slice(k * 320, (k + 1) * 320);
    const ok = e.length === 320 && BigInt(`0x${e.slice(0, 64)}`) === 1n, size = ok ? Math.min(Number(BigInt(`0x${e.slice(64, 128)}`)), 96) : 0;
    return { status: ok ? '0x1' : '0x0', returnData: `0x${e.slice(128, 128 + 2 * size)}` as Hex, gasUsed: '0x0', logs: [] };
  });
}

/** Each view in a VIEW_READER call gets this much gas, as a view of its own had (ForkSimulator's VIEW_GAS). */
const READ_GAS = 10_000_000n;
/**
 * Chains whose public node caps the calls in an eth_simulateV1: Arbitrum One's answers one of more than 30 calls,
 * counted across its blocks, with HTTP 429, every time (30 ran, 31 never did, 2026-11-16). readState's reads are
 * three calls a token for one call (its balance before and after, and whether it is an NFT collection), so a call
 * naming twelve tokens more than its own took 51 and lost its reads to ten refusals ("RPC HTTP 429", 19.6 s).
 */
const PACKED_READS = new Set([42161]);
/** How many calls such a node takes in one simulation. */
const CALL_CAP = 30;
/** A call in an eth_simulateV1's block, as readState and leanReads build them. */
type SimCall = { from?: string; to?: string; data?: string; [field: string]: unknown };
/** The address readState's and leanReads' reads come from: it has no nonce to move. */
const READER = '0x0000000000000000000000000000000000000000';
/**
 * The calls of an eth_simulateV1 with each run of reads (calls from READER) packed into one call to VIEW_READER, as
 * static calls, and `expand`, which gives the answer back one result a call, as the calls unpacked would have had it.
 * (A read with calldata over VIEW_READER's 128 bytes stays a call of its own; none of readState's is.)
 *
 * On every chain, not only where the node caps the calls it runs (2026-12-11). A read sent as a call of its own can
 * change state, and it runs in the simulated block before the request's call: code it reached (the call's target is
 * read as a token would be) could note that the zero address had called it and do something else when the request's
 * call came, in that run alone. The run was taken for the same execution by its status (and its gas, where the
 * request names no gas limit), and its balances replaced what the first run's events said: on Ethereum's and Base's
 * public nodes, 1 ETH sent to code that keeps it unless the zero address called first was shown coming back. A
 * static call can't leave anything behind for the call after it. (`gasNamed`: the reader's call names its gas where
 * the block has room for any, Arbitrum One; elsewhere it takes what the node gives a call that names none, as the
 * reads did, so that limits added up don't pass the block's.)
 */
function packReads(calls: SimCall[], gasNamed: boolean): { calls: unknown[]; expand: <T extends { status: string; returnData: Hex }>(out: T[]) => T[] } {
  const packed: unknown[] = [], where: [number, number][] = [], counts = new Map<number, number>();
  const isRead = (c: SimCall) => c.from === READER && !!c.to && (c.data ?? '0x').length <= 2 + 256;
  for (let k = 0; k < calls.length;) {
    if (!isRead(calls[k])) { where.push([packed.length, -1]); packed.push(calls[k]); k++; continue; }
    const views: [string, Hex][] = [];
    while (k < calls.length && isRead(calls[k])) { where.push([packed.length, views.length]); views.push([calls[k].to!, (calls[k].data ?? '0x') as Hex]); k++; }
    counts.set(packed.length, views.length);
    packed.push({ from: READER, to: VIEW_READER, data: viewReads(views), ...(gasNamed && { gas: `0x${(READ_GAS * BigInt(views.length) + 1_000_000n).toString(16)}` }) });
  }
  return {
    calls: packed,
    expand: <T extends { status: string; returnData: Hex }>(out: T[]) => {
      // (An answer not whole stays as short as it was: the caller sees it isn't.)
      if (out.length !== packed.length) return out;
      const views = new Map<number, T[]>();
      return where.map(([p, v]) => {
        if (v < 0) return out[p];
        if (!views.has(p)) views.set(p, viewResults(out[p], counts.get(p)!) as unknown as T[]);
        return views.get(p)![v];
      });
    },
  };
}

/** The permission an approve / increaseAllowance / setApprovalForAll / Permit2 approve call sets, by its arguments. */
export function namedApproval(req: SimulationRequest, from: string, logged: SimulatedApproval[] = []): SimulatedApproval | undefined {
  if (!req.to) return undefined;
  // ERC-721 approve(address,uint256) shares ERC-20's selector: an NFT approval in the logs settles which it was.
  if (logged.some(a => (a.kind === 'erc721' || a.kind === 'operator') && a.token === req.to!.toLowerCase())) return undefined;
  const sel = req.data.slice(0, 10), arg = (n: number) => `0x${req.data.slice(10 + 64 * n + 24, 10 + 64 * (n + 1))}`, num = (n: number) => BigInt(`0x${req.data.slice(10 + 64 * n, 10 + 64 * (n + 1)) || '0'}`);
  const to = req.to.toLowerCase();
  if (req.data.length < 10 + 64 * 2) return undefined;
  if (sel === '0x095ea7b3' || sel === '0x39509351') return { kind: 'erc20', emitter: to, token: to, owner: from, spender: arg(0), amount: num(1) };
  if (sel === '0xa22cb465') return { kind: 'operator', emitter: to, token: to, owner: from, spender: arg(0), approved: num(1) !== 0n };
  if (sel === '0x87517c45' && to === PERMIT2 && req.data.length >= 10 + 64 * 4) return { kind: 'permit2', emitter: to, token: arg(0), owner: from, spender: arg(1), amount: num(2), expiration: Number(num(3)) };
  return undefined;
}

/** One key per permission: an allowance per token and spender, one NFT, or an operator per collection. */
export const approvalKey = (a: SimulatedApproval) => a.kind === 'erc721' ? `erc721:${a.token}:${a.tokenId}` : `${a.kind}:${a.token}:${a.spender}`;

/** The view call that reads a permission's current state (allowance, Permit2 allowance, isApprovedForAll, getApproved). */
export function stateCall(a: SimulatedApproval): Hex {
  if (a.kind === 'erc20') return ('0xdd62ed3e' + encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [a.owner as Hex, a.spender as Hex]).slice(2)) as Hex; // allowance(owner,spender)
  if (a.kind === 'permit2') return ('0x927da105' + encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [a.owner as Hex, a.token as Hex, a.spender as Hex]).slice(2)) as Hex; // Permit2 allowance(owner,token,spender)
  if (a.kind === 'operator') return ('0xe985e9c5' + encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [a.owner as Hex, a.spender as Hex]).slice(2)) as Hex; // isApprovedForAll(owner,operator)
  return ('0x081812fc' + encodeAbiParameters([{ type: 'uint256' }], [a.tokenId ?? 0n]).slice(2)) as Hex; // getApproved(tokenId)
}

export function decodeState(a: SimulatedApproval, data: Hex): SimulatedApproval | null {
  try {
    if (a.kind === 'erc20') return { ...a, amount: decodeAbiParameters([{ type: 'uint256' }], data)[0] };
    if (a.kind === 'permit2') { const [amount, expiration] = decodeAbiParameters([{ type: 'uint160' }, { type: 'uint48' }, { type: 'uint48' }], data); return { ...a, amount, expiration }; }
    if (a.kind === 'operator') return { ...a, approved: decodeAbiParameters([{ type: 'bool' }], data)[0] };
    return { ...a, spender: decodeAbiParameters([{ type: 'address' }], data)[0].toLowerCase() };
  } catch { return null; }
}

/**
 * The most gas a transaction may have on the chains that cap it (src/evm/tx-checks.ts, GAS_CAPPED): a call of a
 * batch that names no limit runs on no more, where the batch is run with a limit for each (withSharedGas).
 */
const TRANSACTION_GAS_CAP = 16_777_216n, CAPPED = new Set([1, 56, 8453, 10]);
/** In a result's source: the local EVM ran it because a call's gas limit is over the cap on an Amsterdam chain (simulate). */
export const OVER_THE_CAP_LOCALLY = "(a gas limit over 16,777,216, which the chain's node simulates otherwise)";

/** In a result's source: the local EVM's run is given on a chain whose node simulates, because code looked at a stand-in in it (RpcSimulator's inspection). */
export const INSPECTED_LOCALLY = "(code in these calls looked at a stand-in of the simulation's, which the chain's node shows it)";

type Log = { address: string; topics: string[]; data: string };
const topicAddress = (t: string) => '0x' + t.slice(26).toLowerCase();
const isWords = (data: string, n: number) => new RegExp(`^0x[0-9a-fA-F]{${64 * n}}$`).test(data);
const isEmpty = (data: string) => data === '0x' || data === '';

/**
 * A node's word for a call that stopped on the INVALID opcode (0xfe), as a reason: geth's "invalid opcode: INVALID",
 * reth's "EVM error: InvalidFEOpcode". It is how a contract compiled before Solidity 0.8 fails a check of its own
 * (assert: Tether's USDT, on a transfer of more than is held), and it takes all the gas the call was given. Not an
 * opcode the chain doesn't have (geth's "opcode 0x5f not defined", reth's "OpcodeNotFound"), which is another
 * matter: that and every other message as they are.
 */
export function faultReason(message: string | undefined): string | undefined {
  return message && /invalid ?fe ?opcode|invalid opcode: invalid\b|opcode 0xfe not defined/i.test(message) ? "the contract stopped on a failed check of its own (an invalid opcode, an older contract's assert: it gives no reason, and takes all the gas the call was given)" : message;
}

/**
 * Whether a node's result for a call is its word for a sender that can't cover the value the call sends: the call
 * run and failed on that, where a node otherwise refuses the request ("insufficient funds for gas * price + value",
 * error -38014). Base's public node (reth, base/v1.7.0) was found answering so on 2026-12-11: status 0x0, 21,000
 * gas, "EVM error: OutOfFunds", for a transfer of 1 ETH from an account holding none, which Ethereum's, OP
 * Mainnet's, Arbitrum's, Polygon's, BNB Chain's and Sepolia's nodes refused the same day. (It takes no gas from a
 * simulated sender either: unloggedNative.) The network takes no such transaction, and the preview had it mined and
 * failing: "The transaction is expected to fail: EVM error: OutOfFunds. You would still pay the network fee", and
 * in a batch "the wallet may still carry out the other calls" with the first told as a call that fails.
 *
 * Only the node's own halt of the outermost call: a call inside that can't pay returns nothing to its caller and
 * the transaction goes on, and a contract that reverts with those words has data to show (and "execution
 * reverted" before them), which this has none of.
 */
export function unfunded(r: { status: string; returnData?: string; error?: { message?: string; data?: string } }): boolean {
  return r.status !== '0x1' && /^(EVM error: )?OutOfFunds$/i.test((r.error?.message ?? '').trim()) && isEmpty(r.error?.data ?? r.returnData ?? '0x');
}

/** A node's refusal that says why the transaction can't run at all, worded for the preview; null for other errors. */
export function rejection(message: string, request?: { value: bigint; gasPrice?: bigint; gas?: bigint }): string | null {
  // (At a price, what the account can't cover is the fee too, or the fee alone.)
  if (/insufficient funds/i.test(message)) return request?.gasPrice ? `insufficient funds: the account can't cover ${request.value > 0n ? 'the value it sends and the network fee' : 'the network fee'} at the price it was run at` : "insufficient funds: the account can't cover the value it sends";
  if (/intrinsic gas too low/i.test(message)) return 'out of gas: the gas limit is below the minimum any transaction with this calldata needs';
  // (Of a transaction alone that names its gas limit: geth and reth say "Block gas limit exceeded by the block's
  // transactions", bor "block gas limit reached: remaining: 160000000, required: 1000000000". It was "could not be
  // simulated", with nothing said on a chain that has no cap on a transaction's gas to warn of.)
  if (request?.gas !== undefined && OVER_BLOCK.test(message)) return `gas limit too high: the gas limit (${request.gas.toLocaleString('en-US')}) is more than a block holds here, so no block can include the transaction`;
  return null;
}

/** Fungible transfers only (ERC-20 and, with traceTransfers, native). */
export function parseTransfers(logs: Log[]): SimulatedTransfer[] {
  return parseLogs(logs).transfers;
}

/**
 * Reads transfers and approvals from simulated logs. The emitting contract is taken from the log itself, so a
 * contract can't fake events for another token; Permit2 events are only read from the canonical Permit2.
 */
export function parseLogs(logs: Log[]): { transfers: SimulatedTransfer[]; nftTransfers: SimulatedNftTransfer[]; approvals: SimulatedApproval[]; coreActions?: { user: string; data: string }[] } {
  const transfers: SimulatedTransfer[] = [], nftTransfers: SimulatedNftTransfer[] = [], approvals: SimulatedApproval[] = [], coreActions: { user: string; data: string }[] = [];
  // A chain that logs native transfers itself (EIP-7708): those are the record, and a pseudo-log beside one would count it twice.
  const chainLogsNative = logs.some(l => l.address.toLowerCase() === NATIVE_LOG_ADDRESS);
  for (const log of logs) {
    const address = log.address.toLowerCase();
    const [topic0, t1, t2, t3] = log.topics.map(t => t.toLowerCase());
    const n = log.topics.length;
    if (address === NATIVE_PSEUDO_TOKEN && chainLogsNative) continue;
    if (topic0 === TRANSFER_TOPIC) {
      // ERC-20: 3 topics + amount; ERC-721: 4 topics (tokenId indexed), no data.
      if (n === 3 && isWords(log.data, 1)) transfers.push({ asset: address === NATIVE_PSEUDO_TOKEN || address === NATIVE_LOG_ADDRESS ? 'native' : address, from: topicAddress(t1), to: topicAddress(t2), raw: BigInt(log.data) });
      else if (n === 4 && isEmpty(log.data)) nftTransfers.push({ standard: 'erc721', collection: address, from: topicAddress(t1), to: topicAddress(t2), tokenId: BigInt(t3), amount: 1n });
    } else if (topic0 === TRANSFER_SINGLE_TOPIC && n === 4 && isWords(log.data, 2)) {
      nftTransfers.push({ standard: 'erc1155', collection: address, from: topicAddress(t2), to: topicAddress(t3), tokenId: BigInt('0x' + log.data.slice(2, 66)), amount: BigInt('0x' + log.data.slice(66)) });
    } else if (topic0 === TRANSFER_BATCH_TOPIC && n === 4) {
      try {
        const [ids, values] = decodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], log.data as Hex);
        if (ids.length === values.length) ids.forEach((id, i) => nftTransfers.push({ standard: 'erc1155', collection: address, from: topicAddress(t2), to: topicAddress(t3), tokenId: id, amount: values[i] }));
      } catch { /* malformed */ }
    } else if ((topic0 === DEPOSIT_TOPIC || topic0 === WITHDRAWAL_TOPIC) && n === 2 && isWords(log.data, 1) && WRAPPED_NATIVE.has(address)) {
      // A wrap (the token minted to dst) or an unwrap (burnt from src); the native coin moves as a transfer of its own.
      transfers.push(topic0 === DEPOSIT_TOPIC ? { asset: address, from: ZERO_ADDRESS, to: topicAddress(t1), raw: BigInt(log.data) } : { asset: address, from: topicAddress(t1), to: ZERO_ADDRESS, raw: BigInt(log.data) });
    } else if (topic0 === APPROVAL_TOPIC) {
      if (n === 3 && isWords(log.data, 1)) approvals.push({ kind: 'erc20', emitter: address, token: address, owner: topicAddress(t1), spender: topicAddress(t2), amount: BigInt(log.data) });
      else if (n === 4 && isEmpty(log.data)) approvals.push({ kind: 'erc721', emitter: address, token: address, owner: topicAddress(t1), spender: topicAddress(t2), tokenId: BigInt(t3) });
    } else if (topic0 === APPROVAL_FOR_ALL_TOPIC && n === 3 && isWords(log.data, 1)) {
      approvals.push({ kind: 'operator', emitter: address, token: address, owner: topicAddress(t1), spender: topicAddress(t2), approved: BigInt(log.data) !== 0n });
    } else if (address === PERMIT2 && n === 4 && (topic0 === PERMIT2_APPROVAL_TOPIC || topic0 === PERMIT2_PERMIT_TOPIC || topic0 === PERMIT2_LOCKDOWN_TOPIC)) {
      const base = { kind: 'permit2' as const, emitter: address, owner: topicAddress(t1), token: topicAddress(t2), spender: topicAddress(t3) };
      if (topic0 === PERMIT2_LOCKDOWN_TOPIC) approvals.push({ ...base, amount: 0n });
      else if (isWords(log.data, topic0 === PERMIT2_PERMIT_TOPIC ? 3 : 2)) approvals.push({ ...base, amount: BigInt('0x' + log.data.slice(2, 66)), expiration: Number(BigInt('0x' + log.data.slice(66, 130))) });
    } else if (address === CORE_WRITER && topic0 === RAW_ACTION_TOPIC && n === 2) {
      try { coreActions.push({ user: topicAddress(t1), data: decodeAbiParameters([{ type: 'bytes' }], log.data as Hex)[0] }); } catch { /* malformed */ }
    }
  }
  return { transfers, nftTransfers, approvals, ...(coreActions.length && { coreActions }) };
}

const ERRORS = parseAbi(['error Error(string message)', 'error Panic(uint256 code)']);

export function decodeRevert(data: Hex | undefined): string | undefined {
  if (!data || data === '0x') return undefined;
  try {
    const decoded = decodeErrorResult({ abi: ERRORS, data });
    return decoded.errorName === 'Error' ? String(decoded.args[0]) : `Panic(0x${(decoded.args[0] as bigint).toString(16)})`;
  } catch {
    return knownError(data) ?? `custom error ${data.slice(0, 10)}`;
  }
}

/** RpcSimulator's own words where the node didn't run the transactions before the requests (a replay's earlier ones). */
const EARLIER_FAILED = /the chain's node (couldn't|won't) run the \d+ transactions? before/;
/** A node's words for a call the network wouldn't take as it stands, which it refuses a whole batch for. */
export const REFUSAL = /insufficient funds|intrinsic gas too low/i;
/** A node's words for gas limits a block doesn't hold: one transaction's, or those of a batch's calls together. */
export const OVER_BLOCK = /block gas limit (exceeded|reached)|exceeds block gas limit/i;
/**
 * Whether a node's failure is about transactions that aren't the requests' own: RpcSimulator's words for the
 * transactions run before them, or a refusal naming an account none of them is sent from (geth says whose funds fall
 * short: "insufficient funds for gas * price + value: address 0x… have … want …"). A block's earlier transaction that
 * can't pay as the simulation has it makes the node refuse the lot, and that is no call's refusal: two approvals
 * replayed behind one were each shown "the account can't cover the value it sends".
 */
function aboutOthers(message: string, reqs: SimulationRequest[]): boolean {
  if (EARLIER_FAILED.test(message)) return true;
  const whose = /\baddress (0x[0-9a-fA-F]{40})\b/.exec(message)?.[1].toLowerCase();
  return !!whose && !reqs.some(r => r.from.toLowerCase() === whose);
}
/**
 * Whether a node's failure of a batch is its refusal of calls the network wouldn't take, which withoutRefused finds:
 * the reason it starts from, and whether it is a gas limit (a call may name one no block holds; the node says the
 * same where the calls' limits together pass a block's, which is no call's fault and isn't found).
 */
export function batchRefusal(message: string, reqs: SimulationRequest[]): { first: string; overBlock: boolean } | null {
  // Not a failure of the transactions run before the batch (a replay's block): the node's words are in that message
  // too, and are about its allowance for one simulation, which they used up, not about a call of the batch. A batch
  // mined 671st in its block, behind 56.9 million gas of transactions on a node that allows 50, was shown with its
  // first call "out of gas: the gas limit is below the minimum any transaction with this calldata needs".
  if (aboutOthers(message, reqs)) return null;
  if (REFUSAL.test(message)) { const first = rejection(message); return first ? { first, overBlock: false } : null; }
  return OVER_BLOCK.test(message) && reqs.some(r => r.gas !== undefined) ? { first: message, overBlock: true } : null;
}

/**
 * The results of a batch the node refuses as a whole for calls the network wouldn't take: each such call marked
 * refused with the reason, the others as they run in order without it (a transaction that isn't taken changes
 * nothing for those after it). The first refused call is the last of the shortest run from the start that the node
 * refuses: looked for right after the calls known to run (calls refused for one reason come together: an account
 * with no coin sending some in each), then by halving. Then the rest are run, and where the node refuses them again,
 * the next is found the same way, from where the last was.
 *
 * With the results, which calls ran (`live`, their places in the batch), and which weren't looked at (`unknown`):
 * the node is asked REFUSED_TRIES times at most, and a batch with more refused calls than that finds (twelve refused
 * one after another; fewer spread through a long batch) keeps what was found, the calls before the last one found
 * as they ran, and leaves the rest unsaid. (It was three calls at most, and nothing kept past them: a batch of
 * seven calls, four of them sending coin the account hadn't, was "could not be simulated" for all seven, as
 * information.) An unknown call's place in `results` holds no result of its own. Null where the node fails
 * otherwise.
 *
 * A call that names a gas limit no block holds is refused whatever comes before it, and a limit a block holds means
 * any lower does: the calls that name a limit are asked alone first, from the highest down, until one is taken. (A
 * batch of three transfers, the second naming a limit of a thousand million, was "could not be simulated" on
 * Ethereum, BNB Chain and Base.) `overBlock`: gas limits are what the node refused the batch for (batchRefusal);
 * where no call's own is too high then, the limits only pass a block's together, and nothing is found.
 */
export async function withoutRefused(all: SimulationRequest[], simulator: Simulator, first: string, overBlock = false): Promise<{ results: SimulationResult[]; live: number[]; unknown: number[] } | null> {
  let tries = 0;
  /** The calls' results; a reason, where the node refuses them; undefined, where it fails otherwise. */
  const attempt = async (reqs: SimulationRequest[]): Promise<SimulationResult[] | string | undefined> => {
    tries++;
    try {
      const rs = reqs.length === 1 ? [await simulator.simulate(reqs[0])] : await simulator.simulateBatch!(reqs);
      if (!rs || rs.length !== reqs.length || rs.some(r => !r)) return undefined;
      const refused = (rs as SimulationResult[]).find(r => r.refused);
      return refused ? refused.revertReason ?? 'the network refuses it' : rs as SimulationResult[];
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // (Not a failure of the block's earlier transactions, which the node's words for a refusal are in too.)
      return REFUSAL.test(message) && !aboutOthers(message, reqs) ? rejection(message) ?? undefined : undefined;
    }
  };
  const refused = new Map<number, string>();
  let live = all.map((_, i) => i), reason = first, source: string | undefined;
  /** The results of the calls at the start of `live` that are known to run, in order. */
  let good: SimulationResult[] = [];
  const answer = (ran: number[], rs: SimulationResult[], unknown: number[]) => ({ live: ran, unknown, results: all.map((_, i): SimulationResult => (
    refused.has(i) ? { status: 'reverted', source: source ?? "the chain's node", revertReason: refused.get(i)!, transfers: [], limited: true, refused: true }
      : unknown.includes(i) ? { status: 'success', source: source ?? "the chain's node", transfers: [], limited: true } : rs[ran.indexOf(i)])) });
  /** What was found when the tries are spent or the node stops answering: kept, the rest left unsaid. */
  const partial = () => (refused.size ? answer(live.slice(0, good.length), good, live.slice(good.length)) : null);
  // Calls naming a gas limit no block holds, whichever the node complained of first: geth says a call can't be paid
  // for before it adds up the limits, reth the other way round, and a batch with one of each was left unsimulated
  // on the first. (One request more where a call names a limit, which a wallet's batch seldom does.)
  const named = live.filter(i => all[i].gas !== undefined).sort((x, y) => (all[y].gas! > all[x].gas! ? 1 : all[y].gas! < all[x].gas! ? -1 : x - y));
  let last: { gas: bigint; reason: string } | undefined;
  for (const i of named) {
    if (last && last.gas === all[i].gas) { refused.set(i, last.reason); continue; }
    const alone = tries < REFUSED_TRIES ? await attempt([all[i]]) : undefined;
    if (typeof alone !== 'string' || !/^gas limit too high/.test(alone)) break;
    refused.set(i, alone); last = { gas: all[i].gas!, reason: alone };
  }
  if (overBlock && !refused.size) return null;
  if (refused.size) {
    live = live.filter(i => !refused.has(i));
    if (!live.length) return answer([], [], []);
    const rest = await attempt(live.map(i => all[i]));
    if (rest === undefined) return partial();
    if (typeof rest !== 'string') return answer(live, rest, []);
    reason = rest;
  }
  while (live.length) {
    // The shortest run from the start of `live` that the node refuses: longer than what is known to run, and `live`
    // itself at most.
    let lo = good.length + 1, hi = live.length, mid = lo;
    while (lo < hi) {
      if (tries >= REFUSED_TRIES) return partial();
      const r = await attempt(live.slice(0, mid).map(i => all[i]));
      // (A node that stops answering midway, a rate limit, leaves what was found standing: it was all dropped.)
      if (r === undefined) return partial();
      if (typeof r === 'string') { hi = mid; reason = r; } else { lo = mid + 1; good = r; source ??= r[0].source; }
      mid = (lo + hi) >> 1;
    }
    const index = live[lo - 1];
    // (A call found first in line was asked alone on the way, which says more of why: the gas limit it names
    // against what its calldata costs.)
    refused.set(index, reason);
    live = live.filter(i => i !== index);
    if (live.length === good.length) return answer(live, good, []);
    if (tries >= REFUSED_TRIES) return partial();
    const rest = await attempt(live.map(i => all[i]));
    if (rest === undefined) return partial();
    if (typeof rest === 'string') { reason = rest; continue; }
    source ??= rest[0]?.source;
    return answer(live, rest, []);
  }
  return partial();
}
/** How many times withoutRefused asks the node (the three calls it looked for before took up to twenty-one). */
const REFUSED_TRIES = 24;

/** Returns canned results keyed by `${chainId}:${to}:${data}`; for tests and demos. */
export class MockSimulator implements Simulator {
  private fixtures: Map<string, SimulationResult>;
  constructor(fixtures: Record<string, SimulationResult>) {
    this.fixtures = new Map(Object.entries(fixtures).map(([k, v]) => [k.toLowerCase(), v]));
  }
  static key(req: { chainId: number; to: string | null; data: string }): string {
    return `${req.chainId}:${req.to ?? 'create'}:${req.data}`.toLowerCase();
  }
  async simulate(req: SimulationRequest): Promise<SimulationResult | null> {
    return this.fixtures.get(MockSimulator.key(req)) ?? null;
  }
  /** Per-call fixtures, in order; null unless every call has one. */
  async simulateBatch(reqs: SimulationRequest[]): Promise<SimulationResult[] | null> {
    const results = reqs.map(r => this.fixtures.get(MockSimulator.key(r)));
    return results.every(r => r) ? results as SimulationResult[] : null;
  }
  /** The fixtures again, where each carries a trace (Simulator.trace); null otherwise. */
  async trace(reqs: SimulationRequest[]): Promise<SimulationResult[] | null> {
    const results = reqs.map(r => this.fixtures.get(MockSimulator.key(r)));
    return results.every(r => r?.trace) ? results as SimulationResult[] : null;
  }
}
