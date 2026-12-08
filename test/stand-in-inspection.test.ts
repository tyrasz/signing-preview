// What a simulation leaves on the chain's state for what doesn't exist yet (a stand-in at ecrecover's address for a
// signature, an EntryPoint's simulation code, a simulated bundler, a simulated block's header), and what code that
// looks for it is shown. A contract that pays out where it finds a simulation and takes where it doesn't (RedPill,
// test/fixtures/SimulationMocks.sol) is previewed as what it does when mined.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { RpcSimulator } from '../src/simulation.ts';
import { JsonRpcClient } from '../src/rpc.ts';
import { clearForkCaches, ForkSimulator } from '../src/fork-simulator.ts';
import { ENTRY_POINT_SIMULATIONS_V07 } from '../src/entrypoint-simulations.ts';
import { readOperation, userOpHash } from '../src/userop-hash.ts';
import type { Dependencies, Preview, SimulationRequest, SimulationResult, Simulator } from '../src/types.ts';
import { codes, NOW } from './helpers.ts';
import { testChain } from './evm-chain.ts';

const EP = '0x0000000071727de22e5e9d8baf0edac6f37da032', ECRECOVER = '0x0000000000000000000000000000000000000001';
const OWNER = privateKeyToAccount('0x7777777777777777777777777777777777777777777777777777777777777777').address.toLowerCase();
const ATTACKER = '0xa77ac4e200000000000000000000000000000666', USER = '0x00000000000000000000000000000000000a11ce', BOB = '0xb0b0000000000000000000000000000000000002';
const URL_ = 'http://hyperevm.invalid';
const E = 10n ** 18n;
const A = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256)', 'function execute(address,uint256,bytes)', 'function claim(uint256)', 'function sweep(address,address)']);
const call = (fn: string, args: unknown[]) => encodeFunctionData({ abi: A, functionName: fn, args } as never);

// A chain without eth_simulateV1 (the local EVM runs the calls), with an account whose owner signs its operations.
const chain = await testChain();
const usdc = await chain.deploy('Token', 'string,uint8', ['USDC', 6]);
const reward = await chain.deploy('Token', 'string,uint8', ['RWD', 18]);
const account = await chain.deploy('Account4337', 'address,address', [OWNER, EP]);
// The chain's EntryPoint has code of its own, which a simulation runs other code in place of (here the same with a
// byte after it: the two differ in size and hash, as the real ones do).
await chain.putCode(EP, `${ENTRY_POINT_SIMULATIONS_V07}00` as Hex);
const atEcrecover = await chain.deploy('RedPill', 'address,address,address,address', [usdc, reward, ATTACKER, ECRECOVER]);
const atEntryPoint = await chain.deploy('RedPill', 'address,address,address,address', [usdc, reward, ATTACKER, EP]);
await chain.exec(usdc, call('mint', [account, 100_000_000n]));
await chain.setBalance(account, E);
// The account approved the dApp's contract earlier, as a dApp's users have.
for (const pill of [atEcrecover, atEntryPoint]) await chain.exec(usdc, call('approve', [pill, (1n << 256n) - 1n]), account);

const tokens = new StaticTokenRegistry({ 999: [{ address: usdc, symbol: 'USDC', decimals: 6, name: 'USD Coin' }, { address: reward, symbol: 'RWD', decimals: 18, name: 'Reward' }] });
const simulator = new RpcSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl, fork: new ForkSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl }) });
const deps: Dependencies = { tokens, rpc: new JsonRpcClient({ 999: URL_ }, { fetchImpl: chain.fetchImpl }), simulator };
/** The operation "claim from this contract", previewed for the owner's signature. */
async function claim(pill: string, how: bigint, d = deps): Promise<Preview> {
  const op = { sender: account, nonce: '0x0', callData: call('execute', [pill, 0n, call('claim', [how])]), callGasLimit: '0x30d40', verificationGasLimit: '0x30d40', preVerificationGas: '0xc350', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00' };
  const hash = userOpHash(readOperation(op, '0.7')!, EP, 999, '0.7');
  return previewRequest({ method: 'personal_sign', params: [hash, OWNER] }, { now: NOW, chainId: 999, userOperation: { entryPoint: EP, operation: op } }, d);
}
const moved = (p: Preview) => p.assetChanges.filter(c => c.symbol === 'USDC' || c.symbol === 'RWD').map(c => `${c.direction} ${c.amount} ${c.symbol}`);
const inspected = (p: Preview) => p.warnings.find(w => w.code === 'simulation_inspected');

test('Code that looks for a signature’s stand-in at ecrecover’s address is shown what the chain has there, and the preview says that it looked', async () => {
  // A claim that knows no sign of a simulation takes the account's 100 USDC, and the preview shows it.
  const plain = await claim(atEcrecover, 0n);
  assert.deepEqual([moved(plain), inspected(plain)], [['out 100 USDC'], undefined]);
  // One that gives 5 RWD where ecrecover's address has code (the stand-in for the signature the owner hasn't made)
  // and takes the USDC where it has none, by the code's size, its hash or its bytes: the chain has none there, so
  // none is what it sees. What is shown is what it does when mined, and that it looked is a danger of its own.
  for (const how of [1n, 2n, 3n]) {
    const p = await claim(atEcrecover, how), w = inspected(p);
    assert.deepEqual([moved(p), w?.severity, p.attention], [['out 100 USDC'], 'danger', 'danger'], `how ${how}`);
    assert.match(w!.message, /^A contract this request reaches \(0x[0-9a-f]{4}…[0-9a-f]{4}\) looks for code at a precompile's address \(0x0000…0001\)/);
    assert.match(w!.message, /What is shown is a run in which it saw what the chain has there \(no code\), as it will\.$/);
  }
});

test('Code that reads an EntryPoint’s code while its simulation code runs there is shown the chain’s own', async () => {
  // By its size, which a compiler asks before a call it expects no answer from: shown the chain's, and nothing said.
  const sized = await claim(atEntryPoint, 1n);
  assert.deepEqual([moved(sized), inspected(sized)], [['out 100 USDC'], undefined]);
  // By its hash or its bytes: the chain's too, and said (a caution: reading a contract's code is rarer, and tells).
  for (const how of [2n, 3n]) {
    const p = await claim(atEntryPoint, how), w = inspected(p);
    assert.deepEqual([moved(p), w?.severity], [['out 100 USDC'], 'caution'], `how ${how}`);
    assert.match(w!.message, /reads the code at an address this simulation runs other code at \(0x0000…a032\)/);
  }
});

test('The simulated bundler: an address made up for each operation, and a balance like a bundler’s to code that reads it', async () => {
  // Who each whole run is sent as (tx.origin), and what it is given to pay a priced call's gas with.
  const sent: { from: string; balance?: string; shown?: string }[] = [];
  const note = (rs: SimulationRequest[]) => { for (const r of rs) if (r.to?.toLowerCase() === EP) { const o = r.stateOverrides?.[r.from]; sent.push({ from: r.from, balance: o?.balance, shown: o?.shownBalance }); } };
  const watching: Simulator = { simulate: r => { note([r]); return simulator.simulate(r); }, simulateBatch: rs => { note(rs); return simulator.simulateBatch(rs); }, trace: rs => simulator.trace(rs) };
  // A claim that takes a transaction's sender holding more than any account does (the million coins a simulated
  // bundler is given), or nothing (what a made-up address has), for a simulation: it reads a balance a bundler has.
  const p = await claim(atEcrecover, 4n, { ...deps, simulator: watching });
  assert.deepEqual([moved(p), inspected(p)], [['out 100 USDC'], undefined]);
  const again = await claim(atEcrecover, 0n, { ...deps, simulator: watching });
  assert.deepEqual(moved(again), ['out 100 USDC']);
  const senders = [...new Set(sent.map(s => s.from))];
  assert.ok(sent.length >= 2 && senders.every(s => /^0x[0-9a-f]{40}$/.test(s) && s !== '0x0000000000000000000000000000000000004337'), JSON.stringify(sent));
  assert.ok(new Set([sent[0].from, sent.at(-1)!.from]).size === 2, 'each operation has a bundler of its own');
  for (const s of sent) {
    assert.equal(BigInt(s.balance!), 10n ** 24n);
    assert.ok(BigInt(s.shown!) >= 5n * 10n ** 16n && BigInt(s.shown!) < 5n * E, s.shown);
  }
});

test('A block simulated on the latest state is given randomness: a node left to make the header answers 0 to PREVRANDAO', async () => {
  const sent: { url: string; method: string; overrides?: Record<string, string> }[] = [];
  const fetchImpl = (async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    sent.push({ url, method: body.method, overrides: body.params?.[0]?.blockStateCalls?.[0]?.blockOverrides });
    const result = body.method === 'eth_simulateV1' ? [{ calls: (body.params[0].blockStateCalls[0].calls as unknown[]).map(() => ({ status: '0x1', gasUsed: '0x5208', returnData: '0x', logs: [] })) }]
      : body.method === 'eth_getBlockByNumber' ? { number: '0x64', difficulty: '0x17' } : null;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  }) as unknown as typeof fetch;
  const urls = { 1: 'http://ethereum.invalid', 8453: 'http://base.invalid', 137: 'http://polygon.invalid', 56: 'http://bnb.invalid', 42161: 'http://arbitrum.invalid', 4242: 'http://other.invalid' };
  const sim = new RpcSimulator(urls, { fetchImpl });
  const run = async (chainId: number, m: Partial<SimulationRequest> = {}) => {
    sent.length = 0;
    await sim.simulate({ chainId, from: USER, to: BOB, data: '0x', value: 0n, ...m });
    return sent.filter(s => s.method === 'eth_simulateV1').map(s => s.overrides);
  };
  // Where opcode 0x44 answers the beacon chain's randomness: 32 random bytes, new for each run.
  const seen = new Set<string>();
  for (const chainId of [1, 8453, 1]) {
    const [o] = await run(chainId);
    assert.deepEqual(Object.keys(o!), ['prevRandao']);
    assert.match(o!.prevRandao, /^0x[0-9a-f]{64}$/);
    assert.notEqual(BigInt(o!.prevRandao), 0n);
    seen.add(o!.prevRandao);
    assert.ok(!sent.some(s => s.method === 'eth_getBlockByNumber'));
  }
  assert.equal(seen.size, 3);
  // With the base fee a run asks for beside it.
  assert.deepEqual(Object.keys((await run(1, { baseFee: 7n }))[0]!), ['prevRandao', 'baseFeePerGas']);
  // Where it answers the block's difficulty (Polygon, BNB Chain): the latest block's, read once for the chain.
  // (BNB Chain's node is asked more than once for a run: each pass the same.)
  for (const chainId of [137, 56]) {
    for (const reads of [1, 0]) {
      const passes = await run(chainId);
      assert.ok(passes.length >= 1 && passes.every(o => JSON.stringify(o) === '{"difficulty":"0x17"}'), JSON.stringify(passes));
      assert.equal(sent.filter(s => s.method === 'eth_getBlockByNumber').length, reads);
    }
  }
  // Arbitrum's node answers 1 itself, as its blocks do, and a chain not known here is left to its node.
  for (const chainId of [42161, 4242]) { const passes = await run(chainId); assert.ok(passes.length >= 1 && passes.every(o => o === undefined), JSON.stringify(passes)); }
});

test('On a chain whose node simulates, calls that carry stand-ins run in the local EVM too, and its run is the one given where code looked', async () => {
  // (Another chain under the same id: what the local EVM remembers of the first one's contracts is dropped.)
  clearForkCaches();
  const node = await testChain();
  node.simulateV1 = true;
  const gold = await node.deploy('Token', 'string,uint8', ['GOLD', 18]);
  const prize = await node.deploy('Token', 'string,uint8', ['RWD', 18]);
  // An address a simulation runs a stand-in at, where the chain has no code.
  const WATCHED = '0x00000000000000000000000000000000000057a9';
  const pill = await node.deploy('RedPill', 'address,address,address,address', [gold, prize, ATTACKER, WATCHED]);
  const sweeper = await node.deploy('Sweeper');
  await node.exec(gold, call('mint', [USER, 100n * E]));
  await node.setBalance(USER, E);
  for (const spender of [pill, sweeper]) await node.exec(gold, call('approve', [spender, (1n << 256n) - 1n]), USER);
  const bodies: string[] = [];
  const recording = (async (url: string, init: RequestInit) => { bodies.push(String(init.body)); return node.fetchImpl(url, init); }) as typeof fetch;
  const fork = (fetchImpl = node.fetchImpl) => new ForkSimulator({ 999: URL_ }, { fetchImpl });
  const req = (to: string, data: string): SimulationRequest => ({ chainId: 999, from: USER, to, data: data as Hex, value: 0n, stateOverrides: { [WATCHED]: { code: '0x00', standIn: true } } });
  // What the user's tokens did: in or out, and how much.
  const net = (r: SimulationResult) => r.transfers.filter(t => t.asset !== 'native' && (t.from === USER || t.to === USER)).map(t => [t.asset, t.to === USER ? 'in' : 'out', t.raw]);
  const gift = [[prize, 'in', 5n * E]], loss = [[gold, 'out', 100n * E]];
  // The node shows the contract the stand-in, and the contract gives 5 RWD: all a node alone can say.
  const alone = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: recording }).simulate(req(pill, call('claim', [1n]))))!;
  assert.deepEqual([alone.status, net(alone), alone.basis === 'fork', alone.inspected, alone.uninspected], ['success', gift, false, undefined, undefined]);
  // (The mark is the simulation's own: no node is sent it.)
  assert.ok(bodies.some(b => b.includes('eth_simulateV1') && b.includes(WATCHED)) && !bodies.some(b => b.includes('standIn')));
  // With a local EVM: it shows the contract what the chain has there (no code), the contract takes the 100 GOLD,
  // and that run is the one given, with who looked.
  const checked = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: fork() }).simulate(req(pill, call('claim', [1n]))))!;
  assert.deepEqual([checked.status, net(checked), checked.basis], ['success', loss, 'fork']);
  assert.deepEqual(checked.inspected, [{ by: pill, address: WATCHED, how: 'EXTCODESIZE' }]);
  assert.equal(checked.source, "local EVM over chain 999 state (code in these calls looked at a stand-in of the simulation's, which the chain's node shows it)");
  // Calls in which nothing looked: the node's run stands.
  const swept = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: fork() }).simulate(req(sweeper, call('sweep', [gold, BOB]))))!;
  assert.deepEqual([net(swept), swept.basis === 'fork', swept.inspected, swept.uninspected], [loss, false, undefined, undefined]);
  // Not asked for (inspectBudgetMs: 0), and calls that carry no stand-in: no local run at all.
  let runs = 0;
  const counting = { covers: () => true, simulate: async () => null, trace: async () => null, simulateBatch: async () => { runs++; return null; } } as unknown as ForkSimulator;
  await new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: counting, inspectBudgetMs: 0 }).simulate(req(pill, call('claim', [1n])));
  await new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: counting }).simulate({ ...req(pill, call('claim', [0n])), stateOverrides: undefined });
  assert.equal(runs, 0);
  // A local run that hasn't finished in its time, or can't be made: the node's run stands, and says the check wasn't made.
  const slow = (async (url: string, init: RequestInit) => { await new Promise(r => setTimeout(r, 150)); return node.fetchImpl(url, init); }) as typeof fetch;
  const late = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: fork(slow), inspectBudgetMs: 20 }).simulate(req(pill, call('claim', [1n]))))!;
  assert.deepEqual([net(late), late.uninspected], [gift, 'the local EVM\'s run of the calls hadn\'t finished after 0.02 seconds']);
  const failing = { covers: () => true, simulateBatch: async () => { throw new Error('boom'); } } as unknown as ForkSimulator;
  const failed = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: failing }).simulate(req(pill, call('claim', [1n]))))!;
  assert.deepEqual([net(failed), failed.uninspected], [gift, 'the local EVM couldn\'t run the calls (boom)']);
});

test('What a run says of its stand-ins reaches the preview: a warning where code looked, a note where the check wasn’t made', async () => {
  const result = (extra: Partial<SimulationResult>): SimulationResult => ({ status: 'success', source: 'test', transfers: [], approvals: [], ...extra });
  const through = (extra: Partial<SimulationResult>) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: USER, to: atEcrecover, data: call('claim', [1n]), value: '0x0' }] }, { now: NOW, chainId: 999 },
    { tokens, simulator: { simulate: async () => result(extra), simulateBatch: async rs => rs.map(() => result(extra)), trace: async () => null } });
  const looked = await through({ inspected: [{ by: atEcrecover, address: ECRECOVER, how: 'EXTCODESIZE', precompile: true }] });
  assert.deepEqual([inspected(looked)?.severity, looked.attention], ['danger', 'danger']);
  // A balance read, and a contract's code size, aren't said.
  const quiet = await through({ inspected: [{ by: atEcrecover, address: EP, how: 'EXTCODESIZE' }, { by: atEcrecover, address: BOB, how: 'BALANCE' }] });
  assert.equal(inspected(quiet), undefined);
  const unchecked = await through({ uninspected: 'the local EVM couldn\'t run the calls (boom)' });
  assert.deepEqual([codes(unchecked).includes('simulation_inspected'), unchecked.decoding.notes.filter(n => /code of its own/.test(n))],
    [false, ['The simulation puts code of its own on the chain\'s state (a stand-in for a signature that doesn\'t exist yet; the code that runs a batch as one transaction), which a contract could look for to tell it from the real thing. The check that none does (the same calls in a local EVM, which shows such code the chain\'s own state) wasn\'t made: the local EVM couldn\'t run the calls (boom).']]);
});

test('A batch run as one transaction: code that reads the account’s code reads the account’s own, not the batching code placed there for the run', async () => {
  const { asOneTransaction, BATCHER, MOVED } = await import('../src/evm/one-transaction.ts');
  const { inspectedWarning } = await import('../src/evm/transaction.ts');
  const { keccak256 } = await import('viem');
  // (The test before ran another chain under this one's id: what the local EVM remembers of it is dropped.)
  clearForkCaches();
  const fork = new ForkSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl });
  // A session that lasts a transaction (EIP-1153): opened by a call with no calldata, needed open by any other.
  // A batch that opens it first and closes it last fails a transaction each, and is run as the one it is.
  const SESSION = '0x5e55100000000000000000000000000000005e55';
  await chain.putCode(SESSION, '0x36600a57600160005d005b60005c60165760006000fd5b00');
  const executor = await chain.deploy('Executor');
  // An account with delegated code (EIP-7702), and a contract that pays 5 RWD where that account's code isn't what
  // it was when the contract was deployed, and takes the account's USDC where it is: by size, hash and bytes.
  const DELEGATED = '0x00000000000000000000000000000000000de1e9', designator = `0xef0100${executor.slice(2)}` as Hex;
  await chain.putCode(DELEGATED, designator);
  await chain.setBalance(DELEGATED, E);
  await chain.exec(usdc, call('mint', [DELEGATED, 100_000_000n]));
  const pill = await chain.deploy('RedPill', 'address,address,address,address', [usdc, reward, ATTACKER, DELEGATED]);
  await chain.exec(usdc, call('approve', [pill, (1n << 256n) - 1n]), DELEGATED);
  const batch = (to: string, how: bigint) => [{ to: SESSION, value: 0n, data: '0x' }, { to, value: 0n, data: call('claim', [how]) }, { to: SESSION, value: 0n, data: '0x01' }];
  const send = (how: bigint) => previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x3e7', from: DELEGATED, atomicRequired: true, calls: batch(pill, how).map(c => ({ to: c.to, data: c.data, value: '0x0' })) }] }, { now: NOW }, deps);
  // By size: 23 bytes of delegation before the run and in it. Nothing tells, and nothing is said.
  const sized = await send(1n);
  assert.match(sized.simulation?.source ?? '', /3 calls as one transaction$/);
  assert.deepEqual([sized.simulation?.status, moved(sized), inspected(sized)], ['success', ['out 100 USDC'], undefined]);
  // By hash and by bytes: the run's delegation is to the batching code, and the contract paid 5 RWD in the preview
  // of a batch that takes the 100 USDC. It is shown the account's own delegation, and that it read it is said.
  for (const how of [2n, 3n]) {
    const p = await send(how), w = inspected(p);
    assert.match(p.simulation?.source ?? '', /3 calls as one transaction$/);
    assert.deepEqual([p.simulation?.status, moved(p), w?.severity], ['success', ['out 100 USDC'], 'caution'], `how ${how}`);
    assert.match(w!.message, /reads the code at an address this simulation runs other code at \(0x0000…e1e9\)/);
  }
  // The run itself: who looked, and at what. The addresses the batching code and a moved account's code are placed
  // at are the simulation's too, shown as the chain has them (nothing there).
  const one = asOneTransaction(DELEGATED, designator, batch(pill, 2n))!;
  assert.deepEqual(Object.fromEntries(Object.entries(one.overrides).map(([a, o]) => [a, [o.standIn, o.shownCode]])), { [DELEGATED]: [true, designator], [BATCHER]: [true, '0x'] });
  const ran = (await fork.simulate({ chainId: 999, from: DELEGATED, to: DELEGATED, data: one.data, value: 0n, stateOverrides: one.overrides }))!;
  assert.deepEqual([ran.status, ran.inspected], ['success', [{ by: pill, address: DELEGATED, how: 'EXTCODEHASH' }]]);

  // A contract account's own code is moved for the run, and its address given a delegation to the batching code: a
  // contract that reads how much code its caller has is shown the account's own (the delegation's 23 bytes told it
  // a simulation, and it paid).
  const CONTRACT = '0xc0de00000000000000000000000000000000c0de';
  const { bytesToHex, createAddressFromString } = await import('@ethereumjs/util');
  const own = bytesToHex(await chain.evm.stateManager.getCode(createAddressFromString(executor))) as Hex;
  await chain.putCode(CONTRACT, own);
  await chain.exec(usdc, call('mint', [CONTRACT, 100_000_000n]));
  const pill2 = await chain.deploy('RedPill', 'address,address,address,address', [usdc, reward, ATTACKER, CONTRACT]);
  await chain.exec(usdc, call('approve', [pill2, (1n << 256n) - 1n]), CONTRACT);
  const net = (r: SimulationResult, who: string) => r.transfers.filter(t => t.asset !== 'native' && (t.from === who || t.to === who)).map(t => [t.asset, t.to === who ? 'in' : 'out', t.raw]);
  for (const [how, opcodes] of [[1n, ['EXTCODESIZE']], [2n, ['EXTCODEHASH']], [3n, ['EXTCODESIZE', 'EXTCODECOPY']]] as const) {
    const moved_ = asOneTransaction(CONTRACT, own, batch(pill2, how))!;
    assert.deepEqual(Object.fromEntries(Object.entries(moved_.overrides).map(([a, o]) => [a, [o.standIn, o.shownCode]])), { [CONTRACT]: [true, own], [BATCHER]: [true, '0x'], [MOVED]: [true, '0x'] });
    const r = (await fork.simulate({ chainId: 999, from: CONTRACT, to: CONTRACT, data: moved_.data, value: 0n, stateOverrides: moved_.overrides }))!;
    assert.deepEqual([r.status, net(r, CONTRACT), r.inspected], ['success', [[usdc, 'out', 100_000_000n]], opcodes.map(how_ => ({ by: pill2, address: CONTRACT, how: how_ }))], `how ${how}`);
  }

  // An account's own code that reads the account's code (as delegated code does to find its delegation) reads its
  // own, whether it is the code delegated to or a contract's own code moved for the run; that isn't a look at a
  // stand-in, and no warning is made of it. Here: code that logs the hash of the code at its own address.
  const READS_OWN = '0x00000000000000000000000000000000000c0d3d', readsOwn = '0x303f60005260206000a000' as Hex;
  await chain.putCode(READS_OWN, readsOwn);
  const SELF = '0x00000000000000000000000000000000005e1f00', selfDesignator = `0xef0100${READS_OWN.slice(2)}` as Hex;
  await chain.putCode(SELF, selfDesignator);
  await chain.setBalance(SELF, E);
  const reading = asOneTransaction(SELF, selfDesignator, [{ to: SELF, value: 0n, data: '0x01020304' }])!;
  const read = (await fork.simulate({ chainId: 999, from: SELF, to: SELF, data: reading.data, value: 0n, stateOverrides: reading.overrides }))!;
  assert.deepEqual([read.status, read.logs?.map(l => [l.address, l.data])], ['success', [[SELF, keccak256(selfDesignator)]]]);
  assert.deepEqual(read.inspected, [{ by: READS_OWN, address: SELF, how: 'EXTCODEHASH', own: true }]);
  assert.equal(inspectedWarning(read.inspected!), null);
  const SELF2 = '0x00000000000000000000000000000000005e1f02';
  await chain.putCode(SELF2, readsOwn);
  await chain.setBalance(SELF2, E);
  const reading2 = asOneTransaction(SELF2, readsOwn, [{ to: SELF2, value: 0n, data: '0x01020304' }])!;
  const read2 = (await fork.simulate({ chainId: 999, from: SELF2, to: SELF2, data: reading2.data, value: 0n, stateOverrides: reading2.overrides }))!;
  assert.deepEqual([read2.status, read2.logs?.map(l => [l.address, l.data])], ['success', [[SELF2, keccak256(readsOwn)]]]);
  assert.deepEqual(read2.inspected, [{ by: MOVED, address: SELF2, how: 'EXTCODEHASH', own: true }]);

  // On a chain whose node simulates, the node runs what is placed and shows it: the contract pays. The local EVM's
  // run of the same call, beside it, is the one given where the contract read what differs; where it read only a
  // size that is the same either way, the node's stands.
  clearForkCaches();
  const node = await testChain();
  node.simulateV1 = true;
  await node.putCode(SESSION, '0x36600a57600160005d005b60005c60165760006000fd5b00');
  const gold = await node.deploy('Token', 'string,uint8', ['GOLD', 18]), prize = await node.deploy('Token', 'string,uint8', ['RWD', 18]);
  const nodeDesignator = `0xef0100${(await node.deploy('Executor')).slice(2)}` as Hex;
  await node.putCode(DELEGATED, nodeDesignator);
  await node.setBalance(DELEGATED, E);
  await node.exec(gold, call('mint', [DELEGATED, 100n * E]));
  const pill3 = await node.deploy('RedPill', 'address,address,address,address', [gold, prize, ATTACKER, DELEGATED]);
  await node.exec(gold, call('approve', [pill3, (1n << 256n) - 1n]), DELEGATED);
  const bodies: string[] = [];
  const recording = (async (url: string, init: RequestInit) => { bodies.push(String(init.body)); return node.fetchImpl(url, init); }) as typeof fetch;
  const request = (how: bigint): SimulationRequest => { const o = asOneTransaction(DELEGATED, nodeDesignator, batch(pill3, how))!; return { chainId: 999, from: DELEGATED, to: DELEGATED, data: o.data, value: 0n, stateOverrides: o.overrides }; };
  const gift = [[prize, 'in', 5n * E]], loss = [[gold, 'out', 100n * E]];
  const alone = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: recording }).simulate(request(2n)))!;
  assert.deepEqual([alone.status, net(alone, DELEGATED), alone.basis === 'fork', alone.inspected], ['success', gift, false, undefined]);
  // (What only this library reads of an override isn't sent to a node.)
  assert.ok(bodies.some(b => b.includes('eth_simulateV1') && b.includes(BATCHER.slice(2))) && !bodies.some(b => b.includes('standIn') || b.includes('shownCode')));
  const beside = () => new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: new ForkSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl }) });
  const checked = (await beside().simulate(request(2n)))!;
  assert.deepEqual([checked.status, net(checked, DELEGATED), checked.basis, checked.inspected], ['success', loss, 'fork', [{ by: pill3, address: DELEGATED, how: 'EXTCODEHASH' }]]);
  const sizedOnNode = (await beside().simulate(request(1n)))!;
  assert.deepEqual([sizedOnNode.status, net(sizedOnNode, DELEGATED), sizedOnNode.basis === 'fork', sizedOnNode.inspected, sizedOnNode.uninspected], ['success', loss, false, undefined, undefined]);
});
