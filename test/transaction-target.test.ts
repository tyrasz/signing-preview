// What a transaction's data is sent to: a token's own call with the chain's coin attached, an address with no
// contract (where the data runs nothing and the coin is a plain send), and an NFT collection, whose approve and
// transferFrom are spelled as a token's are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, parseAbi } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { nodeRuns, StaticTokenRegistry } from '../src/chains.ts';
import type { Dependencies, PreviewContext, TokenRegistry } from '../src/types.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { codes, detail, mockDeps, NOW } from './helpers.ts';

const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', PLAIN = '0x1234567890123456789012345678901234567890', APES = '0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d';
const ETH = '0xde0b6b3a7640000', ZERO = '0x0000000000000000000000000000000000000000';
const ABI = parseAbi([
  'function transfer(address to, uint256 amount)',
  'function approve(address spender, uint256 amount)',
  'function transferFrom(address from, address to, uint256 amount)',
  'function safeTransferFrom(address from, address to, uint256 tokenId)',
  'function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)',
  'function swap(uint256 amountIn, address to)',
]);
const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [BOB, 1_000_000n] });
const reverted = () => Object.assign(new Error('execution reverted'), { rpcError: true });

/** A node for Ethereum and Base: each address's code, and what a contract says of being an NFT collection. */
function node(code: Record<string, string>, options: { erc721?: string[]; down?: boolean; asked?: string[] } = {}): Dependencies['rpc'] {
  return {
    has: chainId => chainId === 1 || chainId === 8453,
    call: async (_chainId, method, params) => {
      options.asked?.push(method);
      if (options.down) throw new Error('fetch failed');
      if (method === 'eth_getCode') return code[String(params[0]).toLowerCase()] ?? '0x';
      if (method === 'eth_call') {
        const { to, data } = params[0] as { to: string; data: string };
        if (data.startsWith('0x01ffc9a780ac58cd') && code[to.toLowerCase()]) { if (options.erc721?.includes(to.toLowerCase())) return `0x${'0'.repeat(63)}1`; throw reverted(); }
        return '0x';
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}
const collections: TokenRegistry = { get: async () => undefined, collection: async (_chainId, address) => (address.toLowerCase() === APES ? { symbol: 'BAYC', name: 'BoredApeYachtClub' } : undefined) };
const send = (tx: object, rpc?: Dependencies['rpc'], context: PreviewContext = {}, tokens: TokenRegistry = new StaticTokenRegistry()) =>
  previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, ...tx }] }, { chainId: 1, account: ALICE, now: NOW, ...context }, { ...mockDeps(), tokens, ...(rpc ? { rpc } : { rpc: undefined }) });

test("The chain's coin sent with a token's own call is a caution, and is shown leaving", async () => {
  const plain = await send({ to: USDC, data: transfer });
  assert.equal(plain.title, 'Send 1 USDC');
  assert.deepEqual(codes(plain), []);
  assert.deepEqual(plain.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol}`), ['out 1 USDC']);

  // It read the same with 1 ETH attached, the ETH a detail and no warning: a contract that accepts it keeps it.
  const withCoin = await send({ to: USDC, data: transfer, value: ETH });
  assert.equal(withCoin.title, 'Send 1 USDC');
  assert.equal(withCoin.attention, 'caution');
  assert.deepEqual(codes(withCoin), ['value_with_token_call']);
  assert.match(withCoin.warnings[0].message, /also sends 1 ETH to the contract it calls \(0xa0b8…eb48\).*keeps the 1 ETH/);
  assert.deepEqual(withCoin.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol} ${c.asset} ${c.basis}`), [`out 1 USDC ${USDC} requested`, 'out 1 ETH native requested']);

  // An approval with the coin attached, the same; wrapping it is what the coin is for.
  const approval = await send({ to: USDC, data: encodeFunctionData({ abi: ABI, functionName: 'approve', args: [BOB, 5n] }), value: ETH });
  assert.ok(codes(approval).includes('value_with_token_call'));
  const wrap = await send({ to: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', data: '0xd0e30db0', value: ETH });
  assert.ok(!codes(wrap).includes('value_with_token_call'));
});

test('Data sent to an address with no contract is said as what it is: a send of the coin, or nothing', async () => {
  const empty = node({});
  // transfer(…) to a plain address with 1 ETH: it read as "Send 1000000 base units of token …" at caution.
  const sent = await send({ to: PLAIN, data: transfer, value: ETH }, empty);
  assert.equal(sent.title, 'Send 1 ETH to 0x1234…7890');
  assert.match(sent.summary, /^Sends 1 ETH to 0x1234…7890, an address with no contract: the data sent with it runs nothing\.$/);
  assert.equal(sent.attention, 'danger');
  assert.deepEqual(sent.warnings.filter(w => w.code === 'call_to_no_code').map(w => w.severity), ['danger']);
  assert.match(sent.warnings.find(w => w.code === 'call_to_no_code')!.message, new RegExp(`^${PLAIN} has no contract on Ethereum: .*the 1 ETH sent with it goes to that address as a plain transfer\\.$`));
  assert.ok(!codes(sent).includes('value_with_token_call'));
  assert.deepEqual(sent.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol} ${c.asset}`), ['out 1 ETH native']);
  assert.equal(sent.decoding.decoder, 'call_to_no_code');
  // What the data spells is one detail; what was said of the token it would be of is taken back (its name
  // unverified, a transfer's recipient and amount): there is no token.
  assert.deepEqual(sent.details.map(x => x.label), ['Native value attached', 'Address', 'Data', 'The data reads as']);
  assert.equal(detail(sent, 'The data reads as'), `Send 1000000 base units of token ${PLAIN}`);
  assert.equal(detail(sent, 'Data'), '68 bytes, which run nothing');
  assert.deepEqual(codes(sent), ['call_to_no_code']);
  assert.deepEqual(sent.decoding.notes.filter(n => /ERC-20/.test(n)), []);

  // With nothing attached, nothing happens but the fee.
  const nothing = await send({ to: PLAIN, data: transfer }, empty);
  assert.equal(nothing.title, 'Call 0x1234…7890, where there is no contract');
  assert.deepEqual(nothing.warnings.filter(w => w.code === 'call_to_no_code').map(w => w.severity), ['caution']);
  assert.match(nothing.warnings.find(w => w.code === 'call_to_no_code')!.message, /Nothing moves, and the network fee is still paid\.$/);
  assert.deepEqual(nothing.assetChanges, []);
  assert.equal(nothing.attention, 'caution');
  // An allowance of everything, sent to no contract, allows nothing.
  const allowance = await send({ to: PLAIN, data: encodeFunctionData({ abi: ABI, functionName: 'approve', args: [BOB, 2n ** 256n - 1n] }) }, empty);
  assert.deepEqual(codes(allowance), ['call_to_no_code']);

  // A call nothing reads, the same: "Call contract 0x1234…" of an address with no contract.
  const unread = await send({ to: PLAIN, data: encodeFunctionData({ abi: ABI, functionName: 'swap', args: [5n, BOB] }), value: ETH }, empty);
  assert.equal(unread.title, 'Send 1 ETH to 0x1234…7890');
  assert.equal(detail(unread, 'The data reads as'), 'Call contract 0x1234…7890');
  assert.deepEqual(codes(unread), ['call_to_no_code']);

  // A known token's address on a chain it has no contract on (USDC's Ethereum address, on Base).
  const elsewhere = await send({ to: USDC, data: transfer, chainId: '0x2105' }, empty, { chainId: 8453 });
  assert.match(elsewhere.warnings.find(w => w.code === 'call_to_no_code')!.message, /has no contract on Base:/);
});

test('The address is asked of the chain as it is: where it has a contract, or the chain can\'t say, nothing changes', async () => {
  const withCode = await send({ to: PLAIN, data: transfer, value: ETH }, node({ [PLAIN]: '0x6080' }));
  assert.equal(withCode.title, `Send 1000000 base units of token ${PLAIN}`);
  assert.ok(!codes(withCode).includes('call_to_no_code'));
  // An account delegated to a contract (EIP-7702) has code.
  assert.ok(!codes(await send({ to: PLAIN, data: transfer }, node({ [PLAIN]: `0xef0100${BOB.slice(2)}` }))).includes('call_to_no_code'));
  // A node that doesn't answer, and no node at all: unknown counts as a contract.
  assert.ok(!codes(await send({ to: PLAIN, data: transfer, value: ETH }, node({}, { down: true }))).includes('call_to_no_code'));
  assert.ok(!codes(await send({ to: PLAIN, data: transfer, value: ETH })).includes('call_to_no_code'));

  const empty = node({});
  // A plain send (no data), text sent as data, and the sender's own account aren't calls that need a contract.
  assert.deepEqual(codes(await send({ to: PLAIN, value: ETH }, empty)), []);
  const text = await send({ to: PLAIN, data: `0x${Buffer.from('gm, see you there', 'utf8').toString('hex')}` }, empty);
  assert.equal(text.decoding.decoder, 'calldata_text');
  assert.ok(!codes(text).includes('call_to_no_code'));
  assert.ok(!codes(await send({ to: ALICE, data: transfer }, empty)).includes('call_to_no_code'));
  // A precompile, and Base's own contracts (its B20 factory has no code on the chain; its node runs it).
  assert.ok(!codes(await send({ to: '0x0000000000000000000000000000000000000004', data: '0x1234567890' }, empty)).includes('call_to_no_code'));
  const factory = '0xb20f000000000000000000000000000000000000';
  assert.ok(!codes(await send({ to: factory, data: '0x12345678', chainId: '0x2105' }, empty, { chainId: 8453 })).includes('call_to_no_code'));
  assert.ok(codes(await send({ to: factory, data: '0x12345678' }, empty)).includes('call_to_no_code'));
  assert.equal(nodeRuns(8453, `0xB2${'0'.repeat(19)}1${'ab'.repeat(9)}`), true);
  assert.equal(nodeRuns(1, `0xb2${'0'.repeat(19)}1${'ab'.repeat(9)}`), false);
  assert.equal(nodeRuns(8453, '0x8453000000000000000000000000000000000002'), true);
  assert.equal(nodeRuns(8453, '0x8453000000000000000000000000000000000003'), false);
  assert.equal(nodeRuns(8453, PLAIN), false);
  // Code the caller gives the address for the run (a state override) is a contract there.
  assert.ok(!codes(await send({ to: PLAIN, data: transfer }, empty, { stateOverrides: { [PLAIN]: { code: '0x6080' } } })).includes('call_to_no_code'));
  // A past block isn't asked about: the code read is the latest.
  assert.ok(!codes(await send({ to: PLAIN, data: transfer }, empty, { block: 21_000_000 } as PreviewContext)).includes('call_to_no_code'));
});

test("Where something before it can create the contract, a call to no contract is warned of and left as it reads", async () => {
  const empty = node({});
  // A batch's call: an earlier call of the batch can deploy what a later one calls.
  const batch = await previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x1', from: ALICE, atomicRequired: false, calls: [{ to: PLAIN, data: transfer, value: ETH }] }] },
    { chainId: 1, account: ALICE, now: NOW }, { ...mockDeps(), rpc: empty });
  const warned = batch.warnings.filter(w => w.code === 'call_to_no_code');
  assert.deepEqual(warned.map(w => w.severity), ['caution']);
  assert.match(warned[0].message, /has no contract on Ethereum now\. Unless an earlier call of the batch creates one there, this call's data runs nothing, and the 1 ETH it carries goes to that address as a plain transfer\.$/);

  // A transaction with others pending before it.
  const queued = await send({ to: PLAIN, data: transfer }, empty, { pendingTransactions: [{ to: BOB, value: '0x1' }] } as PreviewContext);
  assert.equal(queued.title, `Send 1000000 base units of token ${PLAIN}`);
  assert.match(queued.warnings.find(w => w.code === 'call_to_no_code')!.message, /Unless a transaction pending before this one creates one there, this call's data runs nothing\.$/);
  assert.equal(queued.decoding.decoder, 'erc20_transfer');
});

test("An NFT collection's approve and transferFrom are of one NFT, by its ID", async () => {
  const apes = node({ [APES]: '0x6080' }, { erc721: [APES] });
  // approve(BOB, 42) on the Bored Apes read "Allow … to spend 42 base units of token 0xbc4c…".
  const approval = await send({ to: APES, data: encodeFunctionData({ abi: ABI, functionName: 'approve', args: [BOB, 42n] }) }, apes, {}, collections);
  assert.equal(approval.title, 'Allow 0xb0b0…0002 to transfer BAYC #42');
  assert.match(approval.summary, /^Gives 0xb0b0…0002 the right to move BAYC #42, one NFT of the collection at 0xbc4c…f13d, out of the account that holds it\. The NFT doesn't move yet\.$/);
  assert.deepEqual(codes(approval), ['nft_approval']);
  assert.equal(approval.attention, 'caution');
  assert.equal(approval.decoding.decoder, 'erc721_approve');
  assert.equal(detail(approval, 'Collection'), `BAYC (${APES})`);
  assert.equal(detail(approval, 'NFT'), 'BAYC #42');

  // An approval of the zero address clears it.
  const cleared = await send({ to: APES, data: encodeFunctionData({ abi: ABI, functionName: 'approve', args: [ZERO, 42n] }) }, apes, {}, collections);
  assert.equal(cleared.title, 'Clear the approval of BAYC #42');
  assert.deepEqual(codes(cleared), []);

  // transferFrom of your own, and of another account's.
  const mine = await send({ to: APES, data: encodeFunctionData({ abi: ABI, functionName: 'transferFrom', args: [ALICE, BOB, 42n] }) }, apes, {}, collections);
  assert.equal(mine.title, 'Send BAYC #42 to 0xb0b0…0002');
  assert.equal(mine.decoding.decoder, 'erc721_transfer');
  assert.deepEqual(mine.assetChanges, [{ direction: 'out', account: ALICE, amount: '1', symbol: 'BAYC #42', raw: '1', asset: APES, standard: 'erc721', tokenId: '42', basis: 'requested' }]);
  const theirs = await send({ to: APES, data: encodeFunctionData({ abi: ABI, functionName: 'transferFrom', args: [PLAIN, BOB, 42n] }) }, apes, {}, collections);
  assert.equal(theirs.title, 'Transfer BAYC #42 from 0x1234…7890 to 0xb0b0…0002');
  assert.deepEqual(codes(theirs), ['transfer_from_other']);
  assert.deepEqual(theirs.assetChanges, []);

  // safeTransferFrom is a collection's alone: read without asking, with or without its data.
  const asked: string[] = [];
  const quiet = node({ [APES]: '0x6080' }, { asked });
  for (const args of [[ALICE, BOB, 7n], [ALICE, BOB, 7n, '0x00']] as const) {
    const safe = await send({ to: APES, data: encodeFunctionData({ abi: ABI, functionName: 'safeTransferFrom', args: args as never }) }, quiet);
    assert.equal(safe.title, 'Send NFT 0xbc4c…f13d #7 to 0xb0b0…0002');
    assert.equal(safe.decoding.decoder, 'erc721_transfer');
  }
  assert.ok(!asked.includes('eth_call'));

  // An NFT sent with the coin attached is warned of as a token's call is.
  assert.ok(codes(await send({ to: APES, data: encodeFunctionData({ abi: ABI, functionName: 'transferFrom', args: [ALICE, BOB, 42n] }), value: ETH }, apes, {}, collections)).includes('value_with_token_call'));
});

test("A contract that doesn't say it is a collection is read as a token, and one that can't be asked says what the number may be", async () => {
  // A token the list doesn't know, with a contract that answers no: as before.
  const token = await send({ to: PLAIN, data: encodeFunctionData({ abi: ABI, functionName: 'approve', args: [BOB, 42n] }) }, node({ [PLAIN]: '0x6080' }));
  assert.equal(token.title, `Allow 0xb0b0…0002 to spend 42 base units of token ${PLAIN}`);
  assert.doesNotMatch(token.warnings.find(w => w.code === 'unknown_token')!.message, /NFT/);

  // An allowance of everything is never an NFT's ID, whatever the contract says of itself.
  const all = await send({ to: APES, data: encodeFunctionData({ abi: ABI, functionName: 'approve', args: [BOB, 2n ** 256n - 1n] }) }, node({ [APES]: '0x6080' }, { erc721: [APES] }), {}, collections);
  assert.ok(codes(all).includes('unlimited_approval'));
  assert.equal(all.decoding.decoder, 'erc20_approve');

  // No node to ask: the amount stays in base units, and the warning says what else the number can be.
  const unasked = await send({ to: APES, data: encodeFunctionData({ abi: ABI, functionName: 'approve', args: [BOB, 42n] }) });
  assert.equal(unasked.title, `Allow 0xb0b0…0002 to spend 42 base units of token ${APES}`);
  assert.match(unasked.warnings.find(w => w.code === 'unknown_token')!.message, /If the contract is an NFT collection, the number is the ID of one NFT, not an amount\.$/);
  // (Not said of a transfer, which no collection has.)
  assert.doesNotMatch((await send({ to: APES, data: transfer })).warnings.find(w => w.code === 'unknown_token')!.message, /NFT/);
  // A known token is never asked.
  const asked: string[] = [];
  await send({ to: USDC, data: encodeFunctionData({ abi: ABI, functionName: 'approve', args: [BOB, 42n] }) }, node({ [USDC]: '0x6080' }, { asked }));
  assert.ok(!asked.includes('eth_call'));
});

test("A chain that isn't supported is told the chains that are", async () => {
  const p = await send({ to: BOB, value: '0x1', chainId: '0x539' }, undefined, { chainId: 1337 });
  const said = p.warnings.find(w => w.code === 'unsupported_chain')!.message;
  assert.match(said, /^Chain 1337 is not one of the supported networks \(Ethereum, [^)]+\)\./);
  for (const name of ['Arbitrum One', 'Base', 'OP Mainnet', 'Polygon', 'BNB Chain', 'HyperEVM', 'Ethereum Sepolia']) assert.ok(said.includes(name), name);
});
