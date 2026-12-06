// One preview looks up so many contracts and selectors, and no more. What a request names is its own to choose,
// and each contract it named that the previewer hadn't seen was a dozen requests to the node and the lookup
// services: one request of 90 kB was 2,212 of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, parseAbi, toFunctionSelector, type Hex } from 'viem';
import { previewRequest } from '../src/index.ts';
import { LOOKUPS_PER_PREVIEW, leftOutMessage, sparing } from '../src/allowance.ts';
import { ChainedSignatures, ContractAbiResolver, type AbiSource } from '../src/abi.ts';
import { ChainedTokenRegistry, OnchainTokenRegistry } from '../src/tokens.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { liveSetup } from '../src/server.ts';
import type { Dependencies, SignatureResolver, TokenRegistry } from '../src/types.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', ME = `0x${'a1'.repeat(20)}`;
const address = (n: number) => `0x${(n + 1).toString(16).padStart(40, 'c0de')}`;
const selectorOf = (n: number) => `0x${(0xf0000000 + n).toString(16)}`;
const ACCOUNT = parseAbi(['function executeBatch((address target, uint256 value, bytes data)[] calls)']);
const MULTICALL = toFunctionSelector('function multicall(bytes[])'), AGGREGATE = toFunctionSelector('function aggregate((address,bytes)[])');
const ERC20 = parseAbi(['function transfer(address to, uint256 amount)', 'function approve(address spender, uint256 amount)']);
const batch = (calls: { target: string; data: string }[]) => encodeFunctionData({ abi: ACCOUNT, functionName: 'executeBatch', args: [calls.map(c => ({ target: c.target as Hex, value: 0n, data: c.data as Hex }))] });

/** Dependencies that count what they are asked, and know nothing but the built-in tokens and signatures. */
function counting() {
  const asked = { abis: [] as string[], facets: [] as string[], tokens: [] as string[], collections: [] as string[], signatures: [] as string[] };
  const builtIn = new StaticTokenRegistry(), common = new ChainedSignatures([]);
  const deps: Dependencies = {
    abis: {
      resolve: async (chainId, a) => { asked.abis.push(`${chainId}:${a.toLowerCase()}`); return null; },
      resolveCall: async (chainId, a, sel) => { asked.facets.push(`${chainId}:${a.toLowerCase()}:${sel}`); return null; },
    },
    tokens: {
      get: async (chainId, a) => { const known = builtIn.get(chainId, a); if (!known) asked.tokens.push(`${chainId}:${a.toLowerCase()}`); return known; },
      collection: async (chainId, a) => { asked.collections.push(`${chainId}:${a.toLowerCase()}`); return undefined; },
    },
    signatures: {
      lookup: async sel => { asked.signatures.push(sel); return common.lookup(sel); },
      candidates: async sel => { asked.signatures.push(sel); return common.candidates(sel); },
    },
  };
  return { deps, asked };
}

test('The first contracts and selectors a preview asks about are looked up, and the rest are not asked about', async () => {
  const { deps, asked } = counting();
  const { deps: spared, left } = sparing(deps, 3);
  // Three contracts, whichever lookup asks first: an ABI, a token, a collection. Asked again, they are answered.
  await spared.abis!.resolve(1, address(0));
  await spared.tokens!.get(1, address(1));
  await spared.tokens!.collection!(1, address(2));
  await spared.abis!.resolve(1, address(1).toUpperCase().replace('0X', '0x'));
  await spared.tokens!.get(1, address(0));
  assert.deepEqual(left(), { contracts: 0, selectors: 0, most: 3 });
  // A fourth is not: no ABI, no token, no collection, and nothing was asked for it. The same address on another
  // chain is another contract.
  assert.equal(await spared.abis!.resolve(1, address(3)), null);
  assert.equal(await spared.abis!.resolveCall!(1, address(3), selectorOf(0)), null);
  assert.equal(await spared.tokens!.get(1, address(3)), undefined);
  assert.equal(await spared.tokens!.collection!(1, address(4)), undefined);
  assert.equal(await spared.abis!.resolve(8453, address(0)), null);
  assert.deepEqual(asked.abis, [`1:${address(0)}`, `1:${address(1)}`]);
  assert.deepEqual(asked.tokens, [`1:${address(1)}`, `1:${address(0)}`]);
  assert.deepEqual(asked.collections, [`1:${address(2)}`]);
  assert.deepEqual(left(), { contracts: 3, selectors: 0, most: 3 });

  // Selectors: three asked of the databases, the rest answered from what is built in or not at all.
  for (let i = 0; i < 5; i++) await spared.signatures!.lookup(selectorOf(i));
  assert.deepEqual(asked.signatures, [0, 1, 2].map(selectorOf));
  assert.deepEqual(await spared.signatures!.lookup(MULTICALL), ['multicall(bytes[] data)']);
  assert.deepEqual((await spared.signatures!.candidates!(AGGREGATE)).map(c => [c.signature, c.tier]), [['aggregate((address target, bytes callData)[] calls)', 0]]);
  assert.deepEqual(await spared.signatures!.lookup(selectorOf(9)), []);
  assert.equal(asked.signatures.length, 3);
  // A contract's facets are asked for three calls; past that a call's ABI is the contract's own.
  for (let i = 0; i < 5; i++) await spared.abis!.resolveCall!(1, address(0), selectorOf(i));
  assert.deepEqual(asked.facets, [0, 1, 2].map(i => `1:${address(0)}:${selectorOf(i)}`));
  assert.equal(asked.abis.filter(a => a === `1:${address(0)}`).length, 3);
  // (The two built in and three made up; two of the made-up ones were also left out of a facet lookup.)
  assert.deepEqual(left(), { contracts: 3, selectors: 5, most: 3 });
});

test('What is known without asking is never refused, and a token known so takes nothing of the allowance', async () => {
  const { deps, asked } = counting();
  const { deps: spared, left } = sparing(deps, 2);
  // USDC is built in: asked for first or last, it is answered, and two other contracts are still looked up.
  assert.equal((await spared.tokens!.get(1, USDC))?.symbol, 'USDC');
  await spared.tokens!.get(1, address(0));
  await spared.tokens!.get(1, address(1));
  assert.equal(await spared.tokens!.get(1, address(2)), undefined);
  assert.equal((await spared.tokens!.get(1, USDC.toUpperCase().replace('0X', '0x')))?.symbol, 'USDC');
  assert.deepEqual(asked.tokens, [`1:${address(0)}`, `1:${address(1)}`]);
  assert.deepEqual(left(), { contracts: 1, selectors: 0, most: 2 });

  // A deployment's own list and signatures (Dependencies.offline) are known the same way.
  const mine: TokenRegistry = { get: (chainId, a) => (chainId === 1 && a.toLowerCase() === address(7) ? { address: address(7), symbol: 'MINE', decimals: 6 } : undefined) };
  const sigs: SignatureResolver = { lookup: async sel => (sel === selectorOf(7) ? ['mine(uint256)'] : []) };
  const own = sparing({ ...deps, tokens: new ChainedTokenRegistry([mine, deps.tokens!]), offline: { tokens: mine, signatures: sigs } }, 1);
  await own.deps.tokens!.get(1, address(0));
  assert.equal((await own.deps.tokens!.get(1, address(7)))?.symbol, 'MINE');
  assert.equal(await own.deps.tokens!.get(1, address(8)), undefined);
  await own.deps.signatures!.lookup(selectorOf(0));
  assert.deepEqual(await own.deps.signatures!.lookup(selectorOf(7)), ['mine(uint256)']);
  assert.deepEqual((await own.deps.signatures!.candidates!(selectorOf(7))).map(c => c.signature), ['mine(uint256)']);
  assert.deepEqual(own.left(), { contracts: 1, selectors: 1, most: 1 });

  // No allowance: the dependencies as they are.
  for (const most of [Infinity, 0]) assert.equal(sparing(deps, most).deps, deps);
  assert.equal(sparing({}, 5).deps.abis, undefined);
  assert.equal(LOOKUPS_PER_PREVIEW, 64);
  assert.equal(leftOutMessage({ contracts: 1, selectors: 0, most: 64 }), 'This request names more than one preview looks up (64 contracts and 64 function selectors): 1 contract was not looked up. Those are shown by address, and their calls by what is known without asking: a name, a token\'s symbol or a function\'s name that is missing for them may only not have been looked for.');
  assert.match(leftOutMessage({ contracts: 1_200, selectors: 2, most: 64 }), /: 1,200 contracts and 2 function selectors were not looked up\. /);
});

test('A request that names more than a preview looks up is previewed with what was looked up, and says so at caution', async () => {
  const unknown = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ target: address(from + i), data: `${selectorOf(from + i)}${'00'.repeat(32)}` }));
  const send = (data: string, deps: Dependencies, lookups?: number) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: ME, to: ME, data, chainId: '0x1' }] }, {}, deps, { lookups });

  // 200 calls to 200 contracts nobody knows, each a function nobody knows: 64 of each are looked up.
  const many = counting();
  const p = await send(batch(unknown(200)), many.deps);
  for (const kind of ['abis', 'facets', 'tokens', 'collections', 'signatures'] as const) assert.ok(new Set(many.asked[kind]).size <= 64, `${kind}: ${new Set(many.asked[kind]).size}`);
  assert.equal(new Set([...many.asked.abis, ...many.asked.tokens, ...many.asked.collections, ...many.asked.facets.map(k => k.slice(0, k.lastIndexOf(':')))]).size, 64);
  assert.equal(new Set(many.asked.signatures).size, 64);
  const said = p.warnings.filter(w => w.code === 'lookups_limited');
  assert.deepEqual(said.map(w => w.severity), ['caution']);
  assert.match(said[0].message, /^This request names more than one preview looks up \(64 contracts and 64 function selectors\): 136 contracts and 136 function selectors were not looked up\. /);
  // Every call is still there, and each one that couldn't be read says so itself.
  assert.match(p.title, /200 calls/);
  assert.equal(p.warnings.filter(w => w.code === 'unknown_function').length, 200);

  // The same request reads the same a second time: the allowance is by what it names, not by what was at hand.
  const again = await send(batch(unknown(200)), many.deps);
  assert.deepEqual(again.warnings.map(w => w.message), p.warnings.map(w => w.message));

  // A request within the allowance says nothing of it, and so does one whose calls need no asking: 200 transfers
  // of a built-in token to 200 accounts, and then an approval of a token nobody knows, which is looked up.
  const few = counting();
  assert.equal((await send(batch(unknown(64)), few.deps)).warnings.some(w => w.code === 'lookups_limited'), false);
  assert.equal(new Set(few.asked.signatures).size, 64);
  const honest = counting();
  const transfers = Array.from({ length: 199 }, (_, i) => ({ target: USDC, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [address(1000 + i) as Hex, 1_000_000n] }) }));
  const withApproval = await send(batch([...transfers, { target: address(5), data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [address(6) as Hex, 2n ** 256n - 1n] }) }]), honest.deps);
  assert.equal(withApproval.warnings.some(w => w.code === 'lookups_limited'), false);
  assert.ok(honest.asked.tokens.includes(`1:${address(5)}`));
  assert.ok(new Set([...honest.asked.abis, ...honest.asked.tokens]).size <= 8, `${new Set([...honest.asked.abis, ...honest.asked.tokens]).size} contracts asked about`);
  assert.ok(withApproval.warnings.some(w => w.code === 'unlimited_approval'));

  // Another allowance, or none (previewRequest's `lookups`).
  const tight = counting();
  const limited = await send(batch(unknown(10)), tight.deps, 4);
  assert.match(limited.warnings.find(w => w.code === 'lookups_limited')!.message, /\(4 contracts and 4 function selectors\): 6 contracts and 6 function selectors were not looked up/);
  const open = counting();
  assert.equal((await send(batch(unknown(200)), open.deps, Infinity)).warnings.some(w => w.code === 'lookups_limited'), false);
  assert.equal(new Set(open.asked.signatures).size, 200);

  // A batch of batches (wallet_sendCalls) has one allowance, not one for each call.
  const nested = counting();
  const calls = Array.from({ length: 8 }, (_, i) => ({ to: ME, data: batch(unknown(20, i * 20)) }));
  const whole = await previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', from: ME, chainId: '0x1', calls }] }, {}, nested.deps);
  assert.equal(new Set(nested.asked.signatures).size, 64);
  assert.equal(whole.warnings.filter(w => w.code === 'lookups_limited').length, 1);
  assert.equal(whole.attention === 'caution' || whole.attention === 'danger', true);
});

test('Against a node and lookup services: one request asks them a bounded number of times', async () => {
  // What live mode's resolvers ask for each contract and selector, counted at the fetch they are built on.
  let requests = 0;
  const rpc = { has: () => true, call: async (_c: number, method: string) => { requests++; if (method === 'eth_getCode') return '0x6000'; if (method === 'eth_getStorageAt') return `0x${'00'.repeat(32)}`; const e = new Error('execution reverted') as Error & { rpcError: boolean }; e.rpcError = true; throw e; } };
  const source: AbiSource = { lookup: async () => { requests++; return null; } };
  const database: SignatureResolver = { lookup: async () => { requests++; return []; } };
  const deps: Dependencies = { abis: new ContractAbiResolver({ sources: [source], rpc }), tokens: new ChainedTokenRegistry([new StaticTokenRegistry(), new OnchainTokenRegistry(rpc)]), signatures: new ChainedSignatures([database]) };
  const unknown = Array.from({ length: 200 }, (_, i) => ({ target: address(i), data: `${selectorOf(i)}${'00'.repeat(32)}` }));
  const request = { method: 'eth_sendTransaction', params: [{ from: ME, to: ME, data: batch(unknown), chainId: '0x1' }] };
  await previewRequest(request, {}, deps);
  const bounded = requests;
  // (For each contract: its ABI, its code and four slots for a proxy, two calls for a facet; a database for each selector.)
  assert.ok(bounded > 0 && bounded <= 64 * 12, `${bounded} requests`);
  // Without the allowance it was as many as the request named.
  requests = 0;
  const fresh: Dependencies = { abis: new ContractAbiResolver({ sources: [source], rpc }), tokens: new ChainedTokenRegistry([new StaticTokenRegistry(), new OnchainTokenRegistry(rpc)]), signatures: new ChainedSignatures([database]) };
  await previewRequest(request, {}, fresh, { lookups: Infinity });
  assert.ok(requests >= 200 * 6, `${requests} requests without`);
  assert.ok(requests > bounded * 2.5, `${requests} without, ${bounded} with`);
});

test('Live mode knows its token list without asking, past the allowance too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'signing-preview-allowance-'));
  const file = join(dir, 'tokens.json');
  writeFileSync(file, JSON.stringify({ name: 'mine', tokens: [{ chainId: 1, address: address(900), symbol: 'LIST', decimals: 6 }] }));
  const fetchImpl = (async (_input: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}');
    const answer = (b: { id: number; method: string }) => ({ jsonrpc: '2.0', id: b.id, ...(b.method === 'eth_chainId' ? { result: '0x1' } : { error: { code: 3, message: 'execution reverted' } }) });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const { deps } = liveSetup({ ETHEREUM_RPC_URL: 'http://node.test/', TOKEN_LIST_FILE: file, SIGNING_PREVIEW_PRICES: 'off', SIGNING_PREVIEW_OFFLINE_LOOKUPS: '1' }, { fetchImpl });
  assert.equal((await deps.offline!.tokens!.get(1, address(900)))?.symbol, 'LIST');
  assert.equal((await deps.offline!.tokens!.get(1, USDC))?.symbol, 'USDC');
  const { deps: spared, left } = sparing(deps, 1);
  await spared.abis!.resolve(1, address(0));
  assert.equal((await spared.tokens!.get(1, address(900)))?.symbol, 'LIST');
  assert.equal(await spared.tokens!.get(1, address(901)), undefined);
  assert.deepEqual(left(), { contracts: 1, selectors: 0, most: 1 });
});
