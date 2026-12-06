// Seaport order signatures: listings, offers, bulk listings, and the drainer pattern (giving NFTs for nothing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import type { Dependencies, TokenRegistry } from '../src/types.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { codes, detail, NOW } from './helpers.ts';

const SEAPORT = '0x0000000000000068F116a894984e2DB1123eB395';
const APES = '0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d', WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const FEE = '0x0000a26b00c1F0DF003000390027140000fAa719', CONDUIT_KEY = '0x0000007b02230091a7ed01230072f7006a004d60a8d4e71d599b8104250f0000';
const E = 10n ** 18n;
const tokens: TokenRegistry = { get: (c, a) => new StaticTokenRegistry().get(c, a), collection: async (_c, a) => (a.toLowerCase() === APES ? { symbol: 'BAYC', name: 'BoredApeYachtClub' } : undefined) };
const deps: Dependencies = { tokens };
const TYPES = {
  EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
  OrderComponents: [{ name: 'offerer', type: 'address' }, { name: 'zone', type: 'address' }, { name: 'offer', type: 'OfferItem[]' }, { name: 'consideration', type: 'ConsiderationItem[]' }, { name: 'orderType', type: 'uint8' },
    { name: 'startTime', type: 'uint256' }, { name: 'endTime', type: 'uint256' }, { name: 'zoneHash', type: 'bytes32' }, { name: 'salt', type: 'uint256' }, { name: 'conduitKey', type: 'bytes32' }, { name: 'counter', type: 'uint256' }],
  OfferItem: [{ name: 'itemType', type: 'uint8' }, { name: 'token', type: 'address' }, { name: 'identifierOrCriteria', type: 'uint256' }, { name: 'startAmount', type: 'uint256' }, { name: 'endAmount', type: 'uint256' }],
  ConsiderationItem: [{ name: 'itemType', type: 'uint8' }, { name: 'token', type: 'address' }, { name: 'identifierOrCriteria', type: 'uint256' }, { name: 'startAmount', type: 'uint256' }, { name: 'endAmount', type: 'uint256' }, { name: 'recipient', type: 'address' }],
};
const ZERO = '0x0000000000000000000000000000000000000000';
const nft = (id: number) => ({ itemType: '2', token: APES, identifierOrCriteria: String(id), startAmount: '1', endAmount: '1' });
const eth = (wei: bigint, recipient: string) => ({ itemType: '0', token: ZERO, identifierOrCriteria: '0', startAmount: wei.toString(), endAmount: wei.toString(), recipient });
const start = Math.floor(NOW / 1000), month = 30 * 86_400;
const components = (offer: unknown[], consideration: unknown[], o: Record<string, unknown> = {}) => ({ offerer: ALICE, zone: ZERO, offer, consideration, orderType: '0', startTime: String(start), endTime: String(start + month),
  zoneHash: `0x${'00'.repeat(32)}`, salt: '0x1', conduitKey: CONDUIT_KEY, counter: '0', ...o });
const sign = (message: unknown, primaryType = 'OrderComponents', types: Record<string, unknown> = TYPES, verifyingContract = SEAPORT) =>
  previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, JSON.stringify({ domain: { name: 'Seaport', version: '1.6', chainId: 1, verifyingContract }, types, primaryType, message })] }, { now: NOW }, deps);

test('An OpenSea listing: the NFT you give, what you receive, and the fee the buyer also pays', async () => {
  const p = await sign(components([nft(42)], [eth(9_750_000_000_000_000_000n, ALICE), eth(250_000_000_000_000_000n, FEE)]));
  assert.equal(p.title, 'List BAYC #42 for 9.75 ETH');
  assert.equal(p.decoding.decoder, 'seaport_order');
  assert.equal(detail(p, 'You give'), 'BAYC #42');
  assert.equal(detail(p, 'You receive'), '9.75 ETH');
  assert.equal(detail(p, 'Also paid by the buyer'), '0.25 ETH to OpenSea fee');
  assert.match(detail(p, 'Marketplace')!, /^Seaport 1\.6/);
  assert.match(detail(p, 'Conduit')!, /^OpenSea conduit/);
  assert.equal(p.attention, 'none');
  assert.deepEqual(p.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol}`), ['out 1 BAYC #42', 'in 9.75 ETH']);
});

test('The drainer pattern: NFTs for nothing, or for dust, is danger; payment mostly elsewhere and long validity are cautions', async () => {
  const free = await sign(components([nft(42), nft(43)], [eth(1n, BOB)]));
  assert.equal(free.title, 'Give away BAYC #42 and BAYC #43');
  assert.equal(free.attention, 'danger');
  assert.ok(codes(free).includes('seaport_nothing_in_return'));
  const dust = await sign(components([nft(42)], [eth(1000n, ALICE)]));
  assert.ok(codes(dust).includes('seaport_almost_nothing'));
  const elsewhere = await sign(components([nft(42)], [eth(E / 10n, ALICE), eth(9n * E, BOB)]));
  assert.ok(codes(elsewhere).includes('seaport_payment_elsewhere'));
  const forever = await sign(components([nft(42)], [eth(10n * E, ALICE)], { endTime: ((1n << 256n) - 1n).toString() }));
  assert.ok(codes(forever).includes('long_expiry'));
  assert.ok(codes(await sign(components([nft(42)], [eth(10n * E, ALICE)]), 'OrderComponents', TYPES, BOB)).includes('unknown_seaport'));
});

test("Amounts that change over an order's time are counted at the least received and the most given", async () => {
  const falls = (from: bigint, to: bigint, recipient: string) => ({ ...eth(from, recipient), endAmount: to.toString() });
  // A listing whose price falls from 1.95 ETH to 1 wei: whoever holds the signature fills it at the end, for
  // nothing. It was counted at its start, and read as an ordinary listing with no warning.
  const drained = await sign(components([nft(42)], [falls(1_950_000_000_000_000_000n, 1n, ALICE), falls(50_000_000_000_000_000n, 1n, FEE)]));
  assert.equal(drained.attention, 'danger');
  assert.deepEqual(codes(drained).filter(c => c.startsWith('seaport_')), ['seaport_almost_nothing', 'seaport_amounts_change']);
  assert.match(drained.warnings.find(w => w.code === 'seaport_almost_nothing')!.message, /^This order gives BAYC #42 for as little as 0\.000000000000000001 ETH: almost nothing\./);
  assert.deepEqual(drained.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol}`), ['out 1 BAYC #42', 'in 0.000000000000000001 ETH']);
  assert.equal(detail(drained, 'You receive'), "1.95 ETH → 0.000000000000000001 ETH over the order's time");

  // A falling-price listing with a floor worth having: a caution, and the floor is what is counted.
  const auction = await sign(components([nft(42)], [falls(2n * E, E, ALICE), falls(E / 20n, E / 40n, FEE)]));
  assert.equal(auction.attention, 'caution');
  assert.deepEqual(codes(auction), ['seaport_amounts_change']);
  assert.match(auction.warnings[0].message, /amounts change over its time, and whoever fills it picks when: count on receiving as little as 1 ETH\.$/);
  assert.deepEqual(auction.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol}`), ['out 1 BAYC #42', 'in 1 ETH']);
  // (The fee is the larger part at neither end: the steepest fall isn't "payment elsewhere".)
  const steep = await sign(components([nft(42)], [falls(10n * E, E / 10n, ALICE), falls(E / 4n, E / 400n, FEE)]));
  assert.ok(!codes(steep).includes('seaport_payment_elsewhere'));
  // One where the fee outgrows the payment by the end is.
  const skewed = await sign(components([nft(42)], [falls(10n * E, E / 10n, ALICE), falls(E / 4n, E, FEE)]));
  assert.ok(codes(skewed).includes('seaport_payment_elsewhere'));

  // An offer whose payment rises: what you give is counted at its most.
  const weth = (from: bigint, to: bigint) => ({ itemType: '1', token: WETH, identifierOrCriteria: '0', startAmount: from.toString(), endAmount: to.toString() });
  const bid = await sign(components([weth(E, 5n * E)], [{ ...nft(42), recipient: ALICE }]));
  assert.deepEqual(codes(bid), ['seaport_amounts_change']);
  assert.match(bid.warnings[0].message, /count on giving as much as 5 WETH\.$/);
  assert.deepEqual(bid.assetChanges.filter(c => c.direction === 'out').map(c => `${c.amount} ${c.symbol}`), ['5 WETH']);

  // Amounts that don't change say nothing of it.
  assert.deepEqual(codes(await sign(components([nft(42)], [eth(2n * E, ALICE)]))), []);
});

test('A collection offer: WETH offered for any BAYC', async () => {
  const offer = await sign(components([{ itemType: '1', token: WETH, identifierOrCriteria: '0', startAmount: (5n * E).toString(), endAmount: (5n * E).toString() }],
    [{ itemType: '4', token: APES, identifierOrCriteria: '0', startAmount: '1', endAmount: '1', recipient: ALICE }]));
  assert.equal(offer.title, 'Offer 5 WETH for any BAYC');
  assert.equal(offer.attention, 'none');
});

test('A bulk listing: every order in the tree, padding left out', async () => {
  const empty = components([], [], { offerer: ZERO });
  const tree = [[components([nft(1)], [eth(E, ALICE)]), components([nft(2)], [eth(2n * E, ALICE)])], [components([nft(3)], [eth(3n * E, ALICE)]), empty]];
  const types = { ...TYPES, BulkOrder: [{ name: 'tree', type: 'OrderComponents[2][2]' }] };
  const p = await sign({ tree }, 'BulkOrder', types);
  assert.equal(p.title, 'List 3 items on Seaport');
  assert.equal(detail(p, 'Orders in this signature'), '3');
  assert.equal(detail(p, 'Order 2 gives'), 'BAYC #2');
  assert.ok(codes(p).includes('seaport_bulk_order'));
  // A bulk "listing" that hides one free order is still danger.
  const sneaky = await sign({ tree: [[components([nft(1)], [eth(E, ALICE)]), components([nft(2)], [eth(1n, BOB)])], [empty, empty]] }, 'BulkOrder', types);
  assert.equal(sneaky.attention, 'danger');
  assert.match(sneaky.warnings.find(w => w.code === 'seaport_nothing_in_return')!.message, /^Order 2: /);
  // More orders than are read: said, and not "fully decoded". Behind twenty listings, a twenty-first order giving
  // an NFT away for nothing went unseen.
  const leaves = [...Array.from({ length: 20 }, (_, i) => components([nft(i + 1)], [eth(E, ALICE)])), components([nft(99)], [eth(1n, BOB)]), ...Array.from({ length: 11 }, () => empty)];
  const wide = await sign({ tree: leaves }, 'BulkOrder', { ...TYPES, BulkOrder: [{ name: 'tree', type: 'OrderComponents[32]' }] });
  assert.deepEqual([wide.attention, wide.decoding.status, detail(wide, 'More orders')], ['danger', 'partial', '1']);
  assert.match(wide.warnings.find(w => w.code === 'seaport_orders_unread')?.message ?? '', /^One signature for 21 orders, and the 1 after the first 20 aren't read here/);
  assert.ok(!codes(p).includes('seaport_orders_unread'));
  // A number written as JSON `true` signs as 1 (the digest is computed so): the give-away order with such an
  // amount was dropped as unreadable, and the signature shown as one fair listing. It reads as the 1 it signs.
  const sly = components([{ ...nft(2), startAmount: true, endAmount: true }], [eth(1n, BOB)]);
  const disguised = await sign({ tree: [[components([nft(1)], [eth(E, ALICE)]), sly], [empty, empty]] }, 'BulkOrder', types);
  assert.deepEqual([disguised.attention, detail(disguised, 'Orders in this signature'), codes(disguised).includes('seaport_nothing_in_return')], ['danger', '2', true]);
  // And a leaf that really can't be read is counted and warned of, not dropped.
  const broken = components([{ ...nft(2), startAmount: { n: 1 } }], [eth(1n, BOB)]);
  const partly = await sign({ tree: [[components([nft(1)], [eth(E, ALICE)]), broken], [empty, empty]] }, 'BulkOrder', types);
  assert.deepEqual([partly.attention, partly.decoding.status, detail(partly, 'Orders in this signature')], ['danger', 'partial', '2']);
  assert.match(partly.warnings.find(w => w.code === 'seaport_orders_unread')?.message ?? '', /^One of the orders in this signature can't be read here/);
});

// Transactions to Seaport, from the side of whoever sends them.
import { encodeFunctionData, parseAbi, type Hex } from 'viem';
const TX_ABI = parseAbi([
  'struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }',
  'struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address recipient; }',
  'struct OrderParameters { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 totalOriginalConsiderationItems; }',
  'struct Order { OrderParameters parameters; bytes signature; }',
  'struct AdditionalRecipient { uint256 amount; address recipient; }',
  'struct BasicOrderParameters { address considerationToken; uint256 considerationIdentifier; uint256 considerationAmount; address offerer; address zone; address offerToken; uint256 offerIdentifier; uint256 offerAmount; uint8 basicOrderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 offererConduitKey; bytes32 fulfillerConduitKey; uint256 totalOriginalAdditionalRecipients; AdditionalRecipient[] additionalRecipients; bytes signature; }',
  'struct Fulfillment { FulfillmentComponent[] offerComponents; FulfillmentComponent[] considerationComponents; }',
  'struct FulfillmentComponent { uint256 orderIndex; uint256 itemIndex; }',
  'function fulfillBasicOrder_efficient_6GL6yc(BasicOrderParameters parameters) payable returns (bool)',
  'function matchOrders(Order[] orders, Fulfillment[] fulfillments) payable returns (bytes)',
  'function validate(Order[] orders) returns (bool)',
  'function incrementCounter() returns (uint256)',
]);
const send = (data: Hex, value = 0n) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: BOB, to: SEAPORT, data, value: `0x${value.toString(16)}`, chainId: '0x1' }] }, { now: NOW }, deps);
const basic = (basicOrderType: number, o: Record<string, unknown>) => encodeFunctionData({ abi: TX_ABI, functionName: 'fulfillBasicOrder_efficient_6GL6yc', args: [{
  considerationToken: ZERO, considerationIdentifier: 0n, considerationAmount: 0n, offerer: ALICE, zone: ZERO, offerToken: APES, offerIdentifier: 42n, offerAmount: 1n, basicOrderType, startTime: BigInt(start), endTime: BigInt(start + month),
  zoneHash: `0x${'00'.repeat(32)}`, salt: 1n, offererConduitKey: CONDUIT_KEY, fulfillerConduitKey: CONDUIT_KEY, totalOriginalAdditionalRecipients: 1n, additionalRecipients: [], signature: '0x', ...o,
} as never] });
const params = (offerer: string, offer: unknown[], consideration: unknown[]) => ({ offerer, zone: ZERO, offer, consideration, orderType: 0, startTime: BigInt(start), endTime: BigInt(start + month), zoneHash: `0x${'00'.repeat(32)}` as Hex, salt: 1n, conduitKey: CONDUIT_KEY as Hex, totalOriginalConsiderationItems: BigInt(consideration.length) });
const item = (itemType: number, token: string, id: bigint, amount: bigint, recipient?: string) => ({ itemType, token, identifierOrCriteria: id, startAmount: amount, endAmount: amount, ...(recipient && { recipient }) });

test('Buying a listing, and selling into an offer, with fees counted', async () => {
  const buy = await send(basic(0, { considerationAmount: 9_750_000_000_000_000_000n, additionalRecipients: [{ amount: 250_000_000_000_000_000n, recipient: FEE }] }), 10n * E);
  assert.equal(buy.title, 'Buy BAYC #42 for 10 ETH');
  assert.equal(detail(buy, 'Net'), '-10 ETH');
  // Route 4 (ERC721_TO_ERC20): ALICE offers 5 WETH for BAYC #42; the fees (0.125 WETH) come out of the offer.
  const sell = await send(basic(16, { considerationToken: APES, considerationIdentifier: 42n, considerationAmount: 1n, offerToken: WETH, offerIdentifier: 0n, offerAmount: 5n * E, additionalRecipients: [{ amount: 125_000_000_000_000_000n, recipient: FEE }] }));
  assert.equal(sell.title, 'Sell BAYC #42 for 4.875 WETH');
});

test('A matched buy is judged as a whole; validating a give-away order and cancelling everything are flagged', async () => {
  // OpenSea's matched buy: BOB's own order offers 2 ETH and asks nothing; the listing sends BAYC #42 to BOB.
  const listing = params(ALICE, [item(2, APES, 42n, 1n)], [item(0, ZERO, 0n, 2n * E, ALICE)]);
  const counter = params(BOB, [item(0, ZERO, 0n, 2n * E)], [item(2, APES, 42n, 1n, BOB)]);
  const m = await send(encodeFunctionData({ abi: TX_ABI, functionName: 'matchOrders', args: [[{ parameters: listing, signature: '0x' }, { parameters: counter, signature: '0x' }] as never, []] }), 2n * E);
  assert.equal(m.title, 'Buy BAYC #42 for 2 ETH');
  assert.ok(!codes(m).includes('seaport_nothing_in_return'));
  // Validating an order that gives BOB's NFT to someone else for nothing: as binding as signing it.
  const giveaway = params(BOB, [item(2, APES, 7n, 1n)], [item(0, ZERO, 0n, 1n, ALICE)]);
  const v = await send(encodeFunctionData({ abi: TX_ABI, functionName: 'validate', args: [[{ parameters: giveaway, signature: '0x' }] as never] }));
  assert.equal(v.attention, 'danger');
  assert.ok(codes(v).includes('seaport_validate'));
  const all = await send(encodeFunctionData({ abi: TX_ABI, functionName: 'incrementCounter' }));
  assert.equal(all.title, 'Cancel all your Seaport orders');
  // More orders than are read (ten): said. Eleven validated, the eleventh a give-away, read "fully decoded".
  const fair = (id: bigint) => params(BOB, [item(2, APES, id, 1n)], [item(0, ZERO, 0n, E, BOB)]);
  const eleven = await send(encodeFunctionData({ abi: TX_ABI, functionName: 'validate', args: [[...Array.from({ length: 10 }, (_, i) => ({ parameters: fair(BigInt(i + 1)), signature: '0x' })), { parameters: giveaway, signature: '0x' }] as never] }));
  assert.deepEqual([eleven.attention, eleven.decoding.status, detail(eleven, 'More orders')], ['danger', 'partial', '1']);
  assert.match(eleven.warnings.find(w => w.code === 'seaport_orders_unread')?.message ?? '', /^It has 11 orders; the 1 after the first 10 aren't read here, and each is published as the others are/);
  const ten = await send(encodeFunctionData({ abi: TX_ABI, functionName: 'validate', args: [Array.from({ length: 10 }, (_, i) => ({ parameters: fair(BigInt(i + 1)), signature: '0x' })) as never] }));
  assert.deepEqual([codes(ten).includes('seaport_orders_unread'), ten.decoding.status], [false, 'full']);
  // (Cancelling gives nothing away: the orders not listed are counted, with no warning.)
  const CANCEL = parseAbi([
    'struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }',
    'struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address recipient; }',
    'struct OrderComponents { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 counter; }',
    'function cancel(OrderComponents[] orders) returns (bool)',
  ]);
  const cancelled = await send(encodeFunctionData({ abi: CANCEL, functionName: 'cancel', args: [Array.from({ length: 11 }, (_, i) => ({ ...fair(BigInt(i + 1)), counter: 0n })) as never] }));
  assert.deepEqual([codes(cancelled).includes('seaport_orders_unread'), detail(cancelled, 'More orders'), cancelled.decoding.status], [false, '1', 'partial']);
});

test('SeaDrop mints: the collection, quantity and price, overpaying the drop, and minting for someone else', async () => {
  const SEADROP = '0x00005EA00Ac477b1030CE78506496e8C2dE24bf5';
  const A = parseAbi(['function mintPublic(address nftContract, address feeRecipient, address minterIfNotPayer, uint256 quantity) payable']);
  // getPublicDrop: 0.01 ETH per NFT.
  const rpc = { has: () => true, call: async () => `0x${(10n ** 16n).toString(16).padStart(64, '0')}${'0'.repeat(64 * 5)}` };
  const mint = (minter: string, value: bigint) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: SEADROP, value: `0x${value.toString(16)}`, chainId: '0x1', data: encodeFunctionData({ abi: A, functionName: 'mintPublic', args: [APES as Hex, FEE as Hex, minter as Hex, 2n] }) }] }, { now: NOW }, { ...deps, rpc });
  const p = await mint(ZERO, 2n * 10n ** 16n);
  assert.equal(p.title, 'Mint 2 BAYC for 0.02 ETH (SeaDrop)');
  assert.equal(detail(p, 'Price per NFT'), '0.01 ETH');
  assert.equal(p.attention, 'none');
  assert.ok(codes(await mint(ZERO, 10n ** 17n)).includes('mint_overpay'));
  assert.ok(codes(await mint(BOB, 2n * 10n ** 16n)).includes('recipient_not_sender'));
});

test('Whether a listing can be filled now: the NFT owned, the conduit approved, and the counter current', async () => {
  const CONDUIT = '0x1e0049783f008a0085193e00003d00cd54003c71', word = (v: bigint | string) => (typeof v === 'bigint' ? v.toString(16) : v.slice(2)).padStart(64, '0');
  const chain = (approved: boolean, counter: bigint) => ({ ...deps, rpc: { has: () => true, call: async (_c: number, _m: string, params: unknown[]) => {
    const { data } = params[0] as { data: string };
    const sel = data.slice(0, 10);
    if (sel === '0xf07ec373') return `0x${word(counter)}`; // Seaport.getCounter
    if (sel === '0x6e9bfd9f') return `0x${word(CONDUIT)}${word(1n)}`; // ConduitController.getConduit
    if (sel === '0xe985e9c5') return `0x${word(approved ? 1n : 0n)}`; // isApprovedForAll
    if (sel === '0x6352211e') return `0x${word(BigInt(`0x${data.slice(10)}`) === 42n ? ALICE.toLowerCase() : BOB.toLowerCase())}`; // ownerOf
    if (sel === '0x081812fc') return `0x${word(0n)}`;
    return '0x';
  } } });
  const listing = (id: number) => components([nft(id)], [eth(10n * E, ALICE)], { conduitKey: CONDUIT_KEY, counter: '3' });
  const at = (message: unknown, d: Dependencies) => previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, JSON.stringify({ domain: { name: 'Seaport', version: '1.6', chainId: 1, verifyingContract: SEAPORT }, types: TYPES, primaryType: 'OrderComponents', message })] }, { now: NOW }, d);
  assert.equal(detail(await at(listing(42), chain(true, 3n)), 'can transfer now'), "BAYC #42 (you own it, and the order's conduit is approved)");
  assert.match(detail(await at(listing(42), chain(false, 3n)), 'can transfer now')!, /^not yet: the order's conduit isn't approved for BAYC/);
  assert.equal(detail(await at(listing(43), chain(true, 3n)), 'can transfer now'), "no: you don't own BAYC #43");
  assert.ok(codes(await at(listing(42), chain(true, 4n))).includes('seaport_counter_stale'));
});

test('A number is read as the digest takes it however it is padded, and a domain’s chain in any form the digest takes', async () => {
  const { big, domainChainId, typedDataDigest } = await import('../src/typed-data/common.ts');
  // Zeros before a number add nothing to it: an end time padded past 200 characters has the digest of the plain
  // one, and read as no number the order was "already expired".
  const end = String(start + 86400), padded = end.padStart(210, '0');
  const plain = components([nft(42)], [eth(10n * E, ALICE)], { endTime: end }), long = components([nft(42)], [eth(10n * E, ALICE)], { endTime: padded });
  const typed = (message: unknown) => ({ domain: { name: 'Seaport', version: '1.6', chainId: 1, verifyingContract: SEAPORT }, types: TYPES, primaryType: 'OrderComponents', message });
  assert.ok(typedDataDigest(typed(plain) as never));
  assert.equal(typedDataDigest(typed(long) as never), typedDataDigest(typed(plain) as never));
  const [a, b] = [await sign(plain), await sign(long)];
  assert.deepEqual([b.title, codes(b), b.attention], [a.title, codes(a), a.attention]);
  assert.ok(!b.warnings.some(w => /expired/.test(w.message)));
  assert.deepEqual([big(padded), big(`0x${'0'.repeat(400)}ff`), big(`  ${'0'.repeat(300)}7  `), big(`0b${'1'.repeat(256)}`), big('9'.repeat(400)), big('0'.repeat(500))], [BigInt(end), 255n, 7n, (1n << 256n) - 1n, null, 0n]);
  // The chain a domain names, as BigInt() reads it: these are all chain 1 to the digest.
  const domain = (chainId: unknown) => ({ types: {}, primaryType: 'X', domain: { chainId }, message: {} }) as never;
  assert.deepEqual([' 1', '1 ', '0b1', '0x1', '01', true, [1], 1, 1n].map(c => domainChainId(domain(c))), Array(9).fill(1));
  assert.deepEqual([undefined, null, 'one', 1.5, -1, {}].map(c => domainChainId(domain(c))), Array(6).fill(null));
});
