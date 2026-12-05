// A request that runs code and wasn't simulated says so, whatever kept the simulation from running, and at caution:
// what its code would do was not checked. Each of these was shown from the decoded request with nothing said (a
// request on a chain there is no node for, an operation or a Safe transaction none of whose runs came back) or with
// it said as information (a call the previewer chose not to run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewRequest } from '../src/preview.ts';
import { withDeadline } from '../src/deadline.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { RpcSimulator } from '../src/simulation.ts';
import type { Dependencies, Preview, SimulationResult, Simulator } from '../src/types.ts';
import { ALICE, BOB, buildSamples } from '../mocks/data.ts';
import { mockDeps, NOW } from './helpers.ts';

const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const approve = `0x095ea7b3${BOB.slice(2).padStart(64, '0')}${(5_000_000_000n).toString(16).padStart(64, '0')}`;
const said = (p: Preview, code = 'simulation_unavailable') => p.warnings.filter(w => w.code === code).map(w => [w.severity, w.message]);
const tx = (extra: object) => ({ method: 'eth_sendTransaction', params: [{ from: ALICE, chainId: '0x2105', ...extra }] }) as never;
const batch = (calls: object[]) => ({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x2105', from: ALICE, calls }] }) as never;
const ok: SimulationResult = { status: 'success', source: 'test', gasUsed: 50_000n, transfers: [] };
const NO_NODE = ' This previewer has no node for Base, and simulates nothing on it.';

test('A chain the simulator has no node for: the request was not simulated, and the preview says so', async () => {
  // A deployment with a node for Ethereum only, asked about Base. Nothing is fetched: there is nothing to ask.
  const simulator = new RpcSimulator({ 1: 'http://ethereum.invalid' }, { fetchImpl: (async () => { throw new Error('asked'); }) as typeof fetch });
  assert.deepEqual([simulator.covers(1), simulator.covers(8453)], [true, false]);
  const deps: Dependencies = { tokens: new StaticTokenRegistry(), simulator };
  const unchecked = `The transaction could not be simulated, so balance changes are based on the decoded request only: what the code it runs would do was not checked.${NO_NODE}`;

  // An approval, read from its calldata as it was, had no warning at all.
  const p = await previewRequest(tx({ to: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', data: approve }), { now: NOW }, deps);
  assert.deepEqual([p.title, p.attention, said(p)], ['Allow 0xb0b0…0002 to spend 5,000 USDC', 'caution', [['caution', unchecked]]]);
  assert.deepEqual(p.simulation, { status: 'unavailable', source: 'simulator', error: 'no node is configured for Base' });
  // A creation; and a plain send, which runs no code of the sender's choosing: said, as information.
  assert.deepEqual(said(await previewRequest(tx({ data: '0x6080604052' }), { now: NOW }, deps)), [['caution', unchecked]]);
  assert.deepEqual(said(await previewRequest(tx({ to: BOB, value: '0x1' }), { now: NOW }, deps)), [['info', `The transaction could not be simulated, so balance changes are based on the decoded request only.${NO_NODE}`]]);
  // A batch says it once, for the batch, not once a call.
  const b = await previewRequest(batch([{ to: USDC, data: approve }, { to: BOB, value: '0x1' }, { to: BOB, data: '0x12345678' }]), { now: NOW }, deps);
  assert.deepEqual(said(b), [['caution', `The batch could not be simulated, so balance changes are based on the decoded calls only: what the code they run would do was not checked.${NO_NODE}`]]);
  assert.deepEqual(b.calls!.map(c => said(c).map(w => w[0])), [['caution'], ['info'], ['caution']]);
  // ...and a batch of plain sends as information.
  assert.deepEqual(said(await previewRequest(batch([{ to: BOB, value: '0x1' }, { to: ALICE, value: '0x2' }]), { now: NOW }, deps)).map(w => w[0]), ['info']);
  // The same through a preview's deadline, which wraps the simulator.
  assert.deepEqual(said(await previewRequest(tx({ to: BOB, data: '0x12345678' }), { now: NOW }, deps, { timeoutMs: 5000 })), [['caution', unchecked]]);
  assert.equal(withDeadline(deps, 1000).simulator!.covers!(8453), false);

  // A simulator that doesn't say what it covers is asked, and its null is the decoded request alone, as it was.
  const silent: Simulator = { simulate: async () => null, simulateBatch: async () => null };
  const q = await previewRequest(tx({ to: BOB, data: '0x12345678' }), { now: NOW }, { tokens: new StaticTokenRegistry(), simulator: silent });
  assert.deepEqual([q.simulation, said(q)], [undefined, []]);
});

test('A call of a batch that wasn\'t simulated with the others is a caution where it runs code', async () => {
  // A simulator that runs one call at a time: the calls after the first may depend on it, and aren't run.
  const p = await previewRequest(batch([{ to: BOB, value: '0x1' }, { to: USDC, data: approve }, { to: ALICE, value: '0x1' }]), { now: NOW }, { tokens: new StaticTokenRegistry(), simulator: { simulate: async () => ok } });
  assert.deepEqual(p.calls!.map(c => c.warnings.filter(w => w.code === 'simulation_skipped').map(w => w.severity)), [[], ['caution'], ['info']]);
  assert.equal(p.attention, 'caution');
});

test('A UserOperation and a Safe transaction that nothing simulated say so; simulated, they don\'t', async () => {
  const samples = buildSamples(NOW * 1000);
  const run = (id: string, simulator: Simulator | undefined) => { const s = samples.find(x => x.id === id)!; return previewRequest(s.request as never, { chainId: s.chainId, account: ALICE, now: NOW, ...s.context }, { ...mockDeps(), simulator }); };
  const none = { simulate: async () => null, simulateBatch: async () => null };
  const fails = async () => { throw new Error('execution aborted (timeout = 5s)'); };
  const operation = 'The operation could not be simulated, so balance changes are based on its decoded calls only: what the code they run would do was not checked.';
  const safeTx = 'The Safe transaction could not be simulated, so balance changes are based on its decoded calls only: what the code they run would do was not checked.';
  const ELSEWHERE = ' This previewer has no node for Ethereum, and simulates nothing on it.';

  // A simulator with a node for the chain (it says so, as RpcSimulator does) and nothing to say of the request.
  const nothing: Simulator = { ...none, covers: () => true };
  assert.deepEqual(said(await run('eth-userop', nothing)), [['caution', operation]]);
  assert.deepEqual(said(await run('eth-safe-batch', nothing)), [['caution', safeTx]]);
  // (A Safe's delegatecall is run through its execTransaction, which takes the Safe read from a node: none here.)
  assert.deepEqual(said(await run('eth-safe-delegatecall', nothing)), [['caution', safeTx]]);
  // One with no node for the chain: the same, and why.
  const elsewhere: Simulator = { ...none, covers: () => false };
  assert.deepEqual(said(await run('eth-userop', elsewhere)), [['caution', operation + ELSEWHERE]]);
  assert.deepEqual(said(await run('eth-safe-batch', elsewhere)), [['caution', safeTx + ELSEWHERE]]);
  // One whose node fails every run, whether or not it says what it covers. (The node's failure of the whole
  // operation is still said for what it is, beside it.)
  for (const failing of [{ simulate: fails, simulateBatch: fails }, { simulate: fails, simulateBatch: fails, covers: () => true }] as Simulator[]) {
    assert.deepEqual(said(await run('eth-userop', failing)), [['caution', operation]]);
    assert.deepEqual(said(await run('eth-safe-batch', failing)), [['caution', safeTx]]);
    assert.deepEqual((await run('eth-userop', failing)).warnings.filter(w => /simulation/.test(w.code)).map(w => [w.severity, w.code]), [['info', 'userop_simulation_failed'], ['caution', 'simulation_unavailable']]);
  }

  // Simulated, as succeeding or as failing: nothing of the kind is said.
  const succeeds: Simulator = { covers: () => true, simulate: async () => ok, simulateBatch: async reqs => reqs.map(() => ok) };
  const reverted: SimulationResult = { status: 'reverted', source: 'test', gasUsed: 1n, transfers: [], revertReason: 'no' };
  const reverts: Simulator = { covers: () => true, simulate: async () => reverted, simulateBatch: async reqs => reqs.map(() => reverted) };
  for (const id of ['eth-userop', 'eth-safe-batch']) for (const simulator of [succeeds, reverts]) assert.deepEqual(said(await run(id, simulator)), [], id);
  assert.deepEqual((await run('eth-userop', reverts)).warnings.filter(w => /revert/.test(w.code)).map(w => [w.severity, w.code]), [['caution', 'userop_execution_reverts']]);
  assert.deepEqual((await run('eth-safe-batch', reverts)).warnings.filter(w => /revert/.test(w.code)).map(w => [w.severity, w.code]), [['caution', 'safe_tx_reverts']]);

  // A simulator that doesn't say what it covers, with nothing to say (the mock simulator of the demo, for these):
  // the decoded request alone, as for a transaction. And with no simulator at all, which is whoever set it up's choice.
  for (const id of ['eth-userop', 'eth-safe-batch', 'eth-safe-delegatecall']) for (const simulator of [none, mockDeps().simulator, undefined]) assert.deepEqual(said(await run(id, simulator)), [], id);
});
