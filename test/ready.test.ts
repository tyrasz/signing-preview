// Whether a server should be sent requests, asked by status: GET /v1/ready.
//
// The health check says the process is up, and says it with 200 whatever else is so: a load balancer reads the
// status, not the body, so a server started without SIGNING_PREVIEW_MODE=live (which answers every request from
// mock data), one whose node for the chain it serves never answered, and one that was asked to stop a second ago,
// were all "healthy". (src/server.ts: the route and `readiness`; src/cli.ts: the command's.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { chainChecked } from '../src/node-chain.ts';
import { createPreviewServer, openApiDocument, readiness, type NotReady, type ReadyAsked, type ServerOptions } from '../src/server.ts';
import type { RequestLogEntry } from '../src/request-log.ts';
import { mockDeps } from './helpers.ts';

const ETH = 'https://eth.node.test/rpc', ARB = 'https://arb.node.test/rpc', BASE = 'https://base.node.test/rpc', OP = 'https://op.node.test/rpc';

/** A server with `options`, and what its readiness check answers to a query: the status and the body. */
async function serving(options: Partial<ServerOptions>, run: (ask: (query?: string) => Promise<{ status: number; body: { status?: string; why?: NotReady[]; error?: { code: string; message: string } }; headers: Headers }>, base: string, server: ReturnType<typeof createPreviewServer>) => Promise<void>) {
  const server = createPreviewServer({ deps: mockDeps(), ...options });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(async (query = '') => {
      const res = await fetch(`${base}/v1/ready${query}`);
      return { status: res.status, body: await res.json(), headers: res.headers };
    }, base, server);
  } finally { server.close(); server.closeAllConnections(); }
}
/** A fetch that answers as nodes do: each URL's chain, or an Error for one that doesn't answer (a function, for one that changes). */
function nodes(chains: Record<string, number | (() => number | Error)>) {
  let asked = 0;
  const fetchImpl = (async (input: unknown, init?: { body?: string }) => {
    const q = JSON.parse(init?.body ?? '{}') as { method?: string; id?: number };
    asked++;
    const chain = chains[String(input)], now = typeof chain === 'function' ? chain() : chain;
    if (now instanceof Error) throw now;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: `0x${now.toString(16)}` }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, asked: () => asked };
}

test('Ready is said by status: 200, or 503 with why, and a check that is mistyped is refused rather than passed', async () => {
  // A server that was given nothing to say is ready while it listens.
  await serving({}, async (ask, base) => {
    const ready = await ask();
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.body, { status: 'ready' });
    assert.equal(ready.headers.get('cache-control'), 'no-store');
    assert.match(ready.headers.get('content-type') ?? '', /^application\/json/);
    // Of what a check asks it says what it was built with: a node for a chain (the mock's is HyperEVM's), and
    // nothing of its data, which it wasn't told.
    assert.equal((await ask('?chains=999')).status, 200);
    const none = await ask('?chains=999,1');
    assert.equal(none.status, 503);
    assert.deepEqual(none.body, { status: 'not_ready', why: [{ code: 'no_node', chainId: 1, message: 'No node is configured for Ethereum (chain 1).' }], error: { code: 'NOT_READY', message: 'Not ready: No node is configured for Ethereum (chain 1).' } });
    assert.equal(none.headers.get('cache-control'), 'no-store');
    const data = await ask('?data=live');
    assert.equal(data.status, 503);
    assert.deepEqual(data.body.why, [{ code: 'data', message: "The check asks for live data, and this server doesn't say what its previews are made from." }]);

    // A check that asks for what the route doesn't take is not a check that passed.
    for (const query of ['?data=Live', '?data=', '?data=live&data=live', '?chain=1', '?chains=', '?chains=1,,2', '?chains=0', '?chains=01', '?chains=1e3', '?chains=-1', '?chains=1%202', '?chains=0x1', '?live', '?data=live&x=1', `?chains=${Array.from({ length: 33 }, (_, i) => i + 1).join(',')}`, '?chains=1234567890123456']) {
      const refused = await ask(query);
      assert.equal(refused.status, 400, query);
      assert.equal(refused.body.error?.code, 'INVALID_REQUEST', query);
      assert.equal(refused.body.status, undefined, query);
    }
    assert.equal((await ask('?chains=999,999&data=mock')).status, 503);
    // GET only, as the health check is.
    assert.equal((await fetch(`${base}/v1/ready`, { method: 'POST' })).status, 404);
  });
  // What the demo page is told its previews are made from is what the server was told.
  await serving({ demoData: 'live' }, async ask => {
    assert.equal((await ask('?data=live')).status, 200);
    assert.equal((await ask('?data=mock')).status, 503);
  });
});

test('Readiness as the command has it: its data, each asked chain\'s node, and whether it was asked to stop', async () => {
  let base: number | Error = new Error('connect ECONNREFUSED'), stopping = false;
  const net = nodes({ [ETH]: 1, [ARB]: 10, [BASE]: () => base });
  const stand = chainChecked({ 1: ETH, 42161: ARB, 8453: BASE, 10: OP }, net.fetchImpl);
  // (Ethereum's node says it is Ethereum's, Arbitrum's that it is on another chain, Base's doesn't answer, and OP
  // Mainnet's hasn't been asked.)
  await Promise.all([ETH, ARB, BASE].map(url => stand.fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) }).catch(() => undefined)));
  assert.deepEqual(stand.states(), { 1: 'ok', 10: 'unchecked', 8453: 'unreachable', 42161: 'wrong_chain' });
  const entries: RequestLogEntry[] = [];
  const checks: ReadyAsked[] = [];
  const ready = readiness({ data: 'live', nodes: stand, stopping: () => stopping, askAgainMs: 300 });
  await serving({ ready: asked => { checks.push(asked); return ready(asked); }, onRequest: e => entries.push(e), metrics: true, allowedHosts: ['127.0.0.1', 'preview.example'] }, async (ask, at) => {
    // Nothing asked: it is ready, whatever its nodes. A node's failure is every instance's at once.
    assert.equal((await ask()).status, 200);
    assert.deepEqual(checks, [{}]);
    assert.equal((await ask('?data=live&chains=1')).status, 200);
    assert.deepEqual(checks[1], { data: 'live', chains: [1] });
    const mock = await ask('?data=mock');
    assert.equal(mock.status, 503);
    assert.deepEqual(mock.body.why, [{ code: 'data', message: 'The check asks for mock data, and this server answers with live data.' }]);

    // Each chain asked for has a node that said it is that chain's, or the server is not ready, by chain.
    const asked = net.asked();
    const chains = await ask('?chains=1,42161,8453,10,137,31337');
    assert.equal(chains.status, 503);
    assert.deepEqual(chains.body.why, [
      { code: 'node_wrong_chain', chainId: 42161, message: 'The node configured for Arbitrum One (chain 42161) says it is on another chain: nothing is read from it.' },
      { code: 'node_unreachable', chainId: 8453, message: "The node for Base (chain 8453) didn't say which chain it is on when last asked." },
      { code: 'node_unchecked', chainId: 10, message: "The node for OP Mainnet (chain 10) hasn't been asked which chain it is on yet." },
      { code: 'no_node', chainId: 137, message: 'No node is configured for Polygon (chain 137).' },
      { code: 'no_node', chainId: 31337, message: 'No node is configured for chain 31337.' },
    ]);
    assert.equal(chains.body.error?.code, 'NOT_READY');
    assert.match(chains.body.error?.message ?? '', /^Not ready: The node configured for Arbitrum One .* No node is configured for chain 31337\.$/);
    assert.doesNotMatch(JSON.stringify(chains.body), /node\.test/);

    // The nodes that hadn't answered are asked again from the check (a server out of rotation is sent no preview
    // that would), once for checks that come together; one on another chain is not asked again.
    await ask('?chains=8453');
    await ask('?chains=8453,10');
    await new Promise(r => setTimeout(r, 50));
    assert.equal(net.asked() - asked, 2);
    assert.equal(stand.states()[10], 'unreachable');
    assert.equal((await ask('?chains=8453')).status, 503);
    // Base's node answers now: the next check that asks again finds it, and the one after says ready.
    base = 8453;
    await new Promise(r => setTimeout(r, 320));
    assert.equal((await ask('?chains=8453')).status, 503);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(stand.states()[8453], 'ok');
    assert.equal((await ask('?chains=1,8453&data=live')).status, 200);

    // Asked to stop, it is not ready, whatever the check asks.
    stopping = true;
    for (const query of ['', '?data=live', '?chains=1']) {
      const stopped = await ask(query);
      assert.equal(stopped.status, 503, query);
      assert.deepEqual(stopped.body.why, [{ code: 'stopping', message: 'The server was asked to stop: it finishes the requests it has, and should be sent no more.' }]);
    }
    stopping = false;

    // It answers to the names the server answers to, as every route does, and it is recorded and counted as one.
    assert.equal(await new Promise<number>((resolve, reject) => { const req = httpRequest(`${at}/v1/ready`, { headers: { host: 'evil.example' }, agent: false }, res => { res.resume(); resolve(res.statusCode ?? 0); }); req.on('error', reject); req.end(); }), 403);
    await new Promise(r => setTimeout(r, 30));
    const mine = entries.filter(e => e.route === 'ready');
    assert.ok(mine.length >= 10);
    assert.deepEqual(mine[0], { ...mine[0], route: 'ready', httpMethod: 'GET', status: 200 });
    assert.equal(mine[0].code, undefined);
    assert.deepEqual(mine.find(e => e.status === 503), { ...mine.find(e => e.status === 503)!, route: 'ready', status: 503, code: 'NOT_READY' });
    const counts = await (await fetch(`${at}/v1/metrics`)).text();
    assert.match(counts, /signing_preview_requests_total\{route="ready",status="200"\} \d+/);
    assert.match(counts, /signing_preview_requests_total\{route="ready",status="503",code="NOT_READY"\} \d+/);
  });
});

test('A server that has stopped listening is not ready, whoever stopped it, and a check that fails is the server\'s error', async () => {
  let release: () => void = () => undefined;
  const held = new Promise<void>(r => { release = r; });
  await serving({ ready: async () => { await held; return []; } }, async (ask, _base, server) => {
    const asked = ask();
    await new Promise(r => setTimeout(r, 30));
    server.close();
    release();
    const answer = await asked;
    assert.equal(answer.status, 503);
    assert.deepEqual(answer.body.why?.map(w => w.code), ['stopping']);
  });
  await serving({ ready: () => { throw new Error('the check itself failed'); } }, async ask => {
    const failed = await ask();
    assert.equal(failed.status, 500);
    assert.equal(failed.body.error?.code, 'INTERNAL');
    assert.doesNotMatch(JSON.stringify(failed.body), /check itself/);
  });
});

test('The API description has the readiness check as the server answers it', async () => {
  const get = (openApiDocument() as { paths: Record<string, { get: { operationId: string; parameters: { name: string; in: string }[]; responses: Record<string, unknown> } }> }).paths['/v1/ready'].get;
  assert.equal(get.operationId, 'ready');
  assert.deepEqual(get.parameters.map(p => `${p.in}:${p.name}`), ['query:data', 'query:chains']);
  assert.deepEqual(Object.keys(get.responses).sort(), ['200', '400', '403', '503']);
});

/** The command, started with `env`: what it wrote and how it ended, or the running process once it listens. */
function command(env: Record<string, string>) {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const child = spawn(process.execPath, [cli], { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', NODE_NO_WARNINGS: '1', HOST: '127.0.0.1', SIGNING_PREVIEW_FORK_CACHE: 'off', SIGNING_PREVIEW_PRICES: 'off', SIGNING_PREVIEW_OFFLINE_LOOKUPS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const said = { out: '', err: '' };
  child.stdout.on('data', d => { said.out += String(d); });
  child.stderr.on('data', d => { said.err += String(d); });
  const ended = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));
  const listening = async () => { for (let i = 0; i < 2_000 && !said.out.includes('\n') && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 10)); assert.ok(said.out.includes('\n'), `listening: ${said.out} ${said.err}`); };
  return { child, said, ended, listening };
}
/** A node of our own to point the command at: it says it is on `chainId` while `up`, and hangs up otherwise. */
async function node(chainId: number) {
  const state = { up: true, asked: 0 };
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', d => { text += String(d); });
    req.on('end', () => {
      state.asked++;
      if (!state.up) return void res.destroy();
      const q = JSON.parse(text) as { id: number; method: string };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: q.id, ...(q.method === 'eth_chainId' ? { result: `0x${chainId.toString(16)}` } : { error: { code: -32601, message: 'no such method' } }) }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state, close: () => { server.close(); server.closeAllConnections(); } };
}
const port = () => String(20_000 + Math.floor(Math.random() * 20_000));
const status = async (at: string, query = '') => { const res = await fetch(`http://127.0.0.1:${at}/v1/ready${query}`); return { status: res.status, why: ((await res.json()) as { why?: NotReady[] }).why?.map(w => w.code) }; };

test('The command says whether it is ready: for the data and the chains a check asks for, and not once it is asked to stop', async () => {
  const mainnet = await node(1), baseNode = await node(8453);
  baseNode.state.up = false;
  const at = port();
  const live = command({ PORT: at, SIGNING_PREVIEW_MODE: 'live', ETHEREUM_RPC_URL: mainnet.url, BASE_RPC_URL: baseNode.url });
  try {
    await live.listening();
    assert.deepEqual(await status(at), { status: 200, why: undefined });
    assert.deepEqual(await status(at, '?data=live&chains=1'), { status: 200, why: undefined });
    assert.deepEqual(await status(at, '?data=mock'), { status: 503, why: ['data'] });
    assert.deepEqual(await status(at, '?chains=10'), { status: 503, why: ['no_node'] });
    assert.equal((await status(at, '?data=Live')).status, 400);
    // Base's node didn't answer at start. It does now, and nothing has asked it since: no preview comes to a server
    // that isn't ready. The check that finds it not ready asks it again, and the next says ready.
    baseNode.state.up = true;
    assert.deepEqual(await status(at, '?chains=1,8453'), { status: 503, why: ['node_unreachable'] });
    let now = await status(at, '?chains=1,8453');
    for (let i = 0; i < 100 && now.status !== 200; i++) { await new Promise(r => setTimeout(r, 20)); now = await status(at, '?chains=1,8453'); }
    assert.deepEqual(now, { status: 200, why: undefined });
    // Asked to stop with no time to drain, it stops as it did.
    live.child.kill('SIGTERM');
    assert.equal(await live.ended, 0);
  } finally { live.child.kill('SIGKILL'); mainnet.close(); baseNode.close(); }

  // Mock data is ready as what it is, and not as live data: the check a deployment of real previews asks.
  const mock = command({ PORT: at, SIGNING_PREVIEW_DRAIN_MS: ' 1200 ', SIGNING_PREVIEW_LOG: 'json' });
  try {
    await mock.listening();
    assert.equal((JSON.parse(mock.said.out.split('\n')[0]) as { drainMs?: number }).drainMs, 1200);
    assert.deepEqual(await status(at), { status: 200, why: undefined });
    assert.deepEqual(await status(at, '?data=mock'), { status: 200, why: undefined });
    assert.deepEqual(await status(at, '?data=live'), { status: 503, why: ['data'] });
    assert.deepEqual(await status(at, '?chains=1'), { status: 503, why: ['no_node'] });
    // Asked to stop with time to drain: it says it is not ready at once, and goes on answering for that time (new
    // connections too), so that what is in front of it has stopped sending before it stops listening.
    const asked = Date.now();
    mock.child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(await status(at), { status: 503, why: ['stopping'] });
    assert.deepEqual(await status(at, '?data=live'), { status: 503, why: ['stopping', 'data'] });
    const health = await fetch(`http://127.0.0.1:${at}/v1/health`, { headers: { connection: 'close' } });
    assert.equal(health.status, 200);
    const preview = await fetch(`http://127.0.0.1:${at}/v1/preview`, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ request: { method: 'personal_sign', params: ['0x68656c6c6f', `0x${'a1'.repeat(20)}`] } }) });
    assert.equal(preview.status, 200);
    assert.equal(mock.child.exitCode, null);
    assert.equal(await mock.ended, 0);
    assert.ok(Date.now() - asked >= 1_100, `stopped after ${Date.now() - asked} ms`);
    await assert.rejects(fetch(`http://127.0.0.1:${at}/v1/health`));
  } finally { mock.child.kill('SIGKILL'); await mock.ended; }

  // A time to drain that isn't one is refused at start.
  for (const bad of ['soon', '-1', '1.5', '600001', '1e3']) {
    const refused = command({ PORT: at, SIGNING_PREVIEW_DRAIN_MS: bad });
    assert.equal(await refused.ended, 78, bad);
    assert.equal(refused.said.err, `signing-preview: SIGNING_PREVIEW_DRAIN_MS must be a time in milliseconds, ten minutes at most (it is ${JSON.stringify(bad)})\n`);
  }
});
