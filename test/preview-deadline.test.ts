// A preview's own time limit. A preview is a chain of waits (the chain's node, a simulation, a run in the local EVM,
// lookups of names and ABIs), each with a limit of its own, and how many it makes is the request's to decide: their
// sum had none. With a limit, what it is waiting on when the time is up is given up on, and it says what it has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Hex } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { left, pause, PreviewTimeout, withDeadline } from '../src/deadline.ts';
import { createPreviewServer } from '../src/server.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { ForkSimulator } from '../src/fork-simulator.ts';
import type { Dependencies, SimulationRequest, SimulationResult } from '../src/types.ts';
import { ALICE, BOB, buildSamples } from '../mocks/data.ts';
import { codes, NOW } from './helpers.ts';
import { testChain } from './evm-chain.ts';

const never = () => new Promise<never>(() => { /* a node that doesn't answer */ });
const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const transfer = `0xa9059cbb${BOB.slice(2).padStart(64, '0')}${(1_000_000n).toString(16).padStart(64, '0')}`;
const requests = {
  transfer: { method: 'eth_sendTransaction', params: [{ from: ALICE, to: USDC, data: transfer, chainId: '0xa4b1' }] },
  unknown: { method: 'eth_sendTransaction', params: [{ from: ALICE, to: '0x00000000000000000000000000000000000c0de1', data: `0x12345678${'00'.repeat(64)}`, chainId: '0xa4b1' }] },
  batch: { method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0xa4b1', from: ALICE, calls: [{ to: USDC, data: transfer }, { to: '0x00000000000000000000000000000000000c0de1', data: `0x12345678${'00'.repeat(64)}` }] }] },
  send: { method: 'eth_sendTransaction', params: [{ from: ALICE, to: BOB, value: '0x1', chainId: '0xa4b1' }] },
} as const;
const ok: SimulationResult = { status: 'success', source: 'test', gasUsed: 50_000n, transfers: [] };
const silent = { simulate: never, simulateBatch: never, trace: never };
const timed = async <T>(run: () => Promise<T>) => { const t = performance.now(); try { return { out: await run(), ms: performance.now() - t }; } catch (e) { return { out: e as Error, ms: performance.now() - t }; } };

test('A preview with a time limit says what it has when the time is up, and that the simulation is what it hasn\'t', async () => {
  const deps: Dependencies = { tokens: new StaticTokenRegistry(), simulator: silent };
  const r = await timed(() => previewRequest(requests.transfer as never, { now: NOW }, deps, { timeoutMs: 250 }));
  assert.ok(!(r.out instanceof Error), String(r.out));
  assert.ok(r.ms >= 240 && r.ms < 900, `answered after ${r.ms} ms`);
  const p = r.out as Awaited<ReturnType<typeof previewRequest>>;
  assert.equal(p.title, 'Send 1 USDC');
  assert.deepEqual(p.simulation, { status: 'unavailable', source: 'simulator', error: "the preview's time (0.3 s) was up before this finished" });
  // A call that runs code and wasn't run is unchecked: caution, where "could not be simulated" was info.
  assert.deepEqual(p.warnings.filter(w => w.code === 'simulation_unavailable'), [{ severity: 'caution', code: 'simulation_unavailable',
    message: "The transaction could not be simulated, so balance changes are based on the decoded request only: what the code it runs would do was not checked. The simulation hadn't finished when the preview's time (0.3 s) was up." }]);
  assert.equal(p.attention, 'caution');
  // A plain send runs no code of the sender's choosing: info, as it was.
  const send = await previewRequest(requests.send as never, { now: NOW }, deps, { timeoutMs: 100 });
  assert.deepEqual(send.warnings.filter(w => w.code === 'simulation_unavailable').map(w => [w.severity, w.message]), [['info', "The transaction could not be simulated, so balance changes are based on the decoded request only. The simulation hadn't finished when the preview's time (0.1 s) was up."]]);
  // With no limit given, nothing is timed (a simulator that answers after a while is waited for).
  const slow = await previewRequest(requests.transfer as never, { now: NOW }, { tokens: new StaticTokenRegistry(), simulator: { simulate: () => new Promise(r => setTimeout(() => r(ok), 300)) } });
  assert.equal(slow.simulation?.status, 'success');
  for (const none of [0, -1, Infinity, NaN]) assert.equal((await previewRequest(requests.transfer as never, { now: NOW }, { tokens: new StaticTokenRegistry(), simulator: { simulate: async () => ok } }, { timeoutMs: none })).simulation?.status, 'success');
});

test('Whatever a preview is waiting on: the node, a token\'s name, an ABI, a signature, a price, or all of them', async () => {
  const hanging: Record<string, Dependencies> = {
    tokens: { tokens: { get: never, collection: never } },
    abis: { abis: { resolve: never, resolveCall: never } },
    signatures: { signatures: { lookup: never, candidates: never } },
    rpc: { rpc: { has: () => true, call: never } },
    prices: { prices: { price: never }, simulator: { simulate: async () => ok } },
    'a simulator that answers once': (() => { let n = 0; return { simulator: { simulate: () => (n++ ? never() : Promise.resolve(ok)), simulateBatch: never, trace: never } }; })(),
    everything: { simulator: silent, tokens: { get: never, collection: never }, abis: { resolve: never, resolveCall: never }, signatures: { lookup: never, candidates: never }, rpc: { has: () => true, call: never }, prices: { price: never } },
  };
  for (const [what, deps] of Object.entries(hanging)) for (const [name, request] of Object.entries(requests)) {
    const r = await timed(() => previewRequest(request as never, { now: NOW }, { tokens: new StaticTokenRegistry(), ...deps }, { timeoutMs: 120 }));
    assert.ok(!(r.out instanceof Error), `${what}, ${name}: ${String(r.out)}`);
    assert.ok(r.ms < 600, `${what}, ${name}: answered after ${r.ms} ms`);
  }
  // Every sample request, with nothing answering: each is previewed, from the request alone.
  for (const s of buildSamples(NOW * 1000)) {
    const r = await timed(() => previewRequest(s.request as never, { now: NOW, ...s.context }, hanging.everything, { timeoutMs: 30 }));
    assert.ok(!(r.out instanceof Error), `${s.id}: ${String(r.out)}`);
    assert.ok(r.ms < 600, `${s.id}: answered after ${r.ms} ms`);
  }
});

test('Nothing is asked once the time is up, and what is asked says until when it is waited for', async () => {
  const asked: SimulationRequest[] = [];
  let calls = 0;
  const counting = { simulate: (r: SimulationRequest) => { asked.push(r); calls++; return never(); }, simulateBatch: (rs: SimulationRequest[]) => { asked.push(...rs); calls++; return never(); }, trace: (rs: SimulationRequest[]) => { asked.push(...rs); calls++; return never(); } };
  const started = Date.now();
  const p = await previewRequest(requests.batch as never, { now: NOW }, { tokens: new StaticTokenRegistry(), simulator: counting }, { timeoutMs: 150 });
  assert.ok(codes(p).includes('simulation_unavailable'));
  const made = calls;
  assert.ok(made >= 1);
  // (What the preview went on to try, after the first was given up on, was refused without being asked.)
  await new Promise(r => setTimeout(r, 60));
  assert.equal(calls, made);
  for (const r of asked) assert.ok(r.until !== undefined && r.until >= started + 150 && r.until <= started + 250, `until ${r.until! - started} ms from the start`);

  // The dependencies as one preview is given them.
  let resolved = 0, got = 0;
  const deps = withDeadline({ tokens: { get: () => { got++; return undefined; } }, abis: { resolve: async () => { resolved++; return null; } }, rpc: { has: () => true, call: never },
    simulator: { simulate: async r => ({ ...ok, source: String(r.until) }) } }, 80);
  // In time: asked, and answered as they answer. A request that already has an earlier deadline keeps it.
  assert.equal(await deps.abis!.resolve(1, USDC), null);
  assert.equal(deps.tokens!.get(1, USDC), undefined);
  assert.equal(deps.rpc!.has(1), true);
  assert.equal((await deps.simulator!.simulate({ chainId: 1, from: ALICE, to: BOB, data: '0x', value: 0n, until: 5 }))!.source, '5');
  // A wait that outlasts the time is given up on when it is up.
  const wait = await timed(() => deps.rpc!.call(1, 'eth_chainId', []));
  assert.ok(wait.out instanceof PreviewTimeout && wait.ms < 400, `${String(wait.out)} after ${wait.ms} ms`);
  assert.equal((wait.out as PreviewTimeout).message, "the preview's time (0.1 s) was up before this finished");
  // Past it: nothing that waits is asked. What answers at once (a token list, whether a chain has a node) still does.
  await assert.rejects(deps.abis!.resolve(1, USDC), PreviewTimeout);
  await assert.rejects(deps.simulator!.simulate({ chainId: 1, from: ALICE, to: BOB, data: '0x', value: 0n }), PreviewTimeout);
  assert.equal(resolved, 1);
  assert.equal(deps.tokens!.get(1, USDC), undefined);
  assert.equal(got, 2);
  assert.equal(deps.rpc!.has(1), true);
  // (A refusal nobody waits for is not an unhandled rejection, which would end the process.)
  void deps.rpc!.call(1, 'eth_chainId', []);
  await new Promise(r => setTimeout(r, 20));

  // The time is up from the first wait given up on, whatever the clock says: a timer can fire a millisecond before
  // Date.now() gets to the time it was set for, and what was asked in that millisecond was asked after a refusal
  // (one preview in twelve here, by the clock alone; the assertions above failed that way once, on Node 22).
  let late = 0;
  await Promise.all(Array.from({ length: 60 }, async (_, i) => {
    await new Promise(r => setTimeout(r, i * 3));
    let answered = false;
    const d = withDeadline({ abis: { resolve: async () => { answered = true; return null; } }, rpc: { has: () => true, call: never } }, 20 + i);
    assert.ok(await d.rpc!.call(1, 'eth_chainId', []).catch((e: unknown) => e) instanceof PreviewTimeout);
    await d.abis!.resolve(1, USDC).catch(() => { /* refused */ });
    if (answered) late++;
  }));
  assert.equal(late, 0);
});

test('The local EVM stops its run when whoever asked stops waiting', async () => {
  const chain = await testChain();
  const USER = '0xa11ce00000000000000000000000000000000001', LOOP = '0x0000000000000000000000000000000000030000';
  await chain.setBalance(USER, 10n ** 19n);
  await chain.putCode(LOOP, '0x5b600056' as Hex);
  // Its own limit is 20 seconds; the request's is 400 ms from now.
  const fork = new ForkSimulator({ 999: 'http://hyperevm.invalid' }, { fetchImpl: chain.fetchImpl });
  const req = (until: number): SimulationRequest => ({ chainId: 999, from: USER, to: LOOP, data: '0x', value: 0n, gas: 0xffff_ffff_ffffn, until });
  const r = await timed(() => fork.simulateBatch([req(Date.now() + 400)]));
  assert.ok(r.out instanceof Error && r.out.name === 'ForkTimeout', String(r.out));
  assert.match((r.out as Error).message, /^the simulation needed more than (39\d|400) ms$/);
  assert.ok(r.ms >= 380 && r.ms < 1500, `stopped after ${r.ms} ms`);
  // Asked for after its time: not started.
  const late = await timed(() => fork.simulateBatch([req(Date.now() - 1)]));
  assert.ok(late.out instanceof Error && late.out.name === 'ForkTimeout' && late.ms < 100, `${String(late.out)} after ${late.ms} ms`);
  assert.equal((late.out as Error).message, 'the simulation was asked for after its time was up');
  // A deadline later than its own limit changes nothing: the run is its own to stop.
  const own = new ForkSimulator({ 999: 'http://hyperevm.invalid' }, { fetchImpl: chain.fetchImpl, timeoutMs: 300 });
  const o = await timed(() => own.simulateBatch([req(Date.now() + 60_000)]));
  assert.ok(o.out instanceof Error && /needed more than 300 ms/.test(o.out.message) && o.ms < 1500, `${String(o.out)} after ${o.ms} ms`);
});

test('The previewer\'s own pauses end at the deadline: a node failing in passing is a preview, not none', async () => {
  // Before a node is asked once more the previewer waits (2 seconds for an operation's simulation, 1.5 for the reads
  // its stand-in is made from): time passing, which no dependency ends. Left to run, such a pause carried a preview
  // past its time and past its grace: no preview at all, for a request that has one.
  const s = buildSamples(NOW * 1000).find(x => x.id === 'eth-userop')!;
  let asked = 0;
  const deps: Dependencies = { tokens: new StaticTokenRegistry(), simulator: { simulate: async () => { asked++; throw new Error('RPC HTTP 503'); } } };
  const context = { chainId: s.chainId, account: ALICE, now: NOW, ...s.context };
  const failed = (p: Awaited<ReturnType<typeof previewRequest>>) => p.warnings.find(w => w.code === 'userop_simulation_failed')!.message;
  // With no limit: asked, a pause of two seconds, asked again.
  const patient = await timed(() => previewRequest(s.request as never, context, deps));
  assert.ok(!(patient.out instanceof Error) && patient.ms >= 1900, `${String(patient.out)} after ${patient.ms} ms`);
  assert.match(failed(patient.out as never), /^The chain's node failed the whole operation's simulation, asked twice \(RPC HTTP 503\)/);
  const twice = asked;
  assert.ok(twice >= 2, `asked ${twice} times`);
  // With one: the pause ends when the time is up, and the preview says that is why there is no simulation.
  const r = await timed(() => previewRequest(s.request as never, context, deps, { timeoutMs: 300 }));
  assert.ok(!(r.out instanceof Error), String(r.out));
  assert.ok(r.ms >= 290 && r.ms < 1000, `answered after ${r.ms} ms`);
  assert.match(failed(r.out as never), /^The chain's node failed the whole operation's simulation \(the preview's time \(0\.3 s\) was up before this finished\)/);
  // (Asked as before until the pause, and not after it.)
  assert.ok(asked > twice && asked - twice < twice, `asked ${asked - twice} times, ${twice} with no limit`);

  // The two that measure such a wait: all of it with no deadline, what is left with one, nothing after it.
  assert.equal(left(1500), 1500);
  assert.equal(left(1500, {}), 1500);
  const soon = left(1500, { until: Date.now() + 40 });
  assert.ok(soon > 20 && soon <= 40, `${soon} ms left`);
  assert.equal(left(20, { until: Date.now() + 5000 }), 20);
  assert.equal(left(1500, { until: Date.now() - 1 }), 0);
  const cut = await timed(() => pause(2000, { until: Date.now() + 50 }));
  assert.ok(cut.ms >= 40 && cut.ms < 500, `paused ${cut.ms} ms`);
  // And withDeadline's dependencies carry the deadline, the earlier one where they already had one.
  const now = Date.now();
  const held = withDeadline({}, 200).until!;
  assert.ok(held >= now + 200 && held <= now + 260, `until ${held - now} ms from now`);
  assert.equal(withDeadline({ until: 5 }, 200).until, 5);
});

test('The server answers within its time: a preview with what it has, a replay with 504', async () => {
  const hanging: Dependencies = { tokens: new StaticTokenRegistry(), simulator: silent, rpc: { has: () => true, call: never } };
  const server = createPreviewServer({ deps: hanging, previewTimeoutMs: 200, replayTimeoutMs: 300 });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) => timed(async () => { const res = await fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() as unknown }; });
  try {
    const p = await post('/v1/preview', { request: requests.transfer, context: { now: NOW } });
    assert.ok(!(p.out instanceof Error), String(p.out));
    const preview = p.out as { status: number; body: { simulation: { status: string }; attention: string; warnings: { code: string; message: string }[] } };
    assert.equal(preview.status, 200);
    assert.deepEqual([preview.body.simulation.status, preview.body.attention], ['unavailable', 'caution']);
    assert.match(preview.body.warnings.find(w => w.code === 'simulation_unavailable')!.message, /The simulation hadn't finished when the preview's time \(0\.2 s\) was up\.$/);
    assert.ok(p.ms >= 190 && p.ms < 1200, `answered after ${p.ms} ms`);
    // A preview on a past block reads that block's state as it goes, and has the replay's time.
    const past = await post('/v1/preview', { request: requests.transfer, context: { now: NOW, block: 300_000_000 } });
    assert.ok(!(past.out instanceof Error) && past.ms >= 290 && past.ms < 2500, `${String(past.out)} after ${past.ms} ms`);
    // A replay has nothing to say without the transaction: 504, said as the time it had.
    const replay = await post('/v1/replay', { chainId: 42161, hash: `0x${'ab'.repeat(32)}` });
    assert.ok(!(replay.out instanceof Error), String(replay.out));
    assert.deepEqual(replay.out, { status: 504, body: { error: { code: 'TIMEOUT', message: 'No replay: its time (0.3 s) was up before this finished.' } } });
    assert.ok(replay.ms >= 290 && replay.ms < 2500, `answered after ${replay.ms} ms`);
    // And the server is there for the next request throughout.
    assert.equal((await fetch(`${url}/v1/health`)).status, 200);
  } finally { server.close(); }
});
