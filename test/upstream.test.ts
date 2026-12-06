// What a failing node's words reach a caller as. A preview's `simulation.error`, a replay's error and the server's
// own 500 carried an error's text as it was thrown, and a failure says where it happened: the node's URL with its
// key, the backend a gateway lost, an address inside the operator's network. Anyone who can ask for a preview read
// those. (src/upstream.ts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { answered, unsaid, withheld, withhold } from '../src/upstream.ts';
import { JsonRpcClient } from '../src/rpc.ts';
import { RpcSimulator } from '../src/simulation.ts';
import { ForkSimulator } from '../src/fork-simulator.ts';
import { createPreviewServer, liveDependencies } from '../src/server.ts';

const KEY = 'RPCSECRETKEY0123456789abcdef', NODE = `https://rpc-eth.test/v2/${KEY}`;
const ME = `0x${'a1'.repeat(20)}`, TOKEN = `0x${'c3'.repeat(20)}`, SPENDER = `0x${'b2'.repeat(20)}`;
const MARKS = /RPCSECRETKEY|rpc-eth\.test|10\.1\.2\.3|internal\.corp|8545|hunter2|ETHERSCANSECRET/;

test('A chain\'s own words for a failure are kept as they are', () => {
  withhold(NODE);
  for (const said of [
    'execution reverted: ERC20: transfer amount exceeds balance',
    'execution reverted: SafeMath.sub: underflow',
    `insufficient funds for gas * price + value: address ${ME} have 1 want 21000000000000`,
    'nonce too low: next nonce 5, tx nonce 3',
    'max fee per gas less than block base fee: address 0xA1a1A1A1a1a1A1A1a1A1a1a1a1a1A1a1A1a1a1A1, maxFeePerGas: 1, baseFee: 22000000000',
    'missing trie node 4b2f (path ) state 0x9c1d is not available',
    'historical state 0x5f0c9b1b not available',
    'gas required exceeds allowance (30000000)',
    'RPC HTTP 429: Too Many Requests',
    'eth_call: rate limited',
    'header not found',
    'transaction DA footprint exceeds available block DA footprint: 1.25 of 0.8',
    `No transaction 0x${'ab'.repeat(32)} on Ethereum.`,
    'the simulation needed more than 1200 ms',
    'AA23 reverted: version 1.4.1 is not supported',
    'block 23,104,551: 3 of 4 calls ran',
  ]) assert.equal(withheld(said), said);
});

test('Where a service is, and what it is asked with, are taken out of what a failure says', () => {
  withhold(NODE, 'https://user:hunter2@node.internal.corp/rpc?apikey=Zx81Zx81Zx81', 'ETHERSCANSECRET42', 'geth');
  const out = (said: string) => { const safe = withheld(said); assert.doesNotMatch(safe, MARKS, said); assert.doesNotMatch(safe, /Zx81|user:/, said); assert.equal(withheld(safe), safe, 'read twice'); return safe; };
  // The four a caller was answered with.
  assert.equal(out(`invalid API key in ${NODE} (upstream 10.1.2.3:8545)`), 'invalid API key in (withheld) (upstream (withheld))');
  assert.equal(out(`backend eth-node-7.internal.corp:8545 unreachable for key ${KEY}`), 'backend (withheld) unreachable for key (withheld)');
  assert.equal(out(`Failed to parse URL from rpc-eth.test/v2/${KEY}`), "the service's URL isn't one that can be asked");
  assert.equal(out('connect ECONNREFUSED 10.1.2.3:8545'), 'connect ECONNREFUSED (withheld)');
  // A URL of any scheme, an address of either kind, the name a lookup failed on, and each part of a configured URL.
  assert.equal(out('dial tcp 10.1.2.3:8545: connect: connection refused'), 'dial tcp (withheld): connect: connection refused');
  assert.equal(out('getaddrinfo ENOTFOUND node.internal.corp'), 'getaddrinfo ENOTFOUND (withheld)');
  assert.equal(out('connect ECONNREFUSED ::1:8545'), 'connect ECONNREFUSED (withheld)');
  assert.equal(out('upstream [fd00::1:2]:8545 timed out, tried wss://node.internal.corp/ws'), 'upstream (withheld) timed out, tried (withheld)');
  assert.equal(out('401 for user hunter2 with apikey Zx81Zx81Zx81 at NODE.INTERNAL.CORP'), '401 for user (withheld) with apikey (withheld) at (withheld)');
  assert.equal(out('lookup geth on 10.1.2.3:53: no such host'), 'lookup (withheld) on (withheld): no such host');
  assert.equal(out('bad key ETHERSCANSECRET42'), 'bad key (withheld)');
  // A route's name in a URL is not a key: a chain's word that happens to be one stays.
  withhold('https://lb.example.org/ethereum/mainnet?network=ethereum');
  assert.equal(withheld('ethereum mainnet: header not found'), 'ethereum mainnet: header not found');
  // A page of a gateway's HTML is not kept whole.
  assert.ok(withheld('x'.repeat(5000)).length <= 1001);
  // An error is the same error, with its name and fields; a JSON-RPC answer, or a batch of them, is the same answer.
  const error = Object.assign(new TypeError(`fetch failed for ${NODE}`), { code: 'E_TEST' });
  assert.equal(unsaid(error), error);
  assert.deepEqual([error.name, error.message, error.code], ['TypeError', 'fetch failed for (withheld)', 'E_TEST']);
  assert.equal(unsaid('not an error'), 'not an error');
  assert.deepEqual(answered({ id: 1, error: { code: -32000, message: `no backend at 10.1.2.3:8545`, data: '0x08c379a0' } }), { id: 1, error: { code: -32000, message: 'no backend at (withheld)', data: '0x08c379a0' } });
  assert.deepEqual(answered([{ id: 0, result: '0x1' }, { id: 1, error: { message: `see ${NODE}` } }, null]), [{ id: 0, result: '0x1' }, { id: 1, error: { message: 'see (withheld)' } }, null]);
  assert.equal(answered(undefined), undefined);
});

test('Each client that asks a node reads its failures so', async () => {
  const failing = (how: 'throw' | 'http' | 'rpc' | 'page'): typeof fetch => (async (_url: unknown, init?: { body?: string }) => {
    if (how === 'throw') throw new Error('connect ECONNREFUSED 10.1.2.3:8545');
    if (how === 'http') return new Response(JSON.stringify({ error: { message: `invalid API key in ${NODE}` } }), { status: 401 });
    if (how === 'page') return new Response(`<html>upstream ${NODE} timed out</html>`, { status: 200 });
    const asked = JSON.parse(init!.body!) as { id: number } | { id: number }[];
    const one = (id: number) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: `backend eth-node-7.internal.corp:8545 unreachable for key ${KEY}` } });
    return new Response(JSON.stringify(Array.isArray(asked) ? asked.map(a => one(a.id)) : one(asked.id)), { status: 200 });
  }) as typeof fetch;
  const said = async (run: () => Promise<unknown>) => { try { await run(); } catch (e) { return (e as Error).message; } return assert.fail('answered'); };
  const call = { chainId: 1, from: ME, to: TOKEN, data: '0x', value: 0n };
  for (const how of ['throw', 'http', 'rpc', 'page'] as const) {
    const fetchImpl = failing(how);
    const texts = [
      await said(() => new JsonRpcClient({ 1: NODE }, { fetchImpl, retries: 0 }).call(1, 'eth_chainId', [])),
      await said(() => new RpcSimulator({ 1: NODE }, { fetchImpl }).simulate(call)),
      await said(() => new ForkSimulator({ 1: NODE }, { fetchImpl, timeoutMs: 1500 }).simulateBatch([call])),
    ];
    for (const text of texts) assert.doesNotMatch(text, MARKS, `${how}: ${text}`);
    // (And they still say what failed.)
    if (how === 'throw') assert.match(texts[0], /ECONNREFUSED \(withheld\)/);
    if (how === 'http') assert.deepEqual(texts.slice(0, 2), ['eth_chainId: HTTP 401', 'RPC HTTP 401: invalid API key in (withheld)']);
    if (how === 'rpc') assert.equal(texts[0], 'eth_chainId: backend (withheld) unreachable for key (withheld)');
  }
  // A URL given without its scheme is one fetch can't ask, and quotes whole.
  const bare = `rpc-eth.test/v2/${KEY}`;
  assert.equal(await said(() => new JsonRpcClient({ 1: bare }, { retries: 0 }).call(1, 'eth_chainId', [])), "the service's URL isn't one that can be asked");
});

test('A preview, a replay and the server\'s own error say nothing of where a node is', async () => {
  const real = globalThis.fetch;
  let mode: 'http' | 'rpc' | 'throw' = 'http';
  // (liveDependencies builds its clients on the fetch there is: every service it asks is this one.)
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = String(typeof input === 'string' ? input : (input as { url: string }).url);
    if (url.startsWith('http://127.0.0.1')) return real(input as never, init as never);
    if (!url.includes('rpc-eth.test')) return new Response('{}', { status: 404 });
    if (mode === 'http') return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: `invalid API key in ${url} (upstream 10.1.2.3:8545)` } }), { status: 401 });
    if (mode === 'throw') throw Object.assign(new TypeError(`fetch failed: connect ECONNREFUSED 10.1.2.3:8545 (${url})`), { cause: Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:8545'), { code: 'ECONNREFUSED' }) });
    const asked = JSON.parse(init!.body!) as { id: number } | { id: number }[];
    const one = (id: number) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: `backend eth-node-7.internal.corp:8545 unreachable for key ${KEY}` } });
    return new Response(JSON.stringify(Array.isArray(asked) ? asked.map(a => one(a.id)) : one(asked.id)), { status: 200 });
  }) as typeof fetch;
  const thrown: unknown[] = [];
  const server = createPreviewServer({
    deps: liveDependencies({ ETHEREUM_RPC_URL: NODE, ETHERSCAN_API_KEY: 'ETHERSCANSECRET42', SIGNING_PREVIEW_PRICES: 'off' }), previewTimeoutMs: 6000, replayTimeoutMs: 6000,
    samples: () => { throw new Error(`no samples: ${NODE} answered 401`); }, onError: e => thrown.push(e),
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => { const res = await real(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, text: await res.text() }; };
  const approve = { method: 'eth_sendTransaction', params: [{ from: ME, to: TOKEN, data: `0x095ea7b3${SPENDER.slice(2).padStart(64, '0')}${'05'.padStart(64, '0')}`, chainId: '0x1' }] };
  try {
    for (mode of ['http', 'rpc', 'throw'] as const) {
      const preview = await post('/v1/preview', { request: approve, context: { trace: true } });
      assert.equal(preview.status, 200, `${mode}: ${preview.text.slice(0, 300)}`);
      assert.doesNotMatch(preview.text, MARKS, `${mode}: preview`);
      // (The failure is still told: the simulation didn't run, and why in the node's words.)
      const p = JSON.parse(preview.text) as { simulation?: { status: string; error?: string }; warnings: { code: string }[] };
      assert.equal(p.simulation?.status, 'unavailable', mode);
      assert.ok(p.warnings.some(w => w.code === 'simulation_unavailable'), mode);
      if (mode === 'rpc') assert.match(p.simulation?.error ?? '', /backend \(withheld\) unreachable for key \(withheld\)/);
      const batch = await post('/v1/preview', { request: { method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x1', from: ME, calls: [{ to: TOKEN, data: approve.params[0].data }, { to: TOKEN, data: approve.params[0].data }] }] } });
      assert.equal(batch.status, 200, `${mode}: ${batch.text.slice(0, 300)}`);
      assert.doesNotMatch(batch.text, MARKS, `${mode}: batch`);
      const replay = await post('/v1/replay', { chainId: 1, hash: `0x${'ab'.repeat(32)}`, trace: true });
      assert.equal(replay.status, 503, `${mode}: ${replay.text.slice(0, 300)}`);
      assert.doesNotMatch(replay.text, MARKS, `${mode}: replay`);
      assert.match((JSON.parse(replay.text) as { error: { message: string } }).error.message, /^Ethereum's node didn't answer eth_getTransactionByHash: /);
    }
    // The server's own failure names the request, and tells its operator the rest.
    const broken = await real(`${base}/v1/samples`);
    const body = await broken.json() as { error: { code: string; message: string } };
    assert.deepEqual([broken.status, body.error.code, body.error.message], [500, 'INTERNAL', `Internal error (request ${broken.headers.get('x-request-id')})`]);
    assert.equal(thrown.length, 1);
    assert.match((thrown[0] as Error).message, /rpc-eth\.test/);
  } finally { globalThis.fetch = real; server.close(); server.closeAllConnections(); }
});
