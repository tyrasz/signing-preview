// What the network checks before including a transaction (nonce, fee cap, funds for gas), the network fee, a gas
// limit too low, and simulation on top of the wallet's pending transactions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAbiParameters, encodeAbiParameters, toHex, type Hex } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { rejection } from '../src/simulation.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import type { Dependencies, SimulationRequest, SimulationResult } from '../src/types.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { codes, detail, NOW } from './helpers.ts';

const GWEI = 10n ** 9n;
const l1Inputs: string[] = [];
/** A node: nonces 5 mined and 7 pending, 1 gwei base fee, a 0.1 gwei tip (none on Arbitrum, as its node suggests), and (Arbitrum) 1,000 gas of L1 data. */
const rpc = (balance: bigint) => ({ has: () => true, call: async (c: number, method: string, params: unknown[]) => {
  if (method === 'eth_getTransactionCount') return params[1] === 'pending' ? '0x7' : '0x5';
  if (method === 'eth_getBalance') return toHex(balance);
  if (method === 'eth_getBlockByNumber') return { baseFeePerGas: toHex(GWEI) };
  if (method === 'eth_maxPriorityFeePerGas') return toHex(c === 42161 ? 0n : GWEI / 10n);
  if (method === 'eth_call' && (params[0] as { to: string }).to === '0x00000000000000000000000000000000000000c8') return encodeAbiParameters([{ type: 'uint64' }, { type: 'uint256' }, { type: 'uint256' }], [1000n, GWEI, 0n]);
  // OP Stack's GasPriceOracle: 0.00001 ETH of L1 data fee for whatever it is given, which it records.
  if (method === 'eth_call' && (params[0] as { to: string }).to === '0x420000000000000000000000000000000000000f') { l1Inputs.push((params[0] as { data: string }).data); return encodeAbiParameters([{ type: 'uint256' }], [10n ** 13n]); }
  return '0x';
} });
/** Simulates a call that needs 50,000 gas: it fails under a lower limit. */
const calls: SimulationRequest[][] = [];
const simulator = {
  simulate: async (r: SimulationRequest): Promise<SimulationResult> => r.gas !== undefined && r.gas < 50_000n ? { status: 'reverted', source: 'mock', gasUsed: r.gas, revertReason: 'execution reverted', transfers: [] } : { status: 'success', source: 'mock', gasUsed: 50_000n, transfers: [] },
  simulateBatch: async (rs: SimulationRequest[]) => { calls.push(rs); return rs.map((_, i) => ({ status: 'success' as const, source: 'mock', gasUsed: 50_000n, transfers: [], ...(i === rs.length - 1 && { note: 'last' }) })); },
};
const deps = (balance = 10n ** 18n): Dependencies => ({ tokens: new StaticTokenRegistry(), rpc: rpc(balance), simulator });
const send = (tx: Record<string, unknown>, d = deps(), context = {}) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: BOB, value: '0x1', chainId: '0x1', ...tx }] }, { now: NOW, ...context }, d);

test('The network fee: gas used at the base fee plus tip, the most the request allows, and Arbitrum’s L1 data gas', async () => {
  const p = await send({});
  assert.equal(detail(p, 'Network fee'), '≈ 0.000055 ETH (50,000 gas at 1.1 gwei)');
  const capped = await send({ gas: toHex(60_000n), maxFeePerGas: toHex(2n * GWEI), maxPriorityFeePerGas: toHex(GWEI / 10n) });
  assert.equal(detail(capped, 'Network fee'), '≈ 0.000055 ETH (50,000 gas at 1.1 gwei); at most 0.00012 ETH');
  const arb = await send({ chainId: '0xa4b1' });
  assert.equal(detail(arb, 'Network fee'), '≈ 0.000051 ETH (51,000 gas at 1 gwei, 1,000 of it for the data posted to Ethereum)');
  // A tip the request names is charged on Arbitrum One too, as on any EIP-1559 chain (it was priced at the base fee).
  const tipped = await send({ chainId: '0xa4b1', maxFeePerGas: toHex(2n * GWEI), maxPriorityFeePerGas: toHex(GWEI / 10n) });
  assert.equal(detail(tipped, 'Network fee'), '≈ 0.0000561 ETH (51,000 gas at 1.1 gwei, 1,000 of it for the data posted to Ethereum)');
});

test('Transactions every node refuses whatever the state: a tip above the fee cap, an empty authorization list, a type-4 creation', async () => {
  // Each refused outright by every chain's node, with its validation off too (2026-11-16); the preview said nothing.
  assert.ok(codes(await send({ maxFeePerGas: toHex(GWEI), maxPriorityFeePerGas: toHex(2n * GWEI) })).includes('tip_above_fee_cap'));
  assert.equal(codes(await send({ maxFeePerGas: toHex(2n * GWEI), maxPriorityFeePerGas: toHex(GWEI) })).includes('tip_above_fee_cap'), false);
  assert.ok(codes(await send({ authorizationList: [] })).includes('authorization_list_empty'));
  assert.equal(codes(await send({})).includes('authorization_list_empty'), false);
  const creation = await send({ to: null, data: '0x6000', authorizationList: [{ address: BOB, chainId: '0x1' }] });
  assert.ok(codes(creation).includes('authorizations_with_creation'));
  assert.equal(codes(await send({ authorizationList: [{ address: BOB, chainId: '0x1' }] })).includes('authorizations_with_creation'), false);
});

test('A call that runs out of gas under its limit is said to need its peak, not what it uses after its refund', async () => {
  // Clearing five slots: 36,824 gas in the end, 46,030 at its most (eth_simulateV1's maxUsedGas). On 40,000 it ran
  // out, and was said to need 36,824, less than the limit it had run out on.
  const refunding = { ...simulator, simulate: async (r: SimulationRequest): Promise<SimulationResult> => r.gas !== undefined && r.gas < 46_030n
    ? { status: 'reverted', source: 'mock', gasUsed: r.gas, revertReason: 'out of gas', transfers: [] }
    : { status: 'success', source: 'mock', gasUsed: 36_824n, gasPeak: 46_030n, transfers: [] } };
  const p = await send({ gas: toHex(40_000n) }, { ...deps(), simulator: refunding });
  assert.equal(p.simulation?.revertReason, 'out of gas: the gas limit (40,000) is below the 46,030 gas this call needs while it runs (36,824 in the end, after its refund)');
  // With no peak known, what it used, as before.
  const plain = await send({ gas: toHex(40_000n) });
  assert.equal(plain.simulation?.revertReason, 'out of gas: the gas limit (40,000) is below the 50,000 gas this call needs');
});

test('OP Stack (Base, OP Mainnet): the L1 data fee is added to the gas, in the estimate, the maximum and the funds needed', async () => {
  const base = await send({ chainId: '0x2105' });
  assert.equal(detail(base, 'Network fee'), '≈ 0.000065 ETH (50,000 gas at 1.1 gwei, plus 0.00001 ETH for the data posted to Ethereum)');
  // What the oracle was given: the transaction RLP-serialized and unsigned (an EIP-1559 one, type 2), at the
  // account's next nonce, for the gas the call uses.
  const input = decodeAbiParameters([{ type: 'bytes' }], `0x${l1Inputs.at(-1)!.slice(10)}`)[0];
  assert.equal(input.slice(0, 4), '0x02');
  const capped = await send({ chainId: '0xa', gas: toHex(60_000n), maxFeePerGas: toHex(2n * GWEI), maxPriorityFeePerGas: toHex(GWEI / 10n) });
  assert.equal(detail(capped, 'Network fee'), '≈ 0.000065 ETH (50,000 gas at 1.1 gwei, plus 0.00001 ETH for the data posted to Ethereum); at most 0.00013 ETH');
  // A balance that covers the gas but not the L1 data fee on top is short: the chain charges both up front.
  const short = await send({ chainId: '0x2105', value: '0x0', gas: toHex(60_000n), maxFeePerGas: toHex(2n * GWEI) }, deps(125_000n * GWEI));
  assert.equal(short.warnings.find(w => w.code === 'insufficient_funds_for_gas')?.severity, 'danger');
  // Not an OP Stack chain: no oracle call.
  const before = l1Inputs.length;
  await send({ chainId: '0x89' });
  assert.equal(l1Inputs.length, before);
});

test('A request’s access list goes to the simulation (it costs gas and warms what it names) and into the OP Stack L1 fee', async () => {
  const accessList = [{ address: BOB, storageKeys: [`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`] }];
  const seen: SimulationRequest[] = [];
  const d = { ...deps(), simulator: { ...simulator, simulate: async (r: SimulationRequest) => { seen.push(r); return simulator.simulate(r); } } };
  await send({ chainId: '0x2105' }, d);
  const plain = decodeAbiParameters([{ type: 'bytes' }], `0x${l1Inputs.at(-1)!.slice(10)}`)[0];
  await send({ chainId: '0x2105', accessList }, d);
  const listed = decodeAbiParameters([{ type: 'bytes' }], `0x${l1Inputs.at(-1)!.slice(10)}`)[0];
  assert.deepEqual(seen.at(-1)!.accessList, [{ address: BOB.toLowerCase(), storageKeys: accessList[0].storageKeys }]);
  assert.ok(listed.length > plain.length + 2 * 64 && listed.includes('11'.repeat(32)), 'the access list is serialized');
  // A malformed one is left out rather than guessed at.
  await send({ chainId: '0x2105', accessList: [{ address: 'nope', storageKeys: [] }] }, d);
  assert.equal(seen.at(-1)!.accessList, undefined);
});

test('A gas limit above the chain’s cap for one transaction: refused on the chains that have it, until Amsterdam', async () => {
  // Ethereum, BNB Chain, Base and OP Mainnet mine nothing above 16,777,216 (EIP-7825).
  const over = await send({ gas: toHex(30_000_000n) });
  assert.equal(over.warnings.find(w => w.code === 'gas_limit_above_cap')!.message, 'The gas limit (30,000,000) is above the most a transaction may have on Ethereum (16,777,216): the network will reject this transaction as it is. It used 50,000 gas in the simulation, so a lower limit would do.');
  assert.equal(over.attention, 'danger');
  for (const chainId of ['0x38', '0x2105', '0xa']) assert.ok(codes(await send({ gas: toHex(16_777_217n), chainId })).includes('gas_limit_above_cap'), chainId);
  // At the cap it is fine; Arbitrum One and Polygon mine transactions with more.
  assert.equal(codes(await send({ gas: toHex(16_777_216n) })).includes('gas_limit_above_cap'), false);
  for (const chainId of ['0xa4b1', '0x89']) assert.equal(codes(await send({ gas: toHex(30_000_000n), chainId })).includes('gas_limit_above_cap'), false, chainId);
  // From Amsterdam on, what a limit holds above the cap pays for new state: a chain whose blocks carry an access
  // list hash takes it.
  const d = deps(), amsterdam = { ...d, rpc: { has: () => true, call: async (c: number, method: string, params: unknown[]) => {
    const r = await d.rpc!.call(c, method, params);
    return method === 'eth_getBlockByNumber' ? { ...r as object, blockAccessListHash: `0x${'09'.repeat(32)}` } : r;
  } } } as Dependencies;
  assert.equal(codes(await send({ gas: toHex(30_000_000n) }, amsterdam)).includes('gas_limit_above_cap'), false);
});

test('HyperEVM: a transaction a small block can’t hold, from an account on small blocks; big blocks’ own base fee', async () => {
  // Small blocks every second of 3,000,000 gas, big ones every minute of 30,000,000; an account's transactions go
  // into the kind it chose on HyperCore (eth_usingBigBlocks), and big blocks have their own base fee.
  const hyper = (big: boolean, latestLimit = 3_000_000n) => { const d = deps(); return { ...d, rpc: { has: () => true, call: async (c: number, method: string, params: unknown[]) => {
    if (method === 'eth_usingBigBlocks') return big;
    if (method === 'eth_bigBlockGasPrice') return toHex(3n * GWEI);
    const r = await d.rpc!.call(c, method, params);
    return method === 'eth_getBlockByNumber' ? { ...r as object, gasLimit: toHex(latestLimit) } : r;
  } } } as Dependencies; };
  const onSmall = await send({ gas: toHex(5_000_000n), chainId: '0x3e7' }, hyper(false));
  assert.equal(onSmall.warnings.find(w => w.code === 'hyperevm_small_blocks')!.message, "This transaction has a gas limit of 5,000,000, more than HyperEVM's small blocks hold (3,000,000), and this account's transactions go into small blocks: it won't be included until the account switches to big blocks (a HyperCore setting, evmUserModify), which come about once a minute.");
  assert.equal(onSmall.attention, 'danger');
  // Under the small blocks' limit, or with a big block the latest (its limit isn't the small blocks'), as it says.
  assert.equal(codes(await send({ gas: toHex(2_000_000n), chainId: '0x3e7' }, hyper(false))).includes('hyperevm_small_blocks'), false);
  assert.ok(codes(await send({ gas: toHex(5_000_000n), chainId: '0x3e7' }, hyper(false, 30_000_000n))).includes('hyperevm_small_blocks'));
  // On big blocks: it waits for the next, and the fee is at big blocks' base fee (3 gwei here, against 1).
  const onBig = await send({ gas: toHex(5_000_000n), chainId: '0x3e7' }, hyper(true));
  assert.deepEqual([codes(onBig).includes('hyperevm_small_blocks'), codes(onBig).includes('hyperevm_big_blocks')], [false, true]);
  assert.match(detail(onBig, 'Network fee')!, /50,000 gas at 3\.1 gwei/);
  // Elsewhere nothing is asked.
  assert.equal(codes(await send({ gas: toHex(5_000_000n) }, hyper(false))).some(c => c.startsWith('hyperevm_')), false);
});

test('Nonces: already used, replacing a pending transaction, waiting behind a gap, or queued behind pending ones', async () => {
  assert.ok(codes(await send({ nonce: '0x3' })).includes('nonce_used'));
  assert.equal((await send({ nonce: '0x3' })).attention, 'danger');
  assert.ok(codes(await send({ nonce: '0x5' })).includes('nonce_replaces'));
  assert.match((await send({ nonce: '0x9' })).warnings.find(w => w.code === 'nonce_gap')!.message, /nonces 7–8/);
  assert.match((await send({})).warnings.find(w => w.code === 'pending_transactions')!.message, /2 transactions still pending/);
});

test('A fee cap under the base fee, and a balance short of the value plus the most the gas can cost', async () => {
  assert.ok(codes(await send({ maxFeePerGas: toHex(GWEI / 2n) })).includes('fee_below_base_fee'));
  const short = await send({ gas: toHex(100_000n), maxFeePerGas: toHex(20n * GWEI) }, deps(10n ** 15n));
  assert.equal(short.warnings.find(w => w.code === 'insufficient_funds_for_gas')?.severity, 'danger');
  assert.ok(!codes(await send({ gas: toHex(100_000n), maxFeePerGas: toHex(20n * GWEI) })).includes('insufficient_funds_for_gas'));
});

test('A fee under the least a chain’s nodes take: refused on BNB Chain and Polygon, and a cap that leaves validators too little waits', async () => {
  // BNB Chain's node refuses a price under 0.05 gwei and Polygon's a priority fee under 25 gwei (2026-11-25, asked
  // with unfunded transactions); the preview priced such a transaction and said nothing.
  const node = (base: bigint, suggested: bigint): Dependencies => ({ ...deps(), rpc: { has: () => true, call: async (_c: number, method: string, params: unknown[]) =>
    method === 'eth_getBlockByNumber' ? { baseFeePerGas: toHex(base) } : method === 'eth_maxPriorityFeePerGas' ? toHex(suggested) : rpc(10n ** 18n).call(1, method, params) } });
  const fee = (p: Awaited<ReturnType<typeof send>>) => p.warnings.find(w => w.code === 'fee_below_minimum' || w.code === 'fee_cap_leaves_low_tip');
  const g = (n: number) => toHex(BigInt(Math.round(n * 1e9)));

  const bnb = (tx: Record<string, unknown>, suggested = GWEI / 20n) => send({ chainId: '0x38', ...tx }, node(0n, suggested));
  const low = fee(await bnb({ gasPrice: g(0.01) }));
  assert.equal(low?.severity, 'danger');
  assert.match(low!.message, /^The gas price \(0\.01 gwei\) is below the least BNB Chain takes \(0\.05 gwei\): its nodes refuse .* the network will reject this transaction as it is\.$/);
  assert.equal(fee(await bnb({ gasPrice: g(0.05) })), undefined);
  assert.match(fee(await bnb({ maxFeePerGas: g(1), maxPriorityFeePerGas: g(0.01) }))!.message, /^The priority fee \(0\.01 gwei\) is below the least/);
  // A fee cap alone: the tip a wallet adds can't pass it.
  assert.match(fee(await bnb({ maxFeePerGas: g(0.02) }))!.message, /^The fee cap \(0\.02 gwei\) is below the least/);
  assert.equal(fee(await bnb({ maxFeePerGas: g(1) })), undefined);
  assert.equal(fee(await bnb({})), undefined, 'a request that names no fee is priced by the wallet');
  // A price of zero is a sponsored transaction on BNB Chain, which mines a tenth of its transactions so: said as
  // what it is, not as one the network will reject (as it was).
  for (const zero of [{ gasPrice: '0x0' }, { maxFeePerGas: '0x0', maxPriorityFeePerGas: '0x0' }]) {
    const sponsored = await bnb(zero);
    assert.equal(fee(sponsored), undefined);
    assert.equal(sponsored.warnings.find(w => w.code === 'fee_zero_sponsored')?.severity, 'info');
  }
  // A chain that lowers its least: the node's suggestion follows it, and the lower of the two is held to.
  assert.equal(fee(await bnb({ gasPrice: g(0.02) }, GWEI / 100n)), undefined);
  assert.match(fee(await bnb({ gasPrice: g(0.005) }, GWEI / 100n))!.message, /below the least BNB Chain takes \(0\.01 gwei\)/);

  const polygon = (tx: Record<string, unknown>, suggested = 30n * GWEI) => send({ chainId: '0x89', ...tx }, node(250n * GWEI, suggested));
  const tip = fee(await polygon({ maxFeePerGas: g(600), maxPriorityFeePerGas: g(1.5) }));
  assert.equal(tip?.severity, 'danger');
  assert.match(tip!.message, /^The priority fee \(1\.5 gwei\) is below the least Polygon takes \(25 gwei\)/);
  // A priority fee named alone (the wallet fills in the cap): checked as well.
  assert.match(fee(await polygon({ maxPriorityFeePerGas: g(1.5) }))!.message, /^The priority fee \(1\.5 gwei\) is below the least Polygon takes \(25 gwei\)/);
  assert.equal(fee(await polygon({ maxPriorityFeePerGas: g(30) })), undefined);
  // (Polygon mines none that tip nothing: zero is under the least there as any other.)
  assert.equal(fee(await polygon({ maxFeePerGas: g(600), maxPriorityFeePerGas: '0x0' }))?.severity, 'danger');
  // Under what the node suggests and over the least: taken (20 of 1,063 transactions paid between the two).
  assert.equal(fee(await polygon({ maxFeePerGas: g(600), maxPriorityFeePerGas: g(26) })), undefined);
  assert.equal(fee(await polygon({ gasPrice: g(600) })), undefined);
  // A cap that leaves validators under their least over the base fee: a node takes it, and it waits.
  const waits = fee(await polygon({ maxFeePerGas: g(260), maxPriorityFeePerGas: g(30) }));
  assert.equal(waits?.severity, 'caution');
  assert.equal(waits!.message, 'The fee cap (260 gwei) leaves 10 gwei over the current base fee (250 gwei) for validators, who take 25 gwei at least on Polygon: the transaction may wait until the base fee falls.');
  assert.equal(fee(await polygon({ gasPrice: g(270) }))?.code, 'fee_cap_leaves_low_tip');
  assert.equal(fee(await polygon({ maxFeePerGas: g(260) }))?.code, 'fee_cap_leaves_low_tip');
  // A cap under the base fee is said once, as waiting on the base fee.
  const under = await polygon({ maxFeePerGas: g(200), maxPriorityFeePerGas: g(30) });
  assert.ok(codes(under).includes('fee_below_base_fee'));
  assert.equal(fee(under), undefined);
  // A tip above the cap is refused for that, not also said to wait.
  assert.equal(fee(await polygon({ maxFeePerGas: g(260), maxPriorityFeePerGas: g(300) })), undefined);
  assert.equal(fee(await polygon({ maxFeePerGas: g(600), maxPriorityFeePerGas: g(12) }, 10n * GWEI)), undefined);
  assert.match(fee(await polygon({ maxFeePerGas: g(600), maxPriorityFeePerGas: g(5) }, 10n * GWEI))!.message, /below the least Polygon takes \(10 gwei\)/);

  // No such least elsewhere: Ethereum mines transactions that tip nothing.
  assert.equal(fee(await send({ maxFeePerGas: g(2), maxPriorityFeePerGas: '0x0' })), undefined);
});

test('A gas limit too low says how much the call needs; nodes’ refusals are answers', async () => {
  const p = await send({ gas: toHex(30_000n), data: '0x12345678' });
  assert.equal(p.simulation?.revertReason, 'out of gas: the gas limit (30,000) is below the 50,000 gas this call needs');
  assert.equal(rejection('insufficient funds for gas * price + value: have 1 want 2'), "insufficient funds: the account can't cover the value it sends");
  assert.equal(rejection('insufficient funds for gas * price + value: have 1 want 2', { value: 0n, gasPrice: GWEI }), "insufficient funds: the account can't cover the network fee at the price it was run at");
  assert.match(rejection('insufficient funds for gas * price + value: have 1 want 2', { value: 5n, gasPrice: GWEI })!, /can't cover the value it sends and the network fee/);
  assert.match(rejection('intrinsic gas too low')!, /^out of gas/);
  assert.equal(rejection('execution reverted'), null);
});

test('Pending transactions supplied by the wallet are simulated first, in order, and this one after them', async () => {
  calls.length = 0;
  const p = await send({}, deps(), { pendingTransactions: [{ to: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', data: '0xd0e30db0', value: '0x10' }] });
  // Twice: at no price, then at the price it would pay now (the base fee plus the node's tip), with room over its gas.
  assert.equal(calls.length, 2);
  assert.equal(calls[0].length, 2);
  assert.equal(calls[0][0].data, '0xd0e30db0');
  assert.equal(calls[0][1].to, BOB.toLowerCase());
  assert.equal(calls[0][1].gasPrice, undefined);
  assert.deepEqual([calls[1][1].gasPrice, calls[1][1].baseFee, calls[1][1].gas], [GWEI + GWEI / 10n, GWEI, 150_000n]);
  assert.match(p.decoding.notes.join(' '), /Simulated after your 1 pending transaction/);
  // The two pending nonces are now partly accounted for, so the warning about unsimulated pending ones stays (1 of 2).
  assert.ok(codes(p).includes('pending_transactions'));
});

test('A transaction whose result depends on the fee it pays is shown as it runs at the price it would pay now', async () => {
  // A pool taxing a swap by the priority fee: at no price 100 USDC comes back, at a price 90.
  const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
  const seen: SimulationRequest[] = [];
  const taxed = { simulate: async (r: SimulationRequest): Promise<SimulationResult> => { seen.push(r); return { status: 'success', source: 'mock', gasUsed: 50_000n, transfers: [{ asset: USDC, from: BOB.toLowerCase(), to: ALICE.toLowerCase(), raw: r.gasPrice ? 90_000_000n : 100_000_000n }] }; } };
  const p = await send({ data: '0x12345678' }, { ...deps(), simulator: taxed });
  assert.deepEqual(p.assetChanges.filter(c => c.symbol === 'USDC').map(c => `${c.direction} ${c.amount}`), ['in 90']);
  assert.match(p.decoding.notes.join(' '), /depends on the fee it pays[^.]*: it was simulated at the price it would pay now, 1\.1 gwei \(the base fee plus a 0\.1 gwei tip\)/);
  assert.deepEqual([seen.length, seen[1].gasPrice, seen[1].baseFee], [2, GWEI + GWEI / 10n, GWEI]);
  // The same result at both prices: nothing is said, and the request's own tip and cap are what it is priced at.
  const flat = await send({ data: '0x12345678', maxPriorityFeePerGas: toHex(2n * GWEI), maxFeePerGas: toHex(5n * GWEI / 2n) });
  assert.ok(!/depends on the fee/.test(flat.decoding.notes.join(' ')));
  // A balance that can't cover the priced run's gas: the node refuses it, and the first run stands.
  const refusing = { simulate: async (r: SimulationRequest): Promise<SimulationResult> => { if (r.gasPrice) throw new Error('insufficient funds for gas * price + value'); return { status: 'success', source: 'mock', gasUsed: 50_000n, transfers: [{ asset: USDC, from: BOB.toLowerCase(), to: ALICE.toLowerCase(), raw: 100_000_000n }] }; } };
  const kept = await send({ data: '0x12345678' }, { ...deps(), simulator: refusing });
  assert.deepEqual(kept.assetChanges.filter(c => c.symbol === 'USDC').map(c => `${c.direction} ${c.amount}`), ['in 100']);
  assert.equal(kept.simulation?.status, 'success');
  // And so where the node's simulator answers the refusal itself, as a failure that says only that (`limited`):
  // an account with no coin for the fee (a gasless wallet's has none: a relayer pays) was shown failing a transfer
  // it could make (three of 26 batches on Arbitrum One, 2026-11-23).
  const answering = { simulate: async (r: SimulationRequest): Promise<SimulationResult> => (r.gasPrice ? { status: 'reverted', source: 'mock', revertReason: rejection('insufficient funds for gas * price + value', r)!, transfers: [], limited: true }
    : { status: 'success', source: 'mock', gasUsed: 50_000n, transfers: [{ asset: USDC, from: BOB.toLowerCase(), to: ALICE.toLowerCase(), raw: 100_000_000n }] }) };
  const stood = await send({ data: '0x12345678' }, { ...deps(), simulator: answering });
  assert.deepEqual([stood.simulation?.status, stood.assetChanges.filter(c => c.symbol === 'USDC').map(c => `${c.direction} ${c.amount}`)], ['success', ['in 100']]);
  // And where the local EVM refuses it (a chain whose node has no eth_simulateV1): it answers a call it didn't run
  // as a failure too, with all a run has (`refused`, not `limited`), and that replaced the first run just the same.
  const local = { simulate: async (r: SimulationRequest): Promise<SimulationResult> => (r.gasPrice ? { status: 'reverted', source: 'mock', revertReason: 'insufficient funds: the account holds 0 ETH, and the gas limit at its price and what the call sends come to 0.0002 ETH', transfers: [], basis: 'fork', refused: true }
    : { status: 'success', source: 'mock', gasUsed: 50_000n, transfers: [{ asset: USDC, from: BOB.toLowerCase(), to: ALICE.toLowerCase(), raw: 100_000_000n }] }) };
  const locally = await send({ data: '0x12345678' }, { ...deps(), simulator: local });
  assert.deepEqual([locally.simulation?.status, locally.assetChanges.filter(c => c.symbol === 'USDC').map(c => `${c.direction} ${c.amount}`), codes(locally).includes('simulation_reverted')], ['success', ['in 100'], false]);
});

test('A gas limit named with no fee cap is checked against the balance: the whole limit at the base fee', async () => {
  // The network asks for the gas limit's cost before the transaction runs, whatever it then uses. A limit of ten
  // million from an account that could pay for the fifty thousand the call uses passed with nothing said (the run
  // at a price, refused by the node, had said it until a refused run stopped replacing the first).
  const short = await send({ gas: toHex(10_000_000n) }, deps(10n ** 15n));
  const said = short.warnings.find(w => w.code === 'insufficient_funds_for_gas');
  assert.equal(said?.severity, 'danger');
  assert.match(said?.message ?? '', /doesn't cover the value plus its gas limit \(10,000,000\) at the current base fee \(0\.010000000000000001 ETH\): the network asks for the whole limit's cost before it runs/);
  assert.equal(short.attention, 'danger');
  // One it can pay for at the base fee: nothing, or a caution where the estimate with its tip is over the balance.
  assert.ok(!codes(await send({ gas: toHex(100_000n) }, deps(10n ** 15n))).includes('insufficient_funds_for_gas'));
  assert.ok(!codes(await send({ gas: toHex(10_000_000n) })).includes('insufficient_funds_for_gas'));
  // (With no limit named, as before: the estimate.)
  assert.equal((await send({}, deps(10n ** 13n))).warnings.find(w => w.code === 'insufficient_funds_for_gas')?.severity, 'caution');
  // An account with code doesn't always pay for its own transactions (a contract account's are submitted for it, a
  // wallet with delegated code can have a relayer pay): it isn't told that the network rejects this one.
  const withCode = (code: string, balance = 10n ** 15n): Dependencies => { const d = deps(balance), inner = d.rpc!.call; return { ...d, rpc: { has: () => true, call: async (c: number, m: string, ps: unknown[]) => (m === 'eth_getCode' ? code : inner(c, m, ps)) } }; };
  for (const code of ['0x6080604052', `0xef0100${'11'.repeat(20)}`]) {
    const contract = (await send({ gas: toHex(10_000_000n) }, withCode(code))).warnings.find(w => w.code === 'insufficient_funds_for_gas');
    assert.equal(contract?.severity, 'caution', code);
    assert.match(contract?.message ?? '', /An account with code doesn't always pay for its own transactions/);
  }
  // Named with a fee cap, an account with code is told the same: it got "the network will reject this transaction".
  const capped = (await send({ gas: toHex(10_000_000n), maxFeePerGas: toHex(20n * GWEI) }, withCode('0x6080604052'))).warnings.find(w => w.code === 'insufficient_funds_for_gas');
  assert.deepEqual([capped?.severity, /^This account's balance .* doesn't cover the value plus the most the gas can cost .*An account with code doesn't always pay/.test(capped?.message ?? '')], ['caution', true]);
  // A code read that fails is a plain account's, the common one: it was told it had code.
  const unread = (await send({ gas: toHex(10_000_000n) }, (() => { const d = deps(10n ** 15n), inner = d.rpc!.call; return { ...d, rpc: { has: () => true, call: async (c: number, m: string, ps: unknown[]) => { if (m === 'eth_getCode') throw new Error('timeout'); return inner(c, m, ps); } } }; })())).warnings.find(w => w.code === 'insufficient_funds_for_gas');
  assert.deepEqual([unread?.severity, /^Your balance /.test(unread?.message ?? '')], ['danger', true]);
  // OP Stack: the figure is the limit at the base fee with the fee for its data, and says so (0.001 ETH of gas
  // and 0.00001 ETH of data fee, with the value of 1 wei).
  const op = (await send({ gas: toHex(1_000_000n), chainId: '0xa' }, deps(10n ** 14n))).warnings.find(w => w.code === 'insufficient_funds_for_gas');
  assert.match(op?.message ?? '', /at the current base fee, with the fee for its data \(0\.001010000000000001 ETH\)/);
  // A chain whose base fee is zero (BNB Chain): the limit at the price the transaction would pay, its tip.
  const noBase = (balance: bigint): Dependencies => { const d = deps(balance), inner = d.rpc!.call; return { ...d, rpc: { has: () => true, call: async (c: number, m: string, ps: unknown[]) => (m === 'eth_getBlockByNumber' ? { baseFeePerGas: '0x0' } : inner(c, m, ps)) } }; };
  const bnb = (await send({ gas: toHex(10_000_000n), chainId: '0x38' }, noBase(10n ** 11n))).warnings.find(w => w.code === 'insufficient_funds_for_gas');
  assert.deepEqual([bnb?.severity, /at its price \(/.test(bnb?.message ?? '')], ['danger', true]);
});

test('A batch runs again at the price it would pay, and that run is shown when it changes what a call does', async () => {
  const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
  const runs: SimulationRequest[][] = [];
  // The second call's pool taxes its swap by the priority fee: 100 USDC back at no price, 90 at a price. (The batch
  // is all-or-nothing from a plain account, so it is run as one transaction as well, which does the same.)
  const back = (raw: bigint) => [{ asset: USDC, from: BOB.toLowerCase(), to: ALICE.toLowerCase(), raw }];
  const taxed = {
    simulate: async (r: SimulationRequest): Promise<SimulationResult> => ({ status: 'success', source: 'mock', gasUsed: 50_000n, transfers: back(r.gasPrice ? 90_000_000n : 100_000_000n) }),
    simulateBatch: async (rs: SimulationRequest[]): Promise<SimulationResult[]> => { runs.push(rs); return rs.map((r, i) => ({ status: 'success' as const, source: 'mock', gasUsed: 60_000n, transfers: i === 1 ? [{ asset: USDC, from: BOB.toLowerCase(), to: ALICE.toLowerCase(), raw: r.gasPrice ? 90_000_000n : 100_000_000n }] : [] })); },
  };
  const batch = (d: Dependencies) => previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x1', from: ALICE, atomicRequired: true, calls: [{ to: BOB, data: '0x12345678' }, { to: BOB, data: '0x87654321' }] }] }, { now: NOW }, d);
  const p = await batch({ ...deps(), simulator: taxed });
  assert.deepEqual(p.assetChanges.filter(c => c.symbol === 'USDC').map(c => `${c.direction} ${c.amount}`), ['in 90']);
  assert.match(p.decoding.notes.join(' '), /What these calls do depends on the fee they pay[^.]*: they were simulated at the price they would pay now, 1\.1 gwei/);
  // Each call at the price, with room over the gas it used.
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[1].map(r => [r.gasPrice, r.baseFee, r.gas]), [[GWEI + GWEI / 10n, GWEI, 160_000n], [GWEI + GWEI / 10n, GWEI, 160_000n]]);
  // The same at both prices: the first run stands and nothing is said.
  runs.length = 0;
  const flat = { simulate: async (): Promise<SimulationResult> => ({ status: 'success', source: 'mock', gasUsed: 50_000n, transfers: [] }), simulateBatch: async (rs: SimulationRequest[]): Promise<SimulationResult[]> => { runs.push(rs); return rs.map(() => ({ status: 'success' as const, source: 'mock', gasUsed: 60_000n, transfers: [] })); } };
  const q = await batch({ ...deps(), simulator: flat });
  assert.equal(runs.length, 2);
  assert.ok(!/depends on the fee/.test(q.decoding.notes.join(' ')));
  // A priced run with a call refused before it ran (an account with no coin for the fee, which a relayer or a
  // paymaster pays for a batch) doesn't replace the first: it was shown, and the batch said to fail.
  for (const flag of [{ refused: true }, { limited: true }]) {
    const refusing = { ...taxed, simulateBatch: async (rs: SimulationRequest[]): Promise<SimulationResult[]> => rs.map((r, i) => (r.gasPrice && i === 0
      ? { status: 'reverted' as const, source: 'mock', revertReason: 'insufficient funds: the account holds 0 ETH', transfers: [], ...flag }
      : { status: 'success' as const, source: 'mock', gasUsed: 60_000n, transfers: i === 1 ? [{ asset: USDC, from: BOB.toLowerCase(), to: ALICE.toLowerCase(), raw: 100_000_000n }] : [] })) };
    const kept = await batch({ ...deps(), simulator: refusing });
    assert.deepEqual([kept.assetChanges.filter(c => c.symbol === 'USDC').map(c => `${c.direction} ${c.amount}`), codes(kept).some(c => /^batch_(will_fail|partial_failure)$/.test(c))], [['in 100'], false]);
  }
  // The batch as one transaction, which is how an all-or-nothing batch of a plain account is sent, is held against
  // the calls in order at the same price. (Held at no price against them at the price they would pay, this batch,
  // which does the same either way at each price, is said to do something else as one.)
  const usdc = (q: typeof p) => [q.assetChanges.filter(c => c.symbol === 'USDC').map(c => `${c.direction} ${c.amount}`), codes(q).filter(c => /^atomic_batch_/.test(c)), /as one transaction/.test(q.simulation?.source ?? ''), /depends on the fee/.test(q.decoding.notes.join(' '))];
  assert.deepEqual(usdc(p), [['in 90'], [], false, true]);
  const asOne = (one: (r: SimulationRequest) => Partial<SimulationResult>) => batch({ ...deps(), simulator: { ...taxed, simulate: async (r: SimulationRequest): Promise<SimulationResult> => ({ status: 'success', source: 'mock', gasUsed: 50_000n, transfers: [], ...one(r) }) } });
  // The same at no price and something else at the price: the one transaction at the price is what is shown.
  assert.deepEqual(usdc(await asOne(r => ({ transfers: back(r.gasPrice ? 80_000_000n : 100_000_000n) }))), [['in 80'], ['atomic_batch_differs_as_one'], true, true]);
  // Something else at no price and the same at the price: the calls in order stand, and nothing is said.
  assert.deepEqual(usdc(await asOne(r => ({ transfers: back(r.gasPrice ? 90_000_000n : 70_000_000n) }))), [['in 90'], [], false, true]);
  // Something else at each: the one transaction at the price.
  assert.deepEqual(usdc(await asOne(r => ({ transfers: back(r.gasPrice ? 60_000_000n : 70_000_000n) }))), [['in 60'], ['atomic_batch_differs_as_one'], true, true]);
  // Failing at the price: said, and the calls in order are what is shown.
  assert.deepEqual(usdc(await asOne(r => (r.gasPrice ? { status: 'reverted', revertReason: 'no callers with code' } : { transfers: back(100_000_000n) }))), [['in 90'], ['atomic_batch_fails_as_one'], false, true]);
  // No run at the price (the node refuses it): the runs at no price are what there is to compare, and the calls in
  // order, shown at the price, are left standing where those do the same.
  assert.deepEqual(usdc(await asOne(r => (r.gasPrice ? { status: 'reverted', refused: true } : { transfers: back(100_000_000n) }))), [['in 90'], [], false, true]);
  // Where the calls in order don't depend on the price, the one transaction that does the same at no price isn't run again.
  let ones = 0;
  const steady = { simulate: async (r: SimulationRequest): Promise<SimulationResult> => { ones++; return { status: 'success', source: 'mock', gasUsed: 50_000n, transfers: back(r.gasPrice ? 80_000_000n : 100_000_000n) }; }, simulateBatch: async (rs: SimulationRequest[]): Promise<SimulationResult[]> => rs.map((_, i) => ({ status: 'success' as const, source: 'mock', gasUsed: 60_000n, transfers: i === 1 ? back(100_000_000n) : [] })) };
  assert.deepEqual([usdc(await batch({ ...deps(), simulator: steady })), ones], [[['in 100'], [], false, false], 1]);
});
