// Requests in shapes they shouldn't have: each is the request's error (RequestError, a 400 from the server) or a
// preview, promptly. Found by replacing values of the sample requests with things they shouldn't be, 35,000 times:
// four kinds answered 500, the server's error, and one held the thread for ten seconds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { previewRequest } from '../src/preview.ts';
import { RequestError } from '../src/evm/transaction.ts';
import { createPreviewServer } from '../src/server.ts';
import { mismatch, typedDataDigestOrWhy, type TypedData } from '../src/typed-data/common.ts';
import { ALICE, buildSamples } from '../mocks/data.ts';
import { codes, mockDeps, NOW } from './helpers.ts';

type Sample = { id: string; request: { method: string; params: unknown[] }; chainId?: number; context?: object };
const samples = buildSamples(NOW * 1000) as Sample[];
const sample = (id: string): Sample => structuredClone(samples.find(s => s.id === id)!);
const typedOf = (s: Sample): TypedData & { message: Record<string, unknown>; domain: Record<string, unknown> } => JSON.parse(s.request.params[1] as string);
const run = (s: { request: unknown; chainId?: number; context?: object }, context: object = {}) => previewRequest(s.request as never, { chainId: s.chainId, account: ALICE, now: NOW, ...s.context, ...context }, mockDeps());
const timed = async <T>(work: () => Promise<T>): Promise<{ out: T; ms: number }> => { const t = performance.now(); const out = await work(); return { out, ms: performance.now() - t }; };

test('A typed-data string given as an object is not walked for its "length"', async () => {
  // 60 bytes of request: hashing took the object for bytes and walked its `length`, ten seconds building half a
  // gigabyte of text before failing, the thread held throughout.
  const huge = { length: `0x${'ab'.repeat(20)}` };
  for (const [id, put] of [
    ['hl-approve-agent', (d: ReturnType<typeof typedOf>) => { d.domain.name = huge; return 'the domain.name'; }],
    ['hl-builder-fee', (d: ReturnType<typeof typedOf>) => { d.domain.version = { ...huge, extra: 1 }; return 'the domain.version'; }],
    ['hl-withdraw', (d: ReturnType<typeof typedOf>) => { d.message.destination = { length: 2 ** 40 }; return 'destination'; }],
    ['hl-spot-to-evm', (d: ReturnType<typeof typedOf>) => { d.message.hyperliquidChain = { length: 1e30, 0: 'M' }; return 'hyperliquidChain'; }],
  ] as const) {
    const s = sample(id), data = typedOf(s), at = put(data);
    assert.equal(mismatch(data), `${at} is not text (its type is "string")`);
    const hashed = await timed(async () => typedDataDigestOrWhy(data));
    assert.deepEqual(hashed.out, { digest: null, why: `${at} is not text (its type is "string")` });
    for (const typed of [JSON.stringify(data), data]) {
      const p = await timed(() => run({ ...s, request: { ...s.request, params: [s.request.params[0], typed] } }));
      assert.ok(p.ms < 1000 && hashed.ms < 1000, `${id}: ${Math.round(p.ms)} ms`);
      assert.ok(p.out.decoding.notes.includes(`The EIP-712 digest could not be computed: ${at} is not text (its type is "string").`), JSON.stringify(p.out.decoding.notes));
      assert.equal(p.out.details.find(d => d.label === 'EIP-712 digest'), undefined);
    }
  }
  // Text is still text, a list in its place is said the same way, and the well-formed samples keep their digests.
  const withList = typedOf(sample('hl-withdraw')); withList.message.destination = ['0x', 'x'];
  assert.equal(mismatch(withList), 'destination is not text (its type is "string")');
  for (const s of samples.filter(x => /signTypedData/.test(x.request.method))) assert.equal(mismatch(typedOf(s)), null, s.id);
});

test('What is not a number, a message or an instance of its types is the request\'s error, not the server\'s', async () => {
  // A batch's chain ID.
  for (const chainId of [{ a: 1 }, ['0xa4b1', null], '__proto__', 'latest', -1, 1.5, true, `0x${'f'.repeat(65)}`]) {
    const s = sample('arb-batch'); (s.request.params[0] as Record<string, unknown>).chainId = chainId;
    await assert.rejects(run(s), (e: Error) => e instanceof RequestError && /^wallet_sendCalls chainId (must be a hex or decimal quantity|is wider than 256 bits)$/.test(e.message), JSON.stringify(chainId));
  }
  // (Absent, it is the context's; as a number or a decimal string, itself.)
  for (const chainId of [undefined, null, '', 42161, '42161', '0xa4b1']) {
    const s = sample('arb-batch'); (s.request.params[0] as Record<string, unknown>).chainId = chainId;
    assert.equal((await run(s, { chainId: 42161 })).network?.kind === 'evm' && (await run(s, { chainId: 42161 })).title, (await run(sample('arb-batch'))).title);
  }
  // A message to sign and its account.
  for (const method of ['personal_sign', 'eth_sign']) {
    for (const params of [[{ toString: 1 }, ALICE], [[`0x${'41'.repeat(8)}`, ALICE], { toString: 1 }], [5, ALICE], [null, null], [], [ALICE, {}], [true, `0x${'41'.repeat(8)}`]]) {
      await assert.rejects(previewRequest({ method, params } as never, { now: NOW }, mockDeps()), (e: Error) => e instanceof RequestError && e.message === `${method} takes a message and an address, each a string`, JSON.stringify(params));
    }
  }
  assert.equal((await previewRequest({ method: 'personal_sign', params: ['hello'] } as never, { now: NOW }, mockDeps())).kind, 'message');
  assert.equal((await previewRequest({ method: 'personal_sign', params: [ALICE, `0x${'41'.repeat(8)}`, 'password'] } as never, { now: NOW }, mockDeps())).kind, 'message');

  // A Permit2 message that is a list, not the struct its types describe: the adapter that reads it as one trips
  // on it. It is shown as plain typed data, under the name it gives itself, with why it has no digest. (No signature over it means anything.)
  const permit = sample('eth-permit2'), data = typedOf(permit);
  (data as { message: unknown }).message = [data.message, '2037'];
  const p = await run({ ...permit, request: { ...permit.request, params: [permit.request.params[0], JSON.stringify(data)] } });
  assert.deepEqual([p.title, p.kind, p.attention], ['Sign PermitSingle for "Permit2"', 'typed_data', 'caution']);
  assert.ok(p.decoding.notes.includes('The EIP-712 digest could not be computed: the message is not an object (its type, "PermitSingle", is a struct).'), JSON.stringify(p.decoding.notes));

  // An action supplied with a Hyperliquid L1 signature that can't be hashed (its nonce no whole number) is not the
  // action being signed, as any other that doesn't hash to it.
  const order = samples.find(s => (s.context as { hyperliquid?: unknown } | undefined)?.hyperliquid)!;
  const supplied = (order.context as { hyperliquid: { nonce: number } }).hyperliquid;
  assert.ok(!codes(await run(order)).includes('l1_hash_mismatch'));
  for (const nonce of [1.5, -1, 1e308, supplied.nonce + 1]) {
    const q = await run(order, { hyperliquid: { ...supplied, nonce } });
    assert.ok(codes(q).includes('l1_hash_mismatch') && q.attention === 'danger', String(nonce));
  }
});

test('Sample requests with values replaced by what they shouldn\'t be: a preview or the request\'s error, promptly', async () => {
  // (More of them, from elsewhere: HOSTILE_SEED=7 HOSTILE_ROUNDS=50000 node --test test/hostile-shapes.test.ts)
  let seed = Number(process.env.HOSTILE_SEED ?? 20261205);
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const HOSTILE: (() => unknown)[] = [
    () => null, () => ({}), () => [], () => '', () => 0, () => -1, () => 1e308, () => 1.5, () => true, () => '0x', () => '0xzz', () => '0x1', () => `0x${'f'.repeat(64)}`, () => `0x${'f'.repeat(65)}`,
    () => `0x${'ab'.repeat(19)}`, () => 'x'.repeat(3000), () => '\u0000￿\ud800', () => [[[[[]]]]], () => ({ toString: 1 }), () => ({ length: 5 }), () => [null], () => [{}], () => ({ type: 'uint256', name: 'x' }),
    () => '-0x1', () => '1e30', () => String(2n ** 300n), () => ({ a: { b: { c: {} } } }), () => Array.from({ length: 200 }, () => 0), () => '__proto__', () => ({ constructor: { name: 'x' } }),
    () => ({ length: 2 ** 32 }), () => ({ length: '0xffffffffffff', 0: 'a' }), () => ({ length: 1e30, slice: 1, map: 2 }), () => ({ toString: 1, valueOf: 2 }), () => ({ then: 1 }), () => `0xa9059cbb${'f'.repeat(128)}`, () => 'latest',
  ];
  type Path = (string | number)[];
  const paths = (v: unknown, at: Path = [], out: Path[] = []): Path[] => {
    if (at.length) out.push(at);
    if (Array.isArray(v)) v.slice(0, 6).forEach((x, i) => paths(x, [...at, i], out));
    else if (v && typeof v === 'object') for (const k of Object.keys(v).slice(0, 40)) paths((v as Record<string, unknown>)[k], [...at, k], out);
    return out;
  };
  const put = (root: unknown, path: Path, value: unknown, mode: number) => {
    let o = root as Record<string | number, unknown>;
    for (const k of path.slice(0, -1)) o = o[k] as Record<string | number, unknown>;
    const last = path.at(-1)!, was = o[last];
    if (mode === 0) o[last] = value; else if (mode === 1) delete o[last]; else if (mode === 2) o[last] = [was, value];
    else o[last] = { ...(was && typeof was === 'object' ? was : {}), extra: value, [pick(['type', 'name', 'chainId', 'to', 'data', 'value', 'length', 'kind', 'method'])]: value };
  };
  const ROUNDS = Number(process.env.HOSTILE_ROUNDS ?? 1500);
  let previews = 0, refused = 0, slowest = 0, slowestWas = '';
  const faults: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const s = pick(samples);
    const body = structuredClone({ request: s.request, context: { chainId: s.chainId, account: ALICE, now: NOW, ...s.context } }) as { request: { method: string; params: unknown[] }; context: object };
    // (Typed data travels as text: opened up most of the time, so that its inside is changed too.)
    const typedAt = /signTypedData/.test(s.request.method) && rnd() < 0.7 ? body.request.params.findIndex(x => typeof x === 'string' && x.startsWith('{')) : -1;
    if (typedAt >= 0) body.request.params[typedAt] = JSON.parse(body.request.params[typedAt] as string);
    const did: string[] = [];
    for (let k = rnd() < 0.7 ? 1 : 2; k > 0; k--) {
      const path = pick(paths(body)), value = pick(HOSTILE)(), mode = Math.floor(rnd() * 4);
      try { put(body, path, value, mode); did.push(`${path.join('.')} ${['=', 'deleted', 'wrapped with', 'merged with'][mode]} ${mode === 1 ? '' : JSON.stringify(value)?.slice(0, 50)}`); } catch { /* the path is gone */ }
    }
    if (typedAt >= 0 && rnd() < 0.8 && Array.isArray(body.request?.params)) body.request.params[typedAt] = JSON.stringify(body.request.params[typedAt]);
    // As the server would have it: through JSON, and the context it keeps of what it is sent isn't the point here.
    const sent = JSON.parse(JSON.stringify(body)) as typeof body;
    const t = performance.now();
    try { await previewRequest(sent.request as never, (sent.context ?? {}) as never, mockDeps()); previews++; }
    catch (e) { if (e instanceof RequestError || (e as { code?: string })?.code === 'INVALID_REQUEST') refused++; else faults.push(`${s.id}: ${did.join('; ')} -> ${String(e).slice(0, 160)}`); }
    const ms = performance.now() - t;
    if (ms > slowest) { slowest = ms; slowestWas = `${s.id}: ${did.join('; ')}`; }
  }
  assert.deepEqual(faults, []);
  assert.equal(previews + refused, ROUNDS);
  assert.ok(previews > ROUNDS / 5 && refused > ROUNDS / 5, `${previews} previews, ${refused} refused`);
  assert.ok(slowest < 1500, `${Math.round(slowest)} ms for ${slowestWas}`);
});

test('The server answers each of them 400', async () => {
  const server = createPreviewServer({ deps: mockDeps() });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (request: unknown, context: object = {}) => {
    const res = await fetch(`${url}/v1/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request, context: { now: NOW, ...context } }) });
    return [res.status, ((await res.json()) as { error?: { code: string; message: string } }).error?.code] as const;
  };
  try {
    const batch = sample('arb-batch'); (batch.request.params[0] as Record<string, unknown>).chainId = { a: 1 };
    assert.deepEqual(await post(batch.request), [400, 'INVALID_REQUEST']);
    assert.deepEqual(await post({ method: 'personal_sign', params: [{ toString: 1 }, ALICE] }), [400, 'INVALID_REQUEST']);
    const order = samples.find(s => (s.context as { hyperliquid?: unknown } | undefined)?.hyperliquid)!;
    assert.deepEqual(await post(order.request, { ...order.context, hyperliquid: { ...(order.context as { hyperliquid: object }).hyperliquid, nonce: 1.5 } }), [200, undefined]);
  } finally {
    server.close();
  }
});
