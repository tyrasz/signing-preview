// npm run accuracy:4337 -- [--chain 1|42161|8453|10|137|56] [--entrypoint 0.6|0.7|0.8|0.9] [--follow 1200 [--backfill 100] | --blocks 100 | --tx 0x…]
//   [--max 30] [--concurrency 1] [--no-prefix] [--out report.json] [--summary-md summary.md] [--strict] [--dump preview.json]
//   [--enable-dummies] (a Kernel operation in enable mode previewed with the SDK's dummy for each signature in it)
//   [--differing dir/] (the row and preview of each operation whose preview differed, to look at once its state is gone)
//   [--sessions] (only bundles carrying a session key's operation, through Rhinestone's SmartSession: a few of many)
//   [--mee-owners] (only bundles carrying an operation whose nonce key is laid out as a Biconomy Nexus account's for its
//   own default validator through MEE: three bytes of MEE's, then mode 0x00 and validator 0)
//
// --concurrency replays that many operations at once (each on its own state; oldest first where the node keeps state
// longer, newest first on Arbitrum, OP Mainnet and Polygon, whose public nodes keep the least), while --follow keeps
// watching for new blocks: on Arbitrum an operation must be replayed within about 30 seconds of its block, on OP
// Mainnet and Polygon within about two minutes (their public nodes keep 64 blocks). --backfill
// first takes the operations of the blocks already behind the head (Ethereum keeps about 128 blocks of state).
// --summary-md appends the results as Markdown (a CI job summary). --strict exits with 1 when an operation's outcome
// differs from its receipt or, for one simulated whole on its block's state, its gas is 5% or more off or its token
// movements differ beyond rounding.
//
// How accurate whole-operation simulation is (src/erc4337-sim.ts), measured against what happened. Recent operations
// of an EntryPoint are rebuilt as the request their owner signed:
//   (an operation in a bundle of several, up to five of them, after the bundle's earlier operations as a handleOps of
//   their own, what they touched warm for it as in the bundle: gas reported apart, as a slot they wrote is still
//   dearer to write again in a transaction of its own);
//   - a SafeOp, for a Safe whose fallback handler is one of the known 4337 modules (src/typed-data/safe.ts);
//   - a session key's operation through Biconomy's K1MeeValidator in simple mode (src/erc4337-sim.ts), as its key
//     signed it: personal_sign (or eth_sign) of the supertransaction's hash in its signature, with the operation and
//     its proof as context.meeOperations (src/supertransaction.ts; the root's other leaves only hashes here); and so
//     an operation an account's own K1MeeValidator validates in simple mode (a Biconomy Nexus account's default
//     validator), as its owner signed it, with the operation's time bounds too;
//   - otherwise, for v0.6 and v0.7, personal_sign of the operation's hash with the operation as context.userOperation;
//   - for v0.8 and v0.9, the PackedUserOperation typed data (an EIP-7702 account's delegate where its marker is).
// Each is previewed on the state the operation met: the parent block, with the block's own header (base fee
// included), after the block's earlier transactions (unless --no-prefix: an earlier transaction can change what a
// paymaster or a token holds, and so the gas and amounts; on Ethereum this turned an operation 10% off into one within
// 0.05%). It is compared with the receipt: the outcome, whether the
// operation ran whole, whether the account accepted the stand-in signature, the gas it paid (UserOperationEvent's
// actualGasCost) and the token movements of the account (and of any other account the preview shows: a Safe it runs a
// transaction on; scripts/userop-tokens.ts). The native coin its calls moved is reported beside them, not judged:
// what the account's balance and EntryPoint deposit together did across the block, plus the gas the deposit paid.
//
// The signer isn't on the chain: it is the account itself for an EIP-7702 account, else whoever the operation's
// real signature recovers to (its last 65 bytes, or a Coinbase Smart Wallet's wrapped one), over the personal_sign
// form or the bare hash, or the account's owner(); tried in turn while the account rejects the stand-in as theirs
// (the first three, then the account itself).
// Public RPCs keep only recent state (Ethereum about 128 blocks, Arbitrum about 30 seconds): --follow replays each
// new block's operations as it arrives. HyperEVM's public RPC serves only the latest state, so it can't be replayed.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { decodeAbiParameters, decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, hashMessage, hashTypedData, keccak256, parseAbi, parseAbiParameters, recoverAddress, type Hex } from 'viem';
import { recoverAuthorizationAddress } from 'viem/utils';
import { previewRequest } from '../src/preview.ts';
import { liveDependencies } from '../src/server.ts';
import type { Dependencies } from '../src/types.ts';
import { NATIVE_LOG_ADDRESS, RpcSimulator } from '../src/simulation.ts';
import { JsonRpcClient } from '../src/rpc.ts';
import { stateBefore, type BlockAt, type RpcHeader } from '../src/block.ts';
import { ForkSimulator } from '../src/fork-simulator.ts';
import { readOperation, userOpHash } from '../src/userop-hash.ts';
import { AMBIRE_IMPLEMENTATION, BULLBIT_IMPLEMENTATION, implementationOf, OKX_FACTORY, OKX_IMPLEMENTATION, ORDINARY_GAS_CAP, SHRINCS_IMPLEMENTATIONS, ecdsaOffsets, K1MEE_VALIDATOR, K1MEE_VALIDATOR_110, k1meeOwnTyped, KERNEL_DEPLOY_SELECTORS, KERNEL_FACTORY_CREATE, kernelEnableSignature, okxDigest, OWNABLE_VALIDATOR, readKernelEnable, smartSessionOf, STUB_SIGNATURE, zeroDevFlag, type KernelEnable } from '../src/erc4337-sim.ts';
import { replayTransaction } from '../src/replay.ts';
import { SUPER_TX_ARRAY_TYPEHASH } from '../src/supertransaction.ts';
import { SAFE_4337_MODULES } from '../src/typed-data/safe.ts';
import { deployedFallbackHandler, safeSetupOf } from '../src/safe-sim.ts';
import type { Preview, SimulationRequest } from '../src/types.ts';
import { chainName, EVM_RPCS, OP_STACK, rpcUrlFor } from '../src/chains.ts';
import { compareTokens, feesIn, firstDifference, firstHead, keptEarlier, lateAsMined, movedAlike, replayedBlock, standInsEffect, TRANSFER, type Compared, type Log } from './userop-tokens.ts';

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const CHAIN = Number(arg('chain', '1')), VERSION = arg('entrypoint', '0.7'), FOLLOW = Number(arg('follow', '0')), BLOCKS = Number(arg('blocks', '100')), MAX = Number(arg('max', '30'));
// --wallet-stub: each operation previewed with its own signature in place, the ECDSA signatures in it replaced by a
// dummy no key signed, as a wallet's gas-estimation stub carries one (the preview then stands in in that form:
// src/erc4337-sim.ts, walletForm).
const WALLET_STUB = process.argv.includes('--wallet-stub');
// --digest: every operation's line of what it was and how it fares as mined, not only a differing one's (to look at one: --tx).
const DIGEST = process.argv.includes('--digest');
const DUMMY_ECDSA = `${'11'.repeat(32)}${'22'.repeat(32)}1b`;
/** The signature with DUMMY_ECDSA in place of each ECDSA signature in it (ecdsaOffsets). */
function dummyForm(sig: Hex): Hex {
  let out = sig.slice(2).toLowerCase();
  for (const i of ecdsaOffsets(sig)) out = `${out.slice(0, i * 2)}${DUMMY_ECDSA}${out.slice(i * 2 + 130)}`;
  return `0x${out}` as Hex;
}
const PREFIX = !process.argv.includes('--no-prefix'), STRICT = process.argv.includes('--strict'), ENABLE_DUMMIES = process.argv.includes('--enable-dummies');
const CONCURRENCY = Math.max(1, Number(arg('concurrency', '1'))), BACKFILL = Number(arg('backfill', '0'));
/** --sessions: only bundles with an operation whose nonce names SmartSession (smartSessionOf), read from its UserOperationEvent. */
const SESSIONS = process.argv.includes('--sessions');
/**
 * --mee-owners: only bundles with an operation whose nonce key (from its UserOperationEvent) is a Nexus account's
 * through MEE for its default validator, K1MeeValidator: three bytes of MEE's (not all zero), then zeros (mode 0x00,
 * validator 0). Other accounts' keys mostly aren't (random, or 0); the replay itself goes by the signature.
 */
const MEE_OWNERS = process.argv.includes('--mee-owners');
const meeOwnerKey = (nonce: bigint) => { const key = nonce >> 64n; return key >> 168n !== 0n && (key & ((1n << 168n) - 1n)) === 0n; };
// The chain's *_RPC_URL replaces its public RPC (empty counts as unset, as an unset CI secret is; EVM_RPCS).
const URL_: string = rpcUrlFor(CHAIN, process.env) ?? (() => { throw new Error(`no RPC for chain ${CHAIN}`); })();
/**
 * The local EVM, on the replayed block, as a preview has it beside the node: for bundles on an Amsterdam block
 * (Ethereum's and Sepolia's rules) and for a run the node fails where gas decides, which the preview runs again
 * there (src/erc4337-sim.ts atPrecompilePrice). See the preview's simulator below.
 */
const LOCAL = new ForkSimulator({ [CHAIN]: URL_ }, {});
/** How long such a run may take where the block's earlier transactions run first in it (no state before the bundle to start from). */
const LOCAL_REPLAY_MS = 30_000;
/** Runs the previews asked of the local EVM, those it answered, and why it didn't answer the rest (each reason's count). */
const localRuns = { asked: 0, answered: 0, unanswered: new Map<string, number>() };
const unanswered = (why: string) => { const key = why.replace(/0x[0-9a-f]{8,}/gi, '0x…').replace(/\d{4,}/g, 'N').slice(0, 90); localRuns.unanswered.set(key, (localRuns.unanswered.get(key) ?? 0) + 1); };
/**
 * How long the chain's public node keeps a block's state, in seconds, where that is short: an operation whose block is
 * older by its turn is skipped (its state would go partway through the replay), and the queue runs newest first.
 */
const STATE_SECONDS: Record<number, number> = { 42161: 25, 10: 100, 137: 100 };
const NEWEST_FIRST = CHAIN in STATE_SECONDS;
/** An OP Stack block's L1 info deposit comes from this depositor: kept among the block's earlier transactions (see below). */
const L1_INFO_DEPOSITOR = '0xdeaddeaddeaddeaddeaddeaddeaddeaddead0001';
const ENTRY_POINTS: Record<string, string> = { '0.6': '0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789', '0.7': '0x0000000071727de22e5e9d8baf0edac6f37da032', '0.8': '0x4337084d9e255ff0702461cf8895ce9e3b5ff108', '0.9': '0x433709009b8330fda32311df1c2afa402ed8d009' };
const EP = ENTRY_POINTS[VERSION];
if (!EP) throw new Error(`--entrypoint is one of ${Object.keys(ENTRY_POINTS).join(', ')}`);
const SYSTEM = CHAIN === 42161 ? new Set(['0x64', '0x65', '0x66', '0x68', '0x69', '0x6a']) : OP_STACK.has(CHAIN) ? new Set(['0x7e']) : new Set<string>();
const rpc = new JsonRpcClient({ [CHAIN]: URL_ }, { timeoutMs: 30_000, retries: 6, retryDelayMs: 800 });
/** For replaying a bundle as the previewer replays a mined transaction (below): its lookups on the chain's node only. */
let replaying: Dependencies | undefined;
const replayDeps = () => (replaying ??= liveDependencies({ [EVM_RPCS[CHAIN].env]: URL_, SIGNING_PREVIEW_FORK_CACHE: 'off', SIGNING_PREVIEW_OFFLINE_LOOKUPS: '1', SIGNING_PREVIEW_PRICES: 'off' }, { warmUp: false }));
/**
 * A read; a block or transaction the answering backend doesn't have yet (null) is asked for again, four times, a
 * second and more apart, and one still refused for the rate after the client's own retries (HTTP 429: the
 * scheduled run lost 18 operations so) once more after ten seconds. Logs asked of a backend that is behind the one
 * that gave the head ("block range extends beyond current head block": Sepolia's public RPC) are asked for again too.
 */
const call = async <T>(method: string, params: unknown[]): Promise<T> => {
  const ask = async () => {
    try { return await rpc.call(CHAIN, method, params) as T; }
    catch (e) { if (!/HTTP 429|rate limited/.test(String(e))) throw e; await new Promise(r => setTimeout(r, 10_000)); return await rpc.call(CHAIN, method, params) as T; }
  };
  const behind = async (left: number): Promise<T> => {
    try { return await ask(); }
    catch (e) { if (left <= 0 || !/beyond current head/i.test(String(e))) throw e; await new Promise(r => setTimeout(r, 2000)); return behind(left - 1); }
  };
  let out = await behind(5);
  for (let i = 0; i < 4 && out === null && /^eth_get(Block|Transaction)/.test(method); i++) { await new Promise(r => setTimeout(r, 1000 * (i + 1))); out = await ask(); }
  return out;
};

const OP = VERSION === '0.6'
  ? '(address sender, uint256 nonce, bytes initCode, bytes callData, uint256 callGasLimit, uint256 verificationGasLimit, uint256 preVerificationGas, uint256 maxFeePerGas, uint256 maxPriorityFeePerGas, bytes paymasterAndData, bytes signature)'
  : '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
const HANDLE_OPS = parseAbi([`function handleOps(${OP}[] ops, address beneficiary)`]);
type Op = { sender: Hex; nonce: bigint; initCode: Hex; callData: Hex; callGasLimit?: bigint; verificationGasLimit?: bigint; accountGasLimits?: Hex; preVerificationGas: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; gasFees?: Hex; paymasterAndData: Hex; signature: Hex };
const UOE = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';
const STAKE_WITHDRAWN = '0xb7c918e0e249f999e965cafeb6c664271b3f4317d296461500e71da39f0cbda3'; // StakeWithdrawn(address indexed account, address withdrawAddress, uint256 amount)
/** EntryPoint's BeforeExecution(): the end of a bundle's validation, from v0.6 on. */
const BEFORE_EXECUTION = '0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972';
/** Whether a contract answers decimals(), as a token does (remembered for the run). */
const TOKEN_LIKE = new Map<string, Promise<boolean>>();
const tokenLike = (address: string): Promise<boolean> => {
  let known = TOKEN_LIKE.get(address);
  if (!known) {
    known = rpc.call(CHAIN, 'eth_call', [{ to: address, data: '0x313ce567' }, 'latest']).then(r => /^0x[0-9a-f]{64}$/i.test(String(r)))
      // A node's answer (it reverted: no decimals) is no; a read that failed keeps it counted, as before.
      .catch((e: { rpcError?: unknown }) => !e?.rpcError);
    TOKEN_LIKE.set(address, known);
  }
  return known;
};
const FALLBACK_SLOT = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';
const SAFE_EXECUTE = ['0x7bb37428', '0x541d63c8'];
const hi = (w: Hex) => BigInt(`0x${w.slice(2, 34)}`), lo = (w: Hex) => BigInt(`0x${w.slice(34)}`);
/** The operation's gas fields, whichever version packed them. */
const gasOf = (op: Op) => op.accountGasLimits
  ? { verification: hi(op.accountGasLimits), call: lo(op.accountGasLimits), maxPriority: hi(op.gasFees!), maxFee: lo(op.gasFees!) }
  : { verification: op.verificationGasLimit!, call: op.callGasLimit!, maxPriority: op.maxPriorityFeePerGas!, maxFee: op.maxFeePerGas! };
const hex = (v: bigint) => `0x${v.toString(16)}`;
/** The operation as bundlers' RPC carries it (v0.6 fields; v0.7 unpacked), for context.userOperation. */
function rpcForm(op: Op): Record<string, unknown> {
  const g = gasOf(op);
  const base = { sender: op.sender, nonce: hex(op.nonce), callData: op.callData, preVerificationGas: hex(op.preVerificationGas), callGasLimit: hex(g.call), verificationGasLimit: hex(g.verification), maxFeePerGas: hex(g.maxFee), maxPriorityFeePerGas: hex(g.maxPriority) };
  if (VERSION === '0.6') return { ...base, initCode: op.initCode, paymasterAndData: op.paymasterAndData };
  const pm = op.paymasterAndData;
  return { ...base, ...(op.initCode.length > 2 && { factory: `0x${op.initCode.slice(2, 42)}`, factoryData: `0x${op.initCode.slice(42)}` }),
    ...(pm.length > 2 && { paymaster: `0x${pm.slice(2, 42)}`, paymasterVerificationGasLimit: hex(BigInt(`0x${pm.slice(42, 74)}`)), paymasterPostOpGasLimit: hex(BigInt(`0x${pm.slice(74, 106)}`)), paymasterData: `0x${pm.slice(106)}` }) };
}
const PACKED_TYPES = { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
  PackedUserOperation: [{ name: 'sender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'initCode', type: 'bytes' }, { name: 'callData', type: 'bytes' }, { name: 'accountGasLimits', type: 'bytes32' }, { name: 'preVerificationGas', type: 'uint256' }, { name: 'gasFees', type: 'bytes32' }, { name: 'paymasterAndData', type: 'bytes' }] };
const SAFE_OP_V2_FIELDS = [['callGasLimit', 'uint256'], ['verificationGasLimit', 'uint256'], ['preVerificationGas', 'uint256'], ['maxFeePerGas', 'uint256'], ['maxPriorityFeePerGas', 'uint256']];
const SAFE_OP_V3_FIELDS = [['verificationGasLimit', 'uint128'], ['callGasLimit', 'uint128'], ['preVerificationGas', 'uint256'], ['maxPriorityFeePerGas', 'uint128'], ['maxFeePerGas', 'uint128']];
/** The SafeOp typed data an owner signed for this operation, on this module (the validity window is in the signature). */
function safeOpTyped(op: Op, module: string, prefixBytes: number) {
  const fields = VERSION === '0.6' ? SAFE_OP_V2_FIELDS : SAFE_OP_V3_FIELDS;
  const g = gasOf(op);
  const gas: Record<string, string> = { callGasLimit: String(g.call), verificationGasLimit: String(g.verification), preVerificationGas: String(op.preVerificationGas), maxFeePerGas: String(g.maxFee), maxPriorityFeePerGas: String(g.maxPriority) };
  const at = 2 + prefixBytes * 2;
  return { domain: { chainId: CHAIN, verifyingContract: module }, primaryType: 'SafeOp',
    types: { EIP712Domain: [{ name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      SafeOp: [{ type: 'address', name: 'safe' }, { type: 'uint256', name: 'nonce' }, { type: 'bytes', name: 'initCode' }, { type: 'bytes', name: 'callData' }, ...fields.map(([name, type]) => ({ name, type })), { type: 'bytes', name: 'paymasterAndData' }, { type: 'uint48', name: 'validAfter' }, { type: 'uint48', name: 'validUntil' }, { type: 'address', name: 'entryPoint' }] },
    message: { safe: op.sender, nonce: op.nonce.toString(), initCode: op.initCode, callData: op.callData, ...Object.fromEntries(fields.map(([name]) => [name, gas[name]])), paymasterAndData: op.paymasterAndData,
      validAfter: BigInt(`0x${op.signature.slice(at, at + 12)}`).toString(), validUntil: BigInt(`0x${op.signature.slice(at + 12, at + 24)}`).toString(), entryPoint: EP } };
}
/**
 * The ECDSA signatures an account's signature may carry its owner's in: a wrapper's (Coinbase's SignatureWrapper,
 * Biconomy Smart Account v2's abi.encode(signature, module)), its last 65 bytes, or (a prefix byte and two
 * signatures, the owner's then a cosigner's) its first after the prefix.
 */
function innerSignatures(sig: Hex): Hex[] {
  try { const [w] = decodeAbiParameters([{ type: 'tuple', components: [{ name: 'ownerIndex', type: 'uint256' }, { name: 'signatureData', type: 'bytes' }] }], sig); if (w.signatureData.length === 132) return [w.signatureData]; } catch { /* not a wrapper */ }
  try { const [inner] = decodeAbiParameters([{ type: 'bytes' }, { type: 'address' }], sig); if (inner.length === 132 && sig.length === 2 + 192 * 2) return [inner]; } catch { /* not Biconomy's */ }
  // Splits' Smart Vault: a type byte, then its signatures (signerIndex, signatureData) after the gas limits (type 0),
  // or after the gas limits and two Merkle roots and proofs (type 1: one signature for several operations).
  if (/^0x0[01]/.test(sig)) {
    const wrappers = { name: 'signatures', type: 'tuple[]', components: [{ name: 'signerIndex', type: 'uint8' }, { name: 'signatureData', type: 'bytes' }] } as const;
    const merkle = [{ name: 'lightRoot', type: 'bytes32' }, { name: 'lightProof', type: 'bytes32[]' }, { name: 'root', type: 'bytes32' }, { name: 'proof', type: 'bytes32[]' }] as const;
    try {
      const [s] = decodeAbiParameters([{ type: 'tuple', components: [{ name: 'gasLimits', type: 'uint256[7]' }, ...(sig.startsWith('0x01') ? merkle : []), wrappers] }], `0x${sig.slice(4)}`) as unknown as [{ signatures: readonly { signatureData: Hex }[] }];
      const ecdsa = s.signatures.map(w => w.signatureData).filter(d => d.length === 132);
      if (ecdsa.length) return ecdsa.reverse();
    } catch { /* not a vault's */ }
  }
  const found: Hex[] = [...(sig.length === 2 + 131 * 2 ? [`0x${sig.slice(4, 4 + 130)}` as Hex] : []), ...(sig.length >= 132 ? [`0x${sig.slice(-130)}` as Hex] : [])];
  // Where neither looks like an ECDSA signature, any that sits elsewhere in it (ecdsaOffsets): a Sepolia account's
  // session key signs after a type byte, in an ABI wrapper with a Merkle proof after it; not found, its operations were
  // replayed as signed by its owner, whose bare signature the account takes by a cheaper path (7-16% low).
  if (found.some(part => ecdsaOffsets(part).includes(0))) return found;
  for (const i of ecdsaOffsets(sig)) { const part = `0x${sig.slice(2 + i * 2, 2 + i * 2 + 130)}` as Hex; if (!found.includes(part)) found.push(part); }
  return found;
}
/**
 * The Merkle roots a Splits Smart Vault's type-1 signature is signed over, in place of the operation's hash: its last
 * signer signs the root of the operations' hashes, the others the root of their light forms (an EOA's over its EIP-191
 * form, as for one operation). Empty for any other signature.
 */
function vaultRoots(sig: Hex): Hex[] {
  if (!sig.startsWith('0x01')) return [];
  try {
    const [s] = decodeAbiParameters([{ type: 'tuple', components: [{ name: 'gasLimits', type: 'uint256[7]' }, { name: 'lightRoot', type: 'bytes32' }, { name: 'lightProof', type: 'bytes32[]' },
      { name: 'root', type: 'bytes32' }, { name: 'proof', type: 'bytes32[]' }, { name: 'signatures', type: 'tuple[]', components: [{ name: 'signerIndex', type: 'uint8' }, { name: 'signatureData', type: 'bytes' }] }] }], `0x${sig.slice(4)}`) as unknown as [{ root: Hex; lightRoot: Hex }];
    return [s.root, s.lightRoot];
  } catch { return []; }
}

const KERNEL = parseAbi(['function rootValidator() view returns (bytes21)', 'struct PermissionConfig { bytes1 permissionFlag; address signer; bytes22[] policyData; }', 'function permissionConfig(bytes4 pId) view returns (PermissionConfig)', 'function signers(address account, bytes32 id) view returns (address)']);
/**
 * The owner a Kernel v3 account's permission signer records for it, when its operation validates through a
 * permission (its nonce's, or its root's) whose signer keeps one per account (Bleap's CosigningModuleV2:
 * signers(account, permission id)). Such owners sign over another hash than the operation's, so recovering their
 * signature names someone else.
 */
async function permissionOwner(call: (to: string, data: Hex) => Promise<string>, sender: string, nonce: bigint): Promise<string | undefined> {
  try {
    let id = nonce.toString(16).padStart(64, '0').slice(2, 44);
    if (id.startsWith('00')) id = String(await call(sender, encodeFunctionData({ abi: KERNEL, functionName: 'rootValidator' }))).slice(2, 44);
    if (!id.startsWith('02')) return undefined;
    const pId = `0x${id.slice(2, 10)}` as Hex;
    const out = await call(sender, encodeFunctionData({ abi: KERNEL, functionName: 'permissionConfig', args: [pId] }));
    const { signer } = decodeFunctionResult({ abi: KERNEL, functionName: 'permissionConfig', data: out as Hex });
    const owner = String(await call(signer, encodeFunctionData({ abi: KERNEL, functionName: 'signers', args: [sender as Hex, `${pId}${'00'.repeat(28)}`] })));
    return /^0x0{24}[0-9a-f]{40}$/i.test(owner) && !/^0x0+$/.test(owner) ? `0x${owner.slice(26)}`.toLowerCase() : undefined;
  } catch { return undefined; }
}

/**
 * An enable-mode signature as a dApp's SDK sends it before it is signed: ZeroDev's dummy (STUB_SIGNATURE) in place of
 * each ECDSA signature in it (one or two after a permission's 0xff; a multi-chain owner's before its Merkle root and
 * proof), a passkey's left as it is. So is an owner's for a root that keeps signers by id (its id, then the owner's
 * signature): the preview takes that owner to be the signer it is asked for (src/erc4337-sim.ts, kernelEnableStub),
 * which a replay doesn't know otherwise. And so is a permission's signature after its policies' parts (only one
 * starting with 0xff, no parts before it, is read here).
 */
function dummied(e: KernelEnable): KernelEnable {
  const swap = (sig: Hex): Hex => sig.length === 132 ? STUB_SIGNATURE : sig.length === 262 ? `${STUB_SIGNATURE}${STUB_SIGNATURE.slice(2)}` as Hex : sig;
  const signer = (sig: Hex): Hex => sig.startsWith('0xff') ? `0xff${swap(`0x${sig.slice(4)}`).slice(2)}` as Hex : swap(sig);
  const merkle = e.enableSig.length > 2 + 97 * 2 && (() => { try { decodeAbiParameters([{ type: 'bytes32[]' }], `0x${e.enableSig.slice(196)}`); return true; } catch { return false; } })();
  return { ...e, enableSig: merkle ? `${STUB_SIGNATURE}${e.enableSig.slice(132)}` as Hex : signer(e.enableSig), userOpSig: signer(e.userOpSig) };
}

const ERC1967_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
/** Alchemy's Modular Account v2: its implementations and its EIP-7702 delegate (as src/erc4337-sim.ts shapes them). */
const MODULAR_ACCOUNTS_V2 = new Set(['0x000000000000c5a9089039570dd36455b5c07383', '0x00000000000002377b26b1eda7b0bc371c60dd4f', '0x69007702764179f14f51cdce752f4f775d74e139']);

/** A SmartSession session's validator and its config (getSessionValidatorAndConfig(account, permission id)). */
const SESSION_VALIDATOR = parseAbi(['function getSessionValidatorAndConfig(address account, bytes32 permissionId) view returns (address sessionValidator, bytes sessionValidatorData)']);
/**
 * A K1MeeValidator session's operation in simple mode (SmartSession's mode and permission ID, then 0x177eee00 and the
 * supertransaction's hash, the proof of the operation's hash in it and the key's signature over it): the root, the
 * proof, and whom the signature recovers to over the root as a message (as Biconomy's SDK signs it) and as it is. The
 * plain form (65 bytes over the operation's hash) is innerSignatures'.
 */
async function k1meeSimple(sig: Hex): Promise<{ root: Hex; proof: Hex[]; message?: string; bare?: string } | undefined> {
  if (sig.slice(68, 76) !== '177eee00') return undefined;
  try {
    const [root, proof, signature] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32[]' }, { type: 'bytes' }], `0x${sig.slice(76)}`);
    const recovered = (hash: Hex) => recoverAddress({ hash, signature }).then(a => a.toLowerCase(), () => undefined);
    return { root, proof: [...proof], message: await recovered(hashMessage({ raw: root })), bare: await recovered(root) };
  } catch { return undefined; }
}

/**
 * An operation its account's own K1MeeValidator validates in simple mode (a Biconomy Nexus account's default validator,
 * src/erc4337-sim.ts, nexusStub), signed by its owner: 0x177eee00, then abi.encode(the supertransaction's hash, the
 * operation's lower and upper time bounds, the proof of its leaf, MEE's hash of its hash and the bounds, and the owner's
 * signature over the root). The root, the bounds, the proof, and whom the signature recovers to over the root as a
 * message and as it is; only for that encoding exactly (decoded and encoded again, the same bytes).
 */
const K1MEE_OWN = parseAbiParameters('bytes32, uint256, uint256, bytes32[], bytes');
async function k1meeOwnSimple(sig: Hex): Promise<{ root: Hex; proof: Hex[]; bounds: { lowerBoundTimestamp: bigint; upperBoundTimestamp: bigint }; message?: string; bare?: string } | undefined> {
  if (!sig.toLowerCase().startsWith('0x177eee00')) return undefined;
  const body = `0x${sig.slice(10)}`.toLowerCase() as Hex;
  try {
    const [root, lowerBoundTimestamp, upperBoundTimestamp, proof, signature] = decodeAbiParameters(K1MEE_OWN, body);
    if (signature.length !== 2 + 65 * 2 || encodeAbiParameters(K1MEE_OWN, [root, lowerBoundTimestamp, upperBoundTimestamp, proof, signature]) !== body) return undefined;
    const recovered = (hash: Hex) => recoverAddress({ hash, signature }).then(a => a.toLowerCase(), () => undefined);
    return { root, proof: [...proof], bounds: { lowerBoundTimestamp, upperBoundTimestamp }, message: await recovered(hashMessage({ raw: root })), bare: await recovered(root) };
  } catch { return undefined; }
}
const K1MEE_OWNER = parseAbi(['function getOwner(address smartAccount) view returns (address)']);
/**
 * An operation K1MeeValidator 1.1.0 validates in simple mode (MEE 3, Nexus 1.3.1's default validator; src/erc4337-sim.ts,
 * k1meeOwnTyped): 0x177eee00, then the supertransaction's outer type hash, the operation's item index, the offsets of
 * the items and of the signature, its time bounds packed in one word, the items' hashes and the owner's signature over
 * the supertransaction's EIP-712 digest. Only for that layout exactly (encoded again, the same bytes).
 */
function k1meeTypedSimple(sig: Hex): { outerTypeHash: Hex; itemIndex: number; itemHashes: Hex[]; bounds: { lowerBoundTimestamp: bigint; upperBoundTimestamp: bigint }; signature: Hex } | undefined {
  const s = sig.toLowerCase();
  if (!s.startsWith('0x177eee00')) return undefined;
  const body = s.slice(10), at = (i: number) => BigInt(`0x${body.slice(i * 2, i * 2 + 64) || '0'}`);
  try {
    const outerTypeHash = `0x${body.slice(0, 64)}` as Hex, itemIndex = Number(at(32)), itemsAt = Number(at(64)), sigAt = Number(at(96)), packed = at(128);
    if (itemsAt !== 0xa0) return undefined;
    const n = Number(at(itemsAt));
    if (n < 1 || n > 64 || itemIndex >= n) return undefined;
    const itemHashes = Array.from({ length: n }, (_, i) => `0x${body.slice(itemsAt * 2 + 64 + i * 64, itemsAt * 2 + 128 + i * 64)}` as Hex);
    const length = Number(at(sigAt)), signature = `0x${body.slice(sigAt * 2 + 64, sigAt * 2 + 64 + length * 2)}` as Hex;
    const bounds = { lowerBoundTimestamp: packed >> 128n, upperBoundTimestamp: packed & ((1n << 128n) - 1n) };
    const typed = { outerTypeHash, itemHashes, itemIndex };
    return k1meeOwnTyped(signature, { root: '0x', proof: [], bounds, typed }) === s ? { ...typed, bounds, signature } : undefined;
  } catch { return undefined; }
}
const EIP712_DOMAIN = parseAbi(['function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)']);
const MEE_USER_OP = [{ name: 'userOpHash', type: 'bytes32' }, { name: 'lowerBoundTimestamp', type: 'uint256' }, { name: 'upperBoundTimestamp', type: 'uint256' }];

type Row = Record<string, unknown>;
/** Another sender for a mined bundle than its own: an address no bundler has. (The previewer makes one up for each operation where it knows no bundler: src/erc4337-sim.ts.) */
const OTHER_BUNDLER = '0x0000000000000000000000000000000000004337';
/** What a late run's bundle did when replayed, where that says the second isn't what moved its amounts. */
const LATE_MATCHED = 'matched its receipt a second late';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const rows: Row[] = [];
const blocks = new Set<number>();
const skipped: Record<string, number> = {};
const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };
const STAND_IN_REJECTED = /doesn't accept (it as theirs|as signed)/;
/** Refused where the preview isn't sure the refusal is the account's ("doesn't take it"): the stand-in didn't validate either way (it was counted as validated). */
const STAND_IN_NOT_TAKEN = /doesn't take it/;
/** The preview says the node failed a read its stand-in is made from (src/erc4337-sim.ts stubFor): the node's failure, worth another ask. */
const STAND_IN_UNREAD = /the chain's node failed (a read|\d+ reads) of the account's state that the stand-in is made from/;
/**
 * The node's failure of the whole operation's simulation, where the preview says so (src/erc4337-sim.ts, NodeFailure):
 * counted apart, not as a shape the stand-in doesn't take or anything the account does.
 */
const nodeFailure = (p: Preview) => p.warnings.find(w => w.code === 'userop_simulation_failed')?.message;
/** A supertransaction's preview of one operation (src/supertransaction.ts), its details, warnings and notes as the operation's own. */
function asOperation(p: Preview): Preview {
  const own = (x: string) => x.replace(/^Operation 1 \([^)]*\): /, '');
  return { ...p, details: p.details.map(d => ({ ...d, label: own(d.label) })), warnings: p.warnings.map(w => ({ ...w, message: own(w.message) })), decoding: { ...p.decoding, notes: p.decoding.notes.map(own) } };
}
/** Why the preview says the account doesn't take the stand-in as the signer's, where it says (src/typed-data/user-operation.ts). */
const rejectedWhy = (p: Preview) => p.decoding.notes.map(x => (/doesn't accept it as theirs \((.*)\), so its own signature check/.exec(x) ?? /doesn't take it \((.*)\), which needn't mean/.exec(x))?.[1]).find(Boolean);
/** The key Chrome adds to some passkeys' clientDataJSON, as it appears in a signature (hex, no 0x). */
const CHROME_EXTRA_KEY = Buffer.from('"other_keys_can_be_added_here"').toString('hex');

/** How many operations of one bundle are replayed (each after the bundle's earlier ones). */
const BUNDLE_MAX = 5;
/** A block's receipts, read once for the operations replayed from it. */
const BLOCK_RECEIPTS = new Map<string, Promise<{ transactionHash: string; status?: Hex; gasUsed?: Hex; effectiveGasPrice?: Hex; logs: { address: string; topics: string[]; data: string }[] }[]>>();
const blockReceipts = (number: Hex) => {
  if (!BLOCK_RECEIPTS.has(number)) { BLOCK_RECEIPTS.set(number, call('eth_getBlockReceipts', [number])); if (BLOCK_RECEIPTS.size > 64) BLOCK_RECEIPTS.delete(BLOCK_RECEIPTS.keys().next().value!); }
  return BLOCK_RECEIPTS.get(number)!;
};
async function replay(item: string, alsoBy: readonly Log[] = []): Promise<void> {
  // An item is a bundle transaction's hash, or `hash#i` for its i-th operation.
  const [hash, at] = item.split('#');
  const tx = await call<{ from: string; to: string | null; input: Hex; gas: Hex; transactionIndex: Hex; blockNumber: Hex; authorizationList?: NonNullable<SimulationRequest['authorizationList']> }>('eth_getTransactionByHash', [hash]);
  if (!tx) return skip("the node didn't return the transaction");
  // handleOps to the EntryPoint, or the same call to a bundler's own contract that relays it there (on Polygon, most
  // v0.7 bundles in a sample went through one): its operations are the EntryPoint's, and its receipt has their events.
  let ops: readonly Op[];
  let beneficiary: Hex;
  try { const args = decodeFunctionData({ abi: HANDLE_OPS, data: tx.input }).args; ops = args[0] as unknown as Op[]; beneficiary = args[1] as Hex; } catch { return skip('not a handleOps transaction to the EntryPoint (or a contract relaying it there)'); }
  const relayed = tx.to?.toLowerCase() !== EP ? tx.to?.toLowerCase() : undefined;
  // A bundle of several operations: each (up to BUNDLE_MAX) is replayed after the bundle's earlier ones, which run
  // first as a handleOps of their own (with their real signatures). The same account twice is left out: its
  // operations' token movements can't be told apart in the receipt.
  const index = at === undefined ? 0 : Number(at);
  if (ops.length > 1 && at === undefined) {
    if (new Set(ops.map(o => o.sender.toLowerCase())).size < ops.length) return skip('a bundle with the same account twice');
    enqueueNext(Array.from({ length: Math.min(ops.length, BUNDLE_MAX) - 1 }, (_, i) => `${hash}#${i + 1}`));
  }
  const op = ops[index], sender = op.sender.toLowerCase();
  // A session key's operation (an account validating through Rhinestone's SmartSession, which its nonce names, as the
  // preview takes it: a Kernel in enable mode installing it is replayed in enable mode): see below.
  const session = smartSessionOf(BigInt(op.nonce));
  // A transaction's receipt; OP Mainnet's public node refuses receipts by hash ("archive requests") but serves its
  // block's receipts.
  type Receipt = { transactionHash: string; blockNumber: Hex; effectiveGasPrice?: Hex; gasUsed?: Hex; logs: { address: string; topics: Hex[]; data: Hex }[] };
  const r = await call<Receipt>('eth_getTransactionReceipt', [hash]).catch(async () => (await call<Receipt[]>('eth_getBlockReceipts', [tx.blockNumber])).find(x => x.transactionHash.toLowerCase() === hash.toLowerCase())!);
  if (!r) return skip('its receipt could not be read');
  const n = Number(r.blockNumber), parent = hex(BigInt(n - 1));
  const block = await call<{ number: Hex; timestamp: Hex; miner: string; mixHash: Hex; difficulty?: Hex; gasLimit: Hex; baseFeePerGas: Hex; blockAccessListHash?: Hex; transactions: { hash: string; from: string; to: string | null; input: Hex; value: Hex; gas: Hex; type: string; authorizationList?: unknown[]; accessList?: { address: string; storageKeys: string[] }[] }[] }>('eth_getBlockByNumber', [r.blockNumber, PREFIX]);
  // Arbitrum's public RPC keeps about 30 seconds of state, OP Mainnet's and Polygon's about two minutes: an operation
  // whose block is older by the time its turn comes would lose its state partway through the replay (the stand-in's
  // shape, the operation's hash, the simulation itself), and is skipped rather than replayed on part of it.
  if (STATE_SECONDS[CHAIN] && !ONE && Date.now() / 1000 - Number(block.timestamp) > STATE_SECONDS[CHAIN]) return skip(`its block was too old for the node by its turn (${chainName(CHAIN)}'s public node keeps about ${CHAIN === 42161 ? '30 seconds' : 'two minutes'})`);
  blocks.add(n);
  // The block's earlier transactions (--prefix), without their gas limits: the node charges each what it uses, and
  // the simulated block's gas limit holds them as it held the real ones.
  // An OP Stack block's L1 info deposit (its first transaction) stays: the L1 values it sets are what a paymaster
  // pricing L1 data reads (a bundle on OP Mainnet came out 0.47% low on the parent block's).
  // At most 400 of them run (the harness's room for one simulated block, since its first runs): those that logged
  // what the bundle logs from the same contracts, an earlier trade in the pool an operation swaps through, and the
  // latest of the others (keptEarlier). How many were left out is reported.
  // (`alsoBy`: and those that logged what the preview's own run logs, where this is the operation's second replay:
  // see the outcome, below.)
  const all = PREFIX ? block.transactions.slice(0, Number(tx.transactionIndex)).filter(t => !SYSTEM.has(t.type) || t.from.toLowerCase() === L1_INFO_DEPOSITOR) : [];
  let earlier = all, earlierReceipts: Map<string, { logs: Log[] }> | undefined;
  if (all.length > 400) {
    const receipts = earlierReceipts = new Map((await blockReceipts(r.blockNumber).catch(() => [])).map(x => [x.transactionHash.toLowerCase(), x]));
    earlier = keptEarlier(all, receipts, [...(r.logs ?? []), ...alsoBy], 400).map(i => all[i]);
  }
  const leftOut = all.length - earlier.length;
  const before: SimulationRequest[] = earlier
    .map(t => ({ chainId: CHAIN, from: t.from.toLowerCase(), to: t.to, data: t.input, value: BigInt(t.value), ...(t.authorizationList?.length && { authorizationList: t.authorizationList as SimulationRequest['authorizationList'] }) }));
  // The same as they ran: each at the price it paid (its receipt's), with its own gas limit and access list. What an
  // earlier transaction does can depend on its price (a bot sizing its trade by it: three Ethereum swaps came out
  // 0.01-0.02% off after ones run at no price) and on the gas it is given: on Base three operations of an arbitrage
  // bot's (2026-11-16) showed succeeding, 8-13% over in gas, where on-chain they had failed short of their profit
  // (Unprofitable(3,999,986, 4,000,001)), after the block's earlier transactions ran on a little over what each used;
  // on their own limits all three came out as their receipts, within 0.05% (ownBefore). A node holds each to what
  // the block has left when it starts, as the chain did, not to the sum of their limits (on Base 78 million in a
  // block of 40 ran so). Where a node refuses the block so (a cap of its own on a simulated block's gas, under the
  // chain's), each runs on a little over what it used (pricedBefore). A bundle keeps its own gas limit there too: the EntryPoint refuses one whose
  // gas left is under an operation's limits (AA95), whatever the operation goes on to use. Given a little over what
  // they used, earlier bundles reverted in the replay, and what they did was missing: on Arbitrum One a keeper's
  // operation then showed fulfilling a request that another keeper's bundle, four transactions earlier in its block,
  // had fulfilled (six of 150 operations).
  let pricedBefore: SimulationRequest[] | undefined, ownBefore: SimulationRequest[] | undefined;
  if (earlier.length) {
    try {
      const receipts = new Map((await blockReceipts(r.blockNumber)).map(x => [x.transactionHash.toLowerCase(), x]));
      const bundle = (t: { to: string | null; input: string }) => Object.values(ENTRY_POINTS).includes(t.to?.toLowerCase() ?? '') || /^0x(1fad948c|765e827f)/.test(t.input);
      // How each came out on the chain: the preview's stand-ins for the signature hold for the whole simulated block, and
      // one of these they make fail on its own gas limit is given room for them (src/simulation.ts, roomForStandIns).
      const mined = (rc: { status?: Hex }) => (rc.status !== undefined && { mined: { succeeded: BigInt(rc.status) === 1n } });
      pricedBefore = earlier.map((t, i) => {
        const rc = receipts.get(t.hash.toLowerCase());
        if (!rc?.gasUsed || !rc.effectiveGasPrice || SYSTEM.has(t.type)) return before[i];
        const roomy = BigInt(rc.gasUsed) * 13n / 10n + 30_000n;
        return { ...before[i], gas: roomy < BigInt(t.gas) && !bundle(t) ? roomy : BigInt(t.gas), gasPrice: BigInt(rc.effectiveGasPrice), ...mined(rc) };
      });
      ownBefore = earlier.map((t, i) => {
        const rc = receipts.get(t.hash.toLowerCase());
        if (!rc?.effectiveGasPrice || SYSTEM.has(t.type)) return before[i];
        return { ...before[i], gas: BigInt(t.gas), gasPrice: BigInt(rc.effectiveGasPrice), ...(t.accessList?.length && { accessList: t.accessList }), ...mined(rc) };
      });
    } catch { pricedBefore = ownBefore = undefined; }
  }
  // An account the bundle itself delegates (EIP-7702, in the bundle transaction's own authorizations): the
  // authorizations apply first, as they do on-chain, and the account's code reads as the delegation.
  // The authorities are warm in the bundle transaction from its start (EIP-7702), so they are in the replay too.
  let delegation: string | undefined;
  const warm: (string | { address: string; storageKeys: string[] })[] = [];
  // What must run first whatever else is dropped: the bundle's authorizations and its earlier operations.
  const essential: SimulationRequest[] = [];
  if (tx.authorizationList?.length) {
    essential.push({ chainId: CHAIN, from: tx.from.toLowerCase(), to: tx.from.toLowerCase(), data: '0x', value: 0n, authorizationList: tx.authorizationList });
    for (const a of tx.authorizationList) {
      try {
        const authority = (await recoverAuthorizationAddress({ authorization: { address: a.address as Hex, chainId: Number(a.chainId), nonce: Number(a.nonce) }, signature: { r: a.r as Hex, s: a.s as Hex, yParity: Number(a.yParity) } })).toLowerCase();
        warm.push(authority);
        if (authority === sender) delegation = `0xef0100${a.address.slice(2).toLowerCase()}`;
      } catch { /* unreadable */ }
    }
  }
  if (index > 0) {
    const earlierOps = encodeFunctionData({ abi: HANDLE_OPS, functionName: 'handleOps', args: [ops.slice(0, index) as never, beneficiary] });
    essential.push({ chainId: CHAIN, from: tx.from.toLowerCase(), to: EP, value: 0n, data: earlierOps });
    // What the earlier operations touched is warm by this one's turn in the bundle (one transaction, EIP-2929) and
    // cold where they ran as a transaction of their own: it is warm in the replay too (the access list a node gives
    // their handleOps). On Base the second operation of a bundle, a swap through a router that checks the gas left
    // before its call, failed in the replay (InsufficientGasForCall) where on-chain the first had warmed USDC and
    // the EntryPoint's slots for it; warmed, it succeeds, its gas 0.29% over the receipt's (a slot the earlier
    // operation wrote stays dearer to write again in a transaction of its own).
    try {
      const listed = await call<{ accessList?: { address: string; storageKeys: string[] }[] }>('eth_createAccessList', [{ from: tx.from, to: EP, data: earlierOps, gas: hex(BigInt(tx.gas)) }, parent]);
      for (const e of listed?.accessList ?? []) warm.push({ address: e.address.toLowerCase(), storageKeys: e.storageKeys });
    } catch { /* not given: cold, as a transaction of its own has it */ }
  }
  // What to keep of the earlier transactions when the node won't run them all (a full block's are too much for a
  // public node's simulated block): the account's own and the other bundles, which most often change what the
  // operation meets. On Arbitrum One three keepers' operations failed (Ostium's NotInitiated) where another
  // keeper's bundle, four transactions earlier in the block, had fulfilled the same request; on Ethereum a deposit
  // failed for tokens gone by its turn. Replayed without any of the block, each had shown succeeding.
  const bundles = tx.input.slice(0, 10);
  const related: SimulationRequest[] = [...(pricedBefore ?? before).filter((_, i) => {
    const t = earlier[i], to = t.to?.toLowerCase();
    return to === EP || to === sender || t.from.toLowerCase() === sender || t.input.startsWith(bundles);
  }), ...essential];
  before.push(...essential);
  pricedBefore?.push(...essential);
  ownBefore?.push(...essential);
  // Reads on the parent block, and the block itself for its header (the base fee the operation's gas is priced at).
  const atParent = { has: (c: number) => c === CHAIN, call: (c: number, m: string, ps: unknown[]) => m === 'eth_getBlockByNumber' ? rpc.call(c, m, [r.blockNumber, false])
    : m === 'eth_getCode' && delegation && String(ps[0]).toLowerCase() === sender ? Promise.resolve(delegation) : rpc.call(c, m, ps.map(x => x === 'latest' ? parent : x)) };
  // The block's header, but not its gas limit: public nodes refuse a simulated block above their RPC gas cap (50M on
  // publicnode, below Ethereum's 60M), and the parent's limit, the node's default, is all but the same.
  // From Amsterdam on a block carries what each of its transactions changed (its access list: src/block.ts,
  // stateBefore). Where the node serves it, the state the bundle met is read, exactly, and only what the bundle
  // itself does first is run: on Sepolia, 12 of 30 operations had been replayed without their block's earlier
  // transactions, which the node's gas allowance for one simulation couldn't hold.
  const state = PREFIX && block.blockAccessListHash !== undefined ? await stateBefore(rpc, CHAIN, r.blockNumber, Number(tx.transactionIndex)) : undefined;
  let prefix = state ? essential : ownBefore ?? pricedBefore ?? before; // on less gas, at no price, then dropped, if the node refuses the block with it (see below)
  // The block's own time; BNB Chain's node refuses a simulated block in its parent's second (its blocks come faster
  // than one a second), which then runs a second later, and its gas isn't judged (what writes once a second costs
  // more). The block's DIFFICULTY as each node takes it: BNB Chain's and Polygon's from a difficulty override (BNB
  // Chain's 2 when its validator was in turn; its node isn't given prevRandao, which it would take as the block's
  // milliseconds: see scripts/accuracy.ts).
  // (The local EVM's block too, below: it asks the node for the state after the block's earlier transactions, in a
  // block of this header. With the block's own time the node refused that as well, "block timestamps must be in
  // order", and the local EVM's run wasn't had: on 2026-12-08, 198 of the 403 runs asked of it. replayedBlock.)
  const { header, time, late: timeBumped } = replayedBlock(CHAIN, block as unknown as RpcHeader, CHAIN === 56 ? BigInt((await call<{ timestamp: Hex }>('eth_getBlockByNumber', [parent, false])).timestamp) : undefined);
  const difficulty = block.difficulty ?? '0x0';
  const randomness: Record<string, string> = CHAIN === 56 ? { difficulty } : CHAIN === 137 ? { prevRandao: block.mixHash, difficulty } : { prevRandao: block.mixHash };
  const node = new RpcSimulator({ [CHAIN]: URL_ }, { replay: () => ({ block: parent, blockOverrides: { number: block.number, time, feeRecipient: block.miner, ...randomness, baseFeePerGas: block.baseFeePerGas }, before: prefix, warm, ...(state && { state }) }) });
  // The whole operation runs at the price its bundle's transaction paid (tx.gasprice), part of what it met. A preview
  // can't know it, and takes what the operation pays its bundler (src/erc4337-sim.ts); bundlers pay less (on Base, a
  // 0.001 gwei tip where operations offered 0.0015), and a swap taxed by the priority fee came out 1% apart.
  const bundlePrice = r.effectiveGasPrice ? BigInt(r.effectiveGasPrice) : undefined;
  const atBundlePrice = (q: SimulationRequest) => bundlePrice !== undefined && q.gasPrice !== undefined && q.to?.toLowerCase() === EP ? { ...q, gasPrice: bundlePrice } : q;
  // From Amsterdam on, a bundle's gas over the cap pays for new state only, which the node doesn't simulate: where an
  // operation's calls fail, the preview runs it again in the local EVM with that reservoir (src/erc4337-sim.ts,
  // withStateReservoir). Here on the replayed block: its state before the bundle (read from its access list), what
  // the bundle runs first, and what the bundle had warm.
  const replayAt = (): BlockAt => ({ block: parent, header, required: true, ...(state && { state }), before: prefix });
  const warmed = (q: SimulationRequest): SimulationRequest => warm.length ? { ...q, accessList: [...(q.accessList ?? []), ...warm.map(w => (typeof w === 'string' ? { address: w, storageKeys: [] } : w))] } : q;
  // Who the preview ran the operation's bundle as (the sender of its last call to the EntryPoint): a bundler the
  // paymaster's operations came through lately, or the simulation's own. Not always the one that mined it: ranAs.
  // And what that call logged, the last time it ran: set beside the receipt's events where the preview's amounts
  // aren't the receipt's, to say where the two runs part (firstDifference).
  // (And the state it set for the run: the stand-ins for the signature and the EntryPoint's simulation code, which
  // the block's earlier transactions run under too. See the mined operation's runs below.)
  // (Every run of a preview at the EntryPoint is kept, and the one the preview shows is found among them by its gas
  // (keptRun): the last run made isn't always it. A later stand-in, a bundler tried and dropped, or the other form
  // of an EIP-7702 marker each ran after the one kept, and the line of a differing operation described that one.)
  // (And the addresses it named warm with that state: a stand-in's address isn't a precompile's any more, so the
  // preview names it in the run's access list, where the first call to it would cost 2,500 gas more than to the
  // precompile it stands for.)
  type Ran = { from: string; overrides: SimulationRequest['stateOverrides']; named?: SimulationRequest['accessList']; logs?: Log[]; returnData?: string };
  let atEntryPoint: Ran[] = [];
  const runsOf = new WeakMap<object, Ran[]>();
  let ranAs: string | undefined, ranLogs: Log[] | undefined, ranOverrides: SimulationRequest['stateOverrides'], ranNamed: SimulationRequest['accessList'];
  const noted = async <T,>(qs: SimulationRequest[], out: Promise<T>): Promise<T> => {
    const results = await out, each = ([] as unknown[]).concat(results) as ({ logs?: Log[]; returnData?: string } | null | undefined)[];
    qs.forEach((q, i) => { if (q.to?.toLowerCase() === EP) atEntryPoint.push({ from: q.from.toLowerCase(), overrides: q.stateOverrides, ...(q.accessList?.length && { named: q.accessList }), ...(each[i]?.logs?.length && { logs: each[i]!.logs }), ...(each[i]?.returnData && { returnData: each[i]!.returnData }) }); });
    return results;
  };
  const keptRun = (q: Preview) => {
    const latestFirst = [...(runsOf.get(q) ?? atEntryPoint)].reverse();
    // (A UserOperation's preview has no simulation of its own to go by: it shows what the operation paid, which is a
    // word of the run's result, the EntryPoint's ExecutionResult. The run whose result has it is the one shown.)
    const paid = q.details.find(d => d.label === 'Gas cost (simulated)')?.raw;
    const word = paid !== undefined && /^\d+$/.test(paid) && BigInt(paid) > 0n ? BigInt(paid).toString(16).padStart(64, '0') : undefined;
    const has = (r: Ran) => { const hex = (r.returnData ?? '').slice(2).toLowerCase(); for (const from of [0, 8]) for (let i = from; word && i + 64 <= hex.length; i += 64) if (hex.slice(i, i + 64) === word) return true; return false; };
    const kept = latestFirst.find(has) ?? latestFirst[0];
    ranAs = kept?.from; ranOverrides = kept?.overrides; ranNamed = kept?.named; ranLogs = kept?.logs ?? latestFirst.find(r => r.logs)?.logs;
  };
  const simulator = { simulate: (q: SimulationRequest) => noted([q], node.simulate(atBundlePrice(q))), simulateBatch: (qs: SimulationRequest[]) => noted(qs, node.simulateBatch(qs.map(atBundlePrice))),
    // (The local EVM: from the state before the bundle where the block's access list gives it, else from the block
    // before, running the block's earlier transactions first, as the node does, within LOCAL_REPLAY_MS.)
    traces: () => true,
    trace: (qs: SimulationRequest[]) => {
      localRuns.asked++;
      return noted(qs, LOCAL.trace(qs.map(q => warmed({ ...atBundlePrice(q), at: replayAt() })), state ? undefined : { budgetMs: LOCAL_REPLAY_MS })
        .then(rs => { if (rs) localRuns.answered++; else unanswered('no answer'); return rs; }, (e: unknown) => { unanswered(e instanceof Error ? e.message : String(e)); throw e; }));
    } };
  const deps = { ...liveDependencies({ [EVM_RPCS[CHAIN].env]: URL_, SIGNING_PREVIEW_FORK_CACHE: 'off' }, { warmUp: false }), rpc: atParent, simulator };
  // (The bundle's gas limit is part of what the operation met: from Amsterdam on, what it holds over the cap pays for
  // new state, and an operation's calls can fail or not by it. A preview can't know it; a replay does.)
  const context = { chainId: CHAIN, now: Number(block.timestamp) * 1000, bundleGas: BigInt(tx.gas) };
  // A node that no longer serves the parent block's state (Ethereum's public RPC keeps about 128 blocks) would leave
  // the preview reading nothing: the operation is skipped rather than replayed on missing state.
  let code: string;
  try { code = String(await atParent.call(CHAIN, 'eth_getCode', [sender, 'latest'])); } catch { return skip('its state is no longer served by the node'); }
  // A session key's operation: its session's keys sign it, not the account's owners. A session in use (mode 0x00,
  // then its permission ID) through Rhinestone's OwnableValidator is signed by its keys over the operation's hash as
  // a message, which personal_sign is, by one of them (the key recovered from the signature below), the others its
  // cosigners (src/erc4337-sim.ts, smartSessionStub). One through Biconomy's K1MeeValidator is signed by the session's
  // key (its config's first 20 bytes): in simple mode, as all seen were, the key signed the supertransaction's hash
  // (the root in its signature), which is what is replayed: personal_sign of the root (eth_sign where the key signed it
  // as it is), with the operation and its proof (the root's other leaves, operations the harness doesn't have, as
  // hashes) as context.meeOperations (src/supertransaction.ts); otherwise the operation's hash. Another session
  // validator's form, or a session the operation enables, nothing a wallet signs takes: skipped.
  let sessionValidator: string | undefined, sessionKey: string | undefined, supertransaction: { root: Hex; proof: Hex[]; bare: boolean; bounds?: { lowerBoundTimestamp: bigint; upperBoundTimestamp: bigint } } | undefined;
  if (session) {
    const enabled = op.signature.startsWith('0x00') && op.signature.length >= 2 + 33 * 2;
    let validator: string | undefined, config: Hex = '0x';
    if (enabled) {
      try {
        const out = await atParent.call(CHAIN, 'eth_call', [{ to: session, data: encodeFunctionData({ abi: SESSION_VALIDATOR, functionName: 'getSessionValidatorAndConfig', args: [sender as Hex, `0x${op.signature.slice(4, 68)}`] }) }, 'latest']);
        const [v, c] = decodeFunctionResult({ abi: SESSION_VALIDATOR, functionName: 'getSessionValidatorAndConfig', data: out as Hex });
        validator = v.toLowerCase(); config = c;
      } catch { return skip('a read of its state failed'); }
    }
    if (validator !== OWNABLE_VALIDATOR && validator !== K1MEE_VALIDATOR) return skip(`a session key's operation (SmartSession) ${enabled ? "through a session validator the stand-in doesn't take" : 'enabling its session'} (signed by a dApp's key, not a wallet)`);
    sessionValidator = validator === OWNABLE_VALIDATOR ? 'OwnableValidator' : 'K1MeeValidator';
    if (validator === K1MEE_VALIDATOR) {
      const configured = config.length >= 42 ? `0x${config.slice(2, 42)}`.toLowerCase() : undefined;
      const simple = await k1meeSimple(op.signature);
      // The key over the root as it is, else as a message (else the session's, as configured).
      const bare = !!simple?.bare && simple.bare === configured;
      sessionKey = bare ? configured : simple?.message ?? configured;
      if (simple) supertransaction = { root: simple.root, proof: simple.proof, bare };
    }
  }
  // An operation an account's own K1MeeValidator validates in simple mode (a Biconomy Nexus account's default
  // validator), signed by its owner: replayed the same way, as what the owner signed (personal_sign of the root, eth_sign
  // where the owner K1MeeValidator keeps for the account signed it as it is), with the operation's time bounds too, its
  // leaf MEE's hash of its hash and them. The owner: the one its signature recovers to, then K1MeeValidator's for it.
  let meeOwner: string | undefined, meeKept: string | undefined;
  const ownSimple = !session ? await k1meeOwnSimple(op.signature) : undefined;
  if (ownSimple) {
    const kept = String(await atParent.call(CHAIN, 'eth_call', [{ to: K1MEE_VALIDATOR, data: encodeFunctionData({ abi: K1MEE_OWNER, functionName: 'getOwner', args: [sender as Hex] }) }, 'latest']).catch(() => '0x'));
    meeKept = /^0x0{24}[0-9a-f]{40}$/i.test(kept) ? `0x${kept.slice(26)}`.toLowerCase() : undefined;
    const bare = !!ownSimple.bare && ownSimple.bare === meeKept;
    meeOwner = bare ? meeKept : ownSimple.message ?? meeKept;
    supertransaction = { root: ownSimple.root, proof: ownSimple.proof, bare, bounds: ownSimple.bounds };
  }
  // An operation K1MeeValidator 1.1.0 validates in simple mode (MEE 3), signed by its owner: replayed as the typed data
  // the owner signed (eth_signTypedData_v4), with the operation as context.meeOperations (src/supertransaction.ts,
  // previewTypedSupertransaction). It can be rebuilt only where the operation is the supertransaction's only item (the
  // array of MeeUserOps): other items are only hashes in its signature, and typed data holds what they hash.
  let typedSuper: { typed: Record<string, unknown>; digest: Hex } | undefined;
  const typedSimple = !session && !ownSimple ? k1meeTypedSimple(op.signature) : undefined;
  if (typedSimple) {
    if (VERSION !== '0.6' && VERSION !== '0.7') return skip("a MEE 3 supertransaction's operation through EntryPoint v0.8 or later (its hash is typed data's, which src/supertransaction.ts doesn't compute)");
    if (typedSimple.outerTypeHash !== SUPER_TX_ARRAY_TYPEHASH || typedSimple.itemHashes.length !== 1) return skip("a MEE 3 supertransaction's operation with other items (only their hashes are in its signature: the typed data its owner signed can't be rebuilt)");
    let name: string;
    try { name = decodeFunctionResult({ abi: EIP712_DOMAIN, functionName: 'eip712Domain', data: await atParent.call(CHAIN, 'eth_call', [{ to: sender, data: '0x84b0196e' }, 'latest']) as Hex })[1]; } catch { return skip('a read of its state failed'); }
    const hash = userOpHash(readOperation(rpcForm(op), VERSION)!, EP, CHAIN, VERSION);
    const { lowerBoundTimestamp, upperBoundTimestamp } = typedSimple.bounds;
    const typed = { domain: { name }, types: { EIP712Domain: [{ name: 'name', type: 'string' }], SuperTx: [{ name: 'meeUserOps', type: 'MeeUserOp[]' }], MeeUserOp: MEE_USER_OP }, primaryType: 'SuperTx',
      message: { meeUserOps: [{ userOpHash: hash, lowerBoundTimestamp: lowerBoundTimestamp.toString(), upperBoundTimestamp: upperBoundTimestamp.toString() }] } };
    const digest = hashTypedData({ ...typed, message: { meeUserOps: [{ userOpHash: hash, lowerBoundTimestamp, upperBoundTimestamp }] } } as never);
    // (Its owner: whom the signature recovers to over that digest, which it does only where the typed data is the one signed.)
    const owner = await recoverAddress({ hash: digest, signature: typedSimple.signature }).then(a => a.toLowerCase(), () => undefined);
    const kept = String(await atParent.call(CHAIN, 'eth_call', [{ to: K1MEE_VALIDATOR_110, data: encodeFunctionData({ abi: K1MEE_OWNER, functionName: 'getOwner', args: [sender as Hex] }) }, 'latest']).catch(() => '0x'));
    meeKept = /^0x0{24}[0-9a-f]{40}$/i.test(kept) ? `0x${kept.slice(26)}`.toLowerCase() : undefined;
    if (!owner || owner !== meeKept) return skip("a MEE 3 supertransaction's operation whose typed data couldn't be rebuilt (its signature doesn't recover to the account's owner over it)");
    meeOwner = owner;
    typedSuper = { typed, digest };
  }
  // A Kernel v3 account's operation in enable mode (its nonce's first byte 0x01): the owner signs, as typed data, the
  // validator or permission it installs (the Enable), which signs the operation (a dApp's session key, mostly); its
  // signature carries what it installs and both signatures, as the dApp's SDK builds it. It is previewed with that
  // signature as the operation's own (--enable-dummies: with the SDK's dummy in place of the ECDSA signatures in it
  // that dummied() replaces), which the preview keeps, standing in for the signatures (src/erc4337-sim.ts,
  // kernelEnableStub).
  // An account the operation deploys through ZeroDev's FactoryStaker is a Kernel v3 too.
  let supplied: Hex | undefined;
  if (BigInt(op.nonce) >> 248n === 1n) {
    // (Or an account delegating to Kernel v3.3 (EIP-7702), which its bundle can delegate first: then it has no code
    // to answer rootValidator() on the state before.)
    const kernel = code === '0x' ? op.initCode.slice(0, 42).toLowerCase() === '0xd703aae79538628d27099b8c4f621be4ccd142d5' || KERNEL_DEPLOY_SELECTORS.has(`0x${op.initCode.slice(42, 50).toLowerCase()}`) || `0x${op.initCode.slice(42, 50).toLowerCase()}` === KERNEL_FACTORY_CREATE
      : code.toLowerCase() === '0xef0100d6cedde84be40893d153be9d467cd6ad37875b28'
      || /^0x[0-9a-f]{64}$/i.test(String(await atParent.call(CHAIN, 'eth_call', [{ to: sender, data: encodeFunctionData({ abi: KERNEL, functionName: 'rootValidator' }) }, 'latest']).catch(() => '0x')));
    const enable = kernel ? readKernelEnable(op.signature) : undefined;
    if (kernel && !enable) return skip('a Kernel operation in enable mode whose signature carries no enable data');
    if (enable) supplied = ENABLE_DUMMIES ? kernelEnableSignature(dummied(enable)) : op.signature;
  }
  // (Its stand-in validated, or, where none could be made, the signature it was previewed with, as it is: a real one
  // validates, so that run is counted apart, not as the stand-in's.)
  const enabling = (q: Preview) => q.decoding.notes.some(x => /whole operation was simulated.*Kernel's enable mode/.test(x));
  // Modular Account v2's deferred actions (the nonce key's flag 0x02) are the same: the owner signs the action
  // installing a validation, as typed data, and that validation signs the operation.
  // They are replayed as Kernel's are: with the operation's own signature, which carries the action and the owner's
  // signature over it (what the owner signed is previewed on its own: src/typed-data/modular-account.ts). Counted apart.
  let deferred = false;
  if ((BigInt(op.nonce) >> 64n) & 2n) {
    const impl = code.startsWith('0xef0100') ? `0x${code.slice(8, 48)}` : `0x${String(await atParent.call(CHAIN, 'eth_getStorageAt', [sender, ERC1967_SLOT, 'latest']).catch(() => '0x')).slice(-40)}`;
    // (Or one the operation itself deploys through Modular Account v2's factory: it has no code to read yet.)
    if (MODULAR_ACCOUNTS_V2.has(impl.toLowerCase()) || op.initCode.slice(0, 42).toLowerCase() === '0x00000000000017c61b5bee81050ec8efc9c6fecd') { supplied = op.signature; deferred = true; }
  }

  // The request the owner signed, and who might have signed it.
  // A Safe the operation deploys has no fallback handler yet: its setup (in the initCode) names it. A read that fails
  // is tried once more, then the operation skipped: taken as no handler, a Safe's SafeOp was replayed as a hash-signed
  // operation, which the Safe rejects.
  const readFallback = () => atParent.call(CHAIN, 'eth_getStorageAt', [sender, FALLBACK_SLOT, 'latest']);
  let slot: unknown;
  try { slot = await readFallback().catch(async () => { await new Promise(r => setTimeout(r, 1000)); return readFallback(); }); } catch { return skip('a read of its state failed'); }
  // (Zeal's router sets the module up itself, its setup naming none: deployedFallbackHandler reads the one it will.
  // Taken as none, Zeal's deploying SafeOps on Base were replayed as hash-signed operations, which the Safe rejects.)
  const fallback = code === '0x' && safeSetupOf(op.initCode)
    ? await deployedFallbackHandler(op.initCode, (to, data) => atParent.call(CHAIN, 'eth_call', [{ to, data }, 'latest'])) ?? safeSetupOf(op.initCode)!.fallbackHandler
    : `0x${String(slot).slice(-40)}`.toLowerCase();
  const module = SAFE_EXECUTE.includes(op.callData.slice(0, 10)) && SAFE_4337_MODULES[fallback]?.entryPoint === EP ? SAFE_4337_MODULES[fallback] : undefined;
  // (--wallet-stub: an operation signed over its hash only; a SafeOp's or a supertransaction's signature is another's.)
  const walletStub = !supplied && WALLET_STUB && !module && !supertransaction && ecdsaOffsets(op.signature).length ? dummyForm(op.signature) : undefined;
  if (walletStub) supplied = walletStub;
  let request: (signer: string) => { method: string; params: unknown[] }, digest: Hex, kind: string;
  let ctx: Record<string, unknown> = context;
  if (module) {
    kind = 'SafeOp';
    const typed = safeOpTyped(op, fallback, (module.signaturePrefix?.length ?? 0) / 2);
    digest = hashTypedData(typed as never);
    request = signer => ({ method: 'eth_signTypedData_v4', params: [signer, JSON.stringify(typed)] });
  } else if (typedSuper) {
    kind = 'supertransaction';
    digest = typedSuper.digest;
    ctx = { ...context, meeOperations: [{ chainId: CHAIN, entryPoint: EP, operation: rpcForm(op) }] };
    const json = JSON.stringify(typedSuper.typed);
    request = signer => ({ method: 'eth_signTypedData_v4', params: [signer, json] });
  } else if (supertransaction && (VERSION === '0.6' || VERSION === '0.7')) {
    // A K1MeeValidator session's operation in simple mode, or an account's own: the supertransaction's hash its key
    // (its owner) signed (above), with the operation's time bounds where its leaf is MEE's hash of them.
    kind = 'supertransaction';
    digest = supertransaction.root;
    const { root, bare: asIs, bounds } = supertransaction;
    ctx = { ...context, meeOperations: [{ chainId: CHAIN, entryPoint: EP, operation: rpcForm(op), proof: supertransaction.proof, ...(bounds && { lowerBoundTimestamp: bounds.lowerBoundTimestamp.toString(), upperBoundTimestamp: bounds.upperBoundTimestamp.toString() }) }] };
    request = signer => asIs && signer === (sessionKey ?? meeOwner) ? { method: 'eth_sign', params: [signer, root] } : { method: 'personal_sign', params: [root, signer] };
  } else if (VERSION === '0.6' || VERSION === '0.7') {
    kind = 'hash';
    const form = { ...rpcForm(op), ...(supplied && { signature: supplied }) };
    digest = userOpHash(readOperation(form, VERSION)!, EP, CHAIN, VERSION);
    ctx = { ...context, userOperation: { entryPoint: EP, operation: form } };
    // The hash as it is (eth_sign) for a signer whose real signature is over the bare hash, else personal_sign:
    // an account that tries one form first (Kernel v2: the personal_sign form) runs as that wallet's signature makes it.
    request = signer => bare.has(signer) ? { method: 'eth_sign', params: [signer, digest] } : { method: 'personal_sign', params: [digest, signer] };
  } else {
    kind = 'typed';
    // SDKs put an EIP-7702 account's delegate where the EntryPoint receives the 0x7702 marker.
    const initCode = op.initCode.startsWith('0x7702') && code.startsWith('0xef0100') ? `0x${code.slice(8)}${op.initCode.slice(42)}` : op.initCode;
    const typed = { domain: { name: 'ERC4337', version: '1', chainId: CHAIN, verifyingContract: EP }, types: PACKED_TYPES, primaryType: 'PackedUserOperation',
      message: { sender, nonce: op.nonce.toString(), initCode, callData: op.callData, accountGasLimits: op.accountGasLimits, preVerificationGas: op.preVerificationGas.toString(), gasFees: op.gasFees, paymasterAndData: op.paymasterAndData } };
    digest = hashTypedData(typed as never);
    request = signer => ({ method: 'eth_signTypedData_v4', params: [signer, JSON.stringify(typed)] });
  }
  const signers: string[] = [], bare = new Set<string>();
  const add = (a: string | undefined) => { if (a && /^0x[0-9a-f]{40}$/.test(a) && !/^0x0+$/.test(a) && !signers.includes(a)) signers.push(a); };
  if (code.startsWith('0xef0100')) add(sender);
  for (const inner of module ? [] : innerSignatures(op.signature)) for (const h of [hashMessage({ raw: digest }), digest, ...vaultRoots(op.signature).flatMap(root => [hashMessage({ raw: root }), root])]) {
    try {
      const a = (await recoverAddress({ hash: h, signature: inner })).toLowerCase();
      if (h === digest && !signers.includes(a)) bare.add(a);
      add(a);
    } catch { /* not ECDSA */ }
  }
  // A SafeOp's first owner part, as Safe's checkNSignatures reads it after the validity window (r, s, v): a contract
  // owner's (v 0, the owner in r: a passkey through Safe's WebAuthn shared signer signs so), an owner's on-chain
  // approval (v 1, the owner in r), or a signature, over the SafeOp or (v above 30) its eth_sign form. That owner
  // is who signs: a Safe with a passkey and an Ethereum key came out 43% low on Arbitrum One, replayed as the
  // Ethereum key's signature where the passkey had signed (a P-256 check in Solidity, 230,000 gas).
  if (module) {
    const at = 2 + (module.signaturePrefix?.length ?? 0) + 24, part = op.signature.slice(at, at + 130);
    if (part.length === 130) {
      const v = parseInt(part.slice(128), 16);
      try {
        add(v <= 1 ? `0x${part.slice(24, 64)}`.toLowerCase()
          : (await recoverAddress({ hash: v > 30 ? hashMessage({ raw: digest }) : digest, signature: `0x${part.slice(0, 128)}${(v > 30 ? v - 4 : v).toString(16).padStart(2, '0')}` })).toLowerCase());
      } catch { /* not a signature */ }
    }
  }
  // OKX Wallet's account, signed by an Ethereum key: its hash, validUntil, then the signature over the account's
  // own digest of the operation's hash (src/erc4337-sim.ts, okxStubs), or over that digest's EIP-191 form for a key
  // OKX's EIP-191 verifier checks (OKX_EIP191_VERIFIER); the key's hash is its address's.
  if (!module && op.signature.length === 2 + 206) {
    const own = okxDigest(digest, BigInt(`0x${op.signature.slice(66, 78)}`));
    for (const hash of [own, hashMessage({ raw: own })]) {
      try {
        const a = (await recoverAddress({ hash, signature: `0x${op.signature.slice(78)}` })).toLowerCase();
        if (keccak256(a as Hex) === op.signature.slice(0, 66).toLowerCase()) { const i = signers.indexOf(a); if (i >= 0) signers.splice(i, 1); signers.unshift(a); break; }
      } catch { /* not that form */ }
    }
  }
  // Ambire's account, signed in its Standard mode ({r}{s}{v}, then 0x01): over the EIP-712 digest of
  // AmbireOperation(account, the operation's hash) (src/erc4337-sim.ts, AMBIRE_IMPLEMENTATION). Who signed is a key
  // the account gives a privilege to, which it names in no other way.
  if (!module && op.signature.length === 2 + 132 && op.signature.endsWith('01') && await implementationOf(deps, CHAIN, sender) === AMBIRE_IMPLEMENTATION) {
    try {
      const ambire = hashTypedData({ domain: { name: 'Ambire', version: '1', chainId: CHAIN, verifyingContract: sender as Hex, salt: `0x${'00'.repeat(32)}` },
        types: { AmbireOperation: [{ name: 'account', type: 'address' }, { name: 'hash', type: 'bytes32' }] }, primaryType: 'AmbireOperation', message: { account: sender as Hex, hash: digest } });
      const a = (await recoverAddress({ hash: ambire, signature: op.signature.slice(0, 132) as Hex })).toLowerCase();
      const i = signers.indexOf(a); if (i >= 0) signers.splice(i, 1); signers.unshift(a);
    } catch { /* not that form */ }
  }
  const owner = String(await atParent.call(CHAIN, 'eth_call', [{ to: sender, data: '0x8da5cb5b' }, 'latest']).catch(() => '0x'));
  if (/^0x0{24}[0-9a-f]{40}$/i.test(owner)) add(`0x${owner.slice(26)}`.toLowerCase());
  // Long signatures yield junk candidates: addresses read from bytes that happen to parse as a signature. Three are
  // tried, and the right one came after them for two kinds of account, whose own code says who signs (looked up only
  // where the candidates are that many, or the account has an owner()):
  // - Quip's ShrincsWallet: its owner() signs the ECDSA half of a 3 KB signature (Base, 2026-11-19: three operations
  //   shown rejecting the stand-in, 33-44% low, where asked of owner() it validates). Its owner first.
  // - OKX Wallet's account signed by a passkey (any signature but its 103-byte Ethereum key's, whose key is put first
  //   above): a passkey wallet signs as the account itself, which is asked first. On BNB Chain (2026-11-20) 2 of 8
  //   such operations were shown rejecting the stand-in, 2.3% low, the account never asked; a key of OKX's passkey
  //   verifier's type carries a cosigner's real signature too, whose address was asked before it.
  const owned = /^0x0{24}[0-9a-f]{40}$/i.test(owner);
  const runs = owned || signers.length >= 3 ? await implementationOf(deps, CHAIN, sender) : undefined;
  const first = (a: string) => { const i = signers.indexOf(a); if (i >= 0) signers.splice(i, 1); signers.unshift(a); };
  if (owned && SHRINCS_IMPLEMENTATIONS.has(runs ?? '')) first(`0x${owner.slice(26)}`.toLowerCase());
  // (An account its operation deploys has no code yet: its factory says whose it is.)
  if ((runs === OKX_IMPLEMENTATION || op.initCode.toLowerCase().startsWith(OKX_FACTORY)) && op.signature.length !== 2 + 206) first(sender);
  // First, a Kernel permission's recorded owner (whose signature recovers to someone else).
  const recorded = code.length > 2 && !module ? await permissionOwner((to, data) => atParent.call(CHAIN, 'eth_call', [{ to, data }, 'latest']) as Promise<string>, sender, BigInt(op.nonce)) : undefined;
  if (recorded) { const i = signers.indexOf(recorded); if (i >= 0) signers.splice(i, 1); signers.unshift(recorded); }
  // First of all, a K1MeeValidator session's key, or the owner whose own K1MeeValidator checks it (above).
  for (const key of [sessionKey, meeKept, meeOwner]) if (key) { const i = signers.indexOf(key); if (i >= 0) signers.splice(i, 1); signers.unshift(key); }
  add(sender);
  let p!: Preview, tried = 0;
  // A supertransaction's preview shows its operation as "Operation 1 (chain): …": read as the operation's own.
  const previewOf = async (q: { method: string; params: unknown[] }) => { atEntryPoint = []; const r = await previewRequest(q, ctx, deps), shown = kind === 'supertransaction' ? asOperation(r) : r; runsOf.set(shown, atEntryPoint); return shown; };
  // Public nodes refuse heavy simulations: with the block's earlier transactions, a full block can be one. The
  // preview then has no simulation at all, and runs again without them.
  const ran = (q: Preview) => q.decoding.notes.some(x => /simulat/.test(x)) || q.details.some(d => d.label === 'Gas cost (simulated)');
  let prefixDropped: string | undefined;
  let prefixUnpriced = false;
  const wholeOf = (q: Preview) => q.decoding.notes.some(x => /whole operation was simulated/.test(x));
  /** The block's earlier transactions were run on a little over what each used, where on their own limits the operation didn't run whole (see `crowded`). */
  let earlierOnLess = false;
  const earlierUnpaid = (q: Preview) => q.warnings.some(w => w.code === 'userop_simulation_failed' && /insufficient funds for gas \* price \+ value/.test(w.message));
  // The first three candidates, then the account itself if it wasn't one of them: a passkey wallet of any kind signs
  // as the account, whatever its signature's bytes recover as.
  const candidates = signers.slice(0, 3);
  if (!candidates.includes(sender)) candidates.push(sender);
  for (const signer of candidates) {
    tried++;
    p = await previewOf(request(signer));
    if (!ran(p) && prefix === ownBefore && pricedBefore) { prefix = pricedBefore; p = await previewOf(request(signer)); }
    if (!ran(p) && (prefix === pricedBefore || prefix === ownBefore)) { prefix = before; p = await previewOf(request(signer)); }
    // The earlier transactions' own gas limits can leave the block less than the bundle had on the chain. A node that
    // adds limits up (BNB Chain's) then holds the operation to what is left, and says nothing: on BNB Chain
    // (2026-11-29, block 136,409,841) 62 transactions with limits of 79,921,855 in a block of 80,000,000 left an
    // operation 78,145 gas. Its validation ran out, which read as the account refusing the stand-in ("AA23
    // reverted"), and only its calls were shown; with none of them it validated and ran whole. Such a block's earlier
    // transactions are run on a little over what each used instead, where the operation then runs whole.
    const crowded = prefix === ownBefore && !!ownBefore && !!pricedBefore && ownBefore.every(q => q.gas !== undefined) && ownBefore.reduce((sum, q) => sum + q.gas!, 0n) + BigInt(tx.gas) > BigInt(block.gasLimit);
    if (crowded && ran(p) && !wholeOf(p)) {
      const first = p;
      prefix = pricedBefore!; p = await previewOf(request(signer));
      if (!wholeOf(p)) { prefix = ownBefore!; p = first; } else earlierOnLess = true;
    }
    // The whole operation's run refused for an earlier transaction that can't pay ("insufficient funds for gas * price
    // + value"), where its calls alone ran: the stand-ins for the signature change what the block's earlier
    // transactions cost too (a call to ecrecover goes on to the precompile at another address, cold for them: 2,900
    // gas more each). On Ethereum (block 26,454,693) a payout checked against several signatures, 169,256 gas of its
    // 191,339, ran out of gas so, and the transfer its sender made next had nothing to send: the node refused the
    // block, for two operations after it (and for two in a block the day before). Then the earlier transactions
    // without gas limits or prices, which such a one gets through on.
    if (earlierUnpaid(p) && (prefix === pricedBefore || prefix === ownBefore)) { prefix = before; prefixUnpriced = true; p = await previewOf(request(signer)); }
    // Then with only the account's own and the other bundles among them, then with none.
    const narrow = async (why: string) => {
      if (related.length > essential.length && related.length < prefix.length) { prefix = related; prefixDropped = `${why}: only the account's own and the other bundles ran first`; p = await previewOf(request(signer)); return; }
      prefix = essential; prefixDropped = why; p = await previewOf(request(signer));
    };
    if (!ran(p) && prefix.length > essential.length) await narrow('the node refused the block with them');
    if (!ran(p) && prefix.length > essential.length) await narrow('the node refused the block with them');
    // A full block's earlier transactions can use nearly all of the node's gas cap for a simulated block (publicnode's
    // 50M, under Ethereum's 60M blocks), leaving the operation too little: the EntryPoint runs out of gas (AA95),
    // which on-chain it didn't. Then without them.
    const outOfGas = (q: Preview) => q.warnings.some(w => w.code === 'userop_rejected' && /\bAA95\b/.test(w.message));
    // (First on less gas each, where they ran on their own limits.)
    if (outOfGas(p) && prefix === ownBefore && pricedBefore) { prefix = pricedBefore; p = await previewOf(request(signer)); }
    if (outOfGas(p) && prefix.length > essential.length) await narrow("they left too little of the node's gas cap for the operation");
    if (outOfGas(p) && prefix.length > essential.length) await narrow("they left too little of the node's gas cap for the operation");
    // The whole operation didn't run and nothing says why (no rejection, no validation revert): the node failed the
    // simulation, which a heavy block refused under load does (alone, the same operations ran whole). Once more.
    // (Or the preview says the node failed it, userop_simulation_failed: a rate limit or a timeout the preview's own
    // second ask didn't get past.)
    const unexplained = (q: Preview) => ran(q) && !q.decoding.notes.some(x => /whole operation was simulated|validation reverts on a stand-in/.test(x)) && !q.warnings.some(w => w.code === 'userop_rejected');
    if (unexplained(p)) { await new Promise(r => setTimeout(r, 1500)); p = await previewOf(request(signer)); }
    // A passing node failure still there (a rate limit, a timeout: the preview asked twice): once more, ten seconds on
    // (as for a read refused for the rate), while the node still keeps the block's state.
    if (/asked twice/.test(nodeFailure(p) ?? '') && (ONE || !STATE_SECONDS[CHAIN] || Date.now() / 1000 - Number(block.timestamp) + 15 < STATE_SECONDS[CHAIN])) { await new Promise(r => setTimeout(r, 10_000)); p = await previewOf(request(signer)); }
    // The stand-in made without a read the node failed, twice (the preview says so): once more, ten seconds on,
    // where the node still keeps the block's state.
    if (p.decoding.notes.some(x => STAND_IN_UNREAD.test(x)) && (ONE || !STATE_SECONDS[CHAIN] || Date.now() / 1000 - Number(block.timestamp) + 15 < STATE_SECONDS[CHAIN])) { await new Promise(r => setTimeout(r, 10_000)); p = await previewOf(request(signer)); }
    // A wrong guess shows as the account rejecting the stand-in, or as its validation reverting on a shape for
    // another key (a passkey account given an ECDSA stand-in for a non-owner): either way, the next candidate.
    if (!p.decoding.notes.some(x => STAND_IN_REJECTED.test(x) || STAND_IN_UNREAD.test(x) || /validation reverts on a stand-in/.test(x))) break;
  }

  // --dump: the preview itself, to look at one operation closely.
  if (arg('dump', '')) writeFileSync(arg('dump', ''), JSON.stringify(p, null, 1));

  // What happened, and what the preview says.
  const event = r.logs.find(l => l.address.toLowerCase() === EP && l.topics[0] === UOE && `0x${l.topics[2].slice(26)}` === sender && BigInt(l.data.slice(0, 66)) === BigInt(op.nonce));
  // A relaying contract may have left it out of what it passed on (or the transaction's input wasn't the bundle).
  if (!event) return skip('no UserOperationEvent for it in its receipt');
  const succeeded = BigInt(`0x${event.data.slice(66, 130)}`) === 1n, actualGasCost = BigInt(`0x${event.data.slice(130, 194)}`), actualGasUsed = BigInt(`0x${event.data.slice(194, 258)}`);
  const whole = p.decoding.notes.some(x => /whole operation was simulated/.test(x));
  const unread = p.decoding.notes.map(x => /the balances couldn't be read after it: (.*)\); the final result/.exec(x)?.[1]).find(Boolean);
  const reverts = p.warnings.some(w => ['userop_execution_reverts', 'userop_postop_reverts', 'safe_tx_reverts'].includes(w.code));
  // An outcome the receipt doesn't share, of an operation replayed after part of its block: which of the block's
  // earlier transactions ran first was chosen by what the bundle's receipt logs (keptEarlier), and an operation that
  // failed on the chain logged nothing of the contracts it called. Where the preview's run logs events that
  // transactions left out logged too, from the same contracts, the operation is replayed once more with those kept
  // as well. On Ethereum (2026-12-08, block 26587092) an operation 837th in its block previewed as minting one of a
  // SeaDrop collection for 0.02 ETH, and failed on the chain: the block's 295th, 301st and 353rd transactions had
  // minted the collection's last thirteen (ids 988 to 1000), each logging SeaDrop's SeaDropMint, and the last 400
  // hold none of them. The operation as mined went through on that state too.
  if (whole && succeeded === reverts && leftOut && !alsoBy.length && earlierReceipts) {
    // (The run the preview shows, and its events: keptRun.)
    keptRun(p);
    const kept = new Set(earlier.map(t => t.hash.toLowerCase())), logged = ranLogs ?? [];
    if (keptEarlier(all, earlierReceipts, [...(r.logs ?? []), ...logged], 400).some(i => !kept.has(all[i].hash.toLowerCase()))) return replay(item, logged);
  }
  const rejected = p.warnings.find(w => w.code === 'userop_rejected')?.message;
  const fallbackNote = p.decoding.notes.find(x => /validation reverts on a stand-in/.test(x));
  const nodeFailed = whole ? undefined : nodeFailure(p);
  const simCost = p.details.find(d => d.label === 'Gas cost (simulated)')?.raw;
  const paymaster = op.paymasterAndData.length >= 42 ? `0x${op.paymasterAndData.slice(2, 42)}`.toLowerCase() : null;
  // The operation's own part of the receipt: the bundle's validation (up to BeforeExecution), and what ran from the
  // previous operation's UserOperationEvent to its own. Another operation of the bundle can move this account's
  // tokens too: in a bundle of six on BNB Chain each account's operation sent on what the one before had sent it,
  // and across the whole receipt each account had moved nothing.
  const ownEvent = r.logs.indexOf(event), isEp = (l: { address: string }) => l.address.toLowerCase() === EP;
  const validated = r.logs.findIndex(l => isEp(l) && l.topics[0] === BEFORE_EXECUTION);
  const previous = r.logs.slice(0, ownEvent).map((l, i) => (isEp(l) && l.topics[0] === UOE ? i : -1)).filter(i => i >= 0).at(-1) ?? validated;
  const own = r.logs.filter((_, i) => i <= validated || (i > previous && i <= ownEvent));
  // The fee in a token: what the paymaster took, else the smallest transfer out (feesIn, scripts/userop-tokens.ts).
  const { fees, charged } = feesIn(own, sender, paymaster);
  // What the preview shows moving, account by account (scripts/userop-tokens.ts), against what moved for each in the
  // receipt: compared as the operation's account's, a Safe's 14,783 USDT going out (its owner, the account, ran a
  // transaction on it) showed on Arbitrum One against the account's own movements, which were none.
  const tokens = await compareTokens(own, sender, p.assetChanges ?? [], tokenLike);
  const abs = (x: bigint) => (x < 0n ? -x : x);
  // A gas-priced fee (a paymaster's, or a fee collector's) moves with the gas: within 1% of the smallest transfer out.
  // A share-based token's balance can move a base unit or two from the amount its Transfer event logs: the preview reads
  // balances, the receipt side here reads events. A gas-priced fee moves with the gas: within 1% for its rounding, and
  // for an operation in a bundle of several (whose gas comes out higher, above) by its gas difference too.
  // What the operation paid for gas; for a gasless one (it paid nothing: its bundler bears the cost), the gas it used.
  const simUsed = p.details.find(d => d.label === 'Gas used (simulated)')?.raw;
  const gasCompared = actualGasCost > 0n ? (simCost !== undefined ? { simulated: simCost, actual: actualGasCost } : undefined) : simUsed !== undefined && actualGasUsed > 0n ? { simulated: simUsed, actual: actualGasUsed, gasless: true } : undefined;
  const gasPercent = gasCompared ? Number((BigInt(gasCompared.simulated) - gasCompared.actual) * 100_000n / gasCompared.actual) / 1000 : undefined;
  // (and for one run a second after its block, BNB Chain, whose gas isn't judged either, see below)
  // A paymaster's fee is priced on its own count of the gas, which can move further than the EntryPoint's: Pimlico's
  // singleton paymaster charges for the gas before its postOp, a fixed postOp gas and its own estimate of the
  // EntryPoint's penalty on unused execution gas: up to 14% more or less than the EntryPoint counts (over 6,040
  // of its operations on Ethereum); and the EntryPoint's penalty takes back a tenth of an execution gas difference
  // that the fee keeps. So the fee moves by up to 1.3 times the gas's percentage (the second of two operations in a
  // bundle, its paymaster's and token's state cold in the replay: USDC fee 17.1% high, its gas about 15%). Only for
  // the paymaster's fee (charged): the smallest transfer out, taken as the fee where no paymaster's is seen, moves by
  // the gas's percentage at most, else an amount that is wrong passes as a fee.
  // (And for an operation whose gas isn't judged for what its preview said it didn't know, set below: the fee its
  // paymaster charges is priced on that gas. Only that fee: the smallest transfer out, taken as a fee where no
  // paymaster's is seen, may be the operation's own payment, and an amount 39% off would pass as one.)
  let gasNotJudged = false;
  const feeSlack = (token: string) => BigInt(Math.ceil(1 + ((ops.length > 1 || timeBumped || relayed || (gasNotJudged && charged.has(token))) && gasPercent !== undefined ? (charged.has(token) ? 1.3 : 1) * Math.abs(gasPercent) : 0)));
  const feeLike = (t: Compared) => !t.account && fees.has(t.token) && abs(BigInt(t.simulated) - BigInt(t.actual)) * 100n <= fees.get(t.token)! * feeSlack(t.token);
  // Run a second after its block (BNB Chain): a swap's output or a reward can differ by that second, within a
  // ten-thousandth (as scripts/accuracy.ts allows).
  const secondLate = (t: Compared) => timeBumped && abs(BigInt(t.simulated) - BigInt(t.actual)) * 10_000n <= abs(BigInt(t.actual));
  // A gas-priced fee taken inside an amount (a relayer keeping its fee from a swap's output before it reaches the
  // account, so no transfer of the account's shows it): the amount is off by less, in proportion, than the gas is,
  // and against the account when the simulated gas is higher. Three Ethereum swaps were 0.006-0.022% off so, their
  // gas 0.02-0.16% high.
  const feeInside = (t: Compared) => {
    if (t.account || gasPercent === undefined || gasPercent === 0 || Math.abs(gasPercent) >= 5) return false;
    const d = BigInt(t.simulated) - BigInt(t.actual);
    return (d < 0n) === (gasPercent > 0) && abs(d) * 100_000n <= abs(BigInt(t.actual)) * BigInt(Math.ceil(Math.abs(gasPercent) * 1000));
  };
  const matchOf = () => tokens.every(t => t.actual === t.simulated) ? 'exact'
    : tokens.every(t => t.actual === t.simulated || feeLike(t) || feeInside(t)) ? 'fee'
    : tokens.every(t => abs(BigInt(t.simulated) - BigInt(t.actual)) <= 2n || feeLike(t) || secondLate(t)) ? 'units' : 'other';
  let tokenMatch = matchOf();
  // A token whose events don't account for its balances (a tax token on Base took 1% of a sale with no Transfer for
  // it): where the events and the preview disagree, the account's balance across the block decides, if it is what
  // the preview has (the account's other operations in the block would move it too, so only an exact match counts).
  let byBalance = 0, createdElsewhere = false;
  if (tokenMatch === 'other') {
    const balanceAt = async (token: string, account: string, tag: string) => { try { return BigInt(String(await rpc.call(CHAIN, 'eth_call', [{ to: token, data: `0x70a08231${account.slice(2).padStart(64, '0')}` }, tag]))); } catch { return undefined; } };
    for (const t of tokens.filter(x => x.actual !== x.simulated)) {
      const before = await balanceAt(t.token, t.account ?? sender, parent), after = await balanceAt(t.token, t.account ?? sender, r.blockNumber);
      if (before !== undefined && after !== undefined && (after - before).toString() === t.simulated) { t.actual = t.simulated; byBalance++; }
    }
    if (byBalance) tokenMatch = matchOf();
  }
  // A token the operation creates can land at another address in the simulation than it did on-chain (where a
  // contract is created can follow from who sends the bundle: an operation on Base minted itself a new token at a
  // different address in each replay). The preview says so; here the two count as one when neither token existed
  // before the block and the amounts are the same.
  if (tokenMatch === 'other') {
    const absent = async (token: string) => { try { return String(await rpc.call(CHAIN, 'eth_getCode', [token, parent])) === '0x'; } catch { return false; } };
    for (const a of tokens.filter(x => x.simulated === '0' && x.actual !== '0')) {
      const b = tokens.find(x => x.actual === '0' && x.simulated === a.actual && x.account === a.account);
      if (b && p.warnings.some(w => w.code === 'token_created_here') && await absent(a.token) && await absent(b.token)) { a.simulated = a.actual; tokens.splice(tokens.indexOf(b), 1); createdElsewhere = true; }
    }
    if (createdElsewhere) tokenMatch = matchOf();
  }
  // A token whose events don't say what its balanceOf does, where other transactions in the block move the balance
  // too (so the balance across the block can't decide): an Aave debt token's mint logs the interest accrued since the
  // account's last action with the amount (a borrow of 150 USDC on Base logged 150.179495 of debt), and a token
  // that pays out pending rewards when its holder sends logs them as coming in (on BNB Chain an account sending 315.77
  // logged 315.75 back), where balanceOf had counted both already; holders' rewards there grow as others trade in the
  // block. The operation as it was mined, its real signature in place of the stand-in, is run on the state the
  // preview ran on, between reads of the account's balance: where that run logs for the token and the account what
  // the receipt logs (it did what happened: the same Transfers, and a wrapper's Deposits and Withdrawals, which move
  // the balance as much; a receipt logging none for them says nothing of the run) and the account's operation fared
  // as it did, its balance change is what happened, and is compared in place of the events'.
  let byReplay = 0;
  // (Its gas limit the bundle's, and what the warm access list costs to name on top: EIP-2930's 2,400 an address and 1,900 a slot.)
  const naming = warm.reduce((sum, w) => sum + 2_400n + (typeof w === 'string' ? 0n : 1_900n * BigInt(w.storageKeys.length)), 0n);
  const mined: SimulationRequest = { chainId: CHAIN, from: tx.from.toLowerCase(), to: EP, value: 0n, gas: BigInt(tx.gas) + naming, ...(bundlePrice !== undefined && { gasPrice: bundlePrice }),
    data: encodeFunctionData({ abi: HANDLE_OPS, functionName: 'handleOps', args: [[op] as never, beneficiary] }) };
  const opEvent = (logs: { address: string; topics: string[]; data: string }[]) => logs.find(l => l.address === EP && l.topics[0] === UOE && `0x${l.topics[2].slice(26)}` === sender && BigInt(l.data.slice(0, 66)) === BigInt(op.nonce));
  if (tokenMatch === 'other') {
    const differing = tokens.filter(x => x.actual !== x.simulated);
    const reads: SimulationRequest[] = differing.map(t => ({ chainId: CHAIN, from: '0x0000000000000000000000000000000000000000', to: t.token, data: `0x70a08231${(t.account ?? sender).slice(2).padStart(64, '0')}` as Hex, value: 0n }));
    const out = await node.simulateBatch([...reads, mined, ...reads]).catch(() => null);
    const minedRun = out?.[reads.length];
    const replayed = minedRun?.status === 'success' ? opEvent(minedRun.logs ?? []) : undefined;
    if (replayed && (BigInt(`0x${replayed.data.slice(66, 130)}`) === 1n) === succeeded) {
      differing.forEach((t, i) => {
        const before = out![i]?.status === 'success' ? out![i].returnData : undefined, after = out![reads.length + 1 + i]?.status === 'success' ? out![reads.length + 1 + i].returnData : undefined;
        const account = t.account ?? sender;
        if (!/^0x[0-9a-f]{64}$/i.test(before ?? '') || !/^0x[0-9a-f]{64}$/i.test(after ?? '') || !movedAlike(minedRun!.logs ?? [], own, t.token, account)) return;
        t.actual = (BigInt(after!) - BigInt(before!)).toString();
        byReplay++;
      });
    }
    if (byReplay) tokenMatch = matchOf();
  }
  // An outcome the receipt doesn't share: the operation as it was mined (its own signature, its bundle's gas limit and
  // price) is run on the state the preview ran on. Where it fares as the preview did, that state, or the run, isn't
  // the chain's: the stand-in and the preview's own price and limits aren't the cause. Where it fares as on the
  // chain, the preview's difference is its own. (Reported with the outcome; nothing is judged by it.)
  let minedOutcome: string | undefined;
  if (whole && succeeded === reverts) {
    // (A bundle over the cap on an Amsterdam block in the local EVM, which meters what it holds for new state.)
    const local = state && BigInt(tx.gas) > ORDINARY_GAS_CAP ? simulator.trace : undefined;
    const run = (await (local ? local([mined]) : node.simulateBatch([mined])).catch(() => null))?.[0], own = run?.status === 'success' ? opEvent(run.logs ?? []) : undefined;
    minedOutcome = !run ? 'not run' : run.status !== 'success' ? `its bundle reverted here: ${String(run.revertReason ?? '').slice(0, 80)}`
      : !own ? 'its operation not run here' : (BigInt(`0x${own.data.slice(66, 130)}`) === 1n) === succeeded ? 'as on the chain' : `as the preview did, ${succeeded ? 'failing' : 'succeeding'}: the state or the run isn't the chain's`;
    // Where it fares as on the chain, once more as sent by another address than its bundler (the preview's stand-in
    // for a bundler it can't know): calls that read who sends the bundle (tx.origin: a relayer an app trusts, a
    // seed for a draw) come out otherwise, and neither the stand-in signature nor the gas is why. Said with the
    // outcome, for a state that is gone by the time anyone reads this (Arbitrum One's public node keeps it about
    // thirty seconds, and the run of 2026-11-25 left "simulated failing, the receipt succeeded (as mined: as on the
    // chain)" with nothing to tell the two apart).
    if (minedOutcome === 'as on the chain' && !local && tx.from.toLowerCase() !== OTHER_BUNDLER) {
      const other = (await node.simulateBatch([{ ...mined, from: OTHER_BUNDLER, stateOverrides: { ...mined.stateOverrides, [OTHER_BUNDLER]: { balance: `0x${(10n ** 24n).toString(16)}` } } }]).catch(() => null))?.[0];
      const event = other?.status === 'success' ? opEvent(other.logs ?? []) : undefined;
      minedOutcome += !other ? '; from another sender: not run' : !event ? `; from another sender: its bundle didn't run (${String(other.revertReason ?? other.status).slice(0, 60)})`
        : (BigInt(`0x${event.data.slice(66, 130)}`) === 1n) === succeeded ? '; from another sender than its bundler too' : `; from another sender than its bundler it fares as the preview did: its calls read who sends the bundle (tx.origin)`;
    }
  }
  // The native coin: what the preview shows the account's calls moving (its EntryPoint deposit counted as its own,
  // without the gas: src/erc4337-sim.ts withoutGas), against what its balance and its deposit together did across the
  // block, plus the gas the deposit paid (unless a paymaster paid it). Reported, not judged: the block's other
  // transactions can move the account's coin too. Said where they may have: another operation of the account's in the
  // block, or a bundle the account sends itself (an EIP-7702 account paying the transaction's fee, perhaps its own
  // beneficiary).
  let native: Row | undefined;
  if (ran(p)) {
    const simulated = (p.assetChanges ?? []).filter(c => c.asset === 'native' && c.basis !== 'requested' && (c.account ?? sender).toLowerCase() === sender)
      .reduce((sum, c) => sum + (c.direction === 'out' ? -1n : 1n) * BigInt(c.raw ?? '0'), 0n);
    const holds = async (tag: string) => {
      try {
        const [balance, deposit] = await Promise.all([call<string>('eth_getBalance', [sender, tag]), call<string>('eth_call', [{ to: EP, data: `0x70a08231${sender.slice(2).padStart(64, '0')}` }, tag])]);
        return BigInt(balance) + BigInt(deposit);
      } catch { return undefined; }
    };
    const [was, is] = [await holds(parent), await holds(r.blockNumber)];
    // (An account that is its own paymaster pays its gas from its own deposit, as with none.)
    const sponsored = !!paymaster && !/^0x0{40}$/.test(paymaster) && paymaster !== sender;
    // Its stake withdrawn to another address leaves neither its balance nor its deposit: the preview lists it as sent,
    // from the EntryPoint's StakeWithdrawn event (withoutGas), and so it is counted here, from the receipt's.
    const staked = r.logs.filter(l => isEp(l) && l.topics[0] === STAKE_WITHDRAWN && `0x${l.topics[1].slice(26)}` === sender && `0x${l.data.slice(26, 66)}`.toLowerCase() !== sender)
      .reduce((sum, l) => sum + BigInt(`0x${l.data.slice(66, 130)}`), 0n);
    const others = await call<unknown[]>('eth_getLogs', [{ address: EP, topics: [UOE, null, `0x${sender.slice(2).padStart(64, '0')}`], fromBlock: r.blockNumber, toBlock: r.blockNumber }]).then(l => l.length - 1, () => undefined);
    const mixed = others === undefined ? 'its other operations in the block unknown' : others > 0 ? `${others} other operation${others === 1 ? '' : 's'} of the account's in the block`
      : tx.from.toLowerCase() === sender || beneficiary.toLowerCase() === sender ? 'the account sends its own bundle' : undefined;
    if (was !== undefined && is !== undefined) {
      const actual = is - was + (sponsored ? 0n : actualGasCost) - staked;
      native = { simulated: simulated.toString(), actual: actual.toString(), match: simulated === actual ? 'exact' : 'other', ...(mixed && { mixed }) };
    }
  }
  rows.push({
    hash, block: n, kind, sender, ...(relayed && { relayedBy: relayed }), ...(ops.length > 1 && { bundle: { size: ops.length, index } }), signersTried: tried, ...(prefixDropped && { prefix: `dropped: ${prefixDropped}` }), ...(leftOut && !prefixDropped && !state && { leftOut }), ...(alsoBy.length && leftOut && !prefixDropped && !state && { keptByRun: true }), ...(prefixUnpriced && !prefixDropped && { prefixUnpriced }), ...(node.roomGiven && !prefixDropped && !prefixUnpriced && { earlierRoomy: node.roomGiven }), outcome: succeeded === !reverts, ...(minedOutcome && { minedOutcome }), succeeded, whole, standIn: whole ? (p.decoding.notes.some(x => STAND_IN_REJECTED.test(x) || STAND_IN_NOT_TAKEN.test(x)) ? 'rejected' : walletStub ? (p.decoding.notes.some(x => /in the form of the wallet's own|in the account's own form|in the form of the signer's last signature/.test(x)) ? 'validated' : 'as signed') : supplied && !enabling(p) ? 'as signed' : 'validated') : undefined,
    ...(supplied && !walletStub && !deferred && { enableMode: ENABLE_DUMMIES ? 'dummies' : 'signed' }), ...(deferred && { deferredAction: true }), ...(earlierOnLess && { earlierOnLess: true }), ...(walletStub && { walletStub: true }), ...(session && { session, sessionValidator }), ...(ownSimple && { meeOwner: true }),
    // Where the account rejected the stand-in, who the preview says signs it instead (the stand-in's own reason).
    ...(whole && rejectedWhy(p) && { rejectedWhy: rejectedWhy(p) }),
    ...(nodeFailed && { nodeFailed: true }),
    // The node failed it where gas decides and the local EVM's run, at what ecrecover costs, went through and is the
    // one shown (userop_gas_tight: src/erc4337-sim.ts atPrecompilePrice).
    ...(p.warnings.some(w => w.code === 'userop_gas_tight') && { tight: true }),
    // The node failed it there and the local EVM's run of it wasn't had (userop_gas_unchecked): the failure shown is
    // the node's, and the preview says nothing checked it.
    ...(p.warnings.some(w => w.code === 'userop_gas_unchecked') && { unchecked: true }),
    callsOnlyBecause: whole ? undefined : nodeFailed ?? rejected ?? fallbackNote ?? (p.warnings.some(w => w.code === 'userop_account_no_code') ? 'no code at the account before the bundle (delegated in it)'
      : p.decoding.notes.find(x => /simulat/.test(x)) ?? "the simulation didn't run (the node refused or failed it)"),
    gas: gasCompared ? { simulated: gasCompared.simulated, actual: gasCompared.actual.toString(), percent: gasPercent, ...(gasCompared.gasless && { gasless: true }) } : undefined,
    // Without any simulation (the node refused it) there are no simulated movements to compare.
    ...(!ran(p) && { notSimulated: true }),
    ...(byBalance && { tokensByBalance: byBalance }), ...(byReplay && { tokensByReplay: byReplay }), ...(createdElsewhere && { tokenCreated: true }),
    // The node didn't answer the reads of balances after the run (a public node rate limiting): the amounts are the
    // events', which the preview's note says, with the node's answer (src/evm/transaction.ts simulationNote).
    ...(unread && { unread }),
    tokens: tokens.length && ran(p) ? tokenMatch : undefined, tokenDiffs: tokenMatch === 'exact' || !ran(p) ? undefined : tokens.filter(t => t.actual !== t.simulated),
    ...(native && (native.simulated !== '0' || native.actual !== '0') && { native }),
  });
  const row = rows.at(-1)!;
  // Run a second after its block (BNB Chain, above): its gas isn't judged, and an outcome that differs is reported.
  if (timeBumped) row.timeBumped = true;
  // Where the preview was wrong (not a shape the stand-in doesn't take, or a node refusing): an outcome it got
  // wrong; and, where it simulated the whole operation on the state the operation met, gas 5% or more off (for an
  // operation alone in its bundle, above) or token movements beyond rounding. Calls simulated alone leave out the gas
  // payment and any paymaster's charge, as their preview says; without the block's earlier transactions, amounts can
  // move. The summary (scripts/replay-summary.ts) reads this.
  // An outcome the preview got wrong while saying why it might (an account handed the stand-in signature while it
  // runs its calls, see userop_execution_reverts) is counted apart, as warned; with calls that didn't run as they
  // did, its gas and token movements aren't compared either.
  // So is one whose calls were simulated alone (validation reverted on the stand-in): what they meet without it isn't
  // what the operation met; a shape to add, not a wrong preview.
  const callsAlone = !row.whole && !row.notSimulated;
  const handedSignature = p.warnings.some(w => w.code === 'userop_execution_reverts' && /handed the whole operation, its signature included/.test(w.message));
  // And one replayed without its block's earlier transactions (the node refused them): it didn't meet what the
  // operation met, and an earlier transaction can be what made the operation fail (another keeper's bundle, above).
  // And one the chain's node failed where gas decides, mined succeeding, whose run at what the chain charges the
  // preview asked of the local EVM and didn't get (userop_gas_unchecked: the node rate limiting its reads, or the
  // run out of time). The preview says the failure is the node's word and unchecked, and that the operation can go
  // through: what it said it couldn't check isn't a wrong preview. On Arbitrum One (2026-12-07, 0x0ae01986…209b) the
  // one such run of a day's 5,796 operations got HTTP 429 from the public node, and the operation, on a call gas
  // limit of 192,104 with nothing to spare, counted as a wrong outcome. The count of runs not answered is in the
  // summary either way; one mined failing is judged as any (the preview said it fails).
  const unchecked = !!row.unchecked && succeeded;
  const warned = !row.outcome && (timeBumped || callsAlone || handedSignature || !!row.prefix || unchecked);
  // The preview's own warning first: on BNB Chain most such operations are also run a second late.
  if (warned) row.warned = handedSignature ? 'outcome' : callsAlone ? 'outcome (its calls simulated alone)' : row.prefix ? "outcome (replayed without its block's earlier transactions)" : unchecked ? "outcome (the node's run failed where gas decides, and the local EVM's run at what the chain charges wasn't had: the preview says the failure is unchecked)" : 'outcome (run a second after its block)';
  const judged = row.whole === true && !row.prefix && !warned;
  // A passkey's assertion whose clientDataJSON carries the key Chrome adds to some at random
  // ("other_keys_can_be_added_here", 109 bytes; 35 of 163 of the bullbit.ai wallet's operations on Base): which
  // will get it isn't known before signing, and the stand-in has none. An account that reads clientDataJSON byte by
  // byte pays for it (the bullbit.ai wallet 30,296 gas, 4-7% of its operations' gas). Its gas is reported, not judged:
  // for that wallet only. For the others measured (ZeroDev's and Safe's passkeys) the key costs nothing measurable, and
  // not judging it hid real errors (190% and -23%, of stand-ins on another verification path).
  if (op.signature.toLowerCase().includes(CHROME_EXTRA_KEY) && await implementationOf(deps, CHAIN, sender) === BULLBIT_IMPLEMENTATION) row.passkeyExtraKey = true;
  // A ZeroDev passkey account whose wallet's way of verifying wasn't known (no earlier operation of its in the node's
  // reach, and none said with the operation: the preview takes its chain's usual way and says so, with what the other
  // costs, zeroDevAssumed), and which signed the other way: on Base (2026-11-22) a walllet account, without the
  // precompile where 34 of 34 others had used it, its last operation 3,000,000 blocks back, 58% low. What the preview
  // said it didn't know isn't a wrong preview: its gas is reported, not judged.
  // Only where the gas is off as that verifier's cost is: the way taken the cheaper one, the operation short by about
  // 335,000 gas (250,000 to 420,000: what the contract's check costs moves with the signature), or over by it the
  // other way. Anything else is judged as any operation's.
  const assumed = p.decoding.notes.find(x => /How this account's wallet has a passkey's signature verified isn't known/.test(x));
  if (assumed && gasCompared && zeroDevFlag(op.signature) === !/taken to use the chain's P-256 precompile/.test(assumed)) {
    const tookPrecompile = /taken to use the chain's P-256 precompile/.test(assumed);
    // (In gas: the cost's difference at the price the operation paid.)
    const short = gasCompared.gasless ? gasCompared.actual - BigInt(gasCompared.simulated) : (gasCompared.actual - BigInt(gasCompared.simulated)) * actualGasUsed / gasCompared.actual;
    const gap = tookPrecompile ? short : -short;
    if (gap >= 250_000n && gap <= 420_000n) row.passkeyVerifierAssumed = true;
  }
  // A Safe whose Zeal passkey owner's app wasn't known (no earlier operation it signed in the node's reach: the
  // preview takes the form of Zeal's site and says so, with what the others cost, zealFormAssumed), and which signed
  // in another: on OP Mainnet (2026-12-07, 0x2de5c73d…2cf4) a Safe's owner signed in Zeal's Android app, whose
  // origin the signer's check finds first, and the operation came out 7.9% over (about 40,700 gas; the signer's
  // isValidSignature there 311,685 gas in the app's form, 348,173 in the site's). Its gas is reported, not judged,
  // as for the ZeroDev wallet above, and only where it is off as that form's cost is: over by 8,000 to 60,000 gas
  // for the Android app's (16,081 on Arbitrum One and 36,488 on OP Mainnet for the check alone; a P-256
  // verification in Solidity moves by thousands with the signature), short by 150,000 to 300,000 for the browser
  // extension's (223,140 on Arbitrum One). Any other origin, or gas off by anything else, is judged as any.
  const zealAssumed = p.decoding.notes.some(x => /^Which of Zeal's apps this owner's passkey signs in isn't known/.test(x));
  // The same for the form a browser signs in, which the signer's check pays for by the byte (about 2,300 gas each:
  // src/safe-sim.ts ZEAL_DEFAULT_FORM, measured on OP Mainnet, 2026-12-08). With the site's form assumed: short by
  // 30,000 to 65,000 for a browser's assertion (its `crossOrigin` member, 46,800), and by 230,000 to 340,000 where
  // Chrome added the member it adds to about one in five (287,000). With a browser's form found, which the stand-in
  // takes without that member and says so (ZEAL_CHROME_MEMBER): short by 190,000 to 290,000 where this one got it
  // (240,100). A Base deploy so signed had come out 24% low, and nothing said why it might.
  const zealBrowser = p.decoding.notes.some(x => /^This owner's passkey last signed in a browser\. Chrome adds a member/.test(x));
  const clientData = zealAssumed || zealBrowser ? Buffer.from(op.signature.slice(2), 'hex').toString('latin1') : '';
  const signedAt = clientData.match(/"origin":"([\x20-\x7e]{1,200}?)"/)?.[1], chromeMember = clientData.includes('"other_keys_can_be_added_here"');
  if (signedAt && gasCompared) {
    const over = gasCompared.gasless ? BigInt(gasCompared.simulated) - gasCompared.actual : (BigInt(gasCompared.simulated) - gasCompared.actual) * actualGasUsed / gasCompared.actual;
    const within = (least: bigint, most: bigint) => over >= least && over <= most;
    const site = signedAt === 'https://passkey.zealwallet.com';
    const fits = zealAssumed
      ? (signedAt.startsWith('android:apk-key-hash:') ? within(8_000n, 60_000n) : signedAt.startsWith('chrome-extension://') ? within(-300_000n, -150_000n)
        : site && chromeMember ? within(-340_000n, -230_000n) : site && clientData.includes('"crossOrigin":') && within(-65_000n, -30_000n))
      : chromeMember && within(-290_000n, -190_000n);
    if (fits) row.zealFormAssumed = `${signedAt.slice(0, 80)}${chromeMember ? ", with Chrome's member" : ''}`;
  }
  // A fee priced on gas that isn't judged moves with it. On Arbitrum One (2026-11-24, 0xe4f79ee6…c313) such a ZeroDev
  // account paid its paymaster 0.032305 USDC where the preview, 38.7% short in gas for the verifier it didn't know
  // of, showed 0.019875: 38.5% short, and the operation was a difference in its tokens. Held to the gas's
  // percentage, as a bundle of several's fee is, where the fee is one its paymaster charged; an amount off by more
  // than its fee can be still differs.
  if ((row.passkeyVerifierAssumed || row.passkeyExtraKey || row.zealFormAssumed) && row.tokens === 'other') {
    gasNotJudged = true;
    const again = matchOf();
    if (again !== 'other') row.tokens = again;
  }
  const differs = row.notSimulated ? [] : [
    !row.outcome && !warned && 'outcome',
    // Not for an account that rejected the stand-in: its own signature check didn't run, which can be most of the gas
    // (a post-quantum SPHINCS+ wallet on Base, 40%); a shape to add, not a wrong preview, as for calls simulated alone.
    judged && !timeBumped && !relayed && row.standIn !== 'rejected' && !row.passkeyExtraKey && !row.passkeyVerifierAssumed && !row.zealFormAssumed && ops.length === 1 && gasPercent !== undefined && Math.abs(gasPercent) >= 5 && 'gas',
    // (Whether or not the node answered the balance reads after the run: both sides here are events, the receipt's
    // and, without the reads, the run's.)
    judged && row.tokens === 'other' && 'tokens',
  ].filter((x): x is string => !!x);
  // Run a second after its block (BNB Chain's node won't simulate a block in its parent's second), an amount can
  // move by more than a second's accrual: a price or fee that changes with the time (0.06% on a vault deposit after a
  // swap). The bundle is replayed then as the previewer replays a mined transaction (src/replay.ts): where its run a
  // second late, as the preview's was, missed its receipt and its run at its own time (on the node with the second's
  // earlier blocks, or in the local EVM) matched it, the second is what moved it, and the difference is reported, not
  // failed. A bundle that matches a second late too says the second didn't: that fails, as does one that misses at
  // its own time.
  // (What the bundle's replay said where it didn't settle it: the log's line for the operation says so.)
  let lateBundle: string | undefined;
  if (timeBumped && differs.includes('tokens')) {
    const again = await replayTransaction({ chainId: CHAIN, hash }, { trace: false }, replayDeps()).catch(() => null);
    if (again?.replay?.matches && again.decoding.notes.some(x => /run a second later there, the transaction didn't come out as its receipt says/.test(x))) {
      differs.splice(differs.indexOf('tokens'), 1);
      row.tokensAtOwnTime = true;
      row.warned = [row.warned, "tokens (run a second after its block; the bundle a second late missed its receipt, at its own time it matches)"].filter(Boolean).join('; ');
    } else lateBundle = !again?.replay ? "couldn't be replayed" : again.replay.matches ? LATE_MATCHED
      : `missed its receipt a second late, and at its own time (${again.replay.differences?.join('; ').slice(0, 160) ?? 'not run'})`;
  }
  if (differs.length) row.differs = differs;
  // What a differing operation was and what its preview said, in a line of the log: its row and preview are kept
  // whole (--differing), in a file that isn't always at hand when the log is. Also for one only reported (an outcome,
  // a token amount, or gas 5% off that isn't held against the preview).
  // Gas or tokens that differ: the operation as it was mined, run on the state the preview ran on, from its own
  // bundler and from another sender. As mined it is the receipt's, or the state isn't the chain's; from another
  // sender it is the receipt's too, or what ran reads who sends the bundle (a paymaster that works otherwise for a
  // bundler it doesn't know: on Arbitrum One, 2026-11-25, a preview of an account's first operation was 39.8% short
  // in gas and showed no fee paid to its paymaster, and nothing kept said which of these it was).
  let asMined: string | undefined;
  keptRun(p);
  if (differs.includes('gas') || differs.includes('tokens') || DIGEST) {
    // (What each run moved of the account's tokens, by its events, and the gas its operation used.)
    const ranFrom = new Map<string, { moved: Map<string, bigint>; gasUsed: bigint; paid: bigint }>();
    const UNDER = "under the preview's stand-ins";
    /** What a run moved of each token for the account, by its Transfer events. */
    const movedOf = (logs: { address: string; topics: string[]; data: string }[]) => {
      const net = new Map<string, bigint>();
      for (const l of logs) if (l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3 && /^0x[0-9a-f]{64}$/i.test(l.data)) {
        const [a, b] = [`0x${l.topics[1].slice(26)}`, `0x${l.topics[2].slice(26)}`], token = l.address.toLowerCase();
        if (b === sender) net.set(token, (net.get(token) ?? 0n) + BigInt(l.data));
        if (a === sender) net.set(token, (net.get(token) ?? 0n) - BigInt(l.data));
      }
      return net;
    };
    // The mined bundle with the preview's state in place runs as the preview's did: with the addresses the preview
    // named warm for that state (ranNamed), and the gas naming them costs on top of its limit. Without them the
    // first signature the bundle checks costs 2,500 gas more than in the preview (0x01, cold once it holds a
    // stand-in's code: 5,822 gas for a first call that is 3,322 with it named, on BNB Chain's, Ethereum's and Base's
    // nodes, 2026-12-02), inside the account's validation: three operations on BNB Chain, 2026-12-01, with less
    // verification gas to spare than that were turned away so, and what the stand-ins had done to the transactions
    // before them couldn't be told.
    const underPreview = (q: SimulationRequest, overrides?: SimulationRequest['stateOverrides']): SimulationRequest => (overrides && ranNamed?.length
      ? { ...q, accessList: [...(q.accessList ?? []), ...ranNamed], ...(q.gas !== undefined && { gas: q.gas + ranNamed.reduce((sum, e) => sum + 2_400n + 1_900n * BigInt(e.storageKeys.length), 0n) }) } : q);
    const fared = async (from: string, overrides?: SimulationRequest['stateOverrides']) => {
      const run = (await node.simulateBatch([{ ...underPreview(mined, overrides), from, ...((from !== mined.from || overrides) && { stateOverrides: { ...mined.stateOverrides, ...overrides, ...(from !== mined.from && { [from]: { ...overrides?.[from], balance: `0x${(10n ** 24n).toString(16)}` } }) } }) }]).catch(() => null))?.[0];
      const event = run?.status === 'success' ? opEvent(run.logs ?? []) : undefined;
      if (overrides) from = UNDER;
      if (event) {
        const net = movedOf(run!.logs ?? []);
        ranFrom.set(from, { moved: net, gasUsed: BigInt(`0x${event.data.slice(194, 258)}`), paid: BigInt(`0x${event.data.slice(130, 194)}`) });
      }
      // (FailedOp, FailedOpWithRevert: the EntryPoint turns the operation away in validation, as a paymaster that
      // takes only its own bundlers makes it. On Ethereum, Pimlico's does, from any other sender.)
      if (!event) return !run ? 'not run' : /0x220266b6|0x65c8fd4d|^AA\d\d/.test(String(run.revertReason ?? '')) ? `the EntryPoint turns it away in validation (${String(run.revertReason).slice(0, 60)})` : `not run (${String(run.revertReason ?? run.status).slice(0, 60)})`;
      const moved = (run!.logs ?? []).filter(l => l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3 && (`0x${l.topics[1].slice(26)}` === sender || `0x${l.topics[2].slice(26)}` === sender)).length;
      // (With what it moved of each token the preview's amount differs in: the receipt's, the preview's, or another.)
      const amounts = (row.tokenDiffs as Compared[] | undefined ?? []).filter(t => !t.account).map(t => `${ranFrom.get(from)?.moved.get(t.token.toLowerCase()) ?? 0n} of ${t.token}`);
      return `${BigInt(`0x${event.data.slice(66, 130)}`) === 1n ? 'succeeds' : 'fails'}, gas used ${BigInt(`0x${event.data.slice(194, 258)}`)}, paid ${BigInt(`0x${event.data.slice(130, 194)}`)}, ${moved} token transfer${moved === 1 ? '' : 's'} of the account's${amounts.length ? ` (${amounts.join(', ')})` : ''}`;
    };
    const [own, other] = [await fared(mined.from), tx.from.toLowerCase() === OTHER_BUNDLER ? undefined : await fared(OTHER_BUNDLER)];
    // And from the sender the preview ran it as, where that is neither. What runs can read who sends the bundle
    // (tx.origin) for more than a paymaster's leave: on Base (2026-11-27) two operations swapped through a pool
    // whose price turns on it. Each was mined by one of its paymaster's bundlers and previewed as another: 0.015%
    // and 0.54% less of the token bought, and 19,000 less gas. From the preview's sender the mined operation gave
    // the preview's amount to the unit; from its own bundler, the receipt's (and on the node, a tip ten times as
    // high moved the amount by 0.0002%, a second later by nothing). Which bundler will carry an operation isn't
    // known when it is signed, so where the mined operation run as the preview's sender has the preview's amounts
    // (and its gas, within 1%: the signature isn't the same), and from its own bundler came out as mined, the
    // difference is the sender's: reported, not failed.
    // (The simulation's own bundler, where no paymaster's is looked for, is an address made up for the operation.)
    const preview = ranAs && ranAs !== mined.from ? ranAs : undefined;
    const third = preview && preview !== OTHER_BUNDLER ? await fared(preview) : undefined, asPreview = preview ? ranFrom.get(preview) : undefined, asOwn = ranFrom.get(mined.from);
    // And with the state the preview set for its run in place, where transactions of the block run before the
    // operation. The stand-ins for the signature and the EntryPoint's simulation code are the whole simulated
    // block's, so an earlier bundle runs under them too, and may not run as it did (its own validation on a gas
    // limit with no room for a stand-in, say). Then the operation meets another state than it met. On BNB Chain
    // (2026-11-28) four accounts traded the same two pools against each other, often one transaction apart in a
    // block: 29 of their operations previewed 0.01-0.08% over the receipt's amounts, where the mined operation, with
    // no stand-in in the block, had the receipt's gas to the unit. A wallet's preview, on the latest state, has no
    // transaction before it to change; where the mined operation run under the preview's stand-ins has the
    // preview's amounts and without them the receipt's, the difference is the replay's: reported, not failed.
    const under = ranOverrides && prefix.length ? await fared(mined.from, ranOverrides) : undefined, asUnder = ranFrom.get(UNDER);
    asMined = `as mined on the preview's state: ${own}${other ? `; from another sender than its bundler: ${other}` : ''}${third ? `; from the sender the preview ran as (${preview}): ${third}` : ''}${under ? `; with the preview's stand-ins in the block: ${under}` : ''} (the receipt: gas used ${actualGasUsed}, paid ${actualGasCost})`;
    const near = (a: bigint, b: bigint) => { const d = a > b ? a - b : b - a; return d * 100n <= (a > b ? a : b); };
    const sendersTokens = !!asPreview && differs.includes('tokens') && (row.tokenDiffs as Compared[] | undefined ?? []).every(t => (asPreview.moved.get(t.token.toLowerCase()) ?? 0n) === BigInt(t.simulated) && (asOwn?.moved.get(t.token.toLowerCase()) ?? 0n) === BigInt(t.actual));
    const sendersGas = !!asPreview && differs.includes('gas') && asOwn?.gasUsed === actualGasUsed && gasCompared !== undefined && near(gasCompared.gasless ? asPreview.gasUsed : asPreview.paid, BigInt(gasCompared.simulated));
    if ((sendersTokens || !differs.includes('tokens')) && (sendersGas || !differs.includes('gas')) && (sendersTokens || sendersGas)) {
      for (const what of ['tokens', 'gas']) if (differs.includes(what)) differs.splice(differs.indexOf(what), 1);
      row.bundleSender = preview;
      row.warned = [row.warned, `${[sendersTokens && 'tokens', sendersGas && 'gas'].filter(Boolean).join(' and ')} (who sends the bundle: the mined operation run as the sender the preview ran as, ${preview}, has the preview's; from its own bundler, the receipt's)`].filter(Boolean).join('; ');
      if (!differs.length) delete row.differs;
    }
    // Run a second after its block, where the bundle's own replay didn't settle it (lateBundle, above: its state gone
    // by then, the second's blocks more than the node runs as one, or its run at its own time not the receipt's
    // either): the operation as it was mined, run where the preview ran. With the preview's amounts there, and so
    // not the receipt's, what it met there is what differs, and the preview shows what the operation does with it:
    // reported, not failed. (Not where the bundle a second late matched its receipt: then the second isn't it.) On
    // BNB Chain (2026-12-03) a swap with no minimum came out 0.09% over its receipt so, the mined operation with it
    // to the unit, from its own bundler and from another; the first amount apart was three events into the swap.
    if (timeBumped && differs.includes('tokens') && lateBundle !== LATE_MATCHED && lateAsMined(row.tokenDiffs as Compared[] | undefined ?? [], asOwn?.moved)) {
      differs.splice(differs.indexOf('tokens'), 1);
      row.lateAsMined = true;
      row.warned = [row.warned, `tokens (run a second after its block: the mined operation, run there with its own signature, has the preview's amounts and not the receipt's; its bundle replayed ${lateBundle ?? 'was not asked'})`].filter(Boolean).join('; ');
      if (!differs.length) delete row.differs;
    }
    // (Tokens only: gas under the stand-ins is the stand-ins' own, which is what the preview's gas is judged for.)
    // The same two runs come out so where the stand-ins change what the operation itself moves, which a wallet's
    // preview would have too: that isn't the replay's. The mined operation alone, with none of the block's earlier
    // transactions, tells them apart (standInsEffect): the same amounts with the stand-ins as without, and the
    // difference came through the earlier transactions; other amounts, and it is the preview's own, and fails.
    const diffs = row.tokenDiffs as Compared[] | undefined ?? [];
    if (differs.includes('tokens') && standInsEffect(diffs, asOwn?.moved, asUnder?.moved)) {
      const lone = new RpcSimulator({ [CHAIN]: URL_ }, { replay: () => ({ block: parent, blockOverrides: { number: block.number, time, feeRecipient: block.miner, ...randomness, baseFeePerGas: block.baseFeePerGas }, before: [], warm, ...(state && { state }) }) });
      const alone = async (overrides?: SimulationRequest['stateOverrides']) => {
        const run = (await lone.simulateBatch([{ ...underPreview(mined, overrides), ...(overrides && { stateOverrides: { ...mined.stateOverrides, ...overrides } }) }]).catch(() => null))?.[0];
        // (Only a run whose calls went through says what it moves: one that reverts alone moves nothing either way.)
        const event = run?.status === 'success' ? opEvent(run.logs ?? []) : undefined;
        return event && BigInt(`0x${event.data.slice(66, 130)}`) === 1n ? movedOf(run!.logs ?? []) : undefined;
      };
      const effect = standInsEffect(diffs, asOwn?.moved, asUnder?.moved, { plain: await alone(), under: await alone(ranOverrides) });
      if (effect === 'own') row.warned = [row.warned, "tokens: the preview's stand-ins change what the operation itself moves (the mined operation alone, with none of the block's earlier transactions, moves other amounts with them than without)"].filter(Boolean).join('; ');
      // (Not told apart, it isn't excused: the difference stands, with what is known of it.)
      else if (effect === 'untold') row.warned = [row.warned, "tokens: with the preview's stand-ins in the block the mined operation has the preview's amounts, without them the receipt's; whether that is the block's earlier transactions or the operation's own run isn't told (alone, without them, its calls don't go through)"].filter(Boolean).join('; ');
      else {
        differs.splice(differs.indexOf('tokens'), 1);
        row.earlierUnderStandIns = true;
        row.warned = [row.warned, "tokens (the block's earlier transactions under the preview's stand-ins: the mined operation run with them in the block has the preview's amounts; without them, the receipt's; alone, with none of them, it moves the same with the stand-ins as without)"].filter(Boolean).join('; ');
        if (!differs.length) delete row.differs;
      }
    }
  }
  if (differs.length || !row.outcome || row.tokens === 'other' || (gasPercent !== undefined && Math.abs(gasPercent) >= 5) || DIGEST) {
    const sim = p.simulation, firstOfKey = (BigInt(op.nonce) & ((1n << 64n) - 1n)) === 0n;
    const failing = p.warnings.find(w => w.code === 'userop_execution_reverts' || w.code === 'userop_rejected');
    const apart = ops.length === 1 && ranLogs ? firstDifference(own, ranLogs, EP) : undefined;
    const shown = (p.assetChanges ?? []).filter(c => c.asset !== 'native').map(c => `${c.direction === 'out' ? '-' : '+'}${c.raw ?? c.amount} ${c.asset}${(c.account ?? sender).toLowerCase() === sender ? '' : ` (of ${c.account})`}`);
    row.digest = [`sender ${sender}`, paymaster && !/^0x0{40}$/.test(paymaster) && `paymaster ${paymaster}`, `bundler ${tx.from.toLowerCase()}`,
      firstOfKey && 'nonce 0 of its key', op.initCode !== '0x' && `initCode ${op.initCode.slice(0, 42)}`, !!tx.authorizationList?.length && 'its bundle carries EIP-7702 authorizations',
      gasCompared && `gas ${gasCompared.gasless ? 'used' : 'paid'}: simulated ${gasCompared.simulated}, actual ${gasCompared.actual}`,
      `preview "${p.title.slice(0, 90)}"`, sim && `simulation ${sim.status}${sim.revertReason ? ` (${sim.revertReason.slice(0, 160)})` : ''}`,
      p.warnings.some(w => w.severity !== 'info') && `warns ${p.warnings.filter(w => w.severity !== 'info').map(w => w.code).join(', ')}`,
      // Why the preview has it failing, in its own words; what stood in for the signature, and the mined one's length
      // (a passkey's assertion is hundreds of bytes, a key's signature 65 and its wrappers); a run a second late.
      failing && `the preview: ${failing.message.slice(0, 220)}`,
      row.standIn && `stand-in ${row.standIn}, the mined signature ${(op.signature.length - 2) / 2} bytes`, timeBumped && `run a second after its block${lateBundle ? ` (its bundle, replayed: ${lateBundle})` : ''}`, earlierOnLess && "the block's earlier transactions on a little over what each used (their limits left the block less than the bundle had)",
      shown.length ? `shows ${shown.join(', ').slice(0, 300)}` : 'shows no token moving', asMined,
      // Where the preview's run and the receipt part, by their events (an operation alone in its bundle).
      apart && `the first event apart: ${apart}`].filter(Boolean).join(' | ');
  }
  // --differing <dir>: each differing operation's row and preview, kept to look at once its state is gone.
  if (differs.length && arg('differing', '')) {
    mkdirSync(arg('differing', ''), { recursive: true });
    writeFileSync(`${arg('differing', '')}/${hash}${ops.length > 1 ? `-${index}` : ''}.json`, JSON.stringify({ row, preview: p }, null, 1));
  }
  process.stdout.write('.');
}

const head = await firstHead(() => call<string>('eth_blockNumber', []));
const pending = async (from: number, to: number) => [...new Set((await call<{ transactionHash: string; data: Hex }[]>('eth_getLogs', [{ address: EP, topics: [UOE], fromBlock: hex(BigInt(from)), toBlock: hex(BigInt(to)) }]))
  .filter(l => (!SESSIONS || smartSessionOf(BigInt(l.data.slice(0, 66)))) && (!MEE_OWNERS || meeOwnerKey(BigInt(l.data.slice(0, 66))))).map(l => l.transactionHash))];
// Replays, CONCURRENCY at a time. On Ethereum, oldest first: a backfill's oldest blocks are the first whose state
// the node stops serving (about 128 blocks, 25 minutes), and the newest still have time. On Arbitrum, newest first:
// its 30 seconds of state are gone for anything queued behind.
const queue: string[] = [];
let active = 0;
const idle: (() => void)[] = [];
const pump = () => {
  while (active < CONCURRENCY && queue.length && rows.length + active < MAX) {
    const h = (NEWEST_FIRST ? queue.pop() : queue.shift())!;
    active++;
    replay(h).catch(e => skip(`error: ${(e as Error).message.slice(0, 80)}`)).finally(() => { active--; pump(); if (!active && (!queue.length || rows.length >= MAX)) idle.splice(0).forEach(f => f()); });
  }
};
const enqueue = (hashes: string[]) => { queue.push(...hashes); pump(); };
/** Next in line whichever way the queue runs: a bundle's later operations, while its block's state is there. */
const enqueueNext = (items: string[]) => { if (NEWEST_FIRST) queue.push(...items); else queue.unshift(...items); pump(); };
const drained = () => new Promise<void>(r => (active || (queue.length && rows.length < MAX) ? idle.push(r) : r()));
const ONE = arg('tx', '');
if (ONE) { enqueue([ONE]); await drained(); }
else if (!FOLLOW) { enqueue(await pending(head - BLOCKS, head - 1)); await drained(); }
else {
  const deadline = Date.now() + FOLLOW * 1000;
  let last = head;
  if (BACKFILL > 0) enqueue(await pending(head - BACKFILL, head));
  while (Date.now() < deadline && rows.length < MAX) {
    const now = Number(await call<string>('eth_blockNumber', []).catch(() => last));
    if (now <= last) { await new Promise(r => setTimeout(r, CHAIN === 1 ? 3000 : 500)); continue; }
    let hashes: string[];
    try { hashes = await pending(last + 1, now); } catch { await new Promise(r => setTimeout(r, 1000)); continue; }
    last = now;
    enqueue(hashes);
  }
  // What's under way finishes; what's queued past the deadline doesn't start.
  queue.length = 0;
  await drained();
}

const out = arg('out', '');
if (out) writeFileSync(out, JSON.stringify(rows, null, 1));
// Beside the report, why operations were skipped (scripts/replay-summary.ts counts them).
if (out) writeFileSync(out.replace(/(\.json)?$/, '.skipped.json'), JSON.stringify(skipped, null, 1));
const lines: string[] = [];
const say = (line: string) => { lines.push(line); console.log(line); };
const count = (f: (r: Row) => boolean) => rows.filter(f).length;
// Gas is compared for operations alone in their bundle, sent to the EntryPoint itself: in a bundle of several, state
// the earlier operations warmed in the same transaction is cold in a replay, so a later one's gas comes out a little
// higher; a bundler's contract relaying the bundle warms state before the EntryPoint runs (on Polygon, about 8,000 gas
// of an operation's, 1-3%), which a preview, not knowing the bundler, can't count.
const bundled = (r: Row) => !!r.bundle || !!r.relayedBy;
const g = (r: Row) => (bundled(r) ? undefined : r.gas as { percent: number } | undefined);
const bg = (r: Row) => (bundled(r) ? r.gas as { percent: number } | undefined : undefined);
const range = [...blocks].sort((a, b) => a - b);
console.log('');
say(`${rows.length} operations (${count(r => !bundled(r))} alone in their bundle, ${count(bundled)} in bundles of several) of EntryPoint v${VERSION} on ${chainName(CHAIN)}${range.length ? ` (blocks ${range[0]}-${range.at(-1)})` : ''}, replayed on the state before them${PREFIX ? ' (after their block\'s earlier transactions)' : ''}:`);
if (PREFIX && count(r => !!r.prefix)) say(`  (for ${count(r => !!r.prefix)}, without the block's earlier transactions: ${[...new Set(rows.filter(r => r.prefix).map(r => String(r.prefix).replace(/^dropped: /, '')))].join('; or ')})`);
if (PREFIX && count(r => !!r.leftOut)) say(`  (for ${count(r => !!r.leftOut)}, of more than 400 earlier transactions in the block only the last 400 and those that logged the bundle's contracts' events ran first: ${rows.reduce((sum, r) => sum + Number(r.leftOut ?? 0), 0)} left out${count(r => !!r.keptByRun) ? `; ${count(r => !!r.keptByRun)} of them replayed once more, on an outcome that wasn't the receipt's, with those that logged what the preview's run logs kept too` : ''})`);
if (PREFIX && count(r => !!r.prefixUnpriced)) say(`  (for ${count(r => !!r.prefixUnpriced)}, the block's earlier transactions ran without their gas limits and prices: with the signature's stand-ins in place one of them couldn't pay on its own limit)`);
if (PREFIX && count(r => !!r.earlierRoomy)) say(`  (for ${count(r => !!r.earlierRoomy)}, earlier transactions of the block that the signature's stand-ins made fail on their own gas limits were given gas for them: ${rows.reduce((sum, r) => sum + Number(r.earlierRoomy ?? 0), 0)})`);
say(`  outcome ${count(r => r.outcome === true)}/${rows.length} | ran whole ${count(r => r.whole === true)} (the stand-in validated for ${count(r => r.standIn === 'validated')}) | not simulated at all (the node refused) ${count(r => !!r.notSimulated)} | not whole, the node failed it ${count(r => !!r.nodeFailed)} | SafeOps ${count(r => r.kind === 'SafeOp')}`);
if (localRuns.asked) say(`  runs the previews asked of the local EVM (a node's run that failed where gas decides, or a bundle's gas for new state): ${localRuns.asked}, answered ${localRuns.answered}${localRuns.unanswered.size ? ` (not answered: ${[...localRuns.unanswered].sort((a, z) => z[1] - a[1]).map(([why, n]) => `${n} ${why}`).join('; ')})` : ''}`);
if (count(r => !!r.tight)) say(`  on gas limits with nothing to spare (the node's run failed for the 200 gas more it charges a signature passed on to ecrecover, and the local EVM's, at the precompile's price, is the one shown): ${count(r => !!r.tight)}, the receipt's outcome theirs for ${count(r => !!r.tight && r.outcome === true)}`);
if (count(r => !!r.unchecked)) say(`  failures of the node's where gas decides that the local EVM's run didn't check (its run wasn't had: the preview says so, userop_gas_unchecked): ${count(r => !!r.unchecked)}, mined succeeding ${count(r => !!r.unchecked && r.succeeded === true)}`);
if (count(r => !!r.session)) say(`  session keys' operations (SmartSession): ${count(r => !!r.session)} (${['OwnableValidator', 'K1MeeValidator'].map(v => `through ${v} ${count(r => r.sessionValidator === v)}`).join(', ')}), the stand-in validated for ${count(r => !!r.session && r.standIn === 'validated')}`);
if (count(r => !!r.meeOwner)) say(`  owners' operations through their own K1MeeValidator in simple mode (Biconomy Nexus): ${count(r => !!r.meeOwner)}, the stand-in validated for ${count(r => !!r.meeOwner && r.standIn === 'validated')}`);
if (count(r => !!r.deferredAction)) say(`  Modular Account v2's deferred actions (previewed with their own signatures): ${count(r => !!r.deferredAction)}, run whole for ${count(r => !!r.deferredAction && !!r.whole)}`);
if (count(r => !!r.enableMode)) say(`  Kernel's enable mode (previewed with ${ENABLE_DUMMIES ? "the SDK's dummies for" : 'their own'} signatures): ${count(r => !!r.enableMode)}, the stand-in validated for ${count(r => !!r.enableMode && r.standIn === 'validated')}${count(r => !!r.enableMode && r.standIn === 'as signed') ? `, run with the signatures as they were for ${count(r => !!r.enableMode && r.standIn === 'as signed')} (no stand-in made)` : ''}`);
say(`  gas paid (for ${count(r => !!(g(r) as { gasless?: boolean } | undefined)?.gasless)} gasless operations, the gas used), of ${count(r => !!g(r))} compared: exact ${count(r => g(r)?.percent === 0)}, within 0.05% ${count(r => !!g(r) && g(r)!.percent !== 0 && Math.abs(g(r)!.percent) < 0.05)}, 0.5% ${count(r => !!g(r) && Math.abs(g(r)!.percent) >= 0.05 && Math.abs(g(r)!.percent) < 0.5)}, 5% ${count(r => !!g(r) && Math.abs(g(r)!.percent) >= 0.5 && Math.abs(g(r)!.percent) < 5)}, more ${count(r => !!g(r) && Math.abs(g(r)!.percent) >= 5)}`);
say(`  token movements, of ${count(r => !!r.tokens)}: exact ${count(r => r.tokens === 'exact')}, within a gas-priced fee's rounding ${count(r => r.tokens === 'fee')}, within 2 base units (a share token's rounding) ${count(r => r.tokens === 'units')}, other ${count(r => r.tokens === 'other')}`);
const nat = (r: Row) => r.native as { simulated: string; actual: string; match: string; mixed?: string } | undefined;
say(`  the native coin its calls move (reported, not judged), of ${count(r => !!nat(r))} that moved some: exact ${count(r => nat(r)?.match === 'exact')}, other ${count(r => nat(r)?.match === 'other')} (of which ${count(r => nat(r)?.match === 'other' && !!nat(r)!.mixed)} where the block may have moved it otherwise)`);
if (count(r => !!bg(r))) say(`  in bundles of several or relayed by a bundler's contract (${count(r => !!r.relayedBy)}), gas reported but not judged: of ${count(r => !!bg(r))}, within 0.5% ${count(r => !!bg(r) && Math.abs(bg(r)!.percent) < 0.5)}, 5% ${count(r => !!bg(r) && Math.abs(bg(r)!.percent) >= 0.5 && Math.abs(bg(r)!.percent) < 5)}, more ${count(r => !!bg(r) && Math.abs(bg(r)!.percent) >= 5)}`);
if (Object.keys(skipped).length) say(`  skipped: ${Object.entries(skipped).map(([k, v]) => `${k}: ${v}`).join('; ')}`);
for (const r of rows) {
  const issues = [!r.outcome && `outcome: simulated ${r.succeeded ? 'failing' : 'succeeding'}, the receipt ${r.succeeded ? 'succeeded' : 'failed'}${r.minedOutcome ? ` (as mined: ${r.minedOutcome})` : ''}`, !r.whole && `${r.nodeFailed ? 'not whole, the node failed it' : 'calls only'}: ${String(r.callsOnlyBecause ?? '').slice(0, 140)}`,
    r.standIn === 'rejected' && `the account rejected the stand-in (${r.rejectedWhy ?? 'signer unknown'})`, r.standIn === 'as signed' && `${r.deferredAction ? "Modular Account v2's deferred action" : "Kernel's enable mode"}: no stand-in made (run with its signatures as they were)`, g(r) && Math.abs(g(r)!.percent) >= 0.5 && `gas ${g(r)!.percent}%${r.passkeyExtraKey ? " (its passkey's clientDataJSON has the key Chrome adds to some; not judged)" : r.passkeyVerifierAssumed ? " (a ZeroDev passkey wallet that verifies the other way than most on its chain, with no earlier operation in reach to show it, as the preview said: not judged)" : r.zealFormAssumed ? ` (a Zeal passkey that signed in another form than the one the preview took, saying what it didn't know and what the others cost, ${String(r.zealFormAssumed)}: not judged)` : ''}`, r.tokens === 'other' && `tokens ${JSON.stringify(r.tokenDiffs)}${r.tokensAtOwnTime ? ' (run a second after its block; the bundle a second late missed its receipt, at its own time it matches: not judged)' : ''}`,
    nat(r)?.match === 'other' && `native coin: simulated ${nat(r)!.simulated}, actual ${nat(r)!.actual}${nat(r)!.mixed ? ` (${nat(r)!.mixed})` : ''}`].filter(Boolean);
  if (issues.length) say(`    ${r.hash} (${r.kind}): ${issues.join('; ')}`);
  if (issues.length && r.digest) say(`      ${r.digest}`);
}

// The operations whose preview was wrong (each row's `differs`, set where it was replayed).
const wrong = rows.filter(r => (r.differs as string[] | undefined)?.length);
const md = arg('summary-md', '');
if (md) {
  const chain = chainName(CHAIN);
  const [title, ...rest] = lines;
  appendFileSync(md, `### ${chain}, EntryPoint v${VERSION}${wrong.length ? ` — ${wrong.length} differing from the receipts` : ''}\n\n${title}\n\n\`\`\`\n${rest.join('\n')}\n\`\`\`\n\n`);
}
if (STRICT && wrong.length) { console.error(`${wrong.length} operation(s) differ from their receipts`); process.exitCode = 1; }
