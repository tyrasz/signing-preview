import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, parseAbi } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { RpcSimulator, parseTransfers } from '../src/simulation.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { formatUnits, parseUnits } from '../src/format.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { codes, detail, mockDeps, NOW, sample } from './helpers.ts';

test('HyperEVM → HyperCore transfers via system addresses', async () => {
  const hype = await sample('evm-hype-to-core');
  assert.equal(hype.title, 'Move 3 HYPE to HyperCore');
  const purr = await sample('evm-purr-to-core');
  assert.equal(purr.title, 'Move 2,500 PURR to HyperCore');
  assert.ok(!codes(purr).includes('core_token_mismatch'));
});

test('A token sent to a system address it is not linked to is dangerous', async () => {
  const abi = parseAbi(['function transfer(address to, uint256 amount)']);
  const data = encodeFunctionData({ abi, functionName: 'transfer', args: ['0x2000000000000000000000000000000000000001', 10n] });
  const p = await previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: '0x5555555555555555555555555555555555555555', data, chainId: '0x3e7' }] }, { now: NOW }, mockDeps());
  assert.ok(codes(p).includes('core_token_mismatch'));
});

test('CoreWriter actions are decoded with scaled prices and sizes', async () => {
  const order = await sample('corewriter-order');
  assert.equal(order.title, 'HyperCore order: Long 10 HYPE-PERP @ 39.5');
  assert.ok(codes(order).includes('corewriter_async'));
  const cls = await sample('corewriter-class');
  assert.equal(cls.title, 'Move 500 USDC from spot to perps');
});

test('CoreWriter borrow/lend and account-mode actions', async () => {
  const abi = parseAbi(['function sendRawAction(bytes data)']);
  const { encodeAbiParameters, parseAbiParameters } = await import('viem');
  const raw = (id: number, params: string, values: unknown[]) => encodeFunctionData({ abi, functionName: 'sendRawAction', args: [('0x01' + id.toString(16).padStart(6, '0') + encodeAbiParameters(parseAbiParameters(params), values as never).slice(2)) as `0x${string}`] });
  const send = (data: string) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: '0x3333333333333333333333333333333333333333', data, chainId: '0x3e7' }] }, { now: NOW }, mockDeps());
  const supply = await send(raw(15, 'uint8, uint64, uint64', [0, 150n, 250_000_000n]));
  assert.equal(supply.title, 'Supply 2.5 HYPE to HyperCore lending');
  const mode = await send(raw(16, 'address, uint8', [ALICE, 3]));
  assert.equal(mode.title, 'Set HyperCore account mode to portfolio margin');
  const unknown = await send(raw(99, 'uint8', [1]));
  assert.equal(unknown.decoding.status, 'opaque');
});

test('CoreWriter actions are checked against the HyperCore account: HyperCore rejects what the account can’t cover', async () => {
  const abi = parseAbi(['function sendRawAction(bytes data)']);
  const { encodeAbiParameters, parseAbiParameters } = await import('viem');
  const raw = (id: number, params: string, values: unknown[]) => encodeFunctionData({ abi, functionName: 'sendRawAction', args: [('0x01' + id.toString(16).padStart(6, '0') + encodeAbiParameters(parseAbiParameters(params), values as never).slice(2)) as `0x${string}`] });
  const send = (data: string, from = ALICE) => previewRequest({ method: 'eth_sendTransaction', params: [{ from, to: '0x3333333333333333333333333333333333333333', data, chainId: '0x3e7' }] }, { now: NOW }, mockDeps());
  const short = async (data: string, code = 'insufficient_balance') => codes(await send(data)).includes(code);
  const V = '0x000000000056f99d36b6f2e0c51fd41496bbacb8';
  // ALICE: 1,000 USDC free in spot (200 held by orders), 5 HYPE in spot, 3,200 USDC withdrawable from perps,
  // 3 HYPE undelegated, 10 delegated to V (locked for another day).
  assert.equal(await short(raw(6, 'address, uint64, uint64', [BOB, 150n, 4_00000000n])), false, 'send 4 of 5 HYPE');
  const send6 = await send(raw(6, 'address, uint64, uint64', [BOB, 150n, 6_00000000n]));
  assert.match(send6.warnings.find(w => w.code === 'insufficient_balance')!.message, /needs 6 HYPE, but 0xa11c…0001 has only 5 free in HyperCore spot, so HyperCore will reject it/);
  assert.equal(await short(raw(7, 'uint64, bool', [1_000_000000n, true])), false, '1,000 USDC spot → perps');
  assert.equal(await short(raw(7, 'uint64, bool', [1_001_000000n, true])), true, '1,001 USDC: 200 are held by orders');
  assert.equal(await short(raw(7, 'uint64, bool', [3_500_000000n, false])), true, 'perps → spot beyond the withdrawable 3,200');
  assert.equal(await short(raw(2, 'address, bool, uint64', [BOB, true, 3_000_000000n])), false, 'vault deposit within the withdrawable');
  assert.equal(await short(raw(4, 'uint64', [6_00000000n])), true, 'stake 6 HYPE with 5 in spot');
  assert.equal(await short(raw(5, 'uint64', [2_00000000n])), false, 'unstake 2 of 3 undelegated');
  assert.equal(await short(raw(3, 'address, uint64, bool', [V, 4_00000000n, false])), true, 'delegate 4 with 3 undelegated');
  assert.equal(await short(raw(3, 'address, uint64, bool', [V, 20_00000000n, true])), true, 'undelegate 20 of 10');
  assert.equal(await short(raw(3, 'address, uint64, bool', [V, 5_00000000n, true]), 'stake_locked'), true, 'locked for a day');
  assert.equal(await short(raw(15, 'uint8, uint64, uint64', [0, 150n, 6_00000000n])), true, 'supply 6 HYPE to lending');
  // A perp order beyond the account's margin: 10,000 HYPE at 39.5 at 10x needs ~$39,500 of the $3,200 available.
  assert.equal(await short(raw(1, 'uint32, bool, uint64, uint64, bool, uint8, uint128', [3, true, 3_950_000_000n, 1_000_000_000_000n, false, 2, 0n]), 'insufficient_margin'), true);
  // A shared-collateral account's USDC isn't checked per balance.
  assert.ok(!codes(await send(raw(7, 'uint64, bool', [1_000_000_000000n, true]), BOB)).includes('insufficient_balance'));
});

test('ERC-20 unlimited approval and Permit2 signatures', async () => {
  const approve = await sample('eth-approve-unlimited');
  assert.ok(codes(approve).includes('unlimited_approval'));
  assert.equal(detail(approve, 'Allowance'), 'Unlimited');
  const permit2 = await sample('eth-permit2');
  assert.equal(permit2.decoding.decoder, 'permit2_allowance');
  assert.ok(codes(permit2).includes('unlimited_permit'));
});

test('Unknown calls are opaque but show simulated balance changes', async () => {
  const p = await sample('eth-unknown-swap');
  assert.equal(p.decoding.status, 'opaque');
  assert.deepEqual(p.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol}`), ['out 1,000 USDC', 'in 0.28435 WETH']);
});

test('Simulated reverts are dangerous', async () => {
  const p = await sample('eth-reverting');
  assert.equal(p.simulation?.status, 'reverted');
  assert.ok(codes(p).includes('simulation_reverted'));
});

test('Sender/account mismatch and SIWE domain mismatch', async () => {
  const p = await sample('eth-send', { account: BOB });
  assert.ok(codes(p).includes('sender_mismatch'));
  const siwe = await sample('siwe-phish');
  assert.equal(siwe.title, 'Sign in to app.hyperliquid.xyz');
  assert.ok(codes(siwe).includes('siwe_domain_mismatch'));
});

test('A sign-in message whose asking site is not known says the two were not compared', async () => {
  // From the site it names: nothing to say.
  const same = await sample('siwe-phish', { origin: 'https://app.hyperliquid.xyz' });
  assert.deepEqual([same.title, same.attention, codes(same)], ['Sign in to app.hyperliquid.xyz', 'none', []]);
  // No origin given, and one that is no site's address (a sandboxed frame's is "null"): each read "Sign in to
  // app.hyperliquid.xyz. No funds move." with no warning, which is what the phishing page's own request read as.
  const untold = await sample('siwe-phish', { origin: undefined });
  assert.deepEqual([untold.attention, untold.warnings], ['caution', [{ severity: 'caution', code: 'siwe_origin_unknown', message: "This sign-in message is for app.hyperliquid.xyz, and this previewer wasn't told which site is asking for it, so it wasn't checked that the two are the same. A page that asks you to sign another site's sign-in message is a common phishing pattern: sign only if the page you are on is app.hyperliquid.xyz." }]]);
  for (const origin of ['null', 'app.hyperliquid.xyz', 'about:blank', 'file:///home/user/page.html', 'data:text/html,x', '   ']) {
    const p = await sample('siwe-phish', { origin });
    assert.deepEqual([p.attention, p.warnings], ['caution', [{ severity: 'caution', code: 'siwe_origin_unknown', message: "This sign-in message is for app.hyperliquid.xyz, and what this previewer was told of the site asking for it isn't a site's address, so it wasn't checked that the two are the same. A page that asks you to sign another site's sign-in message is a common phishing pattern: sign only if the page you are on is app.hyperliquid.xyz." }]], origin);
  }
  // An empty one is none given.
  assert.match((await sample('siwe-phish', { origin: '' })).warnings[0].message, /this previewer wasn't told which site/);
});

test('eth_sign is always dangerous; malformed requests throw INVALID_REQUEST', async () => {
  const p = await previewRequest({ method: 'eth_sign', params: [ALICE, '0x' + '11'.repeat(32)] });
  assert.equal(p.attention, 'danger');
  await assert.rejects(previewRequest({ method: 'eth_sendTransaction', params: [{ to: BOB }] }), (e: { code?: string }) => e.code === 'INVALID_REQUEST');
  await assert.rejects(previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, '{nope'] }), (e: { code?: string }) => e.code === 'INVALID_REQUEST');
});

test('RpcSimulator sends eth_simulateV1 and nets ERC-20 and native transfer logs', async () => {
  const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
  const topic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const word = (a: string) => '0x' + a.slice(2).padStart(64, '0');
  let sent: { method: string; params: [{ traceTransfers: boolean }] } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent ??= JSON.parse(String(init.body)); // the simulation itself (a second request reads balances back)
    return new Response(JSON.stringify({ result: [{ calls: [{ status: '0x1', gasUsed: '0xc350', returnData: '0x', logs: [
      { address: USDC, topics: [topic, word(ALICE), word(BOB)], data: '0x' + (7_000_000n).toString(16).padStart(64, '0') },
      { address: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', topics: [topic, word(BOB), word(ALICE)], data: '0x' + (10n ** 15n).toString(16).padStart(64, '0') },
    ] }] }] }));
  }) as typeof fetch;
  const simulator = new RpcSimulator({ 42161: 'http://rpc.invalid' }, { fetchImpl });
  const p = await previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: BOB, data: '0x1234', chainId: '0xa4b1' }] }, { now: NOW }, { tokens: new StaticTokenRegistry(), simulator });
  assert.equal(sent?.method, 'eth_simulateV1');
  assert.equal(sent?.params[0].traceTransfers, true);
  assert.deepEqual(p.assetChanges.map(c => `${c.direction} ${c.amount} ${c.symbol}`), ['out 7 USDC', 'in 0.001 ETH']);
  assert.equal(p.simulation?.gasUsed, '50000');
  // No RPC for this chain: not simulated, and said (test/unsimulated.test.ts). It was skipped silently.
  const skipped = await previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: BOB, data: '0x', value: '0x1', chainId: '0x1' }] }, {}, { simulator });
  assert.deepEqual(skipped.simulation, { status: 'unavailable', source: 'simulator', error: 'no node is configured for Ethereum' });
  assert.deepEqual(skipped.warnings.map(w => [w.severity, w.code]), [['info', 'simulation_unavailable']]);
  assert.equal(parseTransfers([{ address: USDC, topics: [topic, word(ALICE), word(BOB), word(ALICE)], data: '0x' }]).length, 0);
});

test('Exact decimal formatting', () => {
  assert.equal(formatUnits(123456789n, 6), '123.456789');
  assert.equal(formatUnits(10n ** 24n, 6), '1,000,000,000,000,000,000');
  assert.equal(formatUnits(-1n, 18), '-0.000000000000000001');
  assert.equal(parseUnits('1.5', 6), 1_500_000n);
  assert.equal(parseUnits('1.1234567', 6), null);
});

test('CoreWriter details from Hyperliquid\'s action table: outcome operation (17), max amounts, DEX and variant labels', async () => {
  const abi = parseAbi(['function sendRawAction(bytes data)']);
  const { encodeAbiParameters, parseAbiParameters } = await import('viem');
  const raw = (id: number, params: string, values: unknown[]) => encodeFunctionData({ abi, functionName: 'sendRawAction', args: [('0x01' + id.toString(16).padStart(6, '0') + encodeAbiParameters(parseAbiParameters(params), values as never).slice(2)) as `0x${string}`] });
  const send = (data: string) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: '0x3333333333333333333333333333333333333333', data, chainId: '0x3e7' }] }, { now: NOW }, mockDeps());
  const OUT = 'uint8, uint32, uint32, uint64';
  // Outcome 23205 is the mock "SOL above 94.882" market; question 563 is the mock Atletico/Bayern question.
  const split = await send(raw(17, OUT, [0, 0, 23205, 1_000_000_000n]));
  assert.equal(split.title, 'HyperCore outcome: Split 10 into Yes and No shares of SOL above 94.882 at 2026-11-03 06:00');
  assert.equal(split.decoding.status, 'full');
  const mergeMax = await send(raw(17, OUT, [1, 0, 23205, 0n]));
  assert.equal(mergeMax.title, 'HyperCore outcome: Merge the maximum available Yes + No shares of SOL above 94.882 at 2026-11-03 06:00');
  const mergeQ = await send(raw(17, OUT, [2, 563, 0, 500_000_000n]));
  assert.equal(mergeQ.title, 'HyperCore outcome: Merge 5 Yes shares across question #563');
  const negate = await send(raw(17, OUT, [3, 563, 22153, 200_000_000n]));
  assert.match(negate.title, /^HyperCore outcome: Convert 2 No shares of Sports Contest Result .* · Atletico Madrid into Yes shares of the other outcomes$/);
  const dropped = await send(raw(17, OUT, [0, 563, 23205, 1_000_000_000n]));
  assert.ok(codes(dropped).includes('dropped_payload'), 'split must leave question = 0');
  const droppedQ = await send(raw(17, OUT, [2, 563, 7, 1n]));
  assert.ok(codes(droppedQ).includes('dropped_payload'), 'mergeQuestion must leave outcome = 0');

  const withdrawAll = await send(raw(15, 'uint8, uint64, uint64', [1, 0n, 0n]));
  assert.equal(withdrawAll.title, 'Withdraw all USDC from HyperCore lending');

  const own = await send(raw(13, 'address, address, uint32, uint32, uint64, uint64', [ALICE, '0x0000000000000000000000000000000000000000', 0, 4294967295, 0n, 500_000_000n]));
  assert.equal(own.title, 'Move 5 USDC from main perps DEX to spot');
  const toHip3 = await send(raw(13, 'address, address, uint32, uint32, uint64, uint64', [BOB, '0x0000000000000000000000000000000000000000', 4294967295, 1, 0n, 100_000_000n]));
  assert.equal(detail(toHip3, 'To'), 'XYZ perps (DEX 1)');

  const fin = await send(raw(8, 'uint64, uint8, uint64', [1n, 2, 0n]));
  assert.equal(detail(fin, 'Verification'), 'First storage slot');
  assert.equal(detail(fin, 'Create nonce'), undefined);

  const fee = await send(raw(12, 'uint64, address', [10n, BOB]));
  assert.equal(detail(fee, 'Maximum fee rate'), '0.01% (10 decibps)', "Hyperliquid: maxFeeRate 10 = 0.01%");

  const wallet = await send(raw(9, 'address, string', [BOB, '']));
  assert.match(detail(wallet, 'Name')!, /becomes your main API wallet/);
});

test('HttpHyperliquidInfo retries HTTP 429 only when asked to', async () => {
  const { HttpHyperliquidInfo } = await import('../src/hyperliquid/info.ts');
  let calls = 0;
  const flaky = (async () => { calls++; return calls < 3 ? new Response('busy', { status: 429 }) : new Response(JSON.stringify({ BTC: '1' })); }) as typeof fetch;
  assert.deepEqual(await new HttpHyperliquidInfo('http://info.invalid', { fetchImpl: flaky, retries: 3, retryDelayMs: 1 }).allMids(), { BTC: '1' });
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(new HttpHyperliquidInfo('http://info.invalid', { fetchImpl: flaky }).allMids(), /HTTP 429/);
  assert.equal(calls, 1);
});
