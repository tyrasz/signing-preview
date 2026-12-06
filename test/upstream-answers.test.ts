// What a service answers is the service's to choose: how long it is, and what shape. Each answer is read up to a
// length and held to the shape it is used as, where it arrives, so that one that is neither is a failed request (a
// preview without what it asked, a replay that says the node is why) and not the previewer's own failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnswerTooLarge, LOOKUP_ANSWER_MOST, NODE_ANSWER_MOST, readJson } from '../src/upstream.ts';
import { ASK_AGAIN_MS, JsonRpcClient, Lapsing } from '../src/rpc.ts';
import { RpcSimulator } from '../src/simulation.ts';
import { ChainedSignatures, FourByteSignatures, OpenChainSignatures, SourcifyAbiSource } from '../src/abi.ts';
import { HttpHyperliquidInfo } from '../src/hyperliquid/info.ts';
import { previewRequest } from '../src/preview.ts';
import { NODE_SHAPES, ReplayError, replayTransaction } from '../src/replay.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import type { Dependencies, HyperliquidInfo, SimulationRequest, SimulationResult } from '../src/types.ts';
import { ALICE, BOB, buildSamples, mockHyperliquidInfo } from '../mocks/data.ts';
import { mockDeps, NOW } from './helpers.ts';

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
/** An answer that never ends: a megabyte at a time, counted. */
function endless() {
  const sent = { bytes: 0, cancelled: false };
  const chunk = new TextEncoder().encode(`"${'a'.repeat(1024 * 1024 - 2)}"`);
  const body = new ReadableStream<Uint8Array>({ pull(c) { sent.bytes += chunk.byteLength; c.enqueue(chunk); }, cancel() { sent.cancelled = true; } });
  return { sent, response: () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }) };
}

test('An answer is read up to a length, and one longer is given up on where it passes it', async () => {
  assert.deepEqual([NODE_ANSWER_MOST, LOOKUP_ANSWER_MOST], [32 * 1024 * 1024, 8 * 1024 * 1024]);
  assert.deepEqual(await readJson(json({ a: [1, 'two', null] }), 100), { a: [1, 'two', null] });
  // To the byte: one of exactly the limit is read.
  assert.equal(await readJson(new Response(`"${'x'.repeat(98)}"`), 100), 'x'.repeat(98));
  await assert.rejects(readJson(new Response(`"${'x'.repeat(99)}"`), 100), (e: unknown) => e instanceof AnswerTooLarge && /^the answer was longer than the 0 MB read of one$/.test(e.message));
  // In pieces, with characters of several bytes across them.
  const pieces = new TextEncoder().encode(JSON.stringify({ text: 'ünïcödé — 日本語', n: 1 }));
  const split = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < pieces.length; i += 3) c.enqueue(pieces.slice(i, i + 3)); c.close(); } });
  assert.deepEqual(await readJson(new Response(split), 1000), { text: 'ünïcödé — 日本語', n: 1 });
  // One that says its length is refused before any of it is read; one that doesn't, where the limit is passed.
  const said = endless();
  await assert.rejects(readJson(new Response(said.response().body, { headers: { 'content-length': String(64 * 1024 * 1024) } }), NODE_ANSWER_MOST), AnswerTooLarge);
  assert.ok(said.sent.bytes <= 2 * 1024 * 1024, `${said.sent.bytes} bytes were asked for`);
  const unsaid = endless();
  await assert.rejects(readJson(unsaid.response(), 3 * 1024 * 1024), /longer than the 3 MB read of one/);
  assert.ok(unsaid.sent.bytes <= 6 * 1024 * 1024 && unsaid.sent.cancelled, JSON.stringify(unsaid.sent));
  // What isn't JSON is the error it was; and an answer with no stream (a fetch of the caller's own) is read as given.
  await assert.rejects(readJson(new Response('<html>'), 100), SyntaxError);
  assert.deepEqual(await readJson({ json: async () => ({ ok: 1 }) } as unknown as Response, 10), { ok: 1 });
  await assert.rejects(readJson({ headers: new Headers({ 'content-length': '11' }), json: async () => ({ ok: 1 }) } as unknown as Response, 10), AnswerTooLarge);
});

test('A node whose answer never ends, or is JSON and no answer, is a failed request', async () => {
  for (const [name, ask] of [
    ['the JSON-RPC client', (fetchImpl: typeof fetch) => new JsonRpcClient({ 1: 'http://node.invalid' }, { fetchImpl }).call(1, 'eth_blockNumber', [])],
    ['the simulator', (fetchImpl: typeof fetch) => new RpcSimulator({ 1: 'http://node.invalid' }, { fetchImpl }).simulate({ chainId: 1, from: ALICE, to: BOB, data: '0x', value: 1n })],
  ] as const) {
    const long = endless();
    const started = performance.now();
    const out = await ask((async () => long.response()) as typeof fetch).then(r => r as unknown, e => e as Error);
    assert.ok(out instanceof Error, `${name} made something of an answer with no end`);
    assert.match(out.message, /the answer was longer than the 32 MB read of one/, name);
    assert.ok(long.sent.bytes <= 40 * 1024 * 1024 * 6, `${name}: ${long.sent.bytes} bytes read`);
    assert.ok(performance.now() - started < 20_000, name);
    for (const answer of [null, [], 'ok', 7]) {
      const got = await ask((async () => json(answer)) as typeof fetch).then(r => r as unknown, e => e as Error);
      const text = got instanceof Error ? `${got.name}: ${got.message}` : '';
      assert.doesNotMatch(text, /TypeError|Cannot read|undefined/, `${name} answered ${JSON.stringify(answer)}: ${text}`);
      assert.match(text, /not a JSON-RPC answer/, `${name} answered ${JSON.stringify(answer)}: ${text}`);
    }
  }
});

test('A lookup service that answers another shape than its own gives no names, and is asked again soon', async () => {
  const SEL = '0xa9059cbb';
  const wrong: unknown[] = [null, [], 'nope', 7, {}, { ok: true }, { result: null }, { result: { function: null } }, { result: { function: { [SEL]: 'transfer' } } }, { result: { function: { [SEL]: [null, 7, {}, { name: 7 }] } } },
    { results: null }, { results: 'x' }, { results: [null, 7, { text_signature: 7 }, { id: 'a' }] }];
  for (const answer of wrong) {
    const fetchImpl = (async () => json(answer)) as typeof fetch;
    for (const source of [new OpenChainSignatures({ fetchImpl }), new FourByteSignatures({ fetchImpl })]) {
      assert.deepEqual(await source.lookup(SEL), [], JSON.stringify(answer));
    }
    assert.equal(await new SourcifyAbiSource({ fetchImpl }).lookup(1, BOB).catch(() => null), null, JSON.stringify(answer));
  }
  // Among what isn't a signature, those that are.
  const mixed = (async (url: string) => json(String(url).includes('openchain')
    ? { ok: true, result: { function: { [SEL]: [{ name: 'transfer(address,uint256)' }, null, { name: 9 }, { name: 'x'.repeat(5000) }] } } }
    : { results: [{ id: 2, text_signature: 'b(uint256)' }, { text_signature: null }, 'x', { id: 1, text_signature: 'a(uint256)' }] })) as typeof fetch;
  assert.deepEqual(await new OpenChainSignatures({ fetchImpl: mixed, baseUrl: 'http://openchain.invalid/lookup' }).lookup(SEL), ['transfer(address,uint256)']);
  assert.deepEqual(await new FourByteSignatures({ fetchImpl: mixed, baseUrl: 'http://four.invalid/' }).lookup(SEL), ['a(uint256)', 'b(uint256)']);
  // A database that fails once is asked again for the selector when the retry time is up, not in an hour.
  let asked = 0;
  const once = (async () => { asked++; return asked === 1 ? json({ result: { function: { '0x12345678': 'not a list' } } }, { status: 500 }) : json({ ok: true, result: { function: { '0x12345678': [{ name: 'found(uint256)' }] } } }); }) as typeof fetch;
  const chained = new ChainedSignatures([new OpenChainSignatures({ fetchImpl: once })], { retryMs: 30 });
  assert.deepEqual((await chained.candidates('0x12345678')).map(c => c.signature), []);
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual((await chained.candidates('0x12345678')).map(c => c.signature), ['found(uint256)']);
});

test('Hyperliquid answering another shape than it documents: every preview is made, without what was asked', async () => {
  // The mock data's own answers, served as the API serves them, pass; and previews over the client are those over the data.
  const good = mockHyperliquidInfo() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const USER_STATE = ['clearinghouseState', 'spotClearinghouseState', 'userAbstraction', 'delegatorSummary', 'delegations'];
  const MARKETS = ['meta', 'spotMeta', 'allMids', 'perpDexs', 'outcomeMeta'];
  const serving = (wrong: (type: string) => { answer: unknown } | undefined) => new HttpHyperliquidInfo('http://info.invalid', { ttlMs: 0, fetchImpl: (async (_url: string, init: RequestInit) => {
    const q = JSON.parse(String(init.body)) as { type: string; user?: string; dex?: string };
    const bad = wrong(q.type);
    if (bad) return json(bad.answer);
    try { return json(await good[q.type](...(q.user ? [q.user, q.dex] : [q.dex]))); } catch { return json({ error: 'none' }, { status: 500 }); }
  }) as typeof fetch });
  const samples = buildSamples(NOW).filter(s => s.group === 'HyperCore' || /core|hype|hl|stak/i.test(s.id));
  assert.ok(samples.length >= 25, `${samples.length} samples`);
  const made = async (info: HyperliquidInfo, s: (typeof samples)[number]) => previewRequest(s.request, { chainId: s.chainId, account: ALICE, now: NOW, ...s.context }, { ...mockDeps(), hyperliquid: { mainnet: info } });
  const plain = serving(() => undefined);
  for (const s of samples) assert.deepEqual(await made(plain, s), await made(mockHyperliquidInfo(), s), s.id);

  // Then each answer as something else, for the account's state and for the markets.
  const shapes: unknown[] = [null, {}, [], 'error', 7, { error: 'rate limited' }, [null], [{}], { marginSummary: null, withdrawable: null, assetPositions: null, balances: null, universe: null, tokens: null, outcomes: null, questions: null },
    { marginSummary: {}, withdrawable: 'x', assetPositions: [null], balances: [null], universe: [null], tokens: [null], outcomes: [null], questions: [null], delegated: 1, undelegated: {} },
    { marginSummary: { accountValue: '1' }, withdrawable: '1', assetPositions: [{ position: { coin: 'BTC', szi: '1', leverage: null } }], balances: [{ token: '0', total: {}, hold: [] }], universe: [{ name: 7 }], tokens: [{ name: 'X' }], outcomes: [{ outcome: 1, sideSpecs: 'x' }], questions: [{ namedOutcomes: 'x' }] }];
  let previews = 0;
  for (const types of [USER_STATE, MARKETS, [...USER_STATE, ...MARKETS]]) {
    for (const answer of shapes) {
      const info = serving(type => (types.includes(type) ? { answer } : undefined));
      for (const s of samples) {
        const p = await made(info, s).catch(e => e as Error);
        assert.ok(!(p instanceof Error), `${s.id} with ${JSON.stringify(answer)} for ${types.length} kinds: ${p instanceof Error ? p.stack : ''}`);
        assert.ok(typeof p.title === 'string' && p.title.length > 0 && !/undefined|NaN|\[object/.test(JSON.stringify(p)), `${s.id} with ${JSON.stringify(answer)}: ${JSON.stringify(p).slice(0, 400)}`);
        previews++;
      }
    }
  }
  assert.ok(previews >= 800, `${previews} previews`);
  // The client itself says which answer it couldn't read, and nothing of the answer.
  await assert.rejects(serving(() => ({ answer: { secret: 'x'.repeat(50) } })).clearinghouseState(ALICE), /^Error: Hyperliquid info clearinghouseState answered something else than what it documents$/);
});

test('A node answering a replay with what is no transaction, block or receipt: the node is why, not the server', async () => {
  const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
  const tx = { hash: H(0xa3), transactionIndex: '0x1', blockNumber: '0x64', type: '0x2', from: ALICE, to: BOB, value: '0x1', input: '0x', gas: '0x5208', gasPrice: '0x5f5e100', nonce: '0x7' };
  const first = { ...tx, hash: H(0xa2), transactionIndex: '0x0', from: BOB, to: ALICE };
  const header = (n: number) => ({ number: `0x${n.toString(16)}`, timestamp: `0x${(1_762_000_000 + n * 12).toString(16)}`, miner: '0x4200000000000000000000000000000000000011', mixHash: H(n), gasLimit: '0x8f0d180', baseFeePerGas: '0x5e69ec0' });
  const receipt = { status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x5f5e100', logs: [] };
  assert.ok(NODE_SHAPES.tx(tx) && NODE_SHAPES.receipt(receipt) && NODE_SHAPES.header(header(100)) && NODE_SHAPES.block({ ...header(100), transactions: [first, tx] }));
  const ok: SimulationResult = { status: 'success', source: 'a test', gasUsed: 21_000n, transfers: [], logs: [] };
  const replayed = (answers: { tx?: unknown; block?: unknown; receipt?: unknown; parent?: unknown; receiptFails?: boolean; blockReceipts?: unknown }) => {
    const rpc = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
      if (method === 'eth_getTransactionByHash') return 'tx' in answers ? answers.tx : tx;
      if (method === 'eth_getTransactionReceipt') { if (answers.receiptFails) throw new Error('method not allowed'); return 'receipt' in answers ? answers.receipt : receipt; }
      if (method === 'eth_getBlockReceipts') return 'blockReceipts' in answers ? answers.blockReceipts : [{ ...receipt, transactionHash: first.hash }, { ...receipt, transactionHash: tx.hash }];
      if (method === 'eth_getBlockByNumber') return params[1] ? ('block' in answers ? answers.block : { ...header(100), transactions: [first, tx] }) : ('parent' in answers ? answers.parent : header(Number(BigInt(params[0] as string))));
      return method === 'eth_getCode' ? '0x' : '0x0';
    } };
    const deps = { tokens: new StaticTokenRegistry(), rpc, simulator: { simulate: async () => ok, simulateBatch: async (reqs: unknown[]) => reqs.map(() => ok), trace: async () => null } } as unknown as Dependencies;
    return replayTransaction({ chainId: 1, hash: tx.hash }, {}, deps).then(p => p.title, e => e as Error);
  };
  assert.equal(await replayed({}), 'Send 0.000000000000000001 ETH');
  // Nothing (the node doesn't have it) is said as it was.
  const none = await replayed({ tx: null });
  assert.ok(none instanceof ReplayError && none.code === 'NOT_FOUND');
  const cases: [string, Parameters<typeof replayed>[0], RegExp][] = [
    ['a transaction that is a string', { tx: 'pending' }, /answered eth_getTransactionByHash with something that isn't a transaction/],
    ['a transaction with no gas', { tx: { ...tx, gas: undefined } }, /isn't a transaction/],
    ['a transaction whose value is no number', { tx: { ...tx, value: 'lots' } }, /isn't a transaction/],
    ['a transaction from no address', { tx: { ...tx, from: null } }, /isn't a transaction/],
    ['a transaction with a list where its access list entries are', { tx: { ...tx, accessList: ['x'] } }, /isn't a transaction/],
    ['a block that is a list', { block: [] }, /answered eth_getBlockByNumber with something that isn't a block with its transactions/],
    ['a block with hashes for transactions', { block: { ...header(100), transactions: [first.hash, tx.hash] } }, /isn't a block with its transactions/],
    ['a block whose transactions is no list', { block: { ...header(100), transactions: {} } }, /isn't a block with its transactions/],
    ['a block with no timestamp', { block: { ...header(100), timestamp: undefined, transactions: [first, tx] } }, /isn't a block with its transactions/],
    ['a block whose earlier transaction has no input', { block: { ...header(100), transactions: [{ ...first, input: undefined }, tx] } }, /a transaction, before this one in its block, that isn't one that can be run/],
    ['a receipt with no gas used', { receipt: { ...receipt, gasUsed: undefined } }, /answered eth_getTransactionReceipt with something that isn't a receipt/],
    ['a receipt whose logs is no list', { receipt: { ...receipt, logs: 'none' } }, /isn't a receipt/],
    ['a receipt that is a number', { receipt: 1 }, /isn't a receipt/],
    ['a parent that is no block', { parent: { number: '0x63' } }, /answered eth_getBlockByNumber with something that isn't a block/],
    ['block receipts that are no list, where single receipts are refused', { receiptFails: true, blockReceipts: { error: 'x' } }, /has the transaction but not its block or receipt/],
    ['block receipts of other things', { receiptFails: true, blockReceipts: [null, 7, { transactionHash: tx.hash }, { ...receipt, transactionHash: 7 }] }, /has the transaction but not its block or receipt/],
  ];
  for (const [name, answers, said] of cases) {
    const out = await replayed(answers);
    assert.ok(out instanceof ReplayError && out.code === 'UNAVAILABLE', `${name}: ${out instanceof Error ? `${out.name}: ${out.message}` : out}`);
    assert.match(out.message, said, name);
    assert.match(out.message, /^Ethereum's node /, name);
  }
  // A chain's own kind of transaction after this one, with less than an account's has, is not in the way.
  assert.equal(await replayed({ block: { ...header(100), transactions: [first, tx, { hash: H(0xa4), transactionIndex: '0x2', from: ALICE, type: '0x7f' }] } }), 'Send 0.000000000000000001 ETH');
});

test('What a node once refused is asked of it again after ten minutes, not never', async t => {
  assert.equal(ASK_AGAIN_MS, 600_000);
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const flags = new Lapsing<number>();
  assert.equal(flags.has(1), false);
  flags.add(1);
  t.mock.timers.tick(ASK_AGAIN_MS - 1);
  assert.deepEqual([flags.has(1), flags.has(2)], [true, false]);
  t.mock.timers.tick(1);
  assert.equal(flags.has(1), false);
  flags.add(1); flags.clear();
  assert.equal(flags.has(1), false);

  // A node that refuses one eth_simulateV1 in words that read as "no such method", and runs the next.
  const asked: string[] = [];
  let refuse = true;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { method: string };
    asked.push(body.method);
    if (body.method !== 'eth_simulateV1') return json({ jsonrpc: '2.0', id: 1, result: '0x' });
    if (refuse) { refuse = false; return json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'transaction type not supported' } }); }
    return json({ jsonrpc: '2.0', id: 1, result: [{ calls: [{ status: '0x1', gasUsed: '0x5208', logs: [], returnData: '0x' }] }] });
  }) as typeof fetch;
  const local = { covers: () => true, simulate: async () => null, simulateBatch: async (reqs: SimulationRequest[]): Promise<SimulationResult[]> => reqs.map(() => ({ status: 'success', source: 'the local EVM', gasUsed: 21_000n, transfers: [], basis: 'fork' })) };
  const simulator = new RpcSimulator({ 1: 'http://node.invalid' }, { fetchImpl, fork: local as never });
  const req: SimulationRequest = { chainId: 1, from: ALICE, to: BOB, data: '0x', value: 1n };
  const sources = async () => { asked.length = 0; const r = await simulator.simulate(req); return [r?.source.replace(/ @.*/, ''), asked.includes('eth_simulateV1')]; };
  // Refused: the local EVM runs it, and for the next ten minutes the node isn't asked.
  assert.deepEqual(await sources(), ['the local EVM', true]);
  assert.deepEqual(await sources(), ['the local EVM', false]);
  t.mock.timers.tick(ASK_AGAIN_MS - 1000);
  assert.deepEqual(await sources(), ['the local EVM', false]);
  // Then it is, and it runs the call: the chain is back on its node. (It stayed off it until the process ended.)
  t.mock.timers.tick(1000);
  assert.deepEqual(await sources(), ['eth_simulateV1', true]);
  assert.deepEqual(await sources(), ['eth_simulateV1', true]);
});
