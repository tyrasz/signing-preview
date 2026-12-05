// What one request can make the local EVM do. A run is on the only thread there is: until it was watched, code that
// loops ran for as long as its gas lasted (a request names its own gas) with nothing else served meanwhile. Each
// shape of code here kept the process to itself for seconds, or held a gigabyte, before it was bounded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { RpcSimulator } from '../src/simulation.ts';
import { JsonRpcClient } from '../src/rpc.ts';
import { ForkSimulator, LOCAL_GAS_CEILING, heavyPrecompile } from '../src/fork-simulator.ts';
import type { SimulationRequest } from '../src/types.ts';
import { codes, NOW } from './helpers.ts';
import { testChain } from './evm-chain.ts';

const chain = await testChain();
const USER = '0xa11ce00000000000000000000000000000000001', URL_ = 'http://hyperevm.invalid';
await chain.setBalance(USER, 10n ** 19n);
const hex = (n: number | bigint) => { const h = n.toString(16); return h.length % 2 ? `0${h}` : h; };
/** PUSH of `n`, in as few bytes as it takes. */
const push = (n: number | bigint) => (n === 0 ? '5f' : `${(0x5f + hex(n).length / 2).toString(16)}${hex(n)}`);
let placed = 0;
/** `code` at an address of its own. */
async function at(code: string): Promise<string> {
  const address = `0x${(0x20000 + placed++).toString(16).padStart(40, '0')}`;
  await chain.putCode(address, `0x${code}` as Hex);
  return address;
}
const fork = (timeoutMs = 20_000) => new ForkSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl, timeoutMs });
const call = (to: string, gas?: bigint, more: Partial<SimulationRequest> = {}): SimulationRequest => ({ chainId: 999, from: USER, to, data: '0x', value: 0n, ...(gas !== undefined && { gas }), ...more });
const ALL = 0xffff_ffff_ffff_ffffn;
/** What `run` does, and the longest the event loop went without a turn while it did (a timer every 5 ms). */
async function turning<T>(run: () => Promise<T>): Promise<{ out: T | Error; ms: number; stall: number; ticks: number }> {
  await new Promise(r => setTimeout(r, 10));
  let stall = 0, ticks = 0, last = performance.now();
  const timer = setInterval(() => { const now = performance.now(); stall = Math.max(stall, now - last); last = now; ticks++; }, 5);
  const started = performance.now();
  let out: T | Error;
  try { out = await run(); } catch (e) { out = e as Error; }
  const ms = performance.now() - started;
  await new Promise(r => setTimeout(r, 10));
  clearInterval(timer);
  return { out, ms, stall, ticks };
}
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;

// `JUMPDEST PUSH1 0 JUMP` on 1.2 billion gas was 59 seconds in which the server answered nothing. The simulation's
// time limit was looked at between runs, never in one.
test('A run that loops stops at the simulation\'s time limit, and the event loop turns while it runs', async () => {
  const loop = await at('5b600056');
  const r = await turning(() => fork(1200).simulateBatch([call(loop, ALL)]));
  assert.ok(r.out instanceof Error && r.out.name === 'ForkTimeout', String(r.out));
  assert.match((r.out as Error).message, /the simulation needed more than 1200 ms/);
  assert.ok(r.ms >= 1200 && r.ms < 2500, `stopped after ${r.ms} ms`);
  // (The run lets the loop turn every 20 ms; a slow machine is given twenty times that.)
  assert.ok(r.stall < 400, `the event loop went ${r.stall} ms without a turn`);
  assert.ok(r.ticks > 15, `${r.ticks} turns`);
  // On the gas a block has, the same code runs out of it, as on the chain.
  const [mined] = (await fork().simulateBatch([call(loop, 2_000_000n)]))!;
  assert.equal(mined.status, 'reverted');
  assert.equal(mined.revertReason, 'out of gas');
  assert.equal(mined.gasUsed, 2_000_000n);
});

// The clock is looked at by gas used, not by steps or by times round a loop: each of these does seconds of work in
// few steps, or in none that a loop passes twice.
test('However the work is cut: hashes with no loop, a loop round a contract\'s whole size, memory grown a page at a time, signatures recovered', async () => {
  const shapes: Record<string, string> = {
    // 3,400 KECCAK256s of 64 KB one after another, with no JUMPDEST between them.
    'hashes in a row': `${push(0xffff)}5f2050`.repeat(3400),
    // A loop whose body is 24,000 steps.
    'a long way round': `5b${'5f50'.repeat(12000)}5f56`,
    // MSTOREs 8 KB apart: this EVM copies the whole memory each time it grows.
    'memory, a page at a time': Array.from({ length: 2900 }, (_, i) => `5f${push((i + 1) * 8192)}52`).join(''),
    // ecrecover (3,000 gas, 4 ms) round and round.
    'signatures': (() => { const setup = `${push(1)}5f52${push(27)}${push(0x20)}52${push(GX)}${push(0x40)}52${push(1)}${push(0x60)}52`; return `${setup}5b5f5f${push(0x80)}5f${push(1)}5afa505f${push(setup.length / 2)}56`; })(),
  };
  for (const [name, code] of Object.entries(shapes)) {
    const r = await turning(async () => fork(700).simulateBatch([call(await at(code), ALL)]));
    assert.ok(r.out instanceof Error && r.out.name === 'ForkTimeout', `${name}: ${String(r.out instanceof Error ? r.out : JSON.stringify(r.out, (_, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 200))}`);
    assert.ok(r.ms < 2000, `${name}: stopped after ${r.ms} ms`);
    assert.ok(r.stall < 400, `${name}: the event loop went ${r.stall} ms without a turn`);
  }
});

// Gas bounds a run's memory as well as its time: memory costs gas by the square of its size, and a request can name
// 2^64 gas, which is terabytes.
test('A call is run on 2^30 gas at most, whatever its request names, and says so where it runs out', async () => {
  assert.equal(LOCAL_GAS_CEILING, 1n << 30n);
  // MCOPYs of 11 MB, one after another: memory to hold them is 258 million gas, each copy a million more.
  const copies = await at(`${push(0xb00000)}5f${push(0xb00000)}5e`.repeat(1500));
  const [over] = (await fork().simulateBatch([call(copies, ALL)]))!;
  assert.equal(over.status, 'reverted');
  assert.equal(over.revertReason, 'out of gas (on 1,073,741,824 gas, the most the local EVM runs a call on: the request names more)');
  assert.equal(over.gasUsed, LOCAL_GAS_CEILING);
  // A request that names the ceiling or less is run on what it names, and says only what the chain would.
  const [named] = (await fork().simulateBatch([call(copies, 300_000_000n)]))!;
  assert.equal(named.revertReason, 'out of gas');
  assert.equal(named.gasUsed, 300_000_000n);
  // And the preview of the first says it, as the failure it would be.
  const deps = { tokens: new StaticTokenRegistry({ 999: [] }), rpc: new JsonRpcClient({ 999: URL_ }, { fetchImpl: chain.fetchImpl }), simulator: new RpcSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl, fork: fork() }) };
  const p = await previewRequest({ method: 'eth_sendTransaction', params: [{ from: USER, to: copies, data: '0x', gas: '0xffffffffffffffff' }] }, { now: NOW, chainId: 999 }, deps);
  assert.ok(codes(p).includes('simulation_reverted'));
  assert.match(p.warnings.find(w => w.code === 'simulation_reverted')!.message, /out of gas \(on 1,073,741,824 gas, the most the local EVM runs a call on: the request names more\)/);
});

// One opcode's work is what nothing interrupts. A KECCAK256 of all the memory 2^30 gas buys (23 MB) was 0.93 s.
test('One KECCAK256 hashes 4 MB at most: over that the run isn\'t the local EVM\'s to do, and under it the chain\'s answer stands', async () => {
  const hashing = (bytes: number | bigint) => at(`5b${push(bytes)}5f20505f56`);
  const big = await turning(async () => fork().simulateBatch([call(await hashing(22 << 20), ALL)]));
  assert.ok(big.out instanceof Error && big.out.name === 'ForkUnsupported', String(big.out));
  assert.equal((big.out as Error).message, 'a call hashes 22 MB of memory in one KECCAK256, more than the local EVM hashes in one step');
  assert.ok(big.ms < 1000, `refused after ${big.ms} ms`);
  // 3.87 MB, the most 30 million gas holds: hashed, and the loop runs out of gas the second time round.
  const [fits] = (await fork().simulateBatch([call(await hashing(0x3b0000), 30_000_000n)]))!;
  assert.equal(fits.revertReason, 'out of gas');
  // A length no gas pays for runs out of gas, as on the chain: the limit is on work that would be done.
  const [absurd] = (await fork().simulateBatch([call(await at('600160c81b5f2000'), ALL)]))!;
  assert.match(absurd.revertReason!, /^out of gas/);
});

test('One call to a precompile does about 0.3 seconds of work at most: the limits, and a call past one', async () => {
  const blake = (rounds: number) => { const d = new Uint8Array(213); new DataView(d.buffer).setUint32(0, rounds); return d; };
  const modexp = (base: number, exponent: number, modulus: number) => { const d = new Uint8Array(96); const v = new DataView(d.buffer); v.setUint32(28, base); v.setUint32(60, exponent); v.setUint32(92, modulus); return d; };
  const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  const within: [number, Uint8Array][] = [[9, blake(12)], [9, blake(200_000)], [8, new Uint8Array(64 * 192)], [5, modexp(1024, 1024, 1024)], [2, new Uint8Array(4 << 20)], [3, new Uint8Array(4 << 20)],
    [0x0c, new Uint8Array(128 * 160)], [0x0e, new Uint8Array(48 * 288)], [0x0f, new Uint8Array(64 * 384)], [1, new Uint8Array(1 << 24)], [4, new Uint8Array(1 << 24)], [6, new Uint8Array(1 << 24)], [0x0b, new Uint8Array(1 << 24)]];
  for (const [n, data] of within) assert.equal(heavyPrecompile(a(n), data), null, `0x${n.toString(16)} with ${data.length} bytes`);
  const past: [number, Uint8Array, string][] = [
    [9, blake(200_001), 'a BLAKE2 compression of 200,001 rounds (every use of it names 12)'], [9, blake(0xffffffff), 'a BLAKE2 compression of 4,294,967,295 rounds (every use of it names 12)'],
    [8, new Uint8Array(65 * 192), 'a pairing check of 65 pairs'], [5, modexp(1025, 1, 1), 'a modular exponentiation of 1,025-byte numbers'], [5, modexp(1, 4096, 1), 'a modular exponentiation of 4,096-byte numbers'], [5, modexp(1, 1, 100_000), 'a modular exponentiation of 100,000-byte numbers'],
    [2, new Uint8Array((4 << 20) + 1), 'a SHA-256 of 4 MB'], [3, new Uint8Array(6 << 20), 'a RIPEMD-160 of 6 MB'],
    [0x0c, new Uint8Array(129 * 160), 'a BLS12-381 multiplication of 129 points'], [0x0e, new Uint8Array(49 * 288), 'a BLS12-381 multiplication of 49 points in G2'], [0x0f, new Uint8Array(65 * 384), 'a BLS12-381 pairing check of 65 pairs']];
  for (const [n, data, why] of past) assert.equal(heavyPrecompile(a(n), data), why);
  // (The address with or without its 0x, as the EVM's own tables have it.)
  assert.equal(heavyPrecompile('0000000000000000000000000000000000000008', new Uint8Array(65 * 192)), 'a pairing check of 65 pairs');
  // In a run: SHA-256 of 22 MB, round and round.
  const r = await turning(async () => fork().simulateBatch([call(await at(`5b5f5f${push(22 << 20)}5f${push(2)}5afa505f56`), ALL)]));
  assert.ok(r.out instanceof Error && r.out.name === 'ForkUnsupported', String(r.out));
  assert.equal((r.out as Error).message, 'a call asks a precompile for a SHA-256 of 22 MB, more than the local EVM runs in one call');
  // BLAKE2 asked for four billion rounds (a gas a round: the call names all it has).
  const rounds = await at(`63ffffffff60e01b5f525f5f60d55f${push(9)}5afa00`);
  const b = await turning(() => fork().simulateBatch([call(rounds, ALL)]));
  assert.ok(b.out instanceof Error && b.out.name === 'ForkUnsupported', String(b.out));
  assert.match((b.out as Error).message, /a BLAKE2 compression of 4,294,967,295 rounds/);
  assert.ok(b.ms < 1000, `refused after ${b.ms} ms`);
  // The twelve rounds every use of it names are run.
  const [twelve] = (await fork().simulateBatch([call(await at(`630000000c60e01b5f525f5f60d55f${push(9)}5afa00`), 1_000_000n)]))!;
  assert.equal(twelve.status, 'success');
});

// A loop of LOG0 on 2^30 gas is 2.8 million events, a gigabyte held until the run ends.
test('A call\'s run keeps 50,000 events at most', async () => {
  const logging = await at('5b5f5fa05f56');
  const r = await turning(() => fork().simulateBatch([call(logging, 30_000_000n)]));
  assert.ok(r.out instanceof Error && r.out.name === 'ForkUnsupported', String(r.out));
  assert.equal((r.out as Error).message, 'a call emits over 50,000 events, more than the local EVM keeps of one');
  // 10 million gas of them is 26,000: run, to the out of gas the loop ends in.
  const [fewer] = (await fork().simulateBatch([call(logging, 10_000_000n)]))!;
  assert.equal(fewer.revertReason, 'out of gas');
  // The count is each call's own: two calls of 26,000 are run.
  const both = (await fork().simulateBatch([call(logging, 10_000_000n), call(logging, 10_000_000n)]))!;
  assert.deepEqual(both.map(x => x.revertReason), ['out of gas', 'out of gas']);
});

// A loop of calls on 30 million gas is 230,000 of them: traced, a third of a gigabyte of frames.
test('A traced call\'s tree keeps 20,000 calls at most: past that there is no trace, and the run without one is as it was', async () => {
  // (Called with calldata it stops at once: the simulator's own reads of it, a token's balance among them, aren't the loop.)
  const calling = await at(`36${push(0x11)}575b5f5f5f5f${push(4)}5afa50${push(4)}565b00`);
  const traced = await turning(() => fork().simulateBatch([call(calling, 3_000_000n, { trace: true })]));
  assert.ok(traced.out instanceof Error && traced.out.name === 'ForkUnsupported', String(traced.out));
  assert.equal((traced.out as Error).message, 'the call makes over 20,000 calls of its own, more than are traced here');
  const [plain] = (await fork().simulateBatch([call(calling, 3_000_000n)]))!;
  assert.equal(plain.revertReason, 'out of gas');
  // Fewer are traced as before.
  const [few] = (await fork().simulateBatch([call(calling, 400_000n, { trace: true })]))!;
  assert.equal(few.revertReason, 'out of gas');
  assert.ok(few.trace && (few.trace.calls?.length ?? 0) > 1000, `${few.trace?.calls?.length} calls traced`);
});
