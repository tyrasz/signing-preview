// One preview looks up so many contracts and selectors, and no more. What a request names is its own to choose,
// and each contract it named that the previewer hadn't seen was a dozen requests to the node and the lookup
// services: one request of 90 kB was 2,212 of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, parseAbi, toFunctionSelector, type Hex } from 'viem';
import { previewRequest } from '../src/index.ts';
import { LOOKUPS_PER_PREVIEW, NotRead, READS_PER_ADDRESS, leftOutMessage, namedAtTop, notReadMessage, sparing } from '../src/allowance.ts';
import { PASSING_FAILURE } from '../src/erc4337-sim.ts';
import { isRpcError } from '../src/rpc.ts';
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
  assert.deepEqual(left(), { contracts: 0, selectors: 0, most: 3, reads: 0, addresses: 0, mostReads: 24 });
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
  assert.deepEqual(left(), { contracts: 3, selectors: 0, most: 3, reads: 0, addresses: 0, mostReads: 24 });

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
  assert.deepEqual(left(), { contracts: 3, selectors: 5, most: 3, reads: 0, addresses: 0, mostReads: 24 });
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
  assert.deepEqual(left(), { contracts: 1, selectors: 0, most: 2, reads: 0, addresses: 0, mostReads: 16 });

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
  assert.deepEqual(own.left(), { contracts: 1, selectors: 1, most: 1, reads: 0, addresses: 0, mostReads: 8 });

  // No allowance: the dependencies as they are.
  for (const most of [Infinity, 0]) assert.equal(sparing(deps, most).deps, deps);
  assert.equal(sparing({}, 5).deps.abis, undefined);
  assert.equal(LOOKUPS_PER_PREVIEW, 64);
  assert.equal(leftOutMessage({ contracts: 1, selectors: 0, most: 64, reads: 0, addresses: 0, mostReads: 512 }), 'This request names more than one preview looks up (64 contracts and 64 function selectors): 1 contract was not looked up. Those are shown by address, and their calls by what is known without asking: a name, a token\'s symbol or a function\'s name that is missing for them may only not have been looked for.');
  assert.match(leftOutMessage({ contracts: 1_200, selectors: 2, most: 64, reads: 0, addresses: 0, mostReads: 512 }), /: 1,200 contracts and 2 function selectors were not looked up\. /);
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
  assert.deepEqual(left(), { contracts: 1, selectors: 0, most: 1, reads: 0, addresses: 0, mostReads: 8 });
});

/** A node that counts what it is asked: the account has code (a smart account's), every call reverts, an account holds 1 ETH. */
function node() {
  const asked: { chainId: number; method: string; params: unknown[] }[] = [];
  const rpc = {
    has: (chainId: number) => chainId === 1,
    call: async (chainId: number, method: string, params: unknown[]) => {
      asked.push({ chainId, method, params });
      if (method === 'eth_getCode') return String(params[0]).toLowerCase() === ME ? '0x6000' : '0x';
      if (method === 'eth_getBalance') return '0xde0b6b3a7640000';
      if (method === 'eth_getTransactionCount') return '0x1';
      if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x3b9aca00', gasLimit: '0x1c9c380', timestamp: '0x65000000' };
      if (method === 'eth_maxPriorityFeePerGas') return '0x3b9aca00';
      const e = new Error('execution reverted') as Error & { rpcError: boolean }; e.rpcError = true; throw e;
    },
  };
  const of = (a: { method: string; params: unknown[] }) => (a.method === 'eth_call' ? (a.params[0] as { to: string }).to : typeof a.params[0] === 'string' && /^0x[0-9a-f]{40}$/i.test(a.params[0] as string) ? a.params[0] as string : undefined)?.toLowerCase();
  return { rpc, asked, addresses: () => new Set(asked.map(of).filter((a): a is string => !!a)) };
}

test('The first addresses a preview reads on the chain are read, so many times in all, and the rest are not asked', async () => {
  const { rpc, asked } = node();
  const { deps: spared, left } = sparing({ rpc }, 3, { reads: 10, own: [ME.toUpperCase().replace('0X', '0x')] });
  const call = (to: string, data = '0x01ffc9a7') => spared.rpc!.call(1, 'eth_call', [{ to, data }, 'latest']).then(() => 'answered', e => e as Error);
  const code = (a: string) => spared.rpc!.call(1, 'eth_getCode', [a, 'latest']).then(() => 'answered', e => e as Error);
  assert.equal(spared.rpc!.has(1), true);
  assert.equal(spared.rpc!.has(8453), false);

  // Three addresses, whichever read asks first: a call to one, another's code, a third's storage. Read again, they are.
  assert.equal(isRpcError(await call(address(0))), true);
  assert.equal(await code(address(1)), 'answered');
  await spared.rpc!.call(1, 'eth_getStorageAt', [address(2), '0x0', 'latest']).catch(() => undefined);
  assert.equal(await code(address(0).toUpperCase().replace('0X', '0x')), 'answered');
  assert.equal(asked.length, 4);
  assert.deepEqual(left(), { contracts: 0, selectors: 0, most: 3, reads: 0, addresses: 0, mostReads: 10 });

  // A fourth is not read: nothing is sent, and what asked is told so. Not as the node's answer (nothing was said
  // of the contract), and not as a failure that passes (asking again is refused again).
  const refused = await call(address(3));
  assert.ok(refused instanceof NotRead);
  assert.equal(refused.name, 'NotRead');
  assert.equal(refused.message, 'not read: one preview reads 3 addresses on a chain, and this one has');
  assert.equal(isRpcError(refused), false);
  assert.equal(PASSING_FAILURE.test(refused.message), false);
  assert.ok((await code(address(3))) instanceof NotRead);
  assert.ok((await spared.rpc!.call(1, 'eth_getBalance', [address(4), 'latest']).then(() => 'answered', e => e as Error)) instanceof NotRead);
  // (The same address on another chain is another address.)
  assert.ok((await spared.rpc!.call(8453, 'eth_getCode', [address(0), 'latest']).then(() => 'answered', e => e as Error)) instanceof NotRead);
  assert.equal(asked.length, 4);
  assert.deepEqual(left(), { contracts: 0, selectors: 0, most: 3, reads: 4, addresses: 3, mostReads: 10 });

  // The request's own account is read whatever else was: it isn't one of the three.
  assert.equal(await code(ME), 'answered');
  assert.equal(await spared.rpc!.call(1, 'eth_getTransactionCount', [ME, 'pending']), '0x1');
  // A read that is of no address (a block, a fee) is one of the reads in all, and of no address's allowance.
  assert.equal(typeof await spared.rpc!.call(1, 'eth_getBlockByNumber', ['latest', false]), 'object');
  assert.equal(asked.length, 7);

  // Ten reads in all: the tenth is made, and then none is, of an address read before, of the account, or of none.
  for (let i = 0; i < 3; i++) assert.equal(await code(address(i)), 'answered');
  assert.equal(asked.length, 10);
  const over = await code(address(0));
  assert.ok(over instanceof NotRead);
  assert.equal(over.message, "not read: one preview reads a chain's node 10 times, and this one has");
  assert.equal(PASSING_FAILURE.test(over.message), false);
  assert.ok((await code(ME)) instanceof NotRead);
  assert.ok((await spared.rpc!.call(1, 'eth_getBlockByNumber', ['latest', false]).then(() => 'answered', e => e as Error)) instanceof NotRead);
  assert.equal(asked.length, 10);
  assert.deepEqual(left(), { contracts: 0, selectors: 0, most: 3, reads: 7, addresses: 3, mostReads: 10 });

  // A read nothing waits for is no unhandled rejection (a caller asks several and waits for them in turn).
  const unhandled: unknown[] = [], note = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', note);
  void spared.rpc!.call(1, 'eth_getCode', [address(9), 'latest']);
  await new Promise(resolve => setTimeout(resolve, 20));
  process.off('unhandledRejection', note);
  assert.deepEqual(unhandled, []);

  // Eight reads for each address unless said; no allowance, the client as it is.
  assert.equal(READS_PER_ADDRESS, 8);
  assert.equal(sparing({ rpc }, 5).left().mostReads, 40);
  assert.equal(sparing({ rpc }).left().mostReads, 512);
  for (const most of [Infinity, 0]) assert.equal(sparing({ rpc }, most).deps.rpc, rpc);

  // What is at the top of a request: its account, an address among its parameters, a transaction's from and to.
  assert.deepEqual(namedAtTop({ method: 'eth_sendTransaction', params: [{ from: ME, to: USDC.toUpperCase().replace('0X', '0x'), data: '0x' }] }, { account: address(7) }), [address(7), ME, USDC]);
  assert.deepEqual(namedAtTop({ method: 'personal_sign', params: ['0x1234', ME] }), [ME]);
  assert.deepEqual(namedAtTop({ method: 'eth_sendUserOperation', params: [{ sender: ME, callData: '0x' }, address(8)] }), [ME, address(8)]);
  // (Not what its calls name, and nothing of what isn't a request.)
  assert.deepEqual(namedAtTop({ method: 'wallet_sendCalls', params: [{ from: ME, calls: [{ to: address(1) }, { to: address(2) }] }] }), [ME]);
  assert.deepEqual(namedAtTop({ method: 'x', params: Array.from({ length: 50 }, (_, i) => address(i)) }).length, 4);
  for (const not of [null, undefined, 7, 'text', {}, { params: null }, { params: [null, 5, [ME]] }, { get params(): unknown { throw new Error('no'); } }]) assert.deepEqual(namedAtTop(not, null), []);

  assert.equal(notReadMessage({ contracts: 0, selectors: 0, most: 64, reads: 1, addresses: 1, mostReads: 512 }), "Previewing this request takes more reads of the chain than one preview makes (of 64 addresses besides the request's own account and target, and 512 reads in all): 1 read was not made, of 1 more address. What rests on a read (whether an address is a contract, whether a token is an NFT collection, what an account holds, how an operation would run) was not checked where the read was not made, and is said as not read where the preview needed it.");
  assert.match(notReadMessage({ contracts: 0, selectors: 0, most: 64, reads: 1_088, addresses: 0, mostReads: 512 }), /: 1,088 reads were not made\. What rests/);
});

test('A request whose preview takes more reads of the chain than a preview makes is previewed with those it made, and says so at caution', async () => {
  const approvals = (n: number, token: (i: number) => string, amount = 0n) => Array.from({ length: n }, (_, i) => ({ target: token(i), data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [address(5000 + i) as Hex, amount] }) }));
  const send = (data: string, deps: Dependencies, lookups?: number) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: ME, to: ME, data, chainId: '0x1' }] }, {}, deps, { lookups });

  // 200 revokes of 200 tokens nobody knows. Each token is asked what it is (twice: whether it is an NFT collection,
  // whether it is a Compound market): 64 of them are.
  const many = node();
  const p = await send(batch(approvals(200, i => address(i))), { rpc: many.rpc });
  const tokensRead = [...many.addresses()].filter(a => a !== ME);
  assert.equal(tokensRead.length, 64);
  assert.ok(many.asked.length <= 512, `${many.asked.length} reads`);
  const said = p.warnings.filter(w => w.code === 'reads_limited');
  assert.deepEqual(said.map(w => w.severity), ['caution']);
  assert.match(said[0].message, /^Previewing this request takes more reads of the chain than one preview makes \(of 64 addresses besides the request's own account and target, and 512 reads in all\): 272 reads were not made, of 136 more addresses\. /);
  assert.equal(p.attention === 'caution' || p.attention === 'danger', true);
  // Every call is still there, and the account's own nonce and balance were read, though the batch's calls were
  // read first and are more than a preview reads.
  assert.match(p.title, /200 calls/);
  for (const method of ['eth_getTransactionCount', 'eth_getBalance']) assert.ok(many.asked.some(a => a.method === method && String(a.params[0]).toLowerCase() === ME), method);

  // The same request reads the same a second time.
  const again = node();
  assert.deepEqual((await send(batch(approvals(200, i => address(i))), { rpc: again.rpc })).warnings.map(w => w.message), p.warnings.map(w => w.message));

  // Within the allowance nothing is said, and nothing is left unread: 64 revokes of 64 tokens.
  const few = node();
  const within = await send(batch(approvals(64, i => address(i))), { rpc: few.rpc });
  assert.equal(within.warnings.some(w => w.code === 'reads_limited'), false);
  assert.equal([...few.addresses()].filter(a => a !== ME).length, 64);

  // Many reads of one address: 320 revokes of one token, in two batches, are 640 reads of it, and a preview makes
  // 512 in all.
  const one = node();
  const same = await previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', from: ME, chainId: '0x1', calls: [0, 1].map(() => ({ to: ME, data: batch(approvals(160, () => address(0))) })) }] }, {}, { rpc: one.rpc });
  assert.equal(one.asked.length, 512);
  assert.deepEqual([...one.addresses()].filter(a => a !== ME), [address(0)]);
  assert.match(same.warnings.find(w => w.code === 'reads_limited')!.message, /and 512 reads in all\): \d+ reads were not made\. What rests/);

  // Another allowance, or none (previewRequest's `lookups`).
  const tight = node();
  const limited = await send(batch(approvals(10, i => address(i))), { rpc: tight.rpc }, 4);
  assert.equal([...tight.addresses()].filter(a => a !== ME).length, 4);
  assert.ok(tight.asked.length <= 32);
  assert.match(limited.warnings.find(w => w.code === 'reads_limited')!.message, /\(of 4 addresses besides the request's own account and target, and 32 reads in all\)/);
  const open = node();
  assert.equal((await send(batch(approvals(200, i => address(i))), { rpc: open.rpc }, Infinity)).warnings.some(w => w.code === 'reads_limited'), false);
  assert.equal([...open.addresses()].filter(a => a !== ME).length, 200);
});
