// The caches every local-EVM simulation shares, and the file they are kept in across restarts: contract code is
// asked of the chain again, the file's values are guesses, a file that isn't a cache file is left out, and a save
// doesn't hold the thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encodeFunctionData, parseAbi, type Hex } from 'viem';
import { CHAIN_PROFILES, clearForkCaches, CODE_CHECK_MS, forkCacheSizes, ForkSimulator, loadForkCache, SAVE_AFTER_MS, saveForkCache, saveForkCacheInPieces } from '../src/fork-simulator.ts';
import { compiled, PRECOMPILE, testChain } from './evm-chain.ts';

const USER = '0x00000000000000000000000000000000000a11ce', BOB = '0xb0b0000000000000000000000000000000000002';
const URL_ = 'http://hyperevm.invalid';
const chain = await testChain();
const T = parseAbi(['function mint(address,uint256)', 'function transfer(address,uint256)', 'function total() view returns (uint256)']);
const profiles = { 999: { ...CHAIN_PROFILES[999], forwardedPrecompiles: [PRECOMPILE] } };
/** How often the chain was asked for the code at each address. */
const codeAsks = new Map<string, number>();
const counting = ((url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { method: string; params: unknown[] } | { method: string; params: unknown[] }[];
  for (const q of Array.isArray(body) ? body : [body]) if (q.method === 'eth_getCode') codeAsks.set(String(q.params[0]).toLowerCase(), (codeAsks.get(String(q.params[0]).toLowerCase()) ?? 0) + 1);
  return chain.fetchImpl(url, init);
}) as typeof fetch;
const codeAsked = (...addresses: string[]) => addresses.map(a => codeAsks.get(a.toLowerCase()) ?? 0);
const fork = (o: Partial<ConstructorParameters<typeof ForkSimulator>[1]> = {}) => new ForkSimulator({ 999: URL_ }, { fetchImpl: counting, profiles, ...o });
const newFile = () => join(mkdtempSync(join(tmpdir(), 'fork-cache-')), 'cache.json');
const REVERTS = `0x${compiled('Reverter').evm.deployedBytecode.object}` as Hex;

test('Code replaced on the chain is run as it now is: within ten minutes in a running process, and at once after a restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const token = await chain.deploy('Token', 'string,uint8', ['USDC', 6]);
  const was = `0x${compiled('Token').evm.deployedBytecode.object}` as Hex;
  await chain.exec(token, encodeFunctionData({ abi: T, functionName: 'mint', args: [USER as Hex, 1_000_000n] }));
  const transfer = { chainId: 999, from: USER, to: token, data: encodeFunctionData({ abi: T, functionName: 'transfer', args: [BOB as Hex, 5n] }), value: 0n };
  const file = newFile();
  clearForkCaches();
  const first = fork({ cacheFile: file });
  assert.equal((await first.simulateBatch([transfer]))![0].status, 'success');
  assert.deepEqual(codeAsked(token), [1]);
  // Asked again, the code isn't: the chain gave it a moment ago.
  assert.equal((await first.simulateBatch([transfer]))![0].status, 'success');
  assert.deepEqual(codeAsked(token), [1]);
  first.persist();

  // The chain's code at that address is replaced (a chain's own contract at a hard fork, a network started over).
  await chain.putCode(token, REVERTS);
  // For the rest of the ten minutes the running process runs what the chain gave it...
  t.mock.timers.tick(CODE_CHECK_MS - 1);
  assert.equal((await first.simulateBatch([transfer]))![0].status, 'success');
  assert.deepEqual(codeAsked(token), [1]);
  // ...and then asks, and runs what is there. (It never asked again.)
  t.mock.timers.tick(1);
  assert.equal((await first.simulateBatch([transfer]))![0].status, 'reverted');
  assert.deepEqual(codeAsked(token), [2]);

  // A restart on the file saved before the change: the file's code is a guess, asked of the chain before any answer
  // rests on it. (It was loaded as what the chain has: the transfer went on succeeding, restart after restart.)
  clearForkCaches();
  const restarted = fork({ cacheFile: file });
  assert.ok(restarted.loaded > 0);
  assert.equal(forkCacheSizes().code, 1);
  assert.equal((await restarted.simulateBatch([transfer]))![0].status, 'reverted');
  assert.deepEqual(codeAsked(token), [3]);

  // And the other way: a file that says the address reverts, a chain where it is the token again.
  restarted.persist();
  await chain.putCode(token, was);
  clearForkCaches();
  assert.equal((await fork({ cacheFile: file }).simulateBatch([transfer]))![0].status, 'success');

  // An address the file has code for and the chain has none at: nothing is run there, and the code isn't kept.
  fork({ cacheFile: file }).persist();
  await chain.putCode(token, '0x');
  clearForkCaches();
  const emptied = fork({ cacheFile: file });
  assert.equal(forkCacheSizes().code, 1);
  const [sent] = (await emptied.simulateBatch([transfer]))!;
  assert.equal(sent.status, 'success');
  assert.deepEqual(sent.transfers, []);
  assert.equal(forkCacheSizes().code, 0);
});

test('A file\'s code still saves the rounds: a chain of contracts read after a restart takes two, and each one\'s code is asked once', async () => {
  let hop = '0x0000000000000000000000000000000000000000';
  const hops: string[] = [];
  for (let i = 1; i <= 6; i++) hops.push(hop = await chain.deploy('Hop', 'address,uint256', [hop, BigInt(i)]));
  const req = { chainId: 999, from: USER, to: hop, data: encodeFunctionData({ abi: T, functionName: 'total' }), value: 0n };
  const file = newFile();
  clearForkCaches();
  const first = fork({ cacheFile: file });
  assert.equal(BigInt((await first.simulateBatch([req]))![0].returnData!), 21n);
  const cold = first.last!.rounds;
  await first.save();
  clearForkCaches();
  const restarted = fork({ cacheFile: file });
  assert.deepEqual(codeAsked(...hops), [1, 1, 1, 1, 1, 1]);
  assert.equal(BigInt((await restarted.simulateBatch([req]))![0].returnData!), 21n);
  assert.ok(cold >= 6 && restarted.last!.rounds <= 2, `${cold} rounds cold, ${restarted.last!.rounds} after the restart`);
  assert.deepEqual(codeAsked(...hops), [2, 2, 2, 2, 2, 2]);
  // Asked once, they are the chain's for the next ten minutes.
  await restarted.simulateBatch([req]);
  assert.deepEqual(codeAsked(...hops), [2, 2, 2, 2, 2, 2]);
});

test('The code kept is the code used last: past 4,000 contracts the least recently used goes', () => {
  const file = newFile();
  const address = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;
  // (A file lists the most recent first.)
  const rows = Array.from({ length: 4_100 }, (_, i) => i);
  writeFileSync(file, JSON.stringify({ version: 1, code: rows.map(i => [`999:${address(i)}`, `0x60${(i % 256).toString(16).padStart(2, '0')}`]), accounts: rows.map(i => [`999:${address(i)}`, '0x0', '0x1', true]), storage: [], calls: [] }));
  clearForkCaches();
  assert.equal(loadForkCache(file), 8_200);
  assert.deepEqual(forkCacheSizes(), { code: 4_000, codeBytes: 8_000, accounts: 4_100, storage: 0, calls: 0 });
  // What is saved from them is the 4,000 most recent, most recent first.
  saveForkCache(file);
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { code: [string, string][] };
  assert.equal(saved.code.length, 4_000);
  assert.deepEqual([saved.code[0][0], saved.code[3_999][0]], [`999:${address(0)}`, `999:${address(3_999)}`]);
  clearForkCaches();
  assert.deepEqual(forkCacheSizes(), { code: 0, codeBytes: 0, accounts: 0, storage: 0, calls: 0 });
});

test('A file that isn\'t a cache file is left out and said, and never stops a simulator from being made', () => {
  const file = newFile();
  clearForkCaches();
  // No file: nothing to say.
  assert.deepEqual([fork({ cacheFile: file }).loaded, fork({ cacheFile: file }).cacheUnread], [0, undefined]);
  const row = { version: 1, code: [], accounts: [], storage: [], calls: [] };
  const unread: [string, RegExp][] = [
    ['{', /^it isn't whole$/],
    ['', /^it isn't whole$/],
    ['null', /^it isn't a cache file$/],
    ['[]', /^it isn't a cache file$/],
    ['"version 1"', /^it isn't a cache file$/],
    [JSON.stringify({ ...row, version: 2 }), /^it is another version's$/],
    // The right version, and something else in it (each of these was a TypeError out of the constructor).
    [JSON.stringify({ version: 1 }), /^what it holds isn't what a cache file does$/],
    [JSON.stringify({ ...row, code: 5 }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, code: [null] }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, code: [['999:0x01', '0x6']] }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, code: [['999:0x01', ['0x60']]] }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, accounts: [['999:0x01', 5, '0x0', true]] }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, accounts: [['999:0x01', '0x', '0x0', true]] }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, accounts: [['999:0x01', '0x1', '0x0', 'yes']] }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, accounts: [['999:0x01', '0x1', '0x0']] }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, storage: [['999:0x01_0x00', 'zz']] }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, storage: { length: 1 } }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, calls: [['999:0x01_0x', 'true', '0x']] }), /isn't what a cache file does$/],
    [JSON.stringify({ ...row, calls: [[5, true, '0x']] }), /isn't what a cache file does$/],
    // One bad value among good ones: none of the file is loaded.
    [JSON.stringify({ ...row, accounts: [['999:0x01', '0x1', '0x0', true]], storage: [['999:0x01_0x00', '0x01'], ['999:0x01_0x01', 1]] }), /isn't what a cache file does$/],
  ];
  for (const [text, why] of unread) {
    writeFileSync(file, text);
    const made = fork({ cacheFile: file });
    assert.equal(made.loaded, 0, text);
    assert.match(made.cacheUnread ?? '', why, text);
    assert.equal(loadForkCache(file), 0, text);
    assert.deepEqual(forkCacheSizes(), { code: 0, codeBytes: 0, accounts: 0, storage: 0, calls: 0 }, text);
  }
  // A file that can't be opened (a directory in its place) is said as that.
  assert.match(fork({ cacheFile: dirname(file) }).cacheUnread ?? '', /^it couldn't be read \(EISDIR\)$/);
  // The next save writes over what was there.
  const made = fork({ cacheFile: file });
  made.persist();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), row);
  assert.deepEqual([fork({ cacheFile: file }).loaded, fork({ cacheFile: file }).cacheUnread], [0, undefined]);
});

test('A save is its owner\'s file alone, whole whichever way it is written, and in pieces it lets other work run', async () => {
  const file = newFile();
  const address = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;
  const word = (i: number) => i.toString(16).padStart(64, '0');
  const rows = Array.from({ length: 6_000 }, (_, i) => i);
  const held = { version: 1,
    code: rows.slice(0, 40).map(i => [`999:${address(i)}`, `0x${'5b'.repeat(8_000)}${word(i)}`]),
    accounts: rows.map(i => [`999:${address(i)}`, `0x${(BigInt(i) * 10n ** 15n).toString(16)}`, `0x${i.toString(16)}`, i < 40]),
    storage: rows.map(i => [`999:${address(i % 40)}_0x${word(i)}`, `0x${word(i + 1)}`]),
    calls: rows.slice(0, 500).map(i => [`999:${address(i % 7)}_0x${word(i)}`, i % 3 > 0, `0x${word(i)}`]) };
  writeFileSync(file, JSON.stringify(held));
  clearForkCaches();
  assert.equal(loadForkCache(file), 40 + 6_000 + 6_000 + 500);
  const left = () => readdirSync(dirname(file)).sort();

  // At once.
  saveForkCache(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), held);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(left(), ['cache.json']);

  // In pieces: the same file, and other work ran while it was written.
  writeFileSync(file, 'something else');
  let turns = 0, going = true;
  const turn = () => { turns++; if (going) setImmediate(turn); };
  setImmediate(turn);
  assert.equal(await saveForkCacheInPieces(file), true);
  going = false;
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), held);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(left(), ['cache.json']);
  assert.ok(turns >= 4, `${turns} turns of other work during the save`);

  // Told to stop, it gives up: the file is as it was, and nothing is left beside it.
  writeFileSync(file, 'as it was');
  let asked = 0;
  assert.equal(await saveForkCacheInPieces(file, () => ++asked >= 2), false);
  assert.equal(readFileSync(file, 'utf8'), 'as it was');
  assert.deepEqual(left(), ['cache.json']);

  // A simulator's own saves: one at a time, and a save at once (a process ending) takes over from one in pieces.
  const sim = fork({ cacheFile: file });
  assert.equal(sim.loaded, 0);
  const one = sim.save(), other = sim.save();
  assert.equal(one, other);
  await one;
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), held);
  const slow = sim.save();
  sim.persist();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), held);
  assert.deepEqual(left(), ['cache.json']);
  await slow;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), held);
  assert.deepEqual(left(), ['cache.json']);
  // With no file to keep them in, both do nothing.
  const none = fork();
  none.persist();
  await none.save();
  // A place that can't be written to is not an error: a cache, not a record.
  const nowhere = fork({ cacheFile: join(file, 'under-a-file', 'cache.json') });
  nowhere.persist();
  await nowhere.save();
  assert.equal(existsSync(join(file, 'under-a-file')), false);
  clearForkCaches();
});

test('The caches are saved a minute after a simulation, not after each one', async t => {
  const token = await chain.deploy('Token', 'string,uint8', ['USDC', 6]);
  const req = { chainId: 999, from: USER, to: token, data: encodeFunctionData({ abi: T, functionName: 'transfer', args: [BOB as Hex, 0n] }), value: 0n };
  const file = newFile();
  clearForkCaches();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sim = fork({ cacheFile: file });
  await sim.simulateBatch([req]);
  await sim.simulateBatch([req]);
  t.mock.timers.tick(SAVE_AFTER_MS - 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(existsSync(file), false);
  t.mock.timers.tick(1);
  // (The save is the file system's work from here: it is waited for by the clock, which the test hasn't taken over.)
  for (const until = performance.now() + 20_000; !existsSync(file) && performance.now() < until;) await new Promise(resolve => setImmediate(resolve));
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { code: unknown[] }).code.length, 1);
  clearForkCaches();
});

test('A forwarded call is kept as a guess only when it is short: one asked at length is fetched each time', async () => {
  // A contract of the chain's that the simulator forwards calls to, as it does a chain's own precompiles: this one
  // takes whatever it is called with (and reverts).
  const forwarded = await chain.deploy('Reverter');
  clearForkCaches();
  const sim = new ForkSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl, profiles: { 999: { ...CHAIN_PROFILES[999], forwardedPrecompiles: [PRECOMPILE, forwarded] } } });
  const to = (bytes: number) => ({ chainId: 999, from: USER, to: forwarded, data: `0x${'11'.repeat(bytes)}` as Hex, value: 0n });
  assert.equal((await sim.simulateBatch([to(1_024)]))![0].status, 'reverted');
  const short = forkCacheSizes().calls;
  assert.ok(short >= 1);
  assert.equal((await sim.simulateBatch([to(1_025)]))![0].status, 'reverted');
  assert.equal((await sim.simulateBatch([to(100_000)]))![0].status, 'reverted');
  assert.equal(forkCacheSizes().calls, short);
  clearForkCaches();
});
