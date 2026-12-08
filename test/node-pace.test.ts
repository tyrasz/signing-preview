// A node that refuses for load is asked less, by everyone at once (src/node-pace.ts): each request loop backed off
// from its own refusals and knew nothing of the others', so previews multiplied requests to a node that was saying
// it had too many.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { paced, retryAfterMs } from '../src/node-pace.ts';
import { ForkSimulator, ForkTimeout } from '../src/fork-simulator.ts';
import { createPreviewServer, liveSetup } from '../src/server.ts';
import { mockDeps } from './helpers.ts';

const NODE = 'https://node.test/rpc', OTHER = 'https://other.test/rpc';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const ok = () => new Response('{"jsonrpc":"2.0","id":1,"result":"0x1"}', { status: 200 });
const refusal = (status = 429, retryAfter?: string) => new Response('', { status, headers: retryAfter ? { 'retry-after': retryAfter } : {} });

/** A node that answers as `answer` says, and keeps when each request arrived and how many were out together. */
function node(answer: (n: number, url: string) => Response | Promise<Response>, takesMs = 0) {
  const seen = { at: [] as number[], urls: [] as string[], out: 0, mostOut: 0, outAt: [] as number[] };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const n = seen.at.length;
    seen.at.push(performance.now());
    seen.urls.push(url);
    seen.outAt.push(++seen.out);
    seen.mostOut = Math.max(seen.mostOut, seen.out);
    try {
      if (takesMs) await sleep(takesMs);
      if (init?.signal?.aborted) throw init.signal.reason;
      return await answer(n, url);
    } finally { seen.out--; }
  }) as typeof fetch;
  return { fetchImpl, seen };
}

test('Retry-After is read as seconds or as a date', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  assert.deepEqual(['0', '1', '30', ' 2 ', '1.5'].map(h => retryAfterMs(h, now)), [0, 1000, 30_000, 2000, 1500]);
  assert.equal(retryAfterMs('Sun, 06 Dec 2026 12:00:20 GMT', now), 20_000);
  assert.equal(retryAfterMs('Sun, 06 Dec 2026 11:00:00 GMT', now), 0);
  assert.deepEqual([null, undefined, '', '  ', 'soon', '-5', 'NaN'].map(h => retryAfterMs(h, now)), [undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
});

test('A node that never refuses is asked as it was: every request at once, each answer its own', async () => {
  const fake = node((n, url) => new Response(`{"n":${n},"url":"${url}"}`, { status: n === 3 ? 500 : 200 }), 10);
  const pace = paced(fake.fetchImpl);
  const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => pace.fetch(i % 2 ? OTHER : NODE, { method: 'POST', body: '{}' })));
  assert.equal(fake.seen.mostOut, 12);
  assert.deepEqual(answers.map(r => r.status), answers.map((_, i) => (i === 3 ? 500 : 200)));
  assert.deepEqual(await answers[5].json(), { n: 5, url: OTHER });
  // An error that is no refusal for load is an answer like any other: nothing is paused for it.
  assert.deepEqual(Object.fromEntries(pace.counts()), {
    [NODE]: { sent: 6, answered: 6, refused: 0, failed: 0, held: 0 },
    [OTHER]: { sent: 6, answered: 6, refused: 0, failed: 0, held: 0 },
  });
});

test('A refusal pauses the node for every request, and afterwards they are let back one more at a time', async () => {
  const fake = node(n => (n === 0 ? refusal() : ok()), 15);
  const pace = paced(fake.fetchImpl, { firstMs: 80 });
  assert.equal((await pace.fetch(NODE)).status, 429);
  const refused = performance.now();
  // Ten requests, from whoever: none is sent before the pause is over (80 ms, give or take a quarter).
  const answers = await Promise.all(Array.from({ length: 10 }, () => pace.fetch(NODE)));
  assert.deepEqual(answers.map(r => r.status), Array(10).fill(200));
  assert.ok(fake.seen.at[1] - refused >= 55, `the first went ${Math.round(fake.seen.at[1] - refused)} ms after the refusal`);
  // The first went alone, and each answer let one more be out: one, then two, then three...
  assert.deepEqual(fake.seen.outAt.slice(1, 4), [1, 1, 2]);
  assert.ok(fake.seen.mostOut >= 2 && fake.seen.mostOut <= 6, `${fake.seen.mostOut} out together`);
  // Another node is not paused by this one's refusal.
  const started = performance.now();
  const both = paced(node((_, url) => (url === NODE ? refusal() : ok())).fetchImpl, { firstMs: 4_000 });
  await both.fetch(NODE);
  assert.equal((await both.fetch(OTHER)).status, 200);
  assert.ok(performance.now() - started < 2_000, `${Math.round(performance.now() - started)} ms`);
  // Once 64 have been answered since, there is no limit again.
  const open = node(n => (n === 0 ? refusal() : ok()), 1);
  const reopened = paced(open.fetchImpl, { firstMs: 1 });
  await reopened.fetch(NODE);
  for (let i = 0; i < 64; i++) await reopened.fetch(NODE);
  open.seen.mostOut = 0;
  await Promise.all(Array.from({ length: 30 }, () => reopened.fetch(NODE)));
  assert.equal(open.seen.mostOut, 30);
});

test('A node that goes on refusing is asked once a pause, the pauses doubling, however many are asking', async () => {
  const fake = node(() => refusal(), 2);
  const pace = paced(fake.fetchImpl, { firstMs: 20, mostMs: 160 });
  // Eight callers that ask again the moment they are refused, for 700 ms.
  const until = performance.now() + 700;
  await Promise.all(Array.from({ length: 8 }, async () => { while (performance.now() < until) await pace.fetch(NODE); }));
  // The eight that were out when it began refusing, and one for each pause since (20, 40, 80, 160, 160... ms).
  assert.ok(fake.seen.at.length >= 10 && fake.seen.at.length <= 24, `${fake.seen.at.length} requests reached the node`);
  assert.equal(fake.seen.outAt.slice(8).every(out => out === 1), true);
  const gaps = fake.seen.at.slice(8).map((at, i, all) => (i ? at - all[i - 1] : 0)).slice(1);
  assert.ok(Math.max(...gaps) >= 100 && Math.max(...gaps) <= 260, `gaps of ${gaps.map(Math.round).join(', ')} ms`);
  const counts = pace.counts().get(NODE)!;
  assert.deepEqual([counts.sent, counts.refused, counts.answered], [fake.seen.at.length, fake.seen.at.length, 0]);
  // (Without the pause, the same callers ask as fast as the node refuses.)
  const bare = node(() => refusal(), 2);
  const end = performance.now() + 100;
  await Promise.all(Array.from({ length: 8 }, async () => { while (performance.now() < end) await bare.fetchImpl(NODE); }));
  assert.ok(bare.seen.at.length > 100);
});

test('Waiting out a node\'s pauses is not waiting for a slow answer: requests in line don\'t go together when their wait is long', async () => {
  // A node that refuses everything, after 30 ms each time; a request waits 100 ms for a turn before it goes anyway.
  // The seven in line behind the one that is out wait through pause after pause, far longer than that: they were
  // each let go "anyway", all at once, when that time was up in a moment between two pauses. (Seen in CI: seven out
  // together to a node that had refused every request for a second.)
  const fake = node(() => refusal(), 30);
  const pace = paced(fake.fetchImpl, { firstMs: 20, mostMs: 80, turnMs: 100 });
  const until = performance.now() + 900;
  await Promise.all(Array.from({ length: 8 }, async () => { while (performance.now() < until) await pace.fetch(NODE); }));
  assert.deepEqual(fake.seen.outAt.slice(8).filter(out => out !== 1), []);
  assert.ok(fake.seen.at.length >= 12 && fake.seen.at.length <= 30, `${fake.seen.at.length} requests reached the node`);
});

test('A node is paused for as long as it asks, and one that asks for long is not waited for: the request is refused here', async () => {
  // A second, as asked (not the 20 ms a refusal without one would be).
  const brief = node(n => (n === 0 ? refusal(429, '1') : ok()));
  const pace = paced(brief.fetchImpl, { firstMs: 20 });
  await pace.fetch(NODE);
  const started = performance.now();
  assert.equal((await pace.fetch(NODE)).status, 200);
  assert.ok(performance.now() - started >= 950 && performance.now() - started < 10_000, `${Math.round(performance.now() - started)} ms`);

  // Thirty seconds: nothing waits that long. The request is answered here, saying how long is left, and the node is
  // left alone; a 503 that names a time is the same.
  for (const status of [429, 503]) {
    const long = node(n => (n === 0 ? refusal(status, '30') : ok()));
    const held = paced(long.fetchImpl);
    assert.equal((await held.fetch(NODE)).status, status);
    const at = performance.now();
    const answers = await Promise.all(Array.from({ length: 5 }, () => held.fetch(NODE, { method: 'POST', body: '{}' })));
    assert.ok(performance.now() - at < 10_000, `${Math.round(performance.now() - at)} ms`);
    assert.deepEqual(answers.map(r => [r.status, r.headers.get('retry-after')]), Array(5).fill([429, '30']));
    assert.equal(long.seen.at.length, 1);
    assert.deepEqual(held.counts().get(NODE), { sent: 1, answered: 0, refused: 1, failed: 0, held: 5 });
    assert.equal((await held.fetch(OTHER)).status, 200);
  }
  // What a node asks is taken at a minute at most.
  const forever = paced(node(n => (n === 0 ? refusal(429, '86400') : ok())).fetchImpl);
  await forever.fetch(NODE);
  assert.equal((await forever.fetch(NODE)).headers.get('retry-after'), '60');
});

test('An answer that is slow in coming is not a refusal: after a second without a turn a request goes', { timeout: 20_000 }, async () => {
  // The first out after the pause isn't answered until the other has arrived.
  let arrived!: () => void;
  const other = new Promise<void>(resolve => { arrived = resolve; });
  const fake = node(async n => { if (n === 0) return refusal(); if (n === 1) await other; else arrived(); return ok(); });
  const pace = paced(fake.fetchImpl, { firstMs: 10, turnMs: 60 });
  await pace.fetch(NODE);
  // Two wait the pause out, and one goes. The node takes one at a time since it refused, so the other waits for a
  // turn, and after 60 ms without one it goes: it arrives while the first is still out. (Which of the two goes
  // first is the timers' to say, not the order they were asked in: if the clock ticks between the two calls, the
  // second's pause is a millisecond shorter and can end first. So neither that nor how soon is held to here.)
  const answers = await Promise.all([pace.fetch(NODE), pace.fetch(NODE)]);
  assert.deepEqual(answers.map(r => r.status), [200, 200]);
  assert.deepEqual(fake.seen.outAt, [1, 1, 2]);
});

test('A request given up on while it waits is given up on, and one that gets no answer is counted', async () => {
  const fake = node(n => { if (n === 0) return refusal(); if (n === 1) throw new TypeError('fetch failed'); return ok(); });
  const pace = paced(fake.fetchImpl, { firstMs: 300 });
  await pace.fetch(NODE);
  // Given up on during the pause: it ends with the signal's reason, as a fetch does, and was never sent.
  const waiting = pace.fetch(NODE, { signal: AbortSignal.timeout(40) });
  await assert.rejects(waiting, (e: Error) => e.name === 'TimeoutError');
  const gone = new AbortController();
  gone.abort(new Error('the caller left'));
  await assert.rejects(pace.fetch(NODE, { signal: gone.signal }), /the caller left/);
  assert.equal(fake.seen.at.length, 1);
  // A request that fails is the caller's failure, as it was; the node's turn passes to the next.
  await assert.rejects(pace.fetch(NODE), /fetch failed/);
  assert.equal((await pace.fetch(NODE)).status, 200);
  assert.deepEqual(pace.counts().get(NODE), { sent: 3, answered: 1, refused: 1, failed: 1, held: 0 });
});

test('The local EVM gives up at once on a node that asks for longer than the simulation has', async () => {
  let asked = 0;
  const fetchImpl = (async () => { asked++; return refusal(429, '30'); }) as typeof fetch;
  const started = performance.now();
  const request = { chainId: 999, from: `0x${'a1'.repeat(20)}`, to: `0x${'b2'.repeat(20)}`, data: '0x', value: 1n };
  await assert.rejects(new ForkSimulator({ 999: NODE }, { fetchImpl, timeoutMs: 8_000 }).simulateBatch([request]),
    (e: Error) => e instanceof ForkTimeout && e.message === 'the node rate limited the simulation\'s reads, and asked for longer before the next (30 s) than the simulation had');
  // (It slept four seconds and asked again, to the end of its time.)
  assert.ok(performance.now() - started < 6_000, `${Math.round(performance.now() - started)} ms`);
  assert.ok(asked >= 1 && asked <= 8, `${asked} requests`);
});

test('Live mode\'s nodes are paced, and what was asked of each is in the metrics by chain', async () => {
  const ETH = 'https://eth.node.test/rpc', BASE = 'https://base.node.test/rpc';
  const chains: Record<string, number> = { [ETH]: 1, [BASE]: 8453 };
  let baseAsked = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const q = JSON.parse(String(init.body)) as { id: number; method: string } | { id: number; method: string }[];
    if (url === BASE && ++baseAsked > 1) return refusal(429, '45');
    const one = (r: { id: number; method: string }) => ({ jsonrpc: '2.0', id: r.id, ...(r.method === 'eth_chainId' ? { result: `0x${chains[url].toString(16)}` } : r.method === 'eth_getCode' ? { result: '0x' } : { error: { code: -32601, message: 'no such method' } }) });
    return new Response(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
  }) as typeof fetch;
  const { deps, nodes, upstream } = liveSetup({ ETHEREUM_RPC_URL: ETH, BASE_RPC_URL: BASE, SIGNING_PREVIEW_PRICES: 'off', SIGNING_PREVIEW_OFFLINE_LOOKUPS: '1' }, { fetchImpl });
  assert.deepEqual(upstream(), { 1: { sent: 0, answered: 0, refused: 0, failed: 0, held: 0 }, 8453: { sent: 0, answered: 0, refused: 0, failed: 0, held: 0 } });
  assert.deepEqual((await nodes.check()).map(n => n.state), ['ok', 'ok']);
  assert.equal(await deps.rpc!.call(1, 'eth_getCode', [`0x${'a1'.repeat(20)}`, 'latest']), '0x');
  // Base's node refuses, asking for 45 seconds: the call fails now (it waited 30 seconds and asked again), and the
  // next one is not sent to the node at all.
  const started = performance.now();
  await assert.rejects(deps.rpc!.call(8453, 'eth_getCode', [`0x${'a1'.repeat(20)}`, 'latest']), /^Error: eth_getCode: HTTP 429$/);
  await assert.rejects(deps.rpc!.call(8453, 'eth_getCode', [`0x${'b2'.repeat(20)}`, 'latest']), /^Error: eth_getCode: HTTP 429$/);
  assert.ok(performance.now() - started < 10_000, `${Math.round(performance.now() - started)} ms`);
  const counts = upstream();
  assert.deepEqual(counts, { 1: { sent: 2, answered: 2, refused: 0, failed: 0, held: 0 }, 8453: { sent: 2, answered: 1, refused: 1, failed: 0, held: 1 } });
  assert.equal(baseAsked, 2);

  const server = createPreviewServer({ deps: mockDeps(), metrics: true, upstream });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const text = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/metrics`)).text();
    const lines = text.split('\n').filter(l => l.startsWith('signing_preview_node_requests_total'));
    assert.deepEqual(lines.slice(0, 4), [
      'signing_preview_node_requests_total{chain="1",outcome="answered"} 2', 'signing_preview_node_requests_total{chain="1",outcome="refused"} 0',
      'signing_preview_node_requests_total{chain="1",outcome="failed"} 0', 'signing_preview_node_requests_total{chain="1",outcome="held"} 0',
    ]);
    assert.deepEqual(lines.slice(4, 6), ['signing_preview_node_requests_total{chain="8453",outcome="answered"} 1', 'signing_preview_node_requests_total{chain="8453",outcome="refused"} 1']);
    assert.equal(lines[7], 'signing_preview_node_requests_total{chain="8453",outcome="held"} 1');
    assert.match(text, /# TYPE signing_preview_node_requests_total counter\n/);
  } finally { server.close(); server.closeAllConnections(); }
  // A server that isn't given them says nothing of nodes.
  const plain = createPreviewServer({ deps: mockDeps(), metrics: true });
  await new Promise<void>(resolve => plain.listen(0, '127.0.0.1', resolve));
  try {
    assert.doesNotMatch(await (await fetch(`http://127.0.0.1:${(plain.address() as AddressInfo).port}/v1/metrics`)).text(), /node_requests/);
  } finally { plain.close(); plain.closeAllConnections(); }
});
