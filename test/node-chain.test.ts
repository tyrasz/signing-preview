// What the previewer is started with is checked before it is believed. A node's URL was taken as its chain's on the
// variable's word: Sepolia's node set as Ethereum's made every Ethereum preview out of Sepolia's state, with nothing
// said. Live mode with no node at all, a mode's name mistyped (which served mock data), and a health check that
// said "ok" of all of them, were the same kind of thing. (src/node-chain.ts, liveSetup in src/server.ts, src/cli.ts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chainChecked, WrongChain } from '../src/node-chain.ts';
import { createPreviewServer, liveSetup, packageVersion } from '../src/server.ts';
import { previewRequest } from '../src/preview.ts';
import { mockDeps, NOW } from './helpers.ts';

const VERSION = packageVersion();

const ETH = 'https://eth.node.test/rpc', ARB = 'https://arb.node.test/rpc';
const ME = `0x${'a1'.repeat(20)}`, USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', TO = `0x${'b2'.repeat(20)}`;
const transfer = { method: 'eth_sendTransaction', params: [{ from: ME, to: USDC, data: `0xa9059cbb${TO.slice(2).padStart(64, '0')}${(10n ** 12n).toString(16).padStart(64, '0')}`, chainId: '0x1' }] };

/** A fetch that answers as nodes do: `chains` says which chain each URL's node is on (a function, for one that changes its mind). */
function nodes(chains: Record<string, number | (() => number | Response | Error)>) {
  const asked: { url: string; method: string }[] = [];
  const fetchImpl = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input), body = JSON.parse(init?.body ?? '{}') as { method?: string; id?: number } | { method?: string; id?: number }[];
    const one = Array.isArray(body) ? body[0] : body;
    asked.push({ url, method: one?.method ?? '' });
    const chain = chains[url];
    if (chain === undefined) return new Response('{}', { status: 404 });
    const now = typeof chain === 'function' ? chain() : chain;
    if (now instanceof Error) throw now;
    if (now instanceof Response) return now;
    const answer = (q: { method?: string; id?: number }) => ({ jsonrpc: '2.0', id: q.id, ...(q.method === 'eth_chainId' ? { result: `0x${now.toString(16)}` } : { error: { code: -32601, message: `the method ${q.method} does not exist` } }) });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, asked, count: (method: string, url?: string) => asked.filter(a => a.method === method && (!url || a.url === url)).length };
}
const call = (f: typeof fetch, url: string, method = 'eth_blockNumber') => f(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: [] }) });
const failure = async (run: () => Promise<unknown>) => { try { await run(); } catch (e) { return e as Error; } return assert.fail('answered'); };

test('A node is asked which chain it is on once, before the first thing read from it', async () => {
  const net = nodes({ [ETH]: 1, [ARB]: 42161 });
  const checked = chainChecked({ 1: ETH, 42161: ARB }, net.fetchImpl);
  assert.deepEqual(checked.states(), { 1: 'unchecked', 42161: 'unchecked' });
  // Ten requests at once are one question.
  await Promise.all(Array.from({ length: 10 }, () => call(checked.fetch, ETH)));
  assert.deepEqual([net.count('eth_chainId', ETH), net.count('eth_blockNumber', ETH), net.count('eth_chainId', ARB)], [1, 10, 0]);
  assert.deepEqual(checked.states(), { 1: 'ok', 42161: 'unchecked' });
  await call(checked.fetch, ETH);
  assert.equal(net.count('eth_chainId', ETH), 1);
  // A URL that is no configured node's is not asked anything of the kind.
  await call(checked.fetch, 'https://api.hyperliquid.test/info', 'meta');
  assert.equal(net.count('eth_chainId'), 1);
  // check() asks the rest.
  assert.deepEqual(await checked.check(), [{ chainId: 1, state: 'ok' }, { chainId: 42161, state: 'ok' }]);
  assert.deepEqual([net.count('eth_chainId', ETH), net.count('eth_chainId', ARB)], [1, 1]);
});

test('A node on another chain than it was configured as is not read from', async () => {
  // Sepolia's node, set as Ethereum's.
  const net = nodes({ [ETH]: 11155111, [ARB]: 42161 });
  const checked = chainChecked({ 1: ETH, 42161: ARB }, net.fetchImpl);
  const first = await failure(() => call(checked.fetch, ETH));
  assert.ok(first instanceof WrongChain);
  assert.deepEqual([first.name, first.configured, first.answered], ['WrongChain', 1, 11155111]);
  assert.equal(first.message, 'the node configured for Ethereum (chain 1) says it is on Ethereum Sepolia (chain 11155111): nothing is read from it');
  // Nothing was asked of it but its chain, and it isn't asked again: it stays wrong.
  assert.equal((await failure(() => call(checked.fetch, ETH))).name, 'WrongChain');
  assert.deepEqual([net.count('eth_chainId', ETH), net.count('eth_blockNumber', ETH)], [1, 0]);
  // The other chain's node is its own.
  assert.equal((await call(checked.fetch, ARB)).status, 200);
  assert.deepEqual(checked.states(), { 1: 'wrong_chain', 42161: 'ok' });
  assert.deepEqual(await checked.check(), [{ chainId: 1, state: 'wrong_chain', error: first.message }, { chainId: 42161, state: 'ok' }]);
  // A chain the previewer has no name for is said by its number.
  const other = await failure(() => call(chainChecked({ 1: ETH }, nodes({ [ETH]: 31337 }).fetchImpl).fetch, ETH));
  assert.equal(other.message, 'the node configured for Ethereum (chain 1) says it is on chain 31337: nothing is read from it');
  // One URL for two chains is refused as it is given.
  assert.throws(() => chainChecked({ 1: ETH, 11155111: ETH }, net.fetchImpl), /^Error: Ethereum and Ethereum Sepolia are configured with the same node: each chain needs its own$/);
});

test('A node that doesn\'t say is asked again by the next request, and read from once it has', async () => {
  let now: number | Response | Error = new Error('connect ECONNREFUSED 10.1.2.3:8545');
  const net = nodes({ [ETH]: () => now });
  const checked = chainChecked({ 1: ETH }, net.fetchImpl);
  // (Its failure is the request's, without where the node is: src/upstream.ts.)
  assert.equal((await failure(() => call(checked.fetch, ETH))).message, 'connect ECONNREFUSED (withheld)');
  assert.deepEqual(checked.states(), { 1: 'unreachable' });
  now = new Response('<html>bad gateway</html>', { status: 200 });
  assert.match((await failure(() => call(checked.fetch, ETH))).message, /not valid JSON/);
  now = new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'mainnet' }), { status: 200 });
  assert.equal((await failure(() => call(checked.fetch, ETH))).message, 'eth_chainId: the node gave no chain ID');
  now = new Response('{}', { status: 401 });
  assert.equal((await failure(() => call(checked.fetch, ETH))).message, 'eth_chainId: HTTP 401');
  assert.deepEqual([net.count('eth_chainId'), net.count('eth_blockNumber')], [4, 0]);
  // A rate limit is waited out, twice, and said as one.
  now = new Response('{}', { status: 429 });
  assert.equal((await failure(() => call(checked.fetch, ETH))).message, 'eth_chainId: HTTP 429');
  assert.equal(net.count('eth_chainId'), 7);
  let left = 2;
  net.asked.length = 0;
  const flaky = chainChecked({ 1: ETH }, nodes({ [ETH]: () => (left-- > 0 ? new Response('{}', { status: 503 }) : 1) }).fetchImpl);
  assert.equal((await call(flaky.fetch, ETH)).status, 200);
  // Then it answers, and is read from.
  now = 1;
  assert.equal((await call(checked.fetch, ETH)).status, 200);
  assert.deepEqual(checked.states(), { 1: 'ok' });
});

test('Live mode refuses a URL that isn\'t one, by its variable\'s name', () => {
  for (const value of ['eth-mainnet.example/v2/SECRETKEY0123456789', 'ws://eth.example/ws', 'localhost:8545', '//eth.example']) {
    assert.throws(() => liveSetup({ ETHEREUM_RPC_URL: value }), (e: Error) => {
      assert.equal(e.message, "ETHEREUM_RPC_URL isn't an http(s) URL (it must start with https:// or http://)");
      return true;
    }, value);
  }
  // Empty is unset, as an unset secret is; spaces round one are not part of it.
  const { deps, nodes: stand } = liveSetup({ ETHEREUM_RPC_URL: '', ARBITRUM_RPC_URL: `  ${ARB}\r\n`, SIGNING_PREVIEW_PRICES: 'off' });
  assert.deepEqual(stand.states(), { 42161: 'unchecked' });
  assert.deepEqual([deps.simulator!.covers!(42161), deps.simulator!.covers!(1)], [true, false]);
});

test('Sepolia\'s node set as Ethereum\'s: an Ethereum preview is not made of it, and says so', async () => {
  const net = nodes({ [ETH]: 11155111 });
  const { deps, nodes: stand } = liveSetup({ ETHEREUM_RPC_URL: ETH, SIGNING_PREVIEW_PRICES: 'off', SIGNING_PREVIEW_OFFLINE_LOOKUPS: '1' }, { fetchImpl: net.fetchImpl });
  const p = await previewRequest(transfer as never, { now: NOW, account: ME }, deps);
  assert.equal(p.simulation?.status, 'unavailable');
  assert.equal(p.simulation?.error, 'the node configured for Ethereum (chain 1) says it is on Ethereum Sepolia (chain 11155111): nothing is read from it');
  const warning = p.warnings.find(w => w.code === 'simulation_unavailable');
  assert.equal(warning?.severity, 'caution');
  assert.match(warning?.message ?? '', /could not be simulated.* The node this previewer was given for Ethereum is on another chain, so nothing is read from it: that is the previewer's configuration to fix\.$/);
  // The request is still read as what it says (USDC is known by its address), and nothing was asked of the node but its chain.
  assert.match(p.title, /^Send 1,000,000 USDC/);
  assert.deepEqual([...new Set(net.asked.map(a => a.method))], ['eth_chainId']);
  assert.equal(net.count('eth_chainId'), 1);
  assert.deepEqual(stand.states(), { 1: 'wrong_chain' });
});

test('Live mode with no node at all says a call that runs code wasn\'t simulated', async () => {
  const { deps, nodes: stand } = liveSetup({ SIGNING_PREVIEW_PRICES: 'off', SIGNING_PREVIEW_OFFLINE_LOOKUPS: '1' }, { fetchImpl: nodes({}).fetchImpl });
  assert.deepEqual(stand.states(), {});
  assert.deepEqual(await stand.check(), []);
  const p = await previewRequest(transfer as never, { now: NOW, account: ME }, deps);
  assert.match(p.title, /^Send 1,000,000 USDC/);
  assert.deepEqual([p.simulation?.status, p.simulation?.error], ['unavailable', 'no node is configured for Ethereum']);
  const warning = p.warnings.find(w => w.code === 'simulation_unavailable');
  assert.equal(warning?.severity, 'caution');
  assert.match(warning?.message ?? '', /what the code it runs would do was not checked\. This previewer has no node for Ethereum, and simulates nothing on it\.$/);
  assert.notEqual(p.attention, 'none');
});

test('The health check says what it is given to say, and a CORS origin a header can\'t hold is refused at once', async () => {
  const stand = chainChecked({ 1: ETH, 42161: ARB }, nodes({ [ETH]: 1, [ARB]: 1 }).fetchImpl);
  await stand.check();
  const server = createPreviewServer({ deps: mockDeps(), corsOrigin: ' https://app.example\r\n', health: () => ({ data: 'live', nodes: stand.states(), status: 'not for it to say' }) });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/health`);
    assert.deepEqual(await res.json(), { data: 'live', nodes: { 1: 'ok', 42161: 'wrong_chain' }, status: 'ok' });
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://app.example');
  } finally { server.close(); server.closeAllConnections(); }
  for (const corsOrigin of ['https://a.example https://b.example', 'https://a.example\r\nx-injected: 1', '', 'https://ä.example']) {
    assert.throws(() => createPreviewServer({ deps: mockDeps(), corsOrigin }), /^Error: corsOrigin must be "\*" or one origin/, JSON.stringify(corsOrigin));
  }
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
/** A node of our own to point the command at: it says it is on `chainId`. */
async function node(chainId: number) {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', d => { text += String(d); });
    req.on('end', () => {
      const q = JSON.parse(text) as { id: number; method: string };
      asked.push(q.method);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: q.id, ...(q.method === 'eth_chainId' ? { result: `0x${chainId.toString(16)}` } : { error: { code: -32601, message: 'no such method' } }) }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, close: () => { server.close(); server.closeAllConnections(); } };
}
const port = () => String(20_000 + Math.floor(Math.random() * 20_000));
/** The status of the health check asked under a Host header of the caller's choosing (which fetch doesn't allow). */
const under = (at: string, host: string) => new Promise<number>((resolve, reject) => {
  const req = httpRequest({ port: Number(at), host: '127.0.0.1', path: '/v1/health', headers: { host }, agent: false }, res => { res.resume(); resolve(res.statusCode ?? 0); });
  req.on('error', reject);
  req.end();
});

test('The command doesn\'t start on a mode, a port or a node that is wrong, and says which', async () => {
  // "Live", mistyped, served mock data: every request answered as if a chain had been read.
  for (const [env, why] of [
    [{ SIGNING_PREVIEW_MODE: 'Live' }, 'signing-preview: SIGNING_PREVIEW_MODE must be "live" or "mock" (it is "Live")\n'],
    [{ SIGNING_PREVIEW_MODE: 'production' }, 'signing-preview: SIGNING_PREVIEW_MODE must be "live" or "mock" (it is "production")\n'],
    [{ PORT: 'http' }, 'signing-preview: PORT must be a port\'s number (it is "http")\n'],
    [{ PORT: '99999' }, 'signing-preview: PORT must be a port\'s number (it is "99999")\n'],
    [{ SIGNING_PREVIEW_MODE: 'live', ETHEREUM_RPC_URL: 'eth.example/v2/SECRETKEY0123456789' }, "signing-preview: ETHEREUM_RPC_URL isn't an http(s) URL (it must start with https:// or http://)\n"],
    [{ CORS_ORIGIN: 'https://a.example, https://b.example' }, 'signing-preview: CORS_ORIGIN: corsOrigin must be "*" or one origin (https://app.example), with no spaces or other characters a header can\'t hold\n'],
    [{ ALLOWED_HOSTS: 'preview.example, https://app.example' }, 'signing-preview: ALLOWED_HOSTS must be host names or addresses with no port, separated by commas, or "*" (it has "https://app.example")\n'],
    [{ ALLOWED_HOSTS: 'localhost:8787' }, 'signing-preview: ALLOWED_HOSTS must be host names or addresses with no port, separated by commas, or "*" (it has "localhost:8787")\n'],
  ] as const) {
    const run = command({ PORT: port(), ...env });
    assert.equal(await run.ended, 78, JSON.stringify(env));
    assert.deepEqual([run.said.err, run.said.out], [why, '']);
  }
  // Sepolia's node as Ethereum's: said by the variable's name and both chains', before anything listens.
  const sepolia = await node(11155111), mainnet = await node(1);
  try {
    const run = command({ PORT: port(), SIGNING_PREVIEW_MODE: 'live', ETHEREUM_RPC_URL: sepolia.url, ARBITRUM_RPC_URL: mainnet.url });
    assert.equal(await run.ended, 78);
    assert.equal(run.said.err, 'signing-preview: ETHEREUM_RPC_URL (Ethereum): the node configured for Ethereum (chain 1) says it is on Ethereum Sepolia (chain 11155111): nothing is read from it; '
      + 'ARBITRUM_RPC_URL (Arbitrum One): the node configured for Arbitrum One (chain 42161) says it is on Ethereum (chain 1): nothing is read from it\n');
    assert.equal(run.said.out, '');
  } finally { sepolia.close(); mainnet.close(); }
});

test('A token list that isn\'t one is refused by name, and entries left out of one are counted and said', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-list-'));
  const file = join(dir, 'tokens.json');
  const ARB_TOKEN = '0x912CE59144191C1204E64559FE8253a0e49E6548', OTHER = `0x${'c3'.repeat(20)}`;
  const good = { chainId: 42161, address: ARB_TOKEN, symbol: 'ARB', decimals: 18, name: 'Arbitrum' };
  const setup = (list: unknown, text = JSON.stringify(list)) => {
    writeFileSync(file, text);
    return liveSetup({ TOKEN_LIST_FILE: file, SIGNING_PREVIEW_PRICES: 'off', SIGNING_PREVIEW_OFFLINE_LOOKUPS: '1' }, { fetchImpl: nodes({}).fetchImpl });
  };
  const needs = 'each needs a whole-number "chainId", an "address", a "symbol" and whole-number "decimals" from 0 to 36';
  // Each of these started the server with no token of the list loaded, and nothing said.
  for (const [list, why] of [
    [[good], 'TOKEN_LIST_FILE isn\'t a token list: it must be an object with a "tokens" list (the tokenlists.org format)'],
    [{ token: [good] }, 'TOKEN_LIST_FILE isn\'t a token list: it must be an object with a "tokens" list (the tokenlists.org format)'],
    [{ tokens: { 0: good } }, 'TOKEN_LIST_FILE isn\'t a token list: it must be an object with a "tokens" list (the tokenlists.org format)'],
    [null, 'TOKEN_LIST_FILE isn\'t a token list: it must be an object with a "tokens" list (the tokenlists.org format)'],
    [{ tokens: [{ ...good, chainId: '42161' }, { ...good, decimals: '18' }] }, `TOKEN_LIST_FILE has no entry that can be read as a token, of 2: ${needs}`],
    [{ tokens: [null, 5, 'ARB', { ...good, address: ARB_TOKEN.slice(0, 40) }, { ...good, symbol: 5 }, { ...good, decimals: 37 }, { ...good, decimals: 1.5 }] }, `TOKEN_LIST_FILE has no entry that can be read as a token, of 7: ${needs}`],
  ] as const) assert.throws(() => setup(list), (e: Error) => e.message === why, JSON.stringify(list));
  assert.throws(() => setup(undefined, '{"tokens": ['), /^Error: TOKEN_LIST_FILE isn't JSON$/);
  assert.throws(() => liveSetup({ TOKEN_LIST_FILE: join(dir, 'not-there.json') }, { fetchImpl: nodes({}).fetchImpl }), /^Error: TOKEN_LIST_FILE couldn't be read \(ENOENT\)$/);
  assert.throws(() => liveSetup({ TOKEN_LIST_FILE: dir }, { fetchImpl: nodes({}).fetchImpl }), /^Error: TOKEN_LIST_FILE couldn't be read \(EISDIR\)$/);

  // A list with some entries that can be read: those are its tokens, and the rest are counted.
  const some = setup({ tokens: [good, { ...good, address: OTHER, chainId: '42161' }, { ...good, address: OTHER, symbol: 'OTH', decimals: 6, name: 7 }, null] });
  assert.deepEqual(some.said, [`TOKEN_LIST_FILE: 2 of its 4 entries can't be read as tokens and were left out (${needs})`]);
  assert.deepEqual(await some.deps.tokens!.get(42161, OTHER), { address: OTHER, symbol: 'OTH', decimals: 6, name: undefined, source: 'tokenlist' });
  // A whole list, and an empty one, have nothing to say.
  assert.deepEqual(setup({ tokens: [good] }).said, []);
  assert.deepEqual(setup({ name: 'none yet', tokens: [] }).said, []);

  // The command: refused before it listens, or started with the count on stderr.
  writeFileSync(file, JSON.stringify([good]));
  const refused = command({ PORT: port(), SIGNING_PREVIEW_MODE: 'live', TOKEN_LIST_FILE: file });
  assert.equal(await refused.ended, 78);
  assert.deepEqual([refused.said.err, refused.said.out], ['signing-preview: TOKEN_LIST_FILE isn\'t a token list: it must be an object with a "tokens" list (the tokenlists.org format)\n', '']);
  writeFileSync(file, JSON.stringify({ tokens: [good, { ...good, decimals: '18' }] }));
  const started = command({ PORT: port(), SIGNING_PREVIEW_MODE: 'live', TOKEN_LIST_FILE: file });
  try {
    await started.listening();
    assert.match(started.said.err, new RegExp(`^signing-preview: TOKEN_LIST_FILE: 1 of its 2 entries can't be read as tokens and were left out \\(each needs [^\\n]*\\)\\n`));
  } finally { started.child.kill('SIGKILL'); await started.ended; }
});

test('The command keeps the simulator\'s caches in a file: one it can\'t read is said and left out, and what it holds is saved when it is asked to stop', async () => {
  const mainnet = await node(1);
  const at = port();
  const file = join(mkdtempSync(join(tmpdir(), 'command-cache-')), 'cache.json');
  // The right version and another shape. (The command ended on a stack trace at every start until the file was deleted.)
  writeFileSync(file, JSON.stringify({ version: 1, code: 5 }));
  const run = command({ PORT: at, SIGNING_PREVIEW_MODE: 'live', ETHEREUM_RPC_URL: mainnet.url, SIGNING_PREVIEW_FORK_CACHE: file });
  try {
    await run.listening();
    assert.equal(run.said.err, 'signing-preview: the cache file (SIGNING_PREVIEW_FORK_CACHE) was not read: what it holds isn\'t what a cache file does. The caches start empty, and the next save writes over it.\n');
    assert.equal((await fetch(`http://127.0.0.1:${at}/v1/health`)).status, 200);
    // Asked to stop, it saves on the way out. (It saved on a timer alone, which a process ending doesn't wait for.)
    run.child.kill('SIGTERM');
    assert.equal(await run.ended, 0);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, code: [], accounts: [], storage: [], calls: [] });
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dirname(file)), ['cache.json']);
  } finally { run.child.kill('SIGKILL'); mainnet.close(); }
  // On the file it saved, the next start has nothing to say.
  const again = command({ PORT: at, SIGNING_PREVIEW_MODE: 'live', ETHEREUM_RPC_URL: 'http://127.0.0.1:9/', SIGNING_PREVIEW_FORK_CACHE: file });
  try {
    await again.listening();
    assert.doesNotMatch(again.said.err, /cache file/);
  } finally { again.child.kill('SIGKILL'); await again.ended; }
});

test('The command in live mode says so in its health check, with how each node stands, and stops when asked', async () => {
  const mainnet = await node(1);
  const at = port();
  // (A node that isn't there is said, and the server starts: it is asked again when a preview needs it.)
  const run = command({ PORT: at, SIGNING_PREVIEW_MODE: ' live ', ETHEREUM_RPC_URL: mainnet.url, BASE_RPC_URL: 'http://127.0.0.1:9/', CORS_ORIGIN: '*\r' });
  try {
    await run.listening();
    assert.match(run.said.err, /^signing-preview: BASE_RPC_URL \(Base\) didn't say which chain it is on \([^)]*\); nothing is read from it until it does\n$/);
    assert.doesNotMatch(run.said.err, /127\.0\.0\.1/);
    const health = await fetch(`http://127.0.0.1:${at}/v1/health`);
    assert.deepEqual(await health.json(), { data: 'live', version: VERSION, nodes: { 1: 'ok', 8453: 'unreachable' }, status: 'ok' });
    assert.equal(health.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(mainnet.asked, ['eth_chainId']);
    run.child.kill('SIGTERM');
    assert.equal(await run.ended, 0);
  } finally { run.child.kill('SIGKILL'); mainnet.close(); }
  // Mock data says it is mock data; and with no node at all, live mode says nothing is simulated.
  const mock = command({ PORT: at });
  try {
    await mock.listening();
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${at}/v1/health`)).json(), { data: 'mock', version: VERSION, status: 'ok' });
    assert.equal(mock.said.err, '');
    assert.match(mock.said.out, new RegExp(`^signing-preview ${VERSION.replaceAll('.', '\\.')} \\(mock data\\) on http://127\\.0\\.0\\.1:${at} `));
    // On loopback it answers to loopback's names: a page whose own name was made to resolve here asks under that name.
    assert.deepEqual([await under(at, `localhost:${at}`), await under(at, `127.0.0.1:${at}`), await under(at, `evil.example:${at}`)], [200, 200, 403]);
  } finally { mock.child.kill('SIGKILL'); await mock.ended; }
  // Told its names, it answers to those; told "*", or listening wider than loopback, to any.
  for (const [env, statuses] of [[{ ALLOWED_HOSTS: ' Preview.Example , localhost ' }, [200, 200, 403]], [{ ALLOWED_HOSTS: '*' }, [200, 200, 200]], [{ HOST: '0.0.0.0' }, [200, 200, 200]]] as const) {
    const named = command({ PORT: at, ...env });
    try {
      await named.listening();
      assert.deepEqual([await under(at, 'preview.example'), await under(at, `localhost:${at}`), await under(at, 'evil.example')], statuses, JSON.stringify(env));
    } finally { named.child.kill('SIGKILL'); await named.ended; }
  }
  const bare = command({ PORT: at, SIGNING_PREVIEW_MODE: 'live' });
  try {
    await bare.listening();
    assert.match(bare.said.err, /^signing-preview: live mode with no RPC URL set \(ETHEREUM_RPC_URL, .*\): nothing is simulated, and each preview of a call that runs code says so\n$/);
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${at}/v1/health`)).json(), { data: 'live', version: VERSION, nodes: {}, status: 'ok' });
  } finally { bare.child.kill('SIGKILL'); await bare.ended; }
  // Which build is answering: the package's version, and what the deployment calls its own build where it says.
  // (During a rollout, and when two instances answer differently, it is the first thing asked: nothing said.)
  assert.match(VERSION, /^\d+\.\d+\.\d+/);
  const built = command({ PORT: at, SIGNING_PREVIEW_BUILD: ' 3f9c2ab/2026-12-06 ' });
  try {
    await built.listening();
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${at}/v1/health`)).json(), { data: 'mock', version: VERSION, build: '3f9c2ab/2026-12-06', status: 'ok' });
    assert.match(built.said.out, new RegExp(`^signing-preview ${VERSION.replaceAll('.', '\\.')} \\(build 3f9c2ab/2026-12-06\\) \\(mock data\\) on `));
  } finally { built.child.kill('SIGKILL'); await built.ended; }
  // A build's name that is no name (a line break, a quote: it goes into a log line and a JSON answer) is refused.
  for (const bad of ['a b', 'x"y', `${'a'.repeat(81)}`, '-rf']) {
    const refused = command({ PORT: at, SIGNING_PREVIEW_BUILD: bad });
    assert.equal(await refused.ended, 78, bad);
    assert.equal(refused.said.err, "signing-preview: SIGNING_PREVIEW_BUILD must be a build's name: up to 80 letters, digits and . _ + : @ / -\n");
  }
});
