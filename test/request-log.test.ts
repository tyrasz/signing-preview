// What the server says of the requests it answered: a record of each (ServerOptions.onRequest) and counts of them
// (GET /v1/metrics). It had neither: a 500, a timeout or a slow chain was seen by the caller alone. And neither may
// hold what was asked: a previewer is shown what people are about to sign.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createPreviewServer, packageVersion, previewFacts, RequestMetrics, type RequestLogEntry, type ServerOptions } from '../src/server.ts';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import type { Preview } from '../src/types.ts';
import { ALICE, BOB, buildSamples } from '../mocks/data.ts';
import { mockDeps, NOW } from './helpers.ts';

const never = () => new Promise<never>(() => { /* a node that doesn't answer */ });
const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const transfer = { method: 'eth_sendTransaction', params: [{ from: ALICE, to: USDC, data: `0xa9059cbb${BOB.slice(2).padStart(64, '0')}${(1_000_000n).toString(16).padStart(64, '0')}`, chainId: '0xa4b1' }] };

async function serving<T>(options: Partial<ServerOptions>, run: (base: string, entries: RequestLogEntry[], settled: (n: number) => Promise<void>) => Promise<T>): Promise<T> {
  const entries: RequestLogEntry[] = [];
  const server = createPreviewServer({ deps: mockDeps(), onRequest: e => entries.push(e), ...options });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  // (A record is made when the answer's connection says it has ended, which is a moment after the caller has it.)
  const settled = async (n: number) => { for (let i = 0; i < 400 && entries.length < n; i++) await new Promise(r => setTimeout(r, 5)); assert.equal(entries.length, n, 'records'); };
  try { return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, entries, settled); } finally { server.close(); server.closeAllConnections(); }
}
const post = (base: string, path: string, body: unknown, init: RequestInit = {}) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body), ...init });

test('Each request answered has one record: its route, status, error code and time, and for a preview what kind it was', async () => {
  const thrown: [unknown, { id: string; route: string }][] = [];
  await serving({ samples: () => { throw new TypeError(`no samples for ${ALICE}`); }, onError: (error, request) => thrown.push([error, request]) }, async (base, entries, settled) => {
    const health = await fetch(`${base}/v1/health`);
    await health.arrayBuffer();
    await settled(1);
    const first = entries[0]!;
    assert.deepEqual({ ...first, time: '', id: '', durationMs: 0 }, { time: '', id: '', route: 'health', httpMethod: 'GET', status: 200, durationMs: 0, requestBytes: 0, responseBytes: 15 });
    // The ID is the answer's own, and the caller can read it from a page (CORS).
    assert.match(first.id, /^[0-9a-f-]{36}$/);
    assert.equal(health.headers.get('x-request-id'), first.id);
    assert.equal(health.headers.get('access-control-expose-headers'), 'x-request-id, retry-after');
    assert.ok(Math.abs(Date.parse(first.time) - Date.now()) < 60_000 && first.durationMs >= 0 && first.durationMs < 5_000, JSON.stringify(first));

    const body = { request: transfer, context: { now: NOW, account: ALICE, origin: 'https://app.example', trace: true } };
    const res = await post(base, '/v1/preview', body);
    const preview = await res.json() as Preview;
    await settled(2);
    assert.deepEqual({ ...entries[1], time: '', id: '', durationMs: 0 }, {
      time: '', id: '', route: 'preview', httpMethod: 'POST', status: 200, durationMs: 0, requestBytes: Buffer.byteLength(JSON.stringify(body)), responseBytes: Buffer.byteLength(JSON.stringify(preview)),
      preview: { method: 'eth_sendTransaction', kind: 'transaction', chain: '42161', attention: preview.attention, decoding: 'full', decoder: 'erc20_transfer', ...(preview.simulation && { simulation: preview.simulation.status }), warnings: preview.warnings.map(w => w.code), trace: true },
    });
    assert.equal(res.headers.get('x-request-id'), entries[1]!.id);
    assert.notEqual(entries[1]!.id, first.id);

    // Errors: the code the caller was given.
    const errors: [() => Promise<Response>, Partial<RequestLogEntry>][] = [
      [() => post(base, '/v1/preview', { request: { method: 'eth_sendTransaction', params: [{ to: '0x1' }] } }), { route: 'preview', status: 400, code: 'INVALID_REQUEST' }],
      [() => post(base, '/v1/preview', '{'), { route: 'preview', status: 400, code: 'INVALID_JSON', requestBytes: 1 }],
      [() => post(base, '/v1/preview', '{}', { headers: { 'content-type': 'text/plain' } }), { route: 'preview', status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' }],
      [() => post(base, '/v1/replay', { chainId: 42161, hash: '0x12' }), { route: 'replay', status: 400, code: 'INVALID_REQUEST' }],
      [() => fetch(`${base}/v1/nope`), { route: 'other', status: 404, code: 'NOT_FOUND' }],
      [() => fetch(`${base}/v1/metrics`), { route: 'other', status: 404, code: 'NOT_FOUND' }],
      [() => fetch(`${base}/v1/preview`, { method: 'OPTIONS' }), { route: 'preflight', status: 204, httpMethod: 'OPTIONS' }],
      [() => fetch(`${base}/v1/health`, { method: 'DELETE' }), { route: 'other', status: 404, httpMethod: 'OTHER' }],
      // A target that is no path was the server's error (500 "Invalid URL"): it is the request's.
      [() => fetch(`${base}//`), { route: 'other', status: 400, code: 'INVALID_REQUEST' }],
    ];
    let n = 2;
    for (const [send, expected] of errors) {
      const r = await send();
      await r.arrayBuffer();
      await settled(++n);
      const entry = entries[n - 1]!;
      assert.equal(r.status, expected.status);
      for (const [k, v] of Object.entries(expected)) assert.deepEqual(entry[k as keyof RequestLogEntry], v, `${k} of ${JSON.stringify(entry)}`);
      assert.equal(entry.preview, undefined);
    }

    // A body over the limit: refused as it is read, and counted as far as it was.
    const big = await post(base, '/v1/preview', { request: { method: 'personal_sign', params: ['x'.repeat(400_000)] } });
    await big.arrayBuffer();
    await settled(++n);
    assert.deepEqual([entries[n - 1]!.status, entries[n - 1]!.code], [413, 'INVALID_JSON']);
    assert.ok(entries[n - 1]!.requestBytes > 320 * 1024, String(entries[n - 1]!.requestBytes));

    // The server's own fault: where it was thrown, and not what it said (the error itself goes to onError).
    const broken = await fetch(`${base}/v1/samples`);
    assert.deepEqual([broken.status, (await broken.json() as { error: { code: string } }).error.code], [500, 'INTERNAL']);
    await settled(++n);
    const fault = entries[n - 1]!;
    assert.deepEqual([fault.route, fault.status, fault.code, fault.error?.name], ['samples', 500, 'INTERNAL', 'TypeError']);
    assert.ok(fault.error!.at.length >= 1 && fault.error!.at.length <= 6 && fault.error!.at.some(l => l.includes('test/request-log.test.ts')), JSON.stringify(fault.error));
    assert.ok(!fault.error!.at.some(l => l.startsWith('/') || l.includes('file://') || l.includes('(/')), `places are within the package: ${JSON.stringify(fault.error!.at)}`);
    assert.ok(!JSON.stringify(fault).toLowerCase().includes(ALICE.slice(2).toLowerCase()) && !JSON.stringify(fault).includes('no samples'));
    assert.equal(thrown.length, 1);
    assert.ok(thrown[0]![0] instanceof TypeError && thrown[0]![0].message.includes(ALICE));
    assert.deepEqual(thrown[0]![1], { id: fault.id, route: 'samples' });
  });
});

test('A request that ran out of time, and one whose caller went away', async () => {
  const hanging = { tokens: new StaticTokenRegistry(), simulator: { simulate: never, simulateBatch: never, trace: never }, rpc: { has: () => true, call: never } };
  // (The preview goes on to its time when its caller has gone, as it did: 600 ms here.)
  await serving({ deps: hanging, previewTimeoutMs: 600, replayTimeoutMs: 200 }, async (base, entries, settled) => {
    const replay = await post(base, '/v1/replay', { chainId: 42161, hash: `0x${'ab'.repeat(32)}` });
    assert.equal(replay.status, 504);
    await replay.arrayBuffer();
    await settled(1);
    assert.deepEqual([entries[0]!.route, entries[0]!.status, entries[0]!.code, entries[0]!.aborted], ['replay', 504, 'TIMEOUT', undefined]);
    assert.ok(entries[0]!.durationMs >= 190 && entries[0]!.durationMs < 5_000, String(entries[0]!.durationMs));

    // The caller gives up on a preview that is waiting on its chain: the record is of when, and says so.
    const gone = new AbortController();
    const waiting = post(base, '/v1/preview', { request: transfer, context: { now: NOW } }, { signal: gone.signal });
    setTimeout(() => gone.abort(), 150);
    await assert.rejects(waiting);
    await settled(2);
    assert.deepEqual([entries[1]!.route, entries[1]!.status, entries[1]!.aborted, entries[1]!.code, entries[1]!.preview], ['preview', 0, true, undefined, undefined]);
    assert.ok(entries[1]!.durationMs >= 100 && entries[1]!.durationMs < 5_000, String(entries[1]!.durationMs));
  });
});

test('Nothing of a request is in its record or in the counts', async () => {
  const secrets = ['SECRET', 'secret', ALICE.slice(2).toLowerCase(), BOB.slice(2).toLowerCase(), '987654321', 'c0de1'];
  const typed = (domain: object, primaryType: string, message: object, types: object) => ({ method: 'eth_signTypedData_v4', params: [ALICE, JSON.stringify({ domain, primaryType, message, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...types } })] });
  const requests: { request: unknown; context?: object }[] = [
    { request: transfer, context: { account: ALICE, origin: 'https://secret.example', now: NOW } },
    { request: { method: 'personal_sign', params: ['SECRET message to sign', ALICE] }, context: { origin: 'https://secret.example' } },
    { request: { method: 'secret_method_SECRET', params: [{ SECRET: 1 }] } },
    // A chain that isn't known here is "other", whatever its number.
    { request: { method: 'eth_sendTransaction', params: [{ from: ALICE, to: BOB, value: '0x1', chainId: `0x${(987654321).toString(16)}` }] } },
    { request: { method: 'eth_sendTransaction', params: [{ from: ALICE, to: '0x00000000000000000000000000000000000c0de1', data: `0x12345678${'00'.repeat(64)}`, chainId: '0xa4b1' }] }, context: { chainId: 987654321 } },
    // An application's name, a type's name and a field's name are the request's.
    { request: typed({ name: 'SECRETApp', version: '1', chainId: 1, verifyingContract: BOB }, 'SECRETType', { SECRETField: 'SECRET value' }, { SECRETType: [{ name: 'SECRETField', type: 'string' }] }) },
    // A Hyperliquid action this previewer doesn't know named its own decoder ("hyperliquid_" and the type's name).
    { request: typed({ name: 'HyperliquidSignTransaction', version: '1', chainId: 42161, verifyingContract: `0x${'0'.repeat(40)}` }, 'HyperliquidTransaction:secretAction', { hyperliquidChain: 'Mainnet', secretField: 'SECRET' },
      { 'HyperliquidTransaction:secretAction': [{ name: 'hyperliquidChain', type: 'string' }, { name: 'secretField', type: 'string' }] }) },
    { request: { method: 'eth_sendTransaction', params: [{ to: 'SECRET' }] } },
  ];
  await serving({ metrics: true }, async (base, entries, settled) => {
    let n = 0;
    const statuses: number[] = [];
    for (const body of requests) { const r = await post(base, '/v1/preview', body); statuses.push(r.status); await r.arrayBuffer(); await settled(++n); }
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 400]);
    for (const path of ['/v1/SECRET-path?key=SECRET', `/v1/health/${ALICE}`, `/demo/${BOB}.js`]) { await (await fetch(`${base}${path}`, { headers: { 'x-request-id': 'SECRET', referer: 'https://secret.example', 'user-agent': 'SECRET agent' } })).arrayBuffer(); await settled(++n); }
    assert.deepEqual(entries.slice(0, 7).map(e => [e.preview?.method, e.preview?.kind, e.preview?.chain, e.preview?.decoder]), [
      ['eth_sendTransaction', 'transaction', '42161', 'erc20_transfer'], ['personal_sign', 'message', 'none', 'personal_sign'], ['other', 'unsupported', 'none', 'none'],
      ['eth_sendTransaction', 'transaction', 'other', 'native_transfer'], ['eth_sendTransaction', 'transaction', '42161', 'unknown'],
      ['eth_signTypedData_v4', 'typed_data', '1', 'eip712_generic'], ['eth_signTypedData_v4', 'typed_data', 'hypercore', 'hyperliquid_unrecognised'],
    ]);
    assert.deepEqual(entries[6]!.preview!.warnings, ['hl_unknown_action']);
    const counts = await (await fetch(`${base}/v1/metrics`)).text();
    await settled(++n);
    for (const kept of [JSON.stringify(entries), counts]) for (const s of secrets) assert.ok(!kept.includes(s), `"${s}" is kept: ${kept.slice(Math.max(0, kept.indexOf(s) - 200), kept.indexOf(s) + 80)}`);
    // The keys a record has are these, and no more: what the caller's address or software was is nowhere in it.
    const keys = new Set(entries.flatMap(e => Object.keys(e)));
    assert.deepEqual([...keys].sort(), ['code', 'durationMs', 'httpMethod', 'id', 'preview', 'requestBytes', 'responseBytes', 'route', 'status', 'time']);
  });

  // Every sample: no value of the request (text of eight characters or more) is in its record, but the method's name
  // where it is one previewed. (Typed data's type definitions aside: a field's name there can be a word a warning's
  // code has too, "destination". Names the request makes up are above.)
  await serving({}, async (base, entries, settled) => {
    const samples = buildSamples(NOW);
    const leaves = (v: unknown, out: string[] = []): string[] => {
      if (typeof v === 'string') { out.push(v); try { leaves(JSON.parse(v), out); } catch { /* text */ } } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (k !== 'types') leaves(x, out);
      return out;
    };
    let n = 0;
    for (const s of samples) {
      const body = { request: s.request, context: { chainId: s.chainId, ...s.context } };
      const r = await post(base, '/v1/preview', body);
      assert.equal(r.status, 200, s.id);
      await r.arrayBuffer();
      await settled(++n);
      const record = JSON.stringify({ ...entries[n - 1], id: '', time: '' });
      for (const text of new Set(leaves(body))) if (text.length >= 8 && text !== (s.request as { method: string }).method) assert.ok(!record.includes(text), `${s.id}: "${text.slice(0, 80)}" of the request is in ${record}`);
      assert.doesNotMatch(record, /0x[0-9a-fA-F]{4}/, s.id);
    }
    assert.ok(n >= 40, `${n} samples`);
  });
});

test('What a preview was is said in this previewer\'s words, whatever the preview holds', async () => {
  // (A preview is the previewer's own, but its method is the request's, and a decoder was once named by one.)
  const odd = { method: 'eth_sendTransaction\n{"route":"health"}', kind: 'transaction"} 1', network: { kind: 'evm', chainId: 31337, name: 'x' }, attention: 'severe', decoding: { status: 'whole', decoder: 'Hyperliquid_Usd Send', notes: [] },
    simulation: { status: 'ok', source: 's' }, warnings: [{ severity: 'info', code: 'fine_code', message: 'm' }, { severity: 'info', code: 'Not Fine', message: 'm' }, null, { code: 7 }], calls: [{}, {}] } as unknown as Preview;
  assert.deepEqual(previewFacts(odd), { method: 'other', kind: 'unsupported', chain: 'other', attention: 'none', decoding: 'opaque', decoder: 'other', simulation: 'unavailable', warnings: ['fine_code', 'other', 'other', 'other'], calls: 2 });
  assert.deepEqual(previewFacts({ ...odd, network: null, warnings: Array.from({ length: 100 }, () => ({ severity: 'info', code: 'a', message: '' })), calls: undefined, simulation: undefined } as unknown as Preview, { past: true }).warnings.length, 32);
  assert.equal(previewFacts({ ...odd, network: { kind: 'hypercore', name: 'Hyperliquid Testnet', testnet: true } } as unknown as Preview).chain, 'hypercore-testnet');
  // (An inherited key is no chain: CHAINS is an object.)
  assert.equal(previewFacts({ ...odd, network: { kind: 'evm', chainId: 'constructor', name: 'x' } } as unknown as Preview).chain, 'other');

  // The unrecognised Hyperliquid action, as a library call: shown as the request's word, decoded under the previewer's.
  const rlo = String.fromCharCode(0x202e);
  const p = await previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, JSON.stringify({ domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: 42161, verifyingContract: `0x${'0'.repeat(40)}` },
    primaryType: `HyperliquidTransaction:Usd${rlo}Send\nWithdraw`, message: { hyperliquidChain: 'Mainnet', [`to${rlo}\nkey`]: 'v' },
    types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], [`HyperliquidTransaction:Usd${rlo}Send\nWithdraw`]: [{ name: 'hyperliquidChain', type: 'string' }, { name: `to${rlo}\nkey`, type: 'string' }] } })] }, { now: NOW }, mockDeps());
  assert.equal(p.decoding.decoder, 'hyperliquid_unrecognised');
  assert.equal(p.title, 'Hyperliquid action: UsdSend Withdraw');
  assert.ok(p.details.some(d => d.label === 'to key') && !JSON.stringify([p.title, p.details.map(d => d.label), p.warnings]).includes(rlo));
});

/** The samples of a metrics text: name{labels} → value. */
function parse(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.trimEnd().split('\n')) {
    if (line.startsWith('#')) { assert.match(line, /^# (HELP [a-z_]+ \S.*|TYPE [a-z_]+ (counter|gauge|histogram))$/); continue; }
    const m = /^([a-z_]+(?:\{(?:[a-z_]+="(?:[^"\\\n]|\\.)*",?)+\})?) (\d+(?:\.\d+)?)$/.exec(line);
    assert.ok(m, `not a sample: ${line}`);
    assert.ok(!out.has(m[1]!), `twice: ${m[1]}`);
    out.set(m[1]!, Number(m[2]));
  }
  return out;
}

test('The counts: requests by route, status and code, how long previews took, and what the previews were', async () => {
  await serving({ metrics: true }, async (base, entries, settled) => {
    const samples = buildSamples(NOW);
    const send = async (id: string) => { const s = samples.find(x => x.id === id)!; const r = await post(base, '/v1/preview', { request: s.request, context: { chainId: s.chainId, ...s.context } }); assert.equal(r.status, 200, id); return await r.json() as Preview; };
    const previews = [await send('bridge2-deposit'), await send('bridge2-below-min'), await send('eth-permit2'), await send('arb-batch'), await send('hl-usd-send')];
    await (await post(base, '/v1/preview', '{')).arrayBuffer();
    await (await post(base, '/v1/preview', { request: { method: 'eth_sendTransaction', params: [{ to: '0x1' }] } })).arrayBuffer();
    await (await fetch(`${base}/v1/health`)).arrayBuffer();
    await settled(8);
    const res = await fetch(`${base}/v1/metrics`);
    assert.equal(res.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
    const text = await res.text();
    const m = parse(text);
    assert.equal(m.get('signing_preview_requests_total{route="preview",status="200"}'), 5);
    assert.equal(m.get('signing_preview_requests_total{route="preview",status="400",code="INVALID_JSON"}'), 1);
    assert.equal(m.get('signing_preview_requests_total{route="preview",status="400",code="INVALID_REQUEST"}'), 1);
    assert.equal(m.get('signing_preview_requests_total{route="health",status="200"}'), 1);
    // The request for the counts is the one being answered.
    assert.equal(m.get('signing_preview_requests_in_flight'), 1);
    assert.equal(m.get('signing_preview_requests_aborted_total'), 0);
    assert.equal(m.get('signing_preview_request_bytes_total'), entries.slice(0, 8).reduce((a, e) => a + e.requestBytes, 0));
    assert.equal(m.get('signing_preview_response_bytes_total'), entries.slice(0, 8).reduce((a, e) => a + e.responseBytes, 0));
    assert.ok(Math.abs(m.get('signing_preview_start_time_seconds')! * 1000 - Date.now()) < 60_000);
    // Durations: of previews (and replays), in buckets that add up.
    assert.equal(m.get('signing_preview_request_duration_seconds_count{route="preview"}'), 7);
    assert.equal(m.get('signing_preview_request_duration_seconds_bucket{route="preview",le="+Inf"}'), 7);
    const sum = entries.filter(e => e.route === 'preview').reduce((a, e) => a + e.durationMs / 1000, 0);
    assert.ok(Math.abs(m.get('signing_preview_request_duration_seconds_sum{route="preview"}')! - sum) < 1e-5);
    const buckets = [...m].filter(([k]) => k.startsWith('signing_preview_request_duration_seconds_bucket{route="preview"')).map(([, v]) => v);
    assert.equal(buckets.length, 13);
    assert.deepEqual(buckets, [...buckets].sort((a, b) => a - b), 'cumulative');
    assert.ok(![...m.keys()].some(k => k.includes('duration') && k.includes('route="health"')));
    // What the previews were.
    const by = (name: string, label: string) => Object.fromEntries([...m].filter(([k]) => k.startsWith(`${name}{`)).map(([k, v]) => [new RegExp(`${label}="([^"]*)"`).exec(k)![1], v]));
    const tally = (values: string[]) => values.reduce<Record<string, number>>((a, v) => ({ ...a, [v]: (a[v] ?? 0) + 1 }), {});
    assert.equal(m.get('signing_preview_previews_total{kind="transaction",chain="42161"}'), 2);
    assert.equal(m.get('signing_preview_previews_total{kind="typed_data",chain="1"}'), 1);
    assert.equal(m.get('signing_preview_previews_total{kind="batch",chain="42161"}'), 1);
    assert.equal(m.get('signing_preview_previews_total{kind="typed_data",chain="hypercore"}'), 1);
    assert.deepEqual(by('signing_preview_preview_attention_total', 'attention'), tally(previews.map(p => p.attention)));
    assert.deepEqual(by('signing_preview_preview_decoding_total', 'status'), tally(previews.map(p => p.decoding.status)));
    assert.deepEqual(by('signing_preview_preview_simulation_total', 'status'), tally(previews.map(p => p.simulation?.status ?? 'none')));
    assert.deepEqual(by('signing_preview_preview_warnings_total', 'code'), tally(previews.flatMap(p => p.warnings.map(w => w.code))));
    assert.ok(previews.some(p => p.attention === 'danger') && previews.some(p => p.simulation?.status === 'success') && previews.some(p => !p.simulation));
  });

  // Off unless asked for: the route is open to whoever can reach the server.
  await serving({}, async base => assert.equal((await fetch(`${base}/v1/metrics`)).status, 404));

  // Counted by whoever takes the records, where the route isn't wanted.
  const own = new RequestMetrics();
  await serving({ onRequest: e => own.record(e) }, async base => {
    await (await fetch(`${base}/v1/health`)).arrayBuffer();
    for (let i = 0; i < 400 && !own.text().includes('route="health"'); i++) await new Promise(r => setTimeout(r, 5));
    const m = parse(own.text());
    assert.equal(m.get('signing_preview_requests_total{route="health",status="200"}'), 1);
    assert.equal(m.get('signing_preview_requests_in_flight'), undefined);
  });

  // A log that throws is not the request's failure.
  const server = createPreviewServer({ deps: mockDeps(), onRequest: () => { throw new Error('disk full'); }, onError: () => { throw new Error('disk full'); }, samples: () => { throw new Error('x'); } });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    assert.deepEqual([(await fetch(`${base}/v1/health`)).status, (await fetch(`${base}/v1/samples`)).status, (await fetch(`${base}/v1/health`)).status], [200, 500, 200]);
  } finally { server.close(); server.closeAllConnections(); }
});

test('The counts stay a bounded size, and a label is written as the format has it', () => {
  const m = new RequestMetrics();
  const entry = (over: Partial<RequestLogEntry>): RequestLogEntry => ({ time: new Date(NOW).toISOString(), id: 'x', route: 'preview', httpMethod: 'POST', status: 200, durationMs: 1, requestBytes: 10, responseBytes: 20, ...over });
  const facts = (over: object) => ({ method: 'eth_sendTransaction', kind: 'transaction' as const, chain: '1', attention: 'none' as const, decoding: 'full' as const, decoder: 'x', warnings: [], ...over });
  // (No set here is the caller's to grow. Were one, by a mistake to come, the counts would still not grow with it.)
  for (let i = 0; i < 5_000; i++) m.record(entry({ code: `CODE_${i}`, status: 400 + (i % 100), preview: facts({ chain: `chain${i}`, attention: `a${i}`, warnings: [`w${i}`, `v${i}`] }) }));
  m.record(entry({ route: 'replay', durationMs: 130_000, aborted: true, status: 0, preview: facts({}) }));
  m.record(entry({ durationMs: NaN, requestBytes: -5, code: 'a"b\\c\nd' }));
  const text = m.text({ inFlight: 3 });
  const lines = text.trimEnd().split('\n');
  assert.ok(lines.length < 2_200, `${lines.length} lines`);
  const parsed = parse(text);
  assert.equal(parsed.get('signing_preview_preview_warnings_total{code="other"}'), 10_000 - 512);
  assert.equal(parsed.get('signing_preview_preview_attention_total{attention="other"}'), 5_000 - 512);
  assert.equal(parsed.get('signing_preview_requests_in_flight'), 3);
  assert.equal(parsed.get('signing_preview_requests_aborted_total'), 1);
  // Two minutes and over is in no bucket but the last.
  assert.equal(parsed.get('signing_preview_request_duration_seconds_bucket{route="replay",le="120"}'), 0);
  assert.equal(parsed.get('signing_preview_request_duration_seconds_bucket{route="replay",le="+Inf"}'), 1);
  assert.equal(parsed.get('signing_preview_request_duration_seconds_sum{route="replay"}'), 130);
  // A replay's preview is not one of the previews counted.
  assert.equal([...parsed].filter(([k]) => k.startsWith('signing_preview_previews_total')).reduce((a, [, v]) => a + v, 0), 512);
  assert.equal(parsed.get('signing_preview_request_duration_seconds_count{route="preview"}'), 5_000);
  assert.equal(parsed.get('signing_preview_request_bytes_total'), 50_010);
});

test('The command-line server writes its records as lines of JSON when asked, and serves the counts', async () => {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, [cli], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', SIGNING_PREVIEW_MODE: 'mock', SIGNING_PREVIEW_LOG: 'json', SIGNING_PREVIEW_METRICS: '1', NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += String(d); });
  child.stderr.on('data', d => { err += String(d); });
  const lines = () => out.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
  const until = async (done: () => boolean, what: string) => { for (let i = 0; i < 1_500 && !done(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(done(), `${what}: ${out} ${err}`); };
  try {
    await until(() => out.includes('\n'), 'listening');
    // What it started as: the build, where it listens, and the limits it holds requests to.
    assert.deepEqual({ ...lines()[0], time: '' }, { time: '', event: 'listening', data: 'mock', version: packageVersion(), host: '127.0.0.1', port, allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
      limits: { previewTimeoutMs: 30_000, replayTimeoutMs: 120_000, receiveTimeoutMs: 15_000, maxConcurrent: 16 }, metrics: true });
    const base = `http://127.0.0.1:${port}`;
    await (await post(base, '/v1/preview', { request: transfer, context: { account: ALICE, origin: 'https://secret.example' } })).arrayBuffer();
    await (await post(base, '/v1/preview', { request: { method: 'eth_sendTransaction', params: [{ to: 'SECRET' }] } })).arrayBuffer();
    await until(() => lines().length >= 3, 'two records');
    const [, first, second] = lines();
    assert.deepEqual([first!.route, first!.status, (first!.preview as { decoder: string }).decoder], ['preview', 200, 'erc20_transfer']);
    assert.deepEqual([second!.route, second!.status, second!.code], ['preview', 400, 'INVALID_REQUEST']);
    assert.ok(!/secret|a11ce/i.test(out), out);
    const counts = parse(await (await fetch(`${base}/v1/metrics`)).text());
    assert.equal(counts.get('signing_preview_requests_total{route="preview",status="200"}'), 1);
    assert.equal(err, '');
  } finally { child.kill(); }
});
