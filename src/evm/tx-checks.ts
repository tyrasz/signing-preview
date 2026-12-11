// Whether the transaction itself can be included, and what it costs. Simulation runs the call; it doesn't check what
// the network checks before including a transaction (eth_simulateV1 runs with validation off): the nonce, the fee cap
// against the base fee, and that the balance covers the value plus the most the gas can cost. Those are read here,
// with the network fee: gas used (from the simulation) at the current price, plus, on Arbitrum One, the gas charged
// for the L1 data, which ArbOS reports through NodeInterface.gasEstimateL1Component, and on OP Stack chains (Base,
// OP Mainnet) the L1 data fee charged on top of the gas, which the GasPriceOracle predeploy computes.
import { decodeAbiParameters, encodeFunctionData, keccak256, parseAbi, serializeTransaction, toHex, type Hex } from 'viem';
import { formatUnits, type PreviewBuilder } from '../format.ts';
import { chainName, CHAINS, OP_STACK } from '../chains.ts';
import type { Dependencies, PreviewContext } from '../types.ts';
import type { Tx } from './common.ts';

const NODE_INTERFACE = '0x00000000000000000000000000000000000000c8';
const L1_COMPONENT = parseAbi(['function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)']);
/**
 * Arbitrum chains: the L1 data is charged as extra gas. The tip a transaction names is charged too, up to its fee cap,
 * as on any EIP-1559 chain: 49 of 77 user transactions in 25 blocks of Arbitrum One (2026-11-16) paid above the base
 * fee, and their fees were 1.41 times what the base fee alone gives (one with a 0.01 gwei tip and a cap of 0.025 gwei,
 * at a base fee of 0.020086, paid its cap). Its node suggests no tip (eth_maxPriorityFeePerGas: 0).
 */
const ARBITRUM = new Set([42161, 421614]);
/**
 * The most gas one transaction may be given (EIP-7825, in Fusaka), and the chains that refuse more. Measured on
 * 2026-11-11 in what each chain mines: on Ethereum and BNB Chain the highest gas limit in 40 blocks was exactly this
 * (and BNB Chain's node refuses a higher one when it validates); on Base and OP Mainnet none of 27,555 transactions
 * in 500 blocks was above it (the highest 16,770,000). Arbitrum One and Polygon, which mine 2-3% of their
 * transactions above it, have no such cap. From Amsterdam on, what a limit holds above it pays for new state
 * (EIP-8037), so a chain whose blocks are Amsterdam's (their headers carry a block access list hash) takes more:
 * Sepolia mines such transactions.
 */
const TRANSACTION_GAS_CAP = 16_777_216n, GAS_CAPPED = new Set([1, 56, 8453, 10]);
/**
 * HyperEVM makes two kinds of block: small ones every second, of 3,000,000 gas (118 of 120 blocks on 2026-11-11), and
 * big ones every minute, of 30,000,000. An account's transactions all go into one kind, which it chooses on HyperCore
 * (evmUserModify; the node answers eth_usingBigBlocks), and big blocks have their own base fee (eth_bigBlockGasPrice).
 */
const HYPEREVM = 999, HYPEREVM_SMALL_BLOCK = 3_000_000n, HYPEREVM_BIG_BLOCK = 30_000_000n;
/**
 * Chains whose nodes refuse a transaction that offers under a least of their own, whatever the base fee (2026-11-25).
 * BNB Chain has no base fee (zero), so what a transaction names is all it pays: its node refuses a price under 0.05
 * gwei ("require GasPrice=50000000, Provide=10000000", for a legacy price and for a priority fee alike, and takes
 * 0.05 on to the funds check), suggests exactly that (eth_gasPrice, eth_maxPriorityFeePerGas), and none of 1,627
 * priced transactions in 15 blocks paid less. Polygon's refuses a priority fee under 25 gwei ("transaction gas price
 * below minimum: gas tip cap 1500000000, minimum needed 25000000000"; 24.9 refused, 25 taken), and of 6,361 priced
 * transactions in 80 blocks three paid validators less over the base fee, 24.78 at the lowest; its node suggests
 * about 30. A chain can lower its least (BNB Chain has, several times), and its node's suggestion follows: the least
 * held to is the lower of the figure here and what the node suggests now.
 */
export const LEAST_TIP: Record<number, bigint> = { 56: 50_000_000n, 137: 25_000_000_000n };
/**
 * Chains that mine transactions priced at zero, which a sponsor pays for beside them (BNB Chain's gas sponsorship):
 * 86 of 868 transactions in ten blocks of BNB Chain on 2026-11-25, validators' own aside, a plain account's USDC
 * transfer among them. A zero price there was first told "the network will reject this transaction as it is". None
 * of 2,576 priced ones paid between zero and the least, and none of Polygon's 6,361 tipped nothing.
 * (2026-12-11: a few priced at 1 wei are mined there too, 9 of 8,937 priced transactions in 150 blocks, from four
 * senders, up to four beside one another in a block, the three senders looked at on nonces of 166,000 to 201,000,
 * while the node suggested 0.05 gwei as before and 4,051 paid exactly that. So a price under the least is refused
 * by its nodes, which is what a transaction sent the ordinary way meets, and the warning says that much there.)
 */
const SPONSORED = new Set([56]);
const gwei = (v: bigint) => `${formatUnits(v, 9)} gwei`;
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000f';
const L1_FEE = parseAbi(['function getL1Fee(bytes _data) view returns (uint256)']);

/**
 * `l1Gas`: Arbitrum's gas for the L1 data (part of `gas`); `l1Fee`: an OP Stack chain's L1 data fee in wei, charged on
 * top of the gas (in `estimate` and `maximum`).
 */
/**
 * The price a transaction would pay now (tx.gasprice), for simulating it as it will run: the latest base fee plus
 * its tip (the request's, or the node's suggestion; none on Arbitrum), up to its fee cap. Undefined without an RPC or
 * a base fee, when the cap is under the base fee (the transaction waits), or when the price is zero.
 */
export async function expectedGasPrice(tx: Tx, deps: Dependencies, baseFeeOf?: bigint): Promise<{ gasPrice: bigint; baseFee: bigint; tip: bigint } | undefined> {
  const rpc = deps.rpc;
  if (!rpc?.has(tx.chainId)) return undefined;
  const call = <T>(method: string, params: unknown[]) => rpc.call(tx.chainId, method, params).then(r => r as T, () => undefined);
  const [block, suggested] = await Promise.all([
    // `baseFeeOf`: the base fee of a block named for the simulation (a past one), in place of the latest block's.
    baseFeeOf !== undefined ? Promise.resolve({ baseFeePerGas: `0x${baseFeeOf.toString(16)}` }) : call<{ baseFeePerGas?: string }>('eth_getBlockByNumber', ['latest', false]),
    tx.maxPriorityFeePerGas === undefined && tx.gasPrice === undefined ? call<string>('eth_maxPriorityFeePerGas', []) : Promise.resolve(undefined),
  ]);
  if (block?.baseFeePerGas === undefined) return undefined;
  try {
    const baseFee = BigInt(block.baseFeePerGas);
    const tip = tx.maxPriorityFeePerGas ?? (tx.gasPrice !== undefined ? (tx.gasPrice > baseFee ? tx.gasPrice - baseFee : 0n) : suggested !== undefined ? BigInt(suggested) : 0n);
    const cap = tx.maxFeePerGas ?? tx.gasPrice;
    const gasPrice = cap !== undefined && baseFee + tip > cap ? cap : baseFee + tip;
    return gasPrice > 0n && gasPrice >= baseFee ? { gasPrice, baseFee, tip: gasPrice - baseFee } : undefined;
  } catch { return undefined; }
}

export interface NetworkFee { gas: bigint; l1Gas: bigint; l1Fee?: bigint; price: bigint; estimate: bigint; maximum?: bigint }

/**
 * The transaction as an OP Stack chain's GasPriceOracle takes it for getL1Fee: RLP-serialized and unsigned (it adds
 * the signature's size itself), with the request's fields or those the wallet will fill in. Authorizations not yet
 * signed get stand-in signatures of the same size that don't compress (the fee is on the compressed size).
 */
export function l1FeeInput(tx: Tx, f: { nonce: bigint; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): Hex {
  const to = (tx.to ?? undefined) as Hex | undefined;
  // The access list is part of what's posted (a long one more than doubled a Base transaction's L1 fee).
  const accessList = tx.accessList?.map(a => ({ address: a.address as Hex, storageKeys: a.storageKeys as Hex[] }));
  const filler = (i: number, k: string) => keccak256(toHex(`${k}${i}`));
  if (tx.authorizations?.length) {
    return serializeTransaction({ type: 'eip7702', chainId: tx.chainId, nonce: Number(f.nonce), gas: f.gas, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas, to, value: tx.value, data: tx.data, ...(accessList && { accessList }),
      authorizationList: tx.authorizations.map((a, i) => ({ address: a.address as Hex, chainId: a.chainId ?? tx.chainId, nonce: Number(a.nonce ?? f.nonce + 1n + BigInt(i)), ...(a.signature ?? { r: filler(i, 'r'), s: filler(i, 's'), yParity: 1 }) })) } as never);
  }
  if (tx.gasPrice !== undefined && tx.maxFeePerGas === undefined) {
    return accessList ? serializeTransaction({ type: 'eip2930', chainId: tx.chainId, nonce: Number(f.nonce), gas: f.gas, gasPrice: tx.gasPrice, to, value: tx.value, data: tx.data, accessList })
      : serializeTransaction({ type: 'legacy', chainId: tx.chainId, nonce: Number(f.nonce), gas: f.gas, gasPrice: tx.gasPrice, to, value: tx.value, data: tx.data });
  }
  return serializeTransaction({ type: 'eip1559', chainId: tx.chainId, nonce: Number(f.nonce), gas: f.gas, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas, to, value: tx.value, data: tx.data, ...(accessList && { accessList }) });
}

/**
 * Adds nonce, fee-cap and balance checks and the network fee to a transaction preview. `gasUsed` is the simulated
 * gas; without it, the fee is only shown as the maximum the request allows. Needs an RPC for the chain.
 */
export async function transactionChecks(tx: Tx, gasUsed: bigint | undefined, deps: Dependencies, context: PreviewContext, b: PreviewBuilder): Promise<NetworkFee | undefined> {
  // What makes a transaction one the network refuses whatever the chain's state: every chain's node refuses each of
  // these outright, with its validation off too (2026-11-16), and the preview had said nothing (a simulation that
  // ignores the fields showed success).
  if (tx.maxPriorityFeePerGas !== undefined && tx.maxFeePerGas !== undefined && tx.maxPriorityFeePerGas > tx.maxFeePerGas) {
    b.warn('danger', 'tip_above_fee_cap', `The priority fee (${gwei(tx.maxPriorityFeePerGas)}) is above the fee cap (${gwei(tx.maxFeePerGas)}): the network will reject this transaction as it is.`);
  }
  if (tx.emptyAuthorizations) b.warn('danger', 'authorization_list_empty', 'The request carries an EIP-7702 authorization list with nothing in it, which makes it a type-4 transaction with no authorizations: the network will reject it as it is.');
  if (tx.to === null && tx.authorizations?.length) b.warn('danger', 'authorizations_with_creation', 'This transaction creates a contract and carries EIP-7702 authorizations, which a type-4 transaction can\'t do: the network will reject it as it is.');
  const rpc = deps.rpc;
  if (!rpc?.has(tx.chainId)) return undefined;
  const call = <T>(method: string, params: unknown[]) => rpc.call(tx.chainId, method, params).then(r => r as T, () => undefined);
  const arbitrum = ARBITRUM.has(tx.chainId);
  const [latestNonce, pendingNonce, balance, block, tip, l1, bigBlocks, bigPrice] = await Promise.all([
    call<string>('eth_getTransactionCount', [tx.from, 'latest']),
    call<string>('eth_getTransactionCount', [tx.from, 'pending']),
    call<string>('eth_getBalance', [tx.from, 'latest']),
    call<{ baseFeePerGas?: string; blockAccessListHash?: string; gasLimit?: string }>('eth_getBlockByNumber', ['latest', false]),
    (tx.maxPriorityFeePerGas === undefined && tx.gasPrice === undefined) || LEAST_TIP[tx.chainId] !== undefined ? call<string>('eth_maxPriorityFeePerGas', []) : Promise.resolve(undefined),
    arbitrum ? call<string>('eth_call', [{ to: NODE_INTERFACE, data: encodeFunctionData({ abi: L1_COMPONENT, functionName: 'gasEstimateL1Component', args: [(tx.to ?? '0x0000000000000000000000000000000000000000') as Hex, tx.to === null, tx.data] }) }, 'latest']) : Promise.resolve(undefined),
    // HyperEVM: which kind of block the account's transactions go into, and big blocks' base fee (HYPEREVM).
    tx.chainId === HYPEREVM ? call<boolean>('eth_usingBigBlocks', [tx.from]) : Promise.resolve(undefined),
    tx.chainId === HYPEREVM ? call<string>('eth_bigBlockGasPrice', []) : Promise.resolve(undefined),
  ]);
  const chain = CHAINS[tx.chainId];
  const native = (v: bigint) => `${formatUnits(v, chain?.nativeDecimals ?? 18)} ${chain?.nativeSymbol ?? 'native'}`;

  // Nonce: the request's own (a replacement or a queued transaction), or the account's pending transactions.
  const mined = latestNonce !== undefined ? BigInt(latestNonce) : undefined, queued = pendingNonce !== undefined ? BigInt(pendingNonce) : undefined;
  const supplied = context.pendingTransactions?.length ?? 0;
  if (tx.nonce !== undefined && mined !== undefined) {
    if (tx.nonce < mined) b.warn('danger', 'nonce_used', `Nonce ${tx.nonce} is already used by a mined transaction from this account (its next nonce is ${mined}): the network will reject this one.`);
    else if (queued !== undefined && tx.nonce < queued) b.warn('caution', 'nonce_replaces', `Nonce ${tx.nonce} belongs to a transaction of yours that is still pending: if this one's fee is high enough it replaces it (a speed-up or cancel), and the pending one never runs.`);
    else if (tx.nonce > (queued ?? mined)) b.warn('info', 'nonce_gap', `This transaction waits until nonces ${queued ?? mined}${tx.nonce - (queued ?? mined) > 1n ? `–${tx.nonce - 1n}` : ''} are used: it can't be included before them.`);
  } else if (mined !== undefined && queued !== undefined && queued > mined && supplied < Number(queued - mined)) {
    const n = queued - mined;
    b.warn('info', 'pending_transactions', `You have ${n} transaction${n === 1n ? '' : 's'} still pending; this one runs after ${n === 1n ? 'it' : 'them'}, but the preview doesn't include ${n === 1n ? 'its' : 'their'} effects.`);
  }

  // HyperEVM: a transaction that needs more than a small block holds, from an account on small blocks, can't be
  // included; one from an account on big blocks waits for the next big block, at its base fee.
  const bigBase = bigBlocks === true ? bigPrice : undefined;
  if (tx.chainId === HYPEREVM) {
    const small = block?.gasLimit !== undefined && BigInt(block.gasLimit) < HYPEREVM_BIG_BLOCK ? BigInt(block.gasLimit) : HYPEREVM_SMALL_BLOCK;
    const needs = tx.gas ?? gasUsed;
    if (bigBlocks === false && needs !== undefined && needs > small) {
      b.warn('danger', 'hyperevm_small_blocks', `This transaction ${tx.gas !== undefined ? `has a gas limit of ${needs.toLocaleString('en-US')}` : `needs about ${needs.toLocaleString('en-US')} gas`}, more than HyperEVM's small blocks hold (${small.toLocaleString('en-US')}), and this account's transactions go into small blocks: it won't be included until the account switches to big blocks (a HyperCore setting, evmUserModify), which come about once a minute.`);
    } else if (bigBlocks === true) {
      b.warn('info', 'hyperevm_big_blocks', `This account's transactions go into HyperEVM's big blocks (about one a minute, of ${HYPEREVM_BIG_BLOCK.toLocaleString('en-US')} gas): this one waits for the next, and pays its base fee.`);
    }
  }

  // Fee cap against the base fee (on HyperEVM, of the kind of block the account's transactions go into).
  const baseFee = bigBase !== undefined ? BigInt(bigBase) : block?.baseFeePerGas !== undefined ? BigInt(block.baseFeePerGas) : undefined;
  const cap = tx.maxFeePerGas ?? tx.gasPrice;
  if (cap !== undefined && baseFee !== undefined && cap < baseFee) b.warn('caution', 'fee_below_base_fee', `The fee cap (${gwei(cap)}) is below the current base fee (${gwei(baseFee)}): the transaction waits until the base fee falls that low.`);

  // A fee under the least the chain's nodes take (LEAST_TIP), where the request names one: what it offers validators
  // (its priority fee; a legacy price whole; with a fee cap alone, the tip a wallet adds, which the cap bounds).
  const known = LEAST_TIP[tx.chainId];
  // (A priority fee named with no cap is checked too: the wallet fills in the cap, and can't make the tip more.)
  const offered = tx.maxPriorityFeePerGas ?? tx.gasPrice ?? (cap !== undefined && tip !== undefined ? (cap < BigInt(tip) ? cap : BigInt(tip)) : undefined);
  if (known !== undefined && tip !== undefined && offered !== undefined) {
    const suggested = BigInt(tip), least = suggested < known ? suggested : known;
    const what = tx.maxPriorityFeePerGas !== undefined ? 'priority fee' : tx.gasPrice !== undefined ? 'gas price' : 'fee cap';
    const over = cap !== undefined && baseFee !== undefined && cap >= baseFee ? cap - baseFee : undefined;
    if (offered === 0n && SPONSORED.has(tx.chainId)) {
      b.warn('info', 'fee_zero_sponsored', `This transaction offers no fee. ${chainName(tx.chainId)} mines such a transaction only where someone else pays for it (a wallet's or an app's gas sponsorship, which sends it on with a paying transaction); sent the ordinary way, its nodes refuse it.`);
    } else if (offered < least) {
      b.warn('danger', 'fee_below_minimum', `The ${what} (${gwei(offered)}) is below the least ${chainName(tx.chainId)} takes (${gwei(least)}): its nodes refuse a transaction that offers less, so ${SPONSORED.has(tx.chainId) ? 'sent the ordinary way, ' : ''}the network will reject this transaction as it is.`);
    } else if (cap !== undefined && over !== undefined && over < least && !(tx.maxPriorityFeePerGas !== undefined && tx.maxPriorityFeePerGas > cap)) {
      // (Taken by a node, and left by validators until the base fee leaves them their least: of 6,361 transactions
      // on Polygon three were included with a little less, 24.78 gwei at the lowest.)
      b.warn('caution', 'fee_cap_leaves_low_tip', `The fee cap (${gwei(cap)}) leaves ${gwei(over)} over the current base fee (${gwei(baseFee!)}) for validators, who take ${gwei(least)} at least on ${chainName(tx.chainId)}: the transaction may wait until the base fee falls.`);
    }
  }

  // A gas limit above what the chain lets one transaction have: refused as it is, whatever it would have used.
  if (tx.gas !== undefined && tx.gas > TRANSACTION_GAS_CAP && GAS_CAPPED.has(tx.chainId) && block && block.blockAccessListHash === undefined) {
    b.warn('danger', 'gas_limit_above_cap', `The gas limit (${tx.gas.toLocaleString('en-US')}) is above the most a transaction may have on ${chainName(tx.chainId)} (${TRANSACTION_GAS_CAP.toLocaleString('en-US')}): the network will reject this transaction as it is.${gasUsed !== undefined && gasUsed <= TRANSACTION_GAS_CAP ? ` It used ${gasUsed.toLocaleString('en-US')} gas in the simulation, so a lower limit would do.` : ''}`);
  }

  // The network fee: gas used at the price the transaction would pay now (Arbitrum: plus the L1 data gas).
  let l1Gas = 0n;
  if (l1) { try { l1Gas = (decodeAbiParameters([{ type: 'uint64' }, { type: 'uint256' }, { type: 'uint256' }], l1 as Hex) as [bigint, bigint, bigint])[0]; } catch { l1Gas = 0n; } }
  const priority = tx.maxPriorityFeePerGas ?? (tx.gasPrice !== undefined && baseFee !== undefined ? (tx.gasPrice > baseFee ? tx.gasPrice - baseFee : 0n) : tip !== undefined ? BigInt(tip) : 0n);
  let price = baseFee !== undefined ? baseFee + priority : tx.gasPrice;
  if (price !== undefined && cap !== undefined && price > cap) price = cap;
  // OP Stack: the L1 data fee, at the L1 prices the chain last took in, charged on top of the gas.
  let l1Fee: bigint | undefined;
  if (OP_STACK.has(tx.chainId) && (gasUsed !== undefined || tx.gas !== undefined)) {
    const input = l1FeeInput(tx, { nonce: tx.nonce ?? (latestNonce !== undefined ? BigInt(latestNonce) : 0n), gas: tx.gas ?? gasUsed!, maxFeePerGas: cap ?? (price ?? 0n) * 2n, maxPriorityFeePerGas: priority });
    const out = await call<string>('eth_call', [{ to: GAS_PRICE_ORACLE, data: encodeFunctionData({ abi: L1_FEE, functionName: 'getL1Fee', args: [input] }) }, 'latest']);
    if (out && /^0x[0-9a-f]{64}$/i.test(out)) l1Fee = BigInt(out);
  }
  const maximum = tx.gas !== undefined && cap !== undefined ? tx.gas * cap + (l1Fee ?? 0n) : undefined;
  const l1Part = l1Fee ? `, plus ${native(l1Fee)} for the data posted to Ethereum` : '';
  let fee: NetworkFee | undefined;
  if (gasUsed !== undefined && price !== undefined) {
    const gas = gasUsed + l1Gas;
    fee = { gas, l1Gas, ...(l1Fee !== undefined && { l1Fee }), price, estimate: gas * price + (l1Fee ?? 0n), ...(maximum !== undefined && { maximum }) };
    b.detail('Network fee', `≈ ${native(fee.estimate)} (${gas.toLocaleString('en-US')} gas at ${gwei(price)}${l1Gas ? `, ${l1Gas.toLocaleString('en-US')} of it for the data posted to Ethereum` : ''}${l1Part})${maximum !== undefined ? `; at most ${native(maximum)}` : ''}`, fee.estimate.toString());
  } else if (maximum !== undefined) {
    b.detail('Network fee', `at most ${native(maximum)} (gas limit ${tx.gas!.toLocaleString('en-US')} at up to ${gwei(cap!)}${l1Part})`, maximum.toString());
  }

  // Balance: the network only accepts a transaction whose sender can pay the value plus gas limit × fee cap.
  if (balance !== undefined) {
    const have = BigInt(balance);
    // A gas limit named with no fee cap: the cap a wallet fills in is the base fee at least, so the whole limit at
    // the base fee is the least the network asks for. (Checked against the gas the run used alone, a limit of ten
    // million from an account that could pay for fifty thousand passed with nothing said.) Where the chain has no
    // base fee (BNB Chain's is zero), at the price the transaction would pay.
    const floor = baseFee !== undefined && baseFee > 0n ? baseFee : price;
    const least = maximum === undefined && tx.gas !== undefined && floor !== undefined && floor > 0n ? tx.gas * floor + (l1Fee ?? 0n) : undefined;
    const worst = maximum ?? least ?? (fee ? fee.estimate : undefined);
    if (worst !== undefined && have >= tx.value && have < tx.value + worst) {
      // That the network rejects it holds for an account that sends its own transactions: a plain one. One with code
      // (a contract account, whose transactions something else submits and pays for; an account with delegated
      // code, whose wallet may have a relayer pay) was told the same, of a transaction it never pays for.
      // (Read only for a shortfall the network would refuse for. A read that fails is taken as a plain account, the
      // common one: it was told it had code. And an account with code is told the same whether or not it names a
      // fee cap: named, it got "the network will reject this transaction" flatly.)
      const code = maximum === undefined && least === undefined ? '0x' : await call<string>('eth_getCode', [tx.from, 'latest']);
      const pays = code === undefined || code === '0x';
      const basis = `${baseFee !== undefined && baseFee > 0n ? 'the current base fee' : 'its price'}${l1Fee ? ', with the fee for its data' : ''}`;
      const relayed = "An account with code doesn't always pay for its own transactions (a contract account's are submitted for it; a wallet can have a relayer pay): if this one is to pay, the network will reject the transaction as it is.";
      b.warn((maximum !== undefined || least !== undefined) && pays ? 'danger' : 'caution', 'insufficient_funds_for_gas', maximum !== undefined
        ? pays ? `Your balance (${native(have)}) doesn't cover the value plus the most the gas can cost (${native(tx.value + maximum)}): the network will reject this transaction.`
          : `This account's balance (${native(have)}) doesn't cover the value plus the most the gas can cost (${native(tx.value + maximum)}). ${relayed}`
        : least !== undefined && pays ? `Your balance (${native(have)}) doesn't cover the value plus its gas limit (${tx.gas!.toLocaleString('en-US')}) at ${basis} (${native(tx.value + least)}): the network asks for the whole limit's cost before it runs, whatever it then uses, and will reject this transaction as it is.`
        : least !== undefined ? `This account's balance (${native(have)}) doesn't cover the value plus its gas limit (${tx.gas!.toLocaleString('en-US')}) at ${basis} (${native(tx.value + least)}). ${relayed}`
        : `Your balance (${native(have)}) may not cover the value plus the network fee (about ${native(tx.value + worst)}).`);
    } else if (least !== undefined && fee && have >= tx.value + least && have < tx.value + fee.estimate) {
      // (Above the base fee's floor and under the estimate with its tip: as an estimate is told.)
      b.warn('caution', 'insufficient_funds_for_gas', `Your balance (${native(have)}) may not cover the value plus the network fee (about ${native(tx.value + fee.estimate)}).`);
    }
  }
  return fee;
}
