// What is kept between requests is kept within a bound: each of these was kept by a value a request chooses (a
// contract, an account, a factory), by count alone or with no bound at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BoundedMap, TtlCache } from '../src/rpc.ts';
import { ABI_CACHE_BYTES, ContractAbiResolver, type AbiSource } from '../src/abi.ts';
import { keptLookups, lastSignature } from '../src/erc4337-sim.ts';
import type { Dependencies } from '../src/types.ts';

test('A cache lets go of its oldest entries past a count or a weight, and of those past their time', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  // By count.
  const few = new TtlCache<string>({ max: 3 });
  for (const k of ['a', 'b', 'c', 'd']) few.set(k, k.toUpperCase(), 60_000);
  assert.deepEqual(['a', 'b', 'c', 'd'].map(k => few.get(k)), [undefined, 'B', 'C', 'D']);
  assert.equal(few.size, 3);

  // By weight, said when it is known. An entry weighs nothing until then.
  const light = new TtlCache<object>({ maxWeight: 100 });
  const values = { a: {}, b: {}, c: {}, d: {} };
  for (const [k, v] of Object.entries(values)) light.set(k, v, 60_000);
  assert.equal(light.size, 4);
  light.weigh('a', values.a, 40);
  light.weigh('b', values.b, 40);
  assert.equal(light.size, 4);
  light.weigh('c', values.c, 40);
  assert.deepEqual(['a', 'b', 'c', 'd'].map(k => light.get(k) !== undefined), [false, true, true, true]);
  // Weighed again, it is the new weight that counts; and a weight for a value no longer kept counts for nothing.
  light.weigh('c', values.c, 10);
  light.weigh('d', values.d, 50);
  assert.equal(light.size, 3);
  light.weigh('a', values.a, 1_000);
  light.weigh('b', {}, 1_000);
  assert.equal(light.size, 3);
  // Set again, a key starts from nothing.
  light.set('b', values.b, 60_000);
  light.weigh('c', values.c, 50);
  assert.equal(light.size, 3);
  // One entry heavier than everything allowed isn't kept: it goes, with what was older than it.
  light.weigh('d', values.d, 101);
  assert.deepEqual(['b', 'c', 'd'].map(k => light.get(k) !== undefined), [true, false, false]);
  light.set('e', values.a, 60_000);
  assert.equal(light.size, 2);

  // Past their time, entries nobody asks for again are let go of within a few hundred sets.
  const timed = new TtlCache<number>({ max: 10_000 });
  for (let i = 0; i < 200; i++) timed.set(`short:${i}`, i, 1_000);
  timed.set('long', 1, 3_600_000);
  t.mock.timers.tick(1_000);
  assert.equal(timed.size, 201);
  for (let i = 0; i < 60; i++) timed.set(`later:${i}`, i, 60_000);
  assert.equal(timed.size, 61);
  assert.equal(timed.get('long'), 1);
  // A lifetime shortened by the entry itself counts too.
  const shorten = timed.set('failed', 0, 3_600_000);
  shorten(0);
  for (let i = 0; i < 256; i++) timed.set(`again:${i % 3}`, i, 60_000);
  assert.equal(timed.get('long'), 1);
  assert.equal(timed.size, 61 + 3);
});

test('Contract ABIs are kept by their size: megabytes of them push the oldest out, and those are looked up again', async () => {
  let lookups: string[] = [];
  // Each ABI is 100 events, 10,090 characters of JSON.
  const abiOf = (address: string) => Array.from({ length: 100 }, (_, i) => ({ type: 'event', name: `E${address.slice(2, 6)}${String(i).padStart(3, '0')}`, inputs: [{ name: 'value', type: 'uint256', indexed: false }], anonymous: false }));
  const size = JSON.stringify(abiOf(`0x${'00'.repeat(20)}`)).length;
  const source: AbiSource = { lookup: async (_chainId, address) => { lookups.push(address); return address.endsWith('ff') ? null : { abi: abiOf(address), name: 'Events', source: 'test', verified: true }; } };
  const address = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;
  const resolver = new ContractAbiResolver({ sources: [source], cacheBytes: size * 3 });
  for (let i = 1; i <= 3; i++) assert.equal((await resolver.resolve(1, address(i)))?.abi.length, 100);
  await resolver.resolve(1, address(2));
  assert.deepEqual([lookups.length, resolver.kept], [3, 3]);
  // A fourth is more than is kept: the first goes, and is looked up when asked for again (which pushes the second out).
  await resolver.resolve(1, address(4));
  assert.equal(resolver.kept, 3);
  lookups = [];
  await resolver.resolve(1, address(3));
  await resolver.resolve(1, address(4));
  assert.deepEqual(lookups, []);
  await resolver.resolve(1, address(1));
  assert.deepEqual(lookups, [address(1)]);
  assert.equal(resolver.kept, 3);
  // A contract with no ABI weighs nothing: not finding one is kept all the same.
  lookups = [];
  for (let i = 0; i < 50; i++) await resolver.resolve(1, `0x${i.toString(16).padStart(38, '0')}ff`);
  assert.equal(resolver.kept, 53);
  for (let i = 0; i < 50; i++) await resolver.resolve(1, `0x${i.toString(16).padStart(38, '0')}ff`);
  assert.equal(lookups.length, 50);
  // Unless told otherwise a resolver keeps 64 MB of ABI. (5,000 of any size was the only bound.)
  assert.equal(ABI_CACHE_BYTES, 64 * 1024 * 1024);
});

test('A bounded map lets go of the entry set longest ago', () => {
  const map = new BoundedMap<string, number>(3);
  for (const [i, k] of ['a', 'b', 'c'].entries()) map.set(k, i);
  map.set('a', 10);
  map.set('d', 3);
  assert.deepEqual([...map], [['c', 2], ['a', 10], ['d', 3]]);
  map.delete('c');
  map.set('e', 4).set('f', 5);
  assert.deepEqual([...map.keys()], ['d', 'e', 'f']);
  assert.equal(map.size, 3);
});

test('What an account\'s earlier operations showed is kept for 10,000 accounts, not for every account ever asked about', async () => {
  const calls: Record<string, number> = {};
  const deps: Dependencies = { rpc: { has: () => true, call: async (_chainId: number, method: string) => {
    calls[method] = (calls[method] ?? 0) + 1;
    if (method === 'eth_getBlockByNumber') return { number: '0x989680' };
    if (method === 'eth_getLogs') return [];
    throw new Error(`not asked for in this test: ${method}`);
  } } };
  const entryPoint = '0x0000000071727de22e5e9d8baf0edac6f37da032';
  const before = keptLookups().signatures;
  const senders = 10_000 - before + 150;
  for (let i = 0; i < senders; i++) assert.equal(await lastSignature({ deps, chainId: 1, sender: `0x${(0xfeed0000 + i).toString(16).padStart(40, '0')}`, entryPoint }), undefined);
  assert.ok(calls.eth_getLogs >= senders);
  assert.deepEqual(keptLookups(), { ...keptLookups(), signatures: 10_000 });
});
