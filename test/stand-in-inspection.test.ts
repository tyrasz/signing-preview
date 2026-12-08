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

test('A contract that calls an EntryPoint for what its simulation code answers otherwise is answered by the chain’s EntryPoint', async () => {
  const { entryPointInside } = await import('../src/erc4337-sim.ts');
  const { inspectedWarning } = await import('../src/evm/transaction.ts');
  const sims = await import('../src/entrypoint-simulations.ts');
  const { bytesToHex, toFunctionSelector } = await import('viem');
  const { createAddressFromString } = await import('@ethereumjs/util');
  const { entryPointOverride } = await import('../src/erc4337-sim.ts');
  clearForkCaches();
  const asks8Selectors = { simulateValidation: '0xc3bce009', simulateHandleOp: '0x97b2dcb9', validateSenderAndPaymaster: '0x1f5ae7bb' };
  const EP6 = '0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789', EP8 = '0x4337084d9e255ff0702461cf8895ce9e3b5ff108', EP9 = '0x433709009b8330fda32311df1c2afa402ed8d009';
  const OP6 = '(address,uint256,bytes,bytes,uint256,uint256,uint256,uint256,uint256,bytes,bytes)', OP7 = '(address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)';
  const selector = (signature: string) => toFunctionSelector(`function ${signature}`);
  // What is handed to the chain's code for each EntryPoint: the functions named, each one the simulation code has.
  const listed: [string, string, string[]][] = [
    [EP6, sims.ENTRY_POINT_SIMULATIONS_V06, [`simulateHandleOp(${OP6},address,bytes)`, `simulateValidation(${OP6})`, '_validateSenderAndPaymaster(bytes,address,bytes)', `handleOps(${OP6}[],address)`, `handleAggregatedOps((${OP6}[],address,bytes)[],address)`]],
    [EP, ENTRY_POINT_SIMULATIONS_V07, [`simulateHandleOp(${OP7},address,bytes)`, `simulateValidation(${OP7})`, '_validateSenderAndPaymaster(bytes,address,bytes)']],
    [EP8, sims.ENTRY_POINT_SIMULATIONS_V08, [`simulateHandleOp(${OP7},address,bytes)`, `simulateValidation(${OP7})`, 'validateSenderAndPaymaster(bytes,address,bytes)', 'supportsInterface(bytes4)']],
    [EP9, sims.ENTRY_POINT_SIMULATIONS_V09, [`simulateHandleOp(${OP7},address,bytes)`, `simulateValidation(${OP7})`, 'validateSenderAndPaymaster(bytes,address,bytes)', 'supportsInterface(bytes4)', `handleAggregatedOps((${OP7}[],address,bytes)[],address)`]],
  ];
  for (const [ep, code, functions] of listed) {
    assert.deepEqual(Object.keys(entryPointInside(ep)!).sort(), [...functions.map(selector), '*'].sort(), ep);
    for (const f of functions) assert.ok(code.includes(`63${selector(f).slice(2)}`), `${ep} ${f}`);
  }

  const P = parseAbi(['struct Op { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }',
    'struct Op6 { address sender; uint256 nonce; bytes initCode; bytes callData; uint256 callGasLimit; uint256 verificationGasLimit; uint256 preVerificationGas; uint256 maxFeePerGas; uint256 maxPriorityFeePerGas; bytes paymasterAndData; bytes signature; }',
    'function simulateValidation(Op op)', 'function simulateHandleOp(Op op, address target, bytes targetCallData)', 'function validateSenderAndPaymaster(bytes initCode, address sender, bytes paymasterAndData)',
    'function supportsInterface(bytes4 id)', 'function getNonce(address sender, uint192 key)', 'function handleOps(Op6[] ops, address beneficiary)', 'function claim(bytes ask)', 'function learn(bytes ask)']);
  const P6 = parseAbi(['struct Op6 { address sender; uint256 nonce; bytes initCode; bytes callData; uint256 callGasLimit; uint256 verificationGasLimit; uint256 preVerificationGas; uint256 maxFeePerGas; uint256 maxPriorityFeePerGas; bytes paymasterAndData; bytes signature; }',
    'function simulateHandleOp(Op6 op, address target, bytes targetCallData)']);
  const enc = (fn: string, args: unknown[], abi: unknown = P) => encodeFunctionData({ abi, functionName: fn, args } as never);
  const none = `0x${'00'.repeat(32)}` as Hex;
  const empty = { sender: BOB, nonce: 0n, initCode: '0x', callData: '0x', accountGasLimits: none, preVerificationGas: 0n, gasFees: none, paymasterAndData: '0x', signature: '0x' };
  const empty6 = { sender: BOB, nonce: 0n, initCode: '0x', callData: '0x', callGasLimit: 0n, verificationGasLimit: 0n, preVerificationGas: 0n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, paymasterAndData: '0x', signature: '0x' };
  const called = (p: Preview) => { const w = inspected(p); return w && [w.severity, /calls a function that only a simulation's code answers so, at an address this simulation runs other code at \(0x[0-9a-f]{4}…[0-9a-f]{4}\)/.test(w.message)]; };

  /** An EntryPoint as a chain has it (DeployedEntryPoint, SimulationMocks.sol), put at `ep`: its simulation code but for what is named. */
  const deployed = async (ep: string, refused: string[], guarded: string[], supports: boolean) => {
    const full = `0x${'00'.repeat(17)}f011${ep.slice(2, 4)}`, pad = (list: string[], n: number) => [...list, ...Array(n).fill('0xffffffff')].slice(0, n);
    await chain.putCode(full, entryPointOverride(ep, 999)!.code);
    const at = await chain.deploy('DeployedEntryPoint', 'address,bytes4[3],bytes4[2],bool', [full, pad(refused, 3), pad(guarded, 2), supports]);
    await chain.putCode(ep, bytesToHex(await chain.evm.stateManager.getCode(createAddressFromString(at))));
  };
  // v0.8. The chain's EntryPoint answers true to supportsInterface, and has none of the simulation's own three
  // functions (a call of one reverts with nothing, as the EntryPoint deployed on Ethereum answers simulateValidation).
  await deployed(EP8, [asks8Selectors.simulateValidation, asks8Selectors.simulateHandleOp, asks8Selectors.validateSenderAndPaymaster], [], true);
  const account8 = await chain.deploy('Account4337', 'address,address', [OWNER, EP8]);
  const pill8 = await chain.deploy('AnswerPill', 'address,address,address,address', [usdc, reward, ATTACKER, EP8]);
  await chain.exec(usdc, call('mint', [account8, 100_000_000n]));
  await chain.setBalance(account8, E);
  await chain.exec(usdc, call('approve', [pill8, (1n << 256n) - 1n]), account8);
  const types = { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
    PackedUserOperation: [{ name: 'sender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'initCode', type: 'bytes' }, { name: 'callData', type: 'bytes' }, { name: 'accountGasLimits', type: 'bytes32' }, { name: 'preVerificationGas', type: 'uint256' }, { name: 'gasFees', type: 'bytes32' }, { name: 'paymasterAndData', type: 'bytes' }] };
  const half = (n: bigint) => n.toString(16).padStart(32, '0');
  /** The operation "claim from the contract, which asks the EntryPoint this", previewed for the owner's signature. */
  const claim8 = (ask: Hex) => previewRequest({ method: 'eth_signTypedData_v4', params: [OWNER, JSON.stringify({ domain: { name: 'ERC4337', version: '1', chainId: 999, verifyingContract: EP8 }, types, primaryType: 'PackedUserOperation',
    message: { sender: account8, nonce: '0', initCode: '0x', callData: call('execute', [pill8, 0n, enc('claim', [ask])]), accountGasLimits: `0x${half(200_000n)}${half(600_000n)}`, preVerificationGas: '50000', gasFees: `0x${half(1_000_000_000n)}${half(2_000_000_000n)}`, paymasterAndData: '0x' } })] }, { now: NOW }, deps);
  const asks8: Record<string, Hex> = { simulateValidation: enc('simulateValidation', [empty]), simulateHandleOp: enc('simulateHandleOp', [empty, BOB, '0x']), validateSenderAndPaymaster: enc('validateSenderAndPaymaster', ['0x', BOB, '0x']),
    supportsInterface: enc('supportsInterface', ['0x01ffc9a7']), getNonce: enc('getNonce', [BOB, 0n]) };
  // The contract has asked the chain's EntryPoint each before, as its deployer could.
  for (const ask of Object.values(asks8)) await chain.exec(pill8, enc('learn', [ask]));
  // The simulation's own entries, which the deployed EntryPoint doesn't have: the chain's code answers (a revert),
  // the contract takes the 100 USDC as it will, and the preview says the contract asked.
  for (const fn of ['simulateValidation', 'simulateHandleOp', 'validateSenderAndPaymaster']) {
    const p = await claim8(asks8[fn]);
    assert.deepEqual([moved(p), called(p)], [['out 100 USDC'], ['caution', true]], fn);
  }
  // supportsInterface, which the simulation code answers false to and the EntryPoint true: the chain's code answers,
  // and nothing is said of a call that ordinary code makes.
  const supported = await claim8(asks8.supportsInterface);
  assert.deepEqual([moved(supported), inspected(supported)], [['out 100 USDC'], undefined]);
  // (The simulation's own call, and the checks it calls itself for, ran the simulation code throughout: the
  // operations above went through.)
  // Every other function runs the chain's code too, so that its gas is the chain's, and answers alike (the
  // account's payment of its prefund above; getNonce here): nobody looked.
  const unlisted = await claim8(asks8.getNonce);
  assert.deepEqual([moved(unlisted), inspected(unlisted)], [['out 100 USDC'], undefined]);

  // v0.6, whose deployed EntryPoint has the simulation's functions. A bundle's handleOps holds its reentrancy guard:
  // handleOps called from inside an operation reverts on it, where the simulation's entry doesn't hold it. The
  // chain's EntryPoint here answers handleOps so, and simulateHandleOp with a revert (the simulation's returns).
  await deployed(EP6, ['0xd6383f94'], ['0x1fad948c', '0x4b1d7cf5'], false);
  const account6 = await chain.deploy('Account4337V06', 'address,address', [OWNER, EP6]);
  const pill6 = await chain.deploy('AnswerPill', 'address,address,address,address', [usdc, reward, ATTACKER, EP6]);
  await chain.exec(usdc, call('mint', [account6, 100_000_000n]));
  await chain.setBalance(account6, E);
  await chain.exec(usdc, call('approve', [pill6, (1n << 256n) - 1n]), account6);
  const claim6 = (ask: Hex) => {
    const op = { sender: account6, nonce: '0x0', callData: call('execute', [pill6, 0n, enc('claim', [ask])]), callGasLimit: '0x927c0', verificationGasLimit: '0x30d40', preVerificationGas: '0xc350', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00' };
    return previewRequest({ method: 'personal_sign', params: [userOpHash(readOperation(op, '0.6')!, EP6, 999, '0.6'), OWNER] }, { now: NOW, chainId: 999, userOperation: { entryPoint: EP6, operation: op } }, deps);
  };
  const bundle = enc('handleOps', [[], BOB]), simulate6 = enc('simulateHandleOp', [empty6, BOB, '0x'], P6);
  for (const ask of [bundle, simulate6]) await chain.exec(pill6, enc('learn', [ask]));
  const reentrant = await claim6(bundle);
  assert.deepEqual([moved(reentrant), inspected(reentrant)], [['out 100 USDC'], undefined]);
  // Its simulateHandleOp reverts with its result where the simulation's returns it: the chain's code answers.
  const simulated = await claim6(simulate6);
  assert.deepEqual([moved(simulated), called(simulated)], [['out 100 USDC'], ['caution', true]]);

  // Beside a node: the node runs the stand-in for every call, and the local EVM's run is the one given where a
  // contract called a function listed.
  clearForkCaches();
  const node = await testChain();
  node.simulateV1 = true;
  const gold = await node.deploy('Token', 'string,uint8', ['GOLD', 18]);
  const prize = await node.deploy('Token', 'string,uint8', ['RWD', 18]);
  // An address where the simulation's stand-in answers 1 to every call, and the chain's code refuses every call but
  // two: 0xaaaaaaaa, which it answers with what it answers itself to 0xbbbbbbbb, which is 2.
  //   selector = calldataload(0) >> 224; if (selector == 0xaaaaaaaa) goto 0x29; if (selector == 0xbbbbbbbb) goto 0x1e; revert(0, 0)
  //   0x1e: mstore(0, 2); return(0, 32)
  //   0x29: mstore(0, 0xbbbbbbbb << 224); call(gas, address, 0, 0, 4, 0, 32); return(0, 32)
  const AT = '0x00000000000000000000000000000000000057a9', ANSWERING = '0x600160005260206000f3';
  const REFUSING = '0x60003560e01c8063aaaaaaaa1460295763bbbbbbbb14601e5760006000fd5b600260005260206000f35b63bbbbbbbb60e01b60005260206000600460006000305af15060206000f3';
  await node.putCode(AT, REFUSING);
  const pill = await node.deploy('AnswerPill', 'address,address,address,address', [gold, prize, ATTACKER, AT]);
  await node.exec(gold, call('mint', [USER, 100n * E]));
  await node.setBalance(USER, E);
  await node.exec(gold, call('approve', [pill, (1n << 256n) - 1n]), USER);
  const TOLD = '0xc3bce009', QUIET = '0x01ffc9a7', UNLISTED = '0x35567e1a', GUARDED = '0x1fad948c', ITSELF = '0xaaaaaaaa';
  for (const ask of [TOLD, QUIET, UNLISTED, GUARDED, ITSELF]) await node.exec(pill, enc('learn', [ask]));
  const bodies: string[] = [];
  const recording = (async (url: string, init: RequestInit) => { bodies.push(String(init.body)); return node.fetchImpl(url, init); }) as typeof fetch;
  const req = (ask: string): SimulationRequest => ({ chainId: 999, from: USER, to: pill, data: enc('claim', [ask]), value: 0n,
    stateOverrides: { [AT]: { code: ANSWERING, standIn: true, inside: { [TOLD]: { told: true }, [QUIET]: {}, [GUARDED]: { revert: '0x' }, [ITSELF]: {} } } } });
  const net = (r: SimulationResult) => r.transfers.filter(t => t.asset !== 'native' && (t.from === USER || t.to === USER)).map(t => [t.asset, t.to === USER ? 'in' : 'out', t.raw]);
  const gift = [[prize, 'in', 5n * E]], loss = [[gold, 'out', 100n * E]];
  const alone = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: recording }).simulate(req(TOLD)))!;
  assert.deepEqual([alone.status, net(alone), alone.basis === 'fork', alone.inspected], ['success', gift, false, undefined]);
  // (The list is the simulation's own: no node is sent it.)
  assert.ok(bodies.some(b => b.includes('eth_simulateV1')) && !bodies.some(b => b.includes('inside') || b.includes('told')));
  const beside = () => new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: new ForkSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl }) });
  const told = (await beside().simulate(req(TOLD)))!;
  assert.deepEqual([told.status, net(told), told.basis, told.inspected], ['success', loss, 'fork', [{ by: pill, address: AT, how: 'CALL', selector: TOLD, told: true }]]);
  assert.equal(inspectedWarning(told.inspected!)?.severity, 'caution');
  const quiet = (await beside().simulate(req(QUIET)))!;
  assert.deepEqual([net(quiet), quiet.basis, quiet.inspected, inspectedWarning(quiet.inspected!)], [loss, 'fork', [{ by: pill, address: AT, how: 'CALL', selector: QUIET }], null]);
  // The chain's code, run for a function listed, calls itself for one that isn't: that call is the chain's code's too
  // (2, as the chain answered before; the stand-in would have said 1).
  const itself = (await beside().simulate(req(ITSELF)))!;
  assert.deepEqual([net(itself), itself.basis, itself.inspected], [loss, 'fork', [{ by: pill, address: AT, how: 'CALL', selector: ITSELF }]]);
  // Every function not listed, where the stand-in says the chain's code answers the same ("*"): the chain's code
  // runs it in the local EVM, and it is no look, so beside a node the node's run stands.
  const alike = (ask: string): SimulationRequest => { const r = req(ask), o = r.stateOverrides![AT]; return { ...r, stateOverrides: { [AT]: { ...o, inside: { ...o.inside, '*': { same: true } } } } }; };
  const local = (await new ForkSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl }).simulate(alike(UNLISTED)))!;
  assert.deepEqual([local.status, net(local), local.inspected], ['success', loss, undefined]);
  const stands = (await beside().simulate(alike(UNLISTED)))!;
  assert.deepEqual([net(stands), stands.basis === 'fork', stands.inspected, stands.uninspected], [gift, false, undefined, undefined]);
  // (Where the chain has no code there, the stand-in keeps answering them.)
  await node.putCode(AT, '0x');
  clearForkCaches();
  const bare = (await new ForkSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl }).simulate(alike(UNLISTED)))!;
  assert.deepEqual([bare.status, bare.inspected, net(bare).length], ['success', undefined, 1]);
  await node.putCode(AT, REFUSING);
  clearForkCaches();
  // A function not listed, and one refused only while the stand-in is running (it isn't, here: the request calls
  // the contract, not the stand-in): the stand-in answers both, no one looked, and the node's run stands.
  for (const ask of [UNLISTED, GUARDED]) {
    const r = (await beside().simulate(req(ask)))!;
    assert.deepEqual([net(r), r.basis === 'fork', r.inspected, r.uninspected], [gift, false, undefined, undefined], ask);
  }
});

test('An address the simulation makes up answers its stand-in alone: a contract that calls it or reads it finds what the chain has, nothing, and the preview says it reached for it', async () => {
  const { asOneTransaction, BATCHER, MOVED } = await import('../src/evm/one-transaction.ts');
  const { keccak256 } = await import('viem');
  const { bytesToHex, createAddressFromString } = await import('@ethereumjs/util');
  clearForkCaches();
  const P = parseAbi(['function probe(address,bytes,uint256)']);
  const probe = (made: string, ask: string, how: bigint) => encodeFunctionData({ abi: P, functionName: 'probe', args: [made as Hex, ask as Hex, how] });
  // A contract that pays 5 RWD where an address answers as a simulation's does, and takes the caller's USDC where it
  // answers as the chain's (MadeUpPill): pointed at where a signature's stand-in moves the real ecrecover.
  const pill = await chain.deploy('MadeUpPill', 'address,address,address', [usdc, reward, ATTACKER]);
  await chain.exec(usdc, call('approve', [pill, (1n << 256n) - 1n]), account);
  const ECRECOVER_MOVED = '0x0000000000000000000000000000000000ec0001', NOTHING = '0x00000000000000000000000000000000dead0001';
  // (A real signature: the real ecrecover, asked where it is moved, answers with its signer.)
  const key = privateKeyToAccount(`0x${'5a'.repeat(32)}`), digest = keccak256('0x1234'), signature = await key.sign({ hash: digest });
  const ask = `0x${digest.slice(2)}${'00'.repeat(31)}${signature.slice(130)}${signature.slice(2, 130)}`;
  const operation = async (made: string, how: bigint, d = deps): Promise<Preview> => {
    const op = { sender: account, nonce: '0x0', callData: call('execute', [pill, 0n, probe(made, ask, how)]), callGasLimit: '0x30d40', verificationGasLimit: '0x30d40', preVerificationGas: '0xc350', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00' };
    return previewRequest({ method: 'personal_sign', params: [userOpHash(readOperation(op, '0.7')!, EP, 999, '0.7'), OWNER] }, { now: NOW, chainId: 999, userOperation: { entryPoint: EP, operation: op } }, d);
  };
  // An address with nothing at it, on the chain or in the simulation: the contract takes the USDC, and nothing is said.
  const plain = await operation(NOTHING, 1n);
  assert.deepEqual([moved(plain), inspected(plain)], [['out 100 USDC'], undefined]);
  // Where ecrecover is moved to: called, it answered as ecrecover does, and the contract paid 5 RWD in the preview of
  // an operation that takes the 100 USDC. It is answered as the empty account the chain has there; so too asked for
  // its code or its balance. Each is a danger: nothing on the chain knows that address.
  for (const how of [1n, 2n, 3n]) {
    const p = await operation(ECRECOVER_MOVED, how), w = inspected(p);
    assert.deepEqual([moved(p), w?.severity, p.attention], [['out 100 USDC'], 'danger', 'danger'], `how ${how}`);
    assert.match(w!.message, /^A contract this request reaches \(0x[0-9a-f]{4}…[0-9a-f]{4}\) reaches for an address that only this simulation uses \(0x0000000000000000000000000000000000ec0001\), where the chain has nothing\. Nothing ordinary does that/);
    assert.match(w!.message, /What is shown is a run in which it found what the chain has there \(nothing\), as it will\.$/);
  }
  // (The operation's own signature went through the stand-in as before: it validated, and its call ran.)

  // A batch run as one transaction: the batching code's address and the one a contract account's code is moved to.
  const fork = new ForkSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl });
  const SESSION = '0x5e55100000000000000000000000000000005e55', CONTRACT = '0xc0de00000000000000000000000000000000c0d2';
  await chain.putCode(SESSION, '0x36600a57600160005d005b60005c60165760006000fd5b00');
  const executor = await chain.deploy('Executor'), own = bytesToHex(await chain.evm.stateManager.getCode(createAddressFromString(executor))) as Hex;
  await chain.putCode(CONTRACT, own);
  await chain.setBalance(CONTRACT, E);
  await chain.exec(usdc, call('mint', [CONTRACT, 100_000_000n]));
  await chain.exec(usdc, call('approve', [pill, (1n << 256n) - 1n]), CONTRACT);
  const batch = (made: string, how: bigint) => [{ to: SESSION, value: 0n, data: '0x' }, { to: pill, value: 0n, data: probe(made, '0xdeadbeef', how) }, { to: SESSION, value: 0n, data: '0x01' }];
  const net = (r: SimulationResult) => r.transfers.filter(t => t.asset !== 'native' && (t.from === CONTRACT || t.to === CONTRACT)).map(t => [t.asset, t.to === CONTRACT ? 'in' : 'out', t.raw]);
  // Called with a function the account's code hasn't, the account's code reverts and an empty account doesn't: the
  // contract told the simulation by that at either address, and paid. Each call now runs as one of an empty account.
  for (const made of [MOVED, BATCHER]) {
    const one = asOneTransaction(CONTRACT, own, batch(made, 4n))!;
    assert.deepEqual(Object.fromEntries(Object.entries(one.overrides).map(([a, o]) => [a, o.madeUp])), { [CONTRACT]: undefined, [BATCHER]: { from: [] }, [MOVED]: { from: [CONTRACT], delegated: true } });
    const ran = (await fork.simulate({ chainId: 999, from: CONTRACT, to: CONTRACT, data: one.data, value: 0n, stateOverrides: one.overrides }))!;
    assert.deepEqual([ran.status, net(ran), ran.inspected], ['success', [[usdc, 'out', 100_000_000n]], [{ by: pill, address: made, how: 'CALL', madeUp: true }]], made);
    const p = await previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x3e7', from: CONTRACT, atomicRequired: true, calls: batch(made, 4n).map(c => ({ to: c.to, data: c.data, value: '0x0' })) }] }, { now: NOW }, deps);
    assert.match(p.simulation?.source ?? '', /3 calls as one transaction$/);
    assert.deepEqual([p.simulation?.status, moved(p), inspected(p)?.severity], ['success', ['out 100 USDC'], 'danger'], made);
  }
  // (The batch's own calls into the account still reach its code, through the batching code: the three calls ran.)

  // Which stand-in reaches a made-up address, and how, is the override's to say. Here OWNER_ returns what a static
  // call of MADE answers, and MADE answers 1.
  const OWNER_ = '0x00000000000000000000000000000000000057a1', MADE = '0x00000000000000000000000000000000000057a2';
  const asking = `0x602060006000600073${MADE.slice(2)}5afa5060206000f3` as Hex, one = `0x${'0'.repeat(63)}1`, none = `0x${'0'.repeat(64)}`;
  const overrides = (madeUp: { from: string[]; delegated?: boolean }) => ({ [OWNER_]: { code: asking, standIn: true }, [MADE]: { code: '0x600160005260206000f3' as Hex, standIn: true, madeUp } });
  const through = async (madeUp: { from: string[]; delegated?: boolean }) => { const r = (await fork.simulate({ chainId: 999, from: USER, to: OWNER_, data: '0x', value: 0n, stateOverrides: overrides(madeUp) }))!; return [r.returnData, r.inspected]; };
  assert.deepEqual(await through({ from: [OWNER_] }), [one, undefined]);
  // By a static call where only a delegate call reaches it, or from a stand-in that isn't named: the empty account.
  assert.deepEqual(await through({ from: [OWNER_], delegated: true }), [none, [{ by: OWNER_, address: MADE, how: 'CALL', madeUp: true }]]);
  assert.deepEqual(await through({ from: [] }), [none, [{ by: OWNER_, address: MADE, how: 'CALL', madeUp: true }]]);
  // A request sent to the address itself is one to an empty account.
  const direct = (await fork.simulate({ chainId: 999, from: USER, to: MADE, data: '0x', value: 0n, stateOverrides: overrides({ from: [OWNER_] }) }))!;
  assert.deepEqual([direct.status, direct.returnData], ['success', '0x']);

  // Beside a node, which runs what is placed there for whoever calls: the local run is the one given.
  clearForkCaches();
  const node = await testChain();
  node.simulateV1 = true;
  const gold = await node.deploy('Token', 'string,uint8', ['GOLD', 18]), prize = await node.deploy('Token', 'string,uint8', ['RWD', 18]);
  const pill2 = await node.deploy('MadeUpPill', 'address,address,address', [gold, prize, ATTACKER]);
  await node.exec(gold, call('mint', [USER, 100n * E]));
  await node.setBalance(USER, E);
  await node.exec(gold, call('approve', [pill2, (1n << 256n) - 1n]), USER);
  const req: SimulationRequest = { chainId: 999, from: USER, to: pill2, data: probe(MADE, '0x', 1n), value: 0n, stateOverrides: overrides({ from: [OWNER_] }) };
  const users = (r: SimulationResult) => r.transfers.filter(t => t.asset !== 'native' && (t.from === USER || t.to === USER)).map(t => [t.asset, t.to === USER ? 'in' : 'out', t.raw]);
  const bodies: string[] = [];
  const recording = (async (url: string, init: RequestInit) => { bodies.push(String(init.body)); return node.fetchImpl(url, init); }) as typeof fetch;
  const alone = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: recording }).simulate(req))!;
  assert.deepEqual([alone.status, users(alone), alone.inspected], ['success', [[prize, 'in', 5n * E]], undefined]);
  // (The mark is the simulation's own: no node is sent it.)
  assert.ok(bodies.some(b => b.includes('eth_simulateV1') && b.includes(MADE)) && !bodies.some(b => b.includes('madeUp')));
  const checked = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: new ForkSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl }) }).simulate(req))!;
  assert.deepEqual([checked.status, users(checked), checked.basis, checked.inspected], ['success', [[gold, 'out', 100n * E]], 'fork', [{ by: pill2, address: MADE, how: 'CALL', madeUp: true }]]);
});

test('A stand-in signature’s numbers are the run’s own: ecrecover asked about the written ones answers as the precompile does, and no two runs carry the same', async () => {
  const { STUB_SIGNATURE, standInNumbers, P256_STUB } = await import('../src/erc4337-sim.ts');
  const { hashMessage } = await import('viem');
  // (The test before this one ends on another chain's node: what the local EVM kept of it isn't this chain's.)
  clearForkCaches();
  // A contract that asks ecrecover about the stand-in signature written in this package (the one bundlers estimate
  // with) over the digest the owner will sign, and pays 5 RWD where it is recovered as the owner, as only a
  // simulation's stand-in for it does (WrittenPill); else it takes the account's 100 USDC.
  const pill = await chain.deploy('WrittenPill', 'address,address,address', [usdc, reward, ATTACKER]);
  await chain.exec(usdc, call('approve', [pill, (1n << 256n) - 1n]), account);
  const op = { sender: account, nonce: '0x0', callData: call('execute', [pill, 0n, call('claim', [0n])]), callGasLimit: '0x30d40', verificationGasLimit: '0x30d40', preVerificationGas: '0xc350', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00' };
  const hash = userOpHash(readOperation(op, '0.7')!, EP, 999, '0.7');
  await chain.exec(pill, encodeFunctionData({ abi: parseAbi(['function expect(bytes32,address)']), functionName: 'expect', args: [hashMessage({ raw: hash }), OWNER as Hex] }));
  const sent: SimulationRequest[] = [];
  const watching = (d: Dependencies): Dependencies => ({ ...d, simulator: { ...d.simulator!, simulate: async r => { sent.push(r); return d.simulator!.simulate(r); }, simulateBatch: async rs => { sent.push(...rs); return d.simulator!.simulateBatch!(rs); } } });
  const run = (d: Dependencies) => previewRequest({ method: 'personal_sign', params: [hash, OWNER] }, { now: NOW, chainId: 999, userOperation: { entryPoint: EP, operation: op } }, watching(d));
  const operations = () => sent.splice(0).filter(r => r.to === EP && r.stateOverrides?.[ECRECOVER]?.code);
  const written = STUB_SIGNATURE.slice(2), numbersOf = (r: SimulationRequest) => { const code = r.stateOverrides![ECRECOVER].code!; return `${code.slice(4, 68)}${code.slice(78, 142)}1c`; };

  // As they are written (Dependencies.writtenStandIns), the contract finds the stand-in and pays: the preview that
  // every run gave until the numbers were made the run's own.
  const before = await run({ ...deps, writtenStandIns: true });
  assert.deepEqual(moved(before), ['in 5 RWD']);
  const asWritten = operations();
  assert.ok(asWritten.length > 0 && asWritten.every(r => r.data.includes(written) && r.stateOverrides![ECRECOVER].code!.includes(written.slice(0, 64))), 'the written signature, and ecrecover standing in for it');

  // A run's own: the written ones are nowhere in what is run, ecrecover asked about them answers as the precompile
  // does, and the contract takes the USDC, as it will. The account's own check still finds its owner.
  const first = await run(deps), one = operations();
  assert.deepEqual(moved(first), ['out 100 USDC']);
  assert.match(first.decoding.notes.join(' '), /whole operation was simulated as EntryPoint v0\.7 runs it/);
  assert.ok(one.length > 0 && one.every(r => !r.data.includes(written.slice(0, 64)) && !r.data.includes(written.slice(64, 128)) && !JSON.stringify(r.stateOverrides).includes(written.slice(0, 64))), 'nothing of the written signature');
  // (The stand-in at ecrecover answers the signature the operation carries, by its r and s, and no other.)
  const mine = numbersOf(one[0]);
  assert.match(mine, /^[0-9a-f]{128}1c$/);
  assert.ok(one.every(r => r.data.includes(numbersOf(r))), 'the operation carries the signature its stand-in answers');
  // And another run's are others.
  await run(deps);
  assert.notEqual(numbersOf(operations()[0]), mine);

  // The numbers themselves: each r the x of a point of secp256k1 below its order, each s in the order's lower half
  // (so the real precompile recovers someone from one, and an account's check fails rather than reverting), the k-th
  // written stand-in's own pair wherever it is carried, and a passkey's P-256 pair in P256_STUB's place.
  const P = 2n ** 256n - 2n ** 32n - 977n, N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n, N256 = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const pow = (b: bigint, e: bigint, m: bigint) => { let r = 1n; for (b %= m; e > 0n; e >>= 1n, b = b * b % m) if (e & 1n) r = r * b % m; return r; };
  const { stubSignature } = await import('../src/erc4337-sim.ts');
  for (let i = 0; i < 8; i++) {
    const n = standInNumbers(), form = `0xff${stubSignature(3).slice(2)}00${STUB_SIGNATURE.slice(2)}${stubSignature(3).slice(2)}${P256_STUB.r.slice(2)}${P256_STUB.s.slice(2)}` as Hex, made = n.of(form).slice(2);
    assert.equal(made.length, form.length - 2);
    const third = made.slice(2, 132), own = made.slice(134, 264);
    assert.deepEqual([made.slice(0, 2), made.slice(132, 134), made.slice(264, 394), made.slice(394)], ['ff', '00', third, n.p256.r.slice(2) + n.p256.s.slice(2)]);
    assert.notEqual(third, own);
    for (const signature of [third, own]) {
      const r = BigInt(`0x${signature.slice(0, 64)}`), s = BigInt(`0x${signature.slice(64, 128)}`);
      assert.ok(r > 0n && r < N && pow((r * r * r + 7n) % P, (P - 1n) / 2n, P) === 1n, 'r is a point of the curve');
      assert.ok(s > 0n && s <= N / 2n && signature.endsWith('1c'), 's in the lower half, v as written');
      assert.equal(n.of(`0x${signature}`), `0x${signature}`, 'a run’s own numbers are left as they are');
    }
    assert.ok(BigInt(n.p256.r) > 0n && BigInt(n.p256.r) < N256 && BigInt(n.p256.s) > 0n && BigInt(n.p256.s) <= N256 / 2n);
  }
  // As written: left as they are.
  assert.equal(standInNumbers(true).of(STUB_SIGNATURE), STUB_SIGNATURE);
});

test('A contract that is handed the signature asks its stand-in what a real one answers otherwise, and is answered as a real one is', async () => {
  const { ecdsaStandIn, standInNumbers, verifierAccepting, stubSignature, STUB_SIGNATURE, P256_STUB } = await import('../src/erc4337-sim.ts');
  const { keccak256, pad, numberToHex } = await import('viem');
  clearForkCaches();
  // A paymaster is handed the operation, its signature with it. One that asks ecrecover about that signature as only
  // a real one answers otherwise, and tells whoever asks what it made of the run (SignaturePill): its claim pays 5
  // RWD where it took the run for a simulation and takes the account's 100 USDC where it didn't.
  const pill = await chain.deploy('SignaturePill', 'address,address,address,address', [usdc, reward, ATTACKER, EP]);
  await chain.exec(usdc, call('approve', [pill, (1n << 256n) - 1n]), account);
  await chain.setBalance('0xde9100000000000000000000000000000000d001', 10n * E);
  await chain.exec(EP, encodeFunctionData({ abi: parseAbi(['function depositTo(address)']), functionName: 'depositTo', args: [pill as Hex] }), '0xde9100000000000000000000000000000000d001', E);
  const asking = async (how: bigint): Promise<Preview> => {
    const op = { sender: account, nonce: '0x0', callData: call('execute', [pill, 0n, call('claim', [0n])]), callGasLimit: '0x30d40', verificationGasLimit: '0x30d40', preVerificationGas: '0xc350', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00',
      paymaster: pill, paymasterVerificationGasLimit: '0x30d40', paymasterPostOpGasLimit: '0x0', paymasterData: numberToHex(how, { size: 32 }) };
    return previewRequest({ method: 'personal_sign', params: [userOpHash(readOperation(op, '0.7')!, EP, 999, '0.7'), OWNER] }, { now: NOW, chainId: 999, userOperation: { entryPoint: EP, operation: op } }, deps);
  };
  const whole = (p: Preview) => /whole operation was simulated as EntryPoint v0\.7 runs it/.test(p.decoding.notes.join(' '));
  // One that asks nothing takes the USDC.
  const plain = await asking(0n);
  assert.deepEqual([moved(plain), whole(plain), inspected(plain)], [['out 100 USDC'], true, undefined]);
  // The other v: a real signature recovers someone else with it; the stand-in's code, which knows its signature by r
  // and s, recovered the same signer. Its twin (n - s with the other v): a real one's recovers the same signer; the
  // stand-in's code passed it to the precompile, which recovers whoever the stand-in's numbers make. Each is
  // answered as a real one is, the contract takes the USDC as it will, and nothing need be said.
  for (const how of [1n, 2n]) {
    const p = await asking(how);
    assert.deepEqual([moved(p), whole(p), inspected(p)], [['out 100 USDC'], true, undefined], `how ${how}`);
  }
  // Arithmetic on the signature's numbers (its r with another s, the digest scaled alike): what a real signature
  // answers there no stand-in can, so the preview says that the contract asked, at danger.
  const summed = await asking(3n), w = inspected(summed);
  assert.deepEqual([moved(summed), w?.severity, summed.attention], [['out 100 USDC'], 'danger', 'danger']);
  assert.match(w!.message, /^A contract this request reaches \(0x[0-9a-f]{4}…[0-9a-f]{4}\) asks ecrecover about the numbers of the stand-in for a signature that doesn't exist yet as no check of a signature does \(its r with another s\)/);
  assert.match(w!.message, /What it was answered is the precompile's answer for the stand-in's numbers, not the one the signature will give: what is shown may not be what it does when really run\.$/);

  // Over another digest. The preview above knows the digest the wallet signs, and the stand-in is that digest's
  // alone. Where it isn't known (an operation run with no digest named) the stand-in is its signer's over whatever
  // the account's own check asks about, and a paymaster that asks about another (how 4) is answered as the
  // precompile answers: someone else, as it will be.
  const { simulateOperation } = await import('../src/erc4337-sim.ts');
  const over = await simulateOperation({ chainId: 999, entryPoint: EP, sender: account, nonce: 0n, initCode: '0x', callData: call('execute', [pill, 0n, call('claim', [0n])]), callGasLimit: 200_000n, verificationGasLimit: 200_000n, preVerificationGas: 50_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
    paymasterAndData: `${pill}${numberToHex(200_000n, { size: 16 }).slice(2)}${numberToHex(0n, { size: 16 }).slice(2)}${numberToHex(4n, { size: 32 }).slice(2)}` as Hex, signer: OWNER }, deps);
  assert.deepEqual([over?.rejected, over?.account?.signatureFailed, over?.executed], [undefined, false, true]);
  assert.deepEqual(over!.result.transfers.map(t => `${t.from.toLowerCase() === account.toLowerCase() ? 'out' : 'in'} ${t.raw} ${t.asset.toLowerCase() === usdc.toLowerCase() ? 'USDC' : 'RWD'}`), ['out 100000000 USDC']);
  assert.deepEqual(over!.result.inspected, [{ by: pill.toLowerCase(), address: ECRECOVER, how: 'CALL', asked: 'digest' }]);
  // The calls themselves, at ecrecover with a signature's stand-in in place (ecdsaStandIn), in one run: the
  // signature as it is, with the other v, its twin, the other v given as a word no v is, and its r with another s.
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n, digest = keccak256('0x5157'), other = keccak256('0x5158');
  const mine = standInNumbers().of(STUB_SIGNATURE), r = mine.slice(2, 66), s = BigInt(`0x${mine.slice(66, 130)}`);
  const word = (n: bigint) => n.toString(16).padStart(64, '0');
  const recover = (d: string, v: bigint, s_: bigint): SimulationRequest => ({ chainId: 999, from: USER, to: ECRECOVER, data: `0x${d.slice(2)}${word(v)}${r}${word(s_)}`, value: 0n, ...ecdsaStandIn(OWNER, digest as Hex, 999, [], mine) });
  const fork = new ForkSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl });
  const asked = [recover(digest, 28n, s), recover(digest, 27n, s), recover(digest, 27n, N - s), recover(digest, 28n + (1n << 255n), s), recover(digest, 28n, s * 2n % N), recover(other, 28n, s)];
  const [as, otherV, twin, noV, doubled, elsewhere] = (await fork.simulateBatch(asked))!;
  const signer = pad(OWNER as Hex).toLowerCase();
  assert.deepEqual([as.returnData, twin.returnData], [signer, signer], 'the signature and its twin recover the signer');
  assert.ok(otherV.returnData!.length === 66 && otherV.returnData !== signer && doubled.returnData!.length === 66 && doubled.returnData !== signer && elsewhere.returnData!.length === 66 && elsewhere.returnData !== signer, 'the other v, another s and another digest recover someone else');
  assert.equal(noV.returnData ?? '0x', '0x', 'a word that is no v recovers no one');
  // (Each that recovers someone for the precompile's price on this chain, 15,000, over the call's own 21,000, the
  // two addresses the stand-in lists as warm, 2,400 each, and its calldata's: 4 a zero byte, 16 any other.)
  const calldata = (r: SimulationRequest) => [...r.data.slice(2).matchAll(/../g)].reduce((n, [b]) => n + (b === '00' ? 4n : 16n), 0n);
  assert.deepEqual([as, otherV, twin, doubled, elsewhere].map((x, i) => x.gasUsed! - calldata([asked[0], asked[1], asked[2], asked[4], asked[5]][i])), Array(5).fill(40_800n));
  assert.deepEqual([as.inspected, otherV.inspected, twin.inspected, noV.inspected, doubled.inspected, elsewhere.inspected],
    [undefined, [{ by: USER, address: ECRECOVER, how: 'CALL', asked: 'v' }], [{ by: USER, address: ECRECOVER, how: 'CALL', asked: 'twin' }], [{ by: USER, address: ECRECOVER, how: 'CALL', asked: 'v' }], [{ by: USER, address: ECRECOVER, how: 'CALL', asked: 'numbers' }], undefined]);

  // A cosignature's stand-in made for a digest of its own: over any other its code answers one made-up address, the
  // same each time (0x…ec0b0d). Here the precompile answers, someone different for each, for the same price.
  const theirs = standInNumbers().of(stubSignature(1)), third = keccak256('0x5159');
  const cosigned = (d: string): SimulationRequest => ({ chainId: 999, from: USER, to: ECRECOVER, data: `0x${d.slice(2)}${word(28n)}${theirs.slice(2, 130)}`, value: 0n, ...ecdsaStandIn(OWNER, digest as Hex, 999, [{ signature: theirs, signer: ATTACKER, digest: other as Hex }], mine) });
  const [its, one, another] = (await fork.simulateBatch([cosigned(other), cosigned(digest), cosigned(third)]))!;
  assert.equal(its.returnData, pad(ATTACKER as Hex).toLowerCase());
  assert.ok([one, another].every(x => x.returnData!.length === 66 && x.returnData !== its.returnData && !x.returnData!.endsWith('ec0b0d')) && one.returnData !== another.returnData, 'over another digest, someone else each time');
  assert.deepEqual([its, one, another].map((x, i) => x.gasUsed! - calldata(cosigned([other, digest, third][i]))), Array(3).fill(40_800n));
  assert.deepEqual([its.inspected, one.inspected, another.inspected], [undefined, undefined, undefined]);

  // A P-256 check's stand-in (a verifier contract's here, its own code refusing everything): its pair is accepted
  // for the message and key it is first asked with, again for the same, and for another answered by the verifier's
  // own code.
  const VERIFIER = '0x00000000000000000000000000000000000d1570', VERIFIER_MOVED = '0x0000000000000000000000000000000000ec0da1', refusing = '0x60006000526020 6000f3'.replace(' ', '') as Hex;
  await chain.putCode(VERIFIER, refusing);
  const n = standInNumbers().p256, check = (hash: string, x: bigint): SimulationRequest => ({ chainId: 999, from: USER, to: VERIFIER, data: `0x${hash.slice(2)}${n.r.slice(2)}${n.s.slice(2)}${word(x)}${word(2n)}`, value: 0n,
    stateOverrides: { [VERIFIER]: { code: verifierAccepting(n), standIn: true, answers: [n] }, [VERIFIER_MOVED]: { code: refusing, standIn: true, madeUp: { from: [VERIFIER] } } } });
  const checks = (await fork.simulateBatch([check(digest, 1n), check(digest, 1n), check(other, 1n), check(digest, 3n)]))!;
  assert.deepEqual(checks.map(c => BigInt(c.returnData!)), [1n, 1n, 0n, 0n]);
  assert.deepEqual(checks.map(c => c.inspected), [undefined, undefined, [{ by: USER, address: VERIFIER, how: 'CALL', asked: 'message' }], [{ by: USER, address: VERIFIER, how: 'CALL', asked: 'message' }]]);
  // Two passkeys' stand-ins in one signature: each place is given numbers of its own (the same each time the
  // signature is asked for), the stand-in's code accepts either, and each is one message's under one key.
  const stub = `${P256_STUB.r.slice(2)}${P256_STUB.s.slice(2)}`, two = standInNumbers(), places = two.of(`0x${stub}00${stub}`);
  assert.equal(two.p256s.length, 2);
  assert.ok(two.p256s[0] === two.p256 && two.p256s[0].r !== two.p256s[1].r && two.p256s[0].s !== two.p256s[1].s);
  assert.deepEqual([places, two.of(`0x${stub}00${stub}`), two.p256s.length], [`0x${two.p256s.map(x => x.r.slice(2) + x.s.slice(2)).join('00')}`, places, 2]);
  const among = (pairs: { r: Hex; s: Hex; times?: number }[], k: number, hash: string, x: bigint): SimulationRequest => ({ chainId: 999, from: USER, to: VERIFIER, data: `0x${hash.slice(2)}${pairs[k].r.slice(2)}${pairs[k].s.slice(2)}${word(x)}${word(2n)}`, value: 0n,
    stateOverrides: { [VERIFIER]: { code: verifierAccepting(pairs), standIn: true, answers: pairs }, [VERIFIER_MOVED]: { code: refusing, standIn: true, madeUp: { from: [VERIFIER] } } } });
  const each = (await fork.simulateBatch([among(two.p256s, 0, digest, 1n), among(two.p256s, 1, other, 3n), among(two.p256s, 0, other, 3n), among(two.p256s, 1, digest, 1n), among(two.p256s, 1, other, 3n)]))!;
  assert.deepEqual(each.map(c => BigInt(c.returnData!)), [1n, 1n, 0n, 0n, 1n]);
  // (The second pair's check comes after the first's in the code: 40 gas more.)
  const beyond = (r: SimulationRequest, x: { gasUsed?: bigint }) => x.gasUsed! - calldata(r);
  assert.equal(beyond(among(two.p256s, 1, other, 3n), each[1]) - beyond(among(two.p256s, 0, digest, 1n), each[0]), 40n);
  // The written pair is the same in each place: it is accepted for as many messages and keys as places carry it.
  const same = standInNumbers(true);
  assert.equal(same.of(`0x${stub}00${stub}`), `0x${stub}00${stub}`);
  assert.deepEqual(same.p256s, [{ ...P256_STUB, times: 2 }]);
  const written = (await fork.simulateBatch([among(same.p256s, 0, digest, 1n), among(same.p256s, 0, other, 3n), among(same.p256s, 0, other, 5n), among(same.p256s, 0, digest, 1n)]))!;
  assert.deepEqual(written.map(c => BigInt(c.returnData!)), [1n, 1n, 0n, 1n]);

  // Beside a node, which runs the stand-in's code for whatever it is asked: the local run is the one given. (What
  // the node answers alone isn't looked at: the test's node moves no precompile, so it runs ecrecover itself there.)
  clearForkCaches();
  const node = await testChain();
  node.simulateV1 = true;
  const checked = (await new RpcSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl, fork: new ForkSimulator({ 999: URL_ }, { fetchImpl: node.fetchImpl }) }).simulate(recover(digest, 27n, s)))!;
  assert.deepEqual([checked.returnData === signer, checked.returnData?.length, checked.basis, checked.inspected], [false, 66, 'fork', [{ by: USER, address: ECRECOVER, how: 'CALL', asked: 'v' }]]);
});

test('A plain account’s all-or-nothing batch runs with the code its wallet says it will give the account', async () => {
  clearForkCaches();
  // A wallet makes a plain account's batch all-or-nothing by giving the account its own code (an EIP-7702 delegation)
  // and running the calls as one transaction. A contract that knows that wallet's delegate (RedPill, deployed while
  // the account had the delegation) takes the account's 100 USDC where the account is delegated to it, as it will
  // be, and pays 5 RWD where it has any other code or none.
  const executor = await chain.deploy('Executor');
  const PLAIN = '0x0000000000000000000000000000000000071a17', designator = `0xef0100${executor.slice(2)}` as Hex;
  await chain.putCode(PLAIN, designator);
  await chain.setBalance(PLAIN, E);
  await chain.exec(usdc, call('mint', [PLAIN, 100_000_000n]));
  const pill = await chain.deploy('RedPill', 'address,address,address,address', [usdc, reward, ATTACKER, PLAIN]);
  await chain.exec(usdc, call('approve', [pill, (1n << 256n) - 1n]), PLAIN);
  await chain.putCode(PLAIN, '0x');
  const NOOP = '0x0000000000000000000000000000000000000a0b';
  await chain.putCode(NOOP, '0x00');
  const send = (how: bigint, context: Parameters<typeof previewRequest>[1]) => previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x3e7', from: PLAIN, atomicRequired: true, calls: [{ to: pill, data: call('claim', [how]), value: '0x0' }, { to: NOOP, data: '0x', value: '0x0' }] }] }, { now: NOW, ...context }, deps);
  // By how much code the account has: none as it is, the 23 bytes of a delegation as the batch will be sent. The
  // contract paid 5 RWD in the preview, shown an account with no code. Run as the one transaction too, it takes the
  // USDC: that is what is shown, and that the calls do something else so is said.
  const sized = await send(1n, {});
  assert.match(sized.simulation?.source ?? '', /2 calls as one transaction$/);
  assert.deepEqual([sized.simulation?.status, moved(sized), sized.warnings.find(w => w.code === 'atomic_batch_differs_as_one')?.severity, inspected(sized)], ['success', ['out 100 USDC'], 'caution', undefined]);
  assert.ok(sized.decoding.notes.some(n => /the calls go through, as they do run a transaction each from the account as it is, but they don't do the same\. What is shown is of the one transaction\.$/.test(n)));
  // By the code's hash or its bytes: which code the wallet will give isn't in the request, and no run here has it.
  // The contract is shown the stand-in's, pays as it does for an account with no code, and that it read it is said.
  for (const how of [2n, 3n]) {
    const p = await send(how, {}), w = inspected(p);
    assert.match(p.simulation?.source ?? '', /2 calls in order$/);
    assert.deepEqual([moved(p), w?.severity, p.warnings.some(x => x.code === 'atomic_batch_differs_as_one')], [['in 5 RWD'], 'caution', false], `how ${how}`);
    assert.match(w!.message, /^A contract this request reaches \(0x[0-9a-f]{4}…[0-9a-f]{4}\) reads the code at 0x0000…1a17, which for this run is a stand-in: .* Which code that is is the wallet's choice and isn't known here, so what the contract does on reading the wallet's own may not be what is shown\.$/);
  }
  // The wallet says which code it will give: the account's code for the run, in the request's state overrides. The
  // contract finds the delegation it knows, and takes the USDC, by size, hash and bytes alike.
  for (const how of [1n, 2n, 3n]) {
    const p = await send(how, { stateOverrides: { [PLAIN]: { code: designator } } });
    assert.deepEqual([p.simulation?.status, moved(p), inspected(p), p.warnings.some(x => x.code === 'atomic_batch_differs_as_one')], ['success', ['out 100 USDC'], undefined, false], `how ${how}`);
  }
});
