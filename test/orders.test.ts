// CoW Protocol and 1inch limit orders: signatures that are trades.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { codes, detail, NOW } from './helpers.ts';

const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', ZERO = '0x0000000000000000000000000000000000000000';
const DOMAIN = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
const sign = (data: unknown) => previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, JSON.stringify(data)] }, { now: NOW }, { tokens: new StaticTokenRegistry() });

const cow = (m: Record<string, unknown> = {}) => ({
  domain: { name: 'Gnosis Protocol', version: 'v2', chainId: 1, verifyingContract: '0x9008D19f58AAbD9eD0D60971565AA8510560ab41' },
  types: { EIP712Domain: DOMAIN, Order: [{ name: 'sellToken', type: 'address' }, { name: 'buyToken', type: 'address' }, { name: 'receiver', type: 'address' }, { name: 'sellAmount', type: 'uint256' }, { name: 'buyAmount', type: 'uint256' },
    { name: 'validTo', type: 'uint32' }, { name: 'appData', type: 'bytes32' }, { name: 'feeAmount', type: 'uint256' }, { name: 'kind', type: 'string' }, { name: 'partiallyFillable', type: 'bool' }, { name: 'sellTokenBalance', type: 'string' }, { name: 'buyTokenBalance', type: 'string' }] },
  primaryType: 'Order',
  message: { sellToken: USDC, buyToken: WETH, receiver: ZERO, sellAmount: '1000000000', buyAmount: '300000000000000000', validTo: String(Math.floor(NOW / 1000) + 1800), appData: `0x${'00'.repeat(32)}`, feeAmount: '0', kind: 'sell', partiallyFillable: false, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20', ...m },
});

test('CoW Swap orders: the trade, proceeds sent elsewhere, and a price of nothing', async () => {
  const p = await sign(cow());
  assert.equal(p.title, 'Sell 1,000 USDC for at least 0.3 WETH (CoW Swap)');
  assert.equal(p.attention, 'none');
  assert.deepEqual(p.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol}`), ['out 1,000 USDC', 'in 0.3 WETH']);
  const buy = await sign(cow({ kind: 'buy' }));
  assert.equal(buy.title, 'Buy 0.3 WETH for at most 1,000 USDC (CoW Swap)');
  const elsewhere = await sign(cow({ receiver: BOB }));
  assert.ok(codes(elsewhere).includes('recipient_not_sender'));
  assert.equal(detail(elsewhere, 'Proceeds go to'), BOB);
  assert.equal((await sign(cow({ buyAmount: '0' }))).attention, 'danger');
});

test('1inch limit orders: the price, and an order for nothing', async () => {
  const order = (m: Record<string, unknown> = {}) => ({
    domain: { name: '1inch Aggregation Router', version: '6', chainId: 1, verifyingContract: '0x111111125421cA6dc452d289314280a0f8842A65' },
    types: { EIP712Domain: DOMAIN, Order: [{ name: 'salt', type: 'uint256' }, { name: 'maker', type: 'address' }, { name: 'receiver', type: 'address' }, { name: 'makerAsset', type: 'address' }, { name: 'takerAsset', type: 'address' },
      { name: 'makingAmount', type: 'uint256' }, { name: 'takingAmount', type: 'uint256' }, { name: 'makerTraits', type: 'uint256' }] },
    primaryType: 'Order',
    message: { salt: '1', maker: ALICE, receiver: ZERO, makerAsset: WETH, takerAsset: USDC, makingAmount: '1000000000000000000', takingAmount: '3500000000', makerTraits: '0', ...m },
  });
  const p = await sign(order());
  assert.equal(p.title, 'Sell 1 WETH for 3,500 USDC (1inch limit order)');
  assert.equal(p.attention, 'none');
  assert.ok(codes(await sign(order({ takingAmount: '0' }))).includes('order_for_nothing'));
  assert.ok(codes(await sign(order({ maker: BOB }))).includes('order_maker_mismatch'));
  assert.deepEqual(p.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol}`), ['out 1 WETH', 'in 3,500 USDC']);
  assert.equal(detail(p, 'Valid until'), 'no expiry (until it is filled or you cancel it)');
});

test('1inch orders: what makerTraits says, and an order whose price its extension sets', async () => {
  const order = (traits: bigint, m: Record<string, unknown> = {}) => ({
    domain: { name: '1inch Aggregation Router', version: '6', chainId: 1, verifyingContract: '0x111111125421cA6dc452d289314280a0f8842A65' },
    types: { EIP712Domain: DOMAIN, Order: [{ name: 'salt', type: 'uint256' }, { name: 'maker', type: 'address' }, { name: 'receiver', type: 'address' }, { name: 'makerAsset', type: 'address' }, { name: 'takerAsset', type: 'address' },
      { name: 'makingAmount', type: 'uint256' }, { name: 'takingAmount', type: 'uint256' }, { name: 'makerTraits', type: 'uint256' }] },
    primaryType: 'Order',
    message: { salt: '1', maker: ALICE, receiver: ZERO, makerAsset: WETH, takerAsset: USDC, makingAmount: '1000000000000000000', takingAmount: '3500000000', makerTraits: traits.toString(), ...m },
  });
  const at = (seconds: number) => BigInt(Math.floor(NOW / 1000) + seconds) << 80n;
  // Its expiry (40 bits from bit 80), the one taker allowed (the low 80), no partial fills (bit 255), Permit2 (248).
  const plain = await sign(order(at(600) | (1n << 255n) | (1n << 248n) | 0xbeefn));
  assert.equal(plain.title, 'Sell 1 WETH for 3,500 USDC (1inch limit order)');
  assert.deepEqual([plain.attention, plain.decoding.status], ['none', 'full']);
  assert.equal(detail(plain, 'Valid until'), '2026-11-02T12:10:00Z');
  assert.equal(detail(plain, 'Can be filled by'), 'only an address ending in 0000000000000000beef');
  assert.equal(detail(plain, 'Partial fills'), 'not allowed');
  assert.match(detail(plain, 'Tokens taken through')!, /^Permit2/);
  assert.ok(codes(await sign(order(at(-600)))).includes('expired'));
  // The extension flag (bit 249): the contract the extension names computes what a fill pays, and the takingAmount
  // written is no part of the price. It read "Sell 1 WETH for 3,500 USDC" with nothing to look at, and "+3,500 USDC".
  const extended = await sign(order(at(600) | (1n << 249n) | (1n << 251n), { salt: (0x1234n << 160n | 0xabcdefn).toString() }));
  assert.equal(extended.title, 'Sell 1 WETH at a price its extension sets (1inch order; 3,500 USDC written)');
  assert.deepEqual([extended.attention, extended.decoding.status], ['caution', 'partial']);
  assert.equal(extended.warnings.find(w => w.code === 'order_extension')?.severity, 'caution');
  assert.deepEqual(extended.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol}`), ['out 1 WETH']);
  assert.equal(detail(extended, 'Price set by'), "the order's extension, which this request doesn't show");
  assert.equal(detail(extended, 'Calls when filled'), 'after the trade, to a contract its extension names');
  assert.ok(extended.decoding.notes.some(n => n.includes('at the price its extension sets')));
  // The flag as the digest reads the number, however it is written.
  assert.ok(codes(await sign(order(0n, { makerTraits: `0x${(1n << 249n).toString(16)}` }))).includes('order_extension'));
});

test('UniswapX orders inside a Permit2 witness: what the swapper gets at least, fees, and an order that pays nothing', async () => {
  const REACTOR = '0x00000011F84B9aa48e5f8aA8B9897600006289Be', PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
  const order = (outputs: unknown[], swapper = ALICE, spender = REACTOR, witness: Record<string, unknown> = {}, chainId = 1) => ({
    domain: { name: 'Permit2', chainId, verifyingContract: PERMIT2 },
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'ExclusiveDutchOrder' }],
      TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
      ExclusiveDutchOrder: [{ name: 'info', type: 'OrderInfo' }, { name: 'decayStartTime', type: 'uint256' }, { name: 'decayEndTime', type: 'uint256' }, { name: 'exclusiveFiller', type: 'address' }, { name: 'exclusivityOverrideBps', type: 'uint256' },
        { name: 'inputToken', type: 'address' }, { name: 'inputStartAmount', type: 'uint256' }, { name: 'inputEndAmount', type: 'uint256' }, { name: 'outputs', type: 'DutchOutput[]' }],
      OrderInfo: [{ name: 'reactor', type: 'address' }, { name: 'swapper', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'additionalValidationContract', type: 'address' }, { name: 'additionalValidationData', type: 'bytes' }],
      DutchOutput: [{ name: 'token', type: 'address' }, { name: 'startAmount', type: 'uint256' }, { name: 'endAmount', type: 'uint256' }, { name: 'recipient', type: 'address' }],
    },
    primaryType: 'PermitWitnessTransferFrom',
    message: { permitted: { token: USDC, amount: '1000000000' }, spender, nonce: '1', deadline: String(Math.floor(NOW / 1000) + 600),
      witness: { ...witness, info: { reactor: spender, swapper, nonce: '1', deadline: String(Math.floor(NOW / 1000) + 600), additionalValidationContract: ZERO, additionalValidationData: '0x' },
        decayStartTime: '0', decayEndTime: '0', exclusiveFiller: ZERO, exclusivityOverrideBps: '0', inputToken: USDC, inputStartAmount: '1000000000', inputEndAmount: '1000000000', outputs } },
  });
  const p = await sign(order([{ token: WETH, startAmount: '300000000000000000', endAmount: '295000000000000000', recipient: ALICE }, { token: WETH, startAmount: '750000000000000', endAmount: '750000000000000', recipient: '0x000000fee13a103a10d593b9ae06b3e05f2e7e1c' }]));
  assert.equal(p.title, 'Swap 1,000 USDC for at least 0.295 WETH (UniswapX)');
  assert.equal(p.decoding.decoder, 'uniswapx_order');
  assert.match(detail(p, 'Also paid out')!, /^0\.00075 WETH to 0x0000…7e1c$/);
  assert.equal(p.attention, 'none');
  const robbed = await sign(order([{ token: WETH, startAmount: '300000000000000000', endAmount: '300000000000000000', recipient: BOB }]));
  assert.equal(robbed.attention, 'danger');
});

test('A UniswapX order is a swap only where a reactor is its spender, and pays what its signed outputs say', async () => {
  const REACTOR = '0x00000011F84B9aa48e5f8aA8B9897600006289Be', PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3', SOMEONE = '0x00000000000000000000000000000000000e0001';
  const fair = [{ token: WETH, startAmount: '300000000000000000', endAmount: '295000000000000000', recipient: ALICE }], dust = [{ token: WETH, startAmount: '1', endAmount: '1', recipient: ALICE }];
  const order = (outputs: unknown[], spender = REACTOR, witness: Record<string, unknown> = {}, chainId = 1, permit2 = PERMIT2) => ({
    domain: { name: 'Permit2', chainId, verifyingContract: permit2 },
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'V2DutchOrder' }],
      TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
      V2DutchOrder: [{ name: 'info', type: 'OrderInfo' }, { name: 'cosigner', type: 'address' }, { name: 'baseInputToken', type: 'address' }, { name: 'baseInputStartAmount', type: 'uint256' }, { name: 'baseInputEndAmount', type: 'uint256' }, { name: 'baseOutputs', type: 'DutchOutput[]' }],
      OrderInfo: [{ name: 'reactor', type: 'address' }, { name: 'swapper', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'additionalValidationContract', type: 'address' }, { name: 'additionalValidationData', type: 'bytes' }],
      DutchOutput: [{ name: 'token', type: 'address' }, { name: 'startAmount', type: 'uint256' }, { name: 'endAmount', type: 'uint256' }, { name: 'recipient', type: 'address' }],
    },
    primaryType: 'PermitWitnessTransferFrom',
    message: { permitted: { token: USDC, amount: '1000000000' }, spender, nonce: '1', deadline: String(Math.floor(NOW / 1000) + 600),
      witness: { ...witness, info: { reactor: spender, swapper: ALICE, nonce: '1', deadline: String(Math.floor(NOW / 1000) + 600), additionalValidationContract: ZERO, additionalValidationData: '0x' },
        cosigner: ZERO, baseInputToken: USDC, baseInputStartAmount: '1000000000', baseInputEndAmount: '1000000000', baseOutputs: outputs } },
  });
  const real = await sign(order(fair));
  assert.deepEqual([real.title, real.attention, real.decoding.decoder], ['Swap 1,000 USDC for at least 0.295 WETH (UniswapX)', 'none', 'uniswapx_order']);
  // The same order, signed for a spender that is no reactor. Permit2 hands that spender the 1,000 USDC, and nothing
  // holds it to the outputs: it read as the swap above, with nothing to look at.
  for (const [spender, chainId, permit2] of [[SOMEONE, 1, PERMIT2], [REACTOR, 8453, PERMIT2], ['0x1bd1aAdc9E230626C44a139d7E70d842749351eb', 1, PERMIT2], [REACTOR, 1, SOMEONE]] as const) {
    const dressed = await sign(order(fair, spender, {}, chainId, permit2));
    assert.match(dressed.title, /^Permit2: let 0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4} take /, `${spender} on ${chainId}`);
    assert.equal(dressed.attention, 'danger');
    assert.equal(dressed.warnings.find(w => w.code === 'uniswapx_unknown_reactor')?.severity, 'danger');
    assert.deepEqual([dressed.decoding.decoder, dressed.decoding.status, detail(dressed, 'You receive at least')], ['permit2_transfer', 'partial', undefined]);
  }
  // Each chain's own reactors are ones: Arbitrum's two and Base's.
  for (const [spender, chainId] of [['0x1bd1aAdc9E230626C44a139d7E70d842749351eb', 42161], ['0xB274d5F4b833b61B340b654d600A864fB604a87c', 42161], ['0x000000001Ec5656dcdB24D90DFa42742738De729', 8453], ['0x6000da47483062A0D734Ba3dc7576Ce6A0B645C4', 1]] as const)
    assert.equal((await sign(order(fair, spender, {}, chainId))).decoding.decoder, 'uniswapx_order', `${spender} on ${chainId}`);
  // What the order pays is its signed outputs. A list beside them that no type declares, placed first, or a
  // `minAmount` beside an output's amounts, stood for them: 1 wei of WETH read "at least 0.295 WETH".
  const signedDust = await sign(order(dust)), title = 'Swap 1,000 USDC for at least 0.000000000000000001 WETH (UniswapX)';
  assert.equal(signedDust.title, title);
  const decoyList = await sign(order(dust, REACTOR, { outputs: fair }));
  const decoyKey = await sign(order([{ ...dust[0], minAmount: '295000000000000000' }]));
  for (const p of [decoyList, decoyKey]) {
    assert.equal(p.title, title);
    assert.equal(detail(p, 'EIP-712 digest'), detail(signedDust, 'EIP-712 digest'));
    assert.ok(p.decoding.notes.some(n => n.includes("its types don't declare")));
  }
});
