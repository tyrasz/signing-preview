// What the server holds a request to before any of it is previewed: how long it may take to arrive, how many are
// worked on at once, which names the server answers to, and what a body has to say it is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, type AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { BUSY_WAIT_MS, createPreviewServer, LOOPBACK_HOSTS, MAX_CONCURRENT, RECEIVE_TIMEOUT_MS, type RequestLogEntry, type ServerOptions } from '../src/server.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import type { Dependencies, SimulationResult } from '../src/types.ts';
import { ALICE, BOB } from '../mocks/data.ts';

const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const transfer = { method: 'eth_sendTransaction', params: [{ from: ALICE, to: USDC, data: `0xa9059cbb${BOB.slice(2).padStart(64, '0')}${(1_000_000n).toString(16).padStart(64, '0')}`, chainId: '0xa4b1' }] };
const ok: SimulationResult = { status: 'success', source: 'test', gasUsed: 50_000n, transfers: [] };
const plain: Dependencies = { tokens: new StaticTokenRegistry(), simulator: { simulate: async () => ok } };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

async function serving(options: Partial<ServerOptions>, fn: (base: string, port: number, server: ReturnType<typeof createPreviewServer>) => Promise<void>) {
  const server = createPreviewServer({ deps: plain, ...options });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try { await fn(`http://127.0.0.1:${port}`, port, server); } finally { server.closeAllConnections(); server.close(); }
}
const post = (base: string, body: unknown, init: RequestInit = {}) => fetch(`${base}/v1/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...init });
/** A request written by hand: what is sent of it, and when, and all that comes back until the server closes. */
function raw(port: number, send: (write: (text: string) => void) => void | Promise<void>): Promise<{ text: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1'), started = performance.now();
    let text = '';
    socket.on('data', d => { text += d.toString('utf8'); });
    socket.on('close', () => resolve({ text, ms: performance.now() - started }));
    socket.on('error', e => { if ((e as NodeJS.ErrnoException).code !== 'ECONNRESET' && (e as NodeJS.ErrnoException).code !== 'EPIPE') reject(e); });
    socket.on('connect', () => void Promise.resolve(send(t => { if (!socket.destroyed) socket.write(t); })).catch(reject));
  });
}
const head = (length: number, path = '/v1/preview') => `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;

test('A request has a time to arrive: a body begun and not finished is answered 408 and its connection closed', async () => {
  assert.equal(RECEIVE_TIMEOUT_MS, 15_000);
  const seen: RequestLogEntry[] = [];
  await serving({ receiveTimeoutMs: 300, onRequest: e => seen.push(e) }, async (base, port, server) => {
    // (Node's own limits, for a request this server doesn't read, are set from the same.)
    assert.deepEqual([server.headersTimeout, server.requestTimeout], [300, 600]);
    const body = JSON.stringify({ request: transfer });
    // One byte of the body, then nothing.
    const stalled = await raw(port, write => write(head(body.length) + body[0]));
    assert.match(stalled.text, /^HTTP\/1\.1 408 /);
    assert.match(stalled.text, /connection: close/i);
    assert.match(stalled.text, /\{"error":\{"code":"REQUEST_TIMEOUT","message":"The request's body didn't arrive within 0\.3 seconds"\}\}$/);
    assert.ok(stalled.ms >= 290 && stalled.ms < 1500, `closed after ${stalled.ms} ms`);
    // A byte every 50 ms, which no idle limit would catch: the time is the whole body's.
    const dripped = await raw(port, async write => { write(head(body.length)); for (const c of body.slice(0, 40)) { write(c); await pause(50); } });
    assert.match(dripped.text, /^HTTP\/1\.1 408 /);
    assert.ok(dripped.ms >= 290 && dripped.ms < 1500, `closed after ${dripped.ms} ms`);
    // The same of a replay's.
    assert.match((await raw(port, write => write(head(60, '/v1/replay') + '{'))).text, /^HTTP\/1\.1 408 [\s\S]*"REQUEST_TIMEOUT"/);
    // A body that takes a while and arrives within the time is read.
    const late = await raw(port, async write => { write(head(body.length).replace('\r\n\r\n', '\r\nConnection: close\r\n\r\n') + body.slice(0, 10)); await pause(150); write(body.slice(10)); });
    assert.match(late.text, /^HTTP\/1\.1 200 [\s\S]*"title":"Send 1 USDC"/);
    assert.equal((await post(base, { request: transfer })).status, 200);
    await pause(20);
    assert.deepEqual(seen.filter(e => e.status === 408).map(e => [e.route, e.code, e.requestBytes > 0]), [['preview', 'REQUEST_TIMEOUT', true], ['preview', 'REQUEST_TIMEOUT', true], ['replay', 'REQUEST_TIMEOUT', true]]);
  });
  // With no time of the server's own, Node's: five minutes for a request, one for its headers.
  await serving({ receiveTimeoutMs: 0 }, async (_base, _port, server) => assert.deepEqual([server.headersTimeout, server.requestTimeout], [60_000, 300_000]));
});

test('Previews are worked on so many at once: as many wait their turn, and one more is answered 503 BUSY', async () => {
  assert.deepEqual([MAX_CONCURRENT, BUSY_WAIT_MS], [16, 5_000]);
  // A simulator that answers when it is told to, each call in the order it was made.
  const asked: (() => void)[] = [];
  const held: Dependencies = { tokens: new StaticTokenRegistry(), simulator: { simulate: () => new Promise(r => asked.push(() => r(ok))) } };
  const until = async (when: () => boolean) => { for (let i = 0; i < 400 && !when(); i++) await pause(5); assert.ok(when(), 'waited two seconds'); };
  const gauges = async (base: string) => Object.fromEntries([...(await (await fetch(`${base}/v1/metrics`)).text()).matchAll(/^signing_preview_requests_(working|waiting) (\d+)$/gm)].map(m => [m[1], Number(m[2])]));
  await serving({ deps: held, maxConcurrent: 2, busyWaitMs: 400, metrics: true }, async base => {
    const first = [post(base, { request: transfer }), post(base, { request: transfer })];
    await until(() => asked.length === 2);
    // Two more wait in line, and nothing is asked of the node for them.
    const started = performance.now();
    const waiting = [post(base, { request: transfer }), post(base, { request: transfer })];
    await pause(60);
    assert.equal(asked.length, 2);
    assert.deepEqual(await gauges(base), { working: 2, waiting: 2 });
    // A fifth has no place in the line: answered at once, as a request that was not checked.
    const t = performance.now();
    const fifth = await post(base, { request: transfer });
    assert.ok(performance.now() - t < 200);
    assert.equal(fifth.status, 503);
    assert.equal(fifth.headers.get('retry-after'), '1');
    assert.match(fifth.headers.get('access-control-expose-headers') ?? '', /retry-after/);
    assert.deepEqual(await fifth.json(), { error: { code: 'BUSY', message: "The server is working on as many requests as it takes at once, and this one's turn didn't come. The request was not checked: ask again shortly." } });
    // What is neither a preview nor a replay isn't in the line, and a request that is refused for what it is never was.
    assert.deepEqual(await (await fetch(`${base}/v1/health`)).json(), { status: 'ok' });
    assert.equal((await post(base, {})).status, 400);
    assert.equal((await post(base, { request: transfer }, { headers: { 'content-type': 'text/plain' } })).status, 415);
    // The two in line are told the same when their wait is up.
    const told = await Promise.all(waiting);
    assert.deepEqual(told.map(r => r.status), [503, 503]);
    const waited = performance.now() - started;
    assert.ok(waited >= 380 && waited < 1500, `told after ${waited} ms`);
    assert.deepEqual(await gauges(base), { working: 2, waiting: 0 });
    // A turn that ends passes to the first in line.
    const next = post(base, { request: transfer });
    await pause(40);
    assert.equal(asked.length, 2);
    asked[0]();
    assert.equal((await first[0]).status, 200);
    await until(() => asked.length === 3);
    asked[1](); asked[2]();
    assert.deepEqual((await Promise.all([first[1], next])).map(r => r.status), [200, 200]);
    await until(() => asked.length === 3);
    assert.deepEqual(await gauges(base), { working: 0, waiting: 0 });
  });
  // A caller that goes away while it waits leaves the line, and one that goes while worked on ends its turn.
  asked.length = 0;
  await serving({ deps: held, maxConcurrent: 1, busyWaitMs: 5_000, metrics: true }, async base => {
    const working = new AbortController(), inLine = new AbortController();
    const a = post(base, { request: transfer }, { signal: working.signal }).catch(() => 'gone');
    await until(() => asked.length === 1);
    const b = post(base, { request: transfer }, { signal: inLine.signal }).catch(() => 'gone');
    await pause(40);
    assert.deepEqual(await gauges(base), { working: 1, waiting: 1 });
    inLine.abort();
    assert.equal(await b, 'gone');
    for (let i = 0; i < 100 && (await gauges(base)).waiting; i++) await pause(5);
    assert.deepEqual(await gauges(base), { working: 1, waiting: 0 });
    working.abort();
    assert.equal(await a, 'gone');
    for (let i = 0; i < 100 && (await gauges(base)).working; i++) await pause(5);
    assert.deepEqual(await gauges(base), { working: 0, waiting: 0 });
    // And the server previews as before.
    const c = post(base, { request: transfer });
    await until(() => asked.length === 2);
    asked[1]();
    assert.equal((await c).status, 200);
  });
  // No limit, where the server is told so: twenty at once are all worked on.
  asked.length = 0;
  await serving({ deps: held, maxConcurrent: 0 }, async base => {
    const all = Array.from({ length: 20 }, () => post(base, { request: transfer }));
    await until(() => asked.length === 20);
    for (const answer of asked) answer();
    assert.deepEqual([...new Set((await Promise.all(all)).map(r => r.status))], [200]);
  });
});

test('A server told the names it answers to refuses a request made under another', async () => {
  // (fetch doesn't let a caller choose the Host header, as a browser doesn't: node's own client does.)
  const get = (port: number, host: string | undefined, path = '/v1/health') => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ port, host: '127.0.0.1', path, method: 'GET', ...(host !== undefined && { headers: { host } }), agent: false }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const seen: RequestLogEntry[] = [];
  await serving({ allowedHosts: LOOPBACK_HOSTS, metrics: true, samples: () => [], onRequest: e => seen.push(e) }, async (base, port) => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, 'localhost', `LOCALHOST.:${port}`, `[::1]:${port}`, '127.0.0.1']) assert.equal((await get(port, host)).status, 200, host);
    assert.equal((await post(base, { request: transfer })).status, 200);
    // A page whose name was made to resolve to this machine asks under that name: every route is refused it.
    for (const path of ['/v1/health', '/v1/metrics', '/v1/samples', '/v1/openapi.json', '/v1/nope']) {
      const refused = await get(port, `evil.example:${port}`, path);
      assert.equal(refused.status, 403, path);
      assert.deepEqual(JSON.parse(refused.body), { error: { code: 'FORBIDDEN_HOST', message: "This server doesn't answer to the name in the request's Host header. Whoever runs it sets the names it answers to (ALLOWED_HOSTS)." } });
    }
    for (const host of ['localhost.evil.example', '127.0.0.1.evil.example', 'evil.example:127.0.0.1', 'localhost:8787@evil.example', '[::2]']) assert.equal((await get(port, host)).status, 403, host);
    // A header that names none (one left out is the request's error to Node, a 400, before it is this server's to read).
    assert.match((await raw(port, write => write('GET /v1/health HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n'))).text, /^HTTP\/1\.1 403 [\s\S]*"FORBIDDEN_HOST"/);
    assert.match((await raw(port, write => write('GET /v1/health HTTP/1.1\r\nConnection: close\r\n\r\n'))).text, /^HTTP\/1\.1 400 /);
    await pause(20);
    assert.ok(seen.filter(e => e.status === 403).every(e => e.code === 'FORBIDDEN_HOST' && e.route === 'other'));
  });
  // Named otherwise, it answers to those; told nothing, to any.
  await serving({ allowedHosts: ['Preview.Example'] }, async (_base, port) => {
    assert.deepEqual([(await get(port, 'preview.example')).status, (await get(port, 'PREVIEW.example:443')).status, (await get(port, `127.0.0.1:${port}`)).status], [200, 200, 403]);
  });
  for (const allowedHosts of [undefined, []]) await serving({ allowedHosts }, async (_base, port) => assert.equal((await get(port, 'anything.example')).status, 200));
});

test('A body is JSON when its type is application/json, and no answer is left to be read as another type', async () => {
  await serving({ serveDemo: true }, async base => {
    const sent = (type: string | undefined, path = '/v1/preview') => fetch(`${base}${path}`, { method: 'POST', headers: type === undefined ? {} : { 'content-type': type }, body: path === '/v1/preview' ? JSON.stringify({ request: transfer }) : '{}' });
    for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/JSON;charset=UTF-8', ' application/json ']) assert.equal((await sent(type)).status, 200, type);
    // Types a page may send to any server without the browser asking first, with the words in them.
    for (const type of ['text/plain;charset=application/json', 'text/plain; application/json', 'multipart/form-data; boundary=application/json', 'application/jsonp', 'application/json-seq', 'text/application/json', 'application/x-www-form-urlencoded']) {
      for (const path of ['/v1/preview', '/v1/replay']) {
        const res = await sent(type, path);
        assert.equal(res.status, 415, `${type} to ${path}`);
        assert.equal((await res.json() as { error: { code: string } }).error.code, 'UNSUPPORTED_MEDIA_TYPE');
      }
    }
    for (const [path, init] of [['/v1/health', {}], ['/v1/openapi.json', {}], ['/v1/nope', {}], ['/demo/index.html', {}], ['/v1/preview', { method: 'POST' }], ['/v1/preview', { method: 'OPTIONS' }]] as const) {
      assert.equal((await fetch(`${base}${path}`, init)).headers.get('x-content-type-options'), 'nosniff', path);
    }
  });
});
