// A batch an account with code runs is one transaction: what a call leaves for the length of a transaction, the next
// finds. Run one transaction per call that is gone, and a batch whose first call opens what its last closes was
// previewed as failing (src/evm/one-transaction.ts). Against a local EVM (test/evm-chain.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, hexToBytes, parseAbi, type Hex } from 'viem';
import { createAddressFromString } from '@ethereumjs/util';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { ForkSimulator } from '../src/fork-simulator.ts';
import { RpcSimulator } from '../src/simulation.ts';
import { accountStandInCode, asOneTransaction, asOneTransactionOfPlain, batchData, BATCHER, failedCall, MOVED } from '../src/evm/one-transaction.ts';
import type { Dependencies, SimulationRequest } from '../src/types.ts';
import { codes, NOW } from './helpers.ts';
import { testChain } from './evm-chain.ts';

const USER = '0x00000000000000000000000000000000000a11ce', BOB = '0xb0b0000000000000000000000000000000000002', URL_ = 'http://chain.invalid';
const chain = await testChain();
const usdc = await chain.deploy('Token', 'string,uint8', ['USDC', 6]);
const executor = await chain.deploy('Executor');
// A contract with a session that lasts a transaction (EIP-1153): called with nothing it opens one (TSTORE), called
// with anything it needs one open (TLOAD) and reverts without.
const SESSION = '0x5e55100000000000000000000000000000005e55';
await chain.putCode(SESSION, '0x36600a57600160005d005b60005c60165760006000fd5b00');
const T = parseAbi(['function mint(address,uint256)', 'function transfer(address,uint256)', 'function execute(address,bytes)']);
const transfer = (amount: bigint) => encodeFunctionData({ abi: T, functionName: 'transfer', args: [BOB as Hex, amount] });
await chain.exec(usdc, encodeFunctionData({ abi: T, functionName: 'mint', args: [USER as Hex, 1000_000_000n] }));
await chain.setBalance(USER, 10n ** 19n);
// The account runs delegated code (EIP-7702): the Executor.
const DELEGATED = `0xef0100${executor.slice(2)}` as Hex;
await chain.putCode(USER, DELEGATED);
const sim = new ForkSimulator({ 1: URL_ }, { fetchImpl: chain.fetchImpl });
const calls = [{ to: SESSION, value: 0n, data: '0x' }, { to: usdc, value: 0n, data: transfer(5_000_000n) }, { to: SESSION, value: 0n, data: '0x01' }];
const request = (c: { to: string; value: bigint; data: string }): SimulationRequest => ({ chainId: 1, from: USER, to: c.to, data: c.data, value: c.value });
const one = (cs: typeof calls, code: string = DELEGATED, account = USER) => { const o = asOneTransaction(account, code, cs)!; return sim.simulate({ chainId: 1, from: account, to: account, data: o.data, value: 0n, stateOverrides: o.overrides }); };

test('The calls of a batch run as one transaction, from the account, with what a call leaves for the transaction kept', async () => {
  // One transaction each, in order: the session the first call opens is gone by the third.
  const each = (await sim.simulateBatch(calls.map(request)))!;
  assert.deepEqual(each.map(r => r.status), ['success', 'success', 'reverted']);
  // As one: they all go through, and the token moves from the account.
  const whole = (await one(calls))!;
  assert.equal(whole.status, 'success');
  assert.deepEqual(whole.transfers.filter(t => t.asset === usdc).map(t => [t.from, t.raw]), [[USER, 5_000_000n]]);
  // A call that fails fails the transaction, and nothing of the calls before it stays.
  const failing = (await one([calls[0], { to: usdc, value: 0n, data: transfer(2000_000_000n) }, calls[2]]))!;
  assert.equal(failing.status, 'reverted');
  assert.deepEqual((await one([calls[1], calls[2]]))!.status, 'reverted');
  // Coin a call sends is the account's.
  const paying = (await one([calls[0], { to: BOB, value: 10n ** 18n, data: '0x' }, calls[2]]))!;
  assert.deepEqual([paying.status, paying.transfers.filter(t => t.asset === 'native').map(t => [t.from, t.raw])], ['success', [[USER, 10n ** 18n]]]);
});

test('What isn’t the batch goes to the account’s real code: a call the batch makes to the account itself, and a call from outside', async () => {
  // A call back into the account inside the batch runs the account's own code (the Executor's execute), as the account.
  const viaSelf = encodeFunctionData({ abi: T, functionName: 'execute', args: [usdc as Hex, transfer(7_000_000n)] });
  const self = (await one([calls[0], { to: USER, value: 0n, data: viaSelf }, calls[2]]))!;
  assert.deepEqual([self.status, self.transfers.filter(t => t.asset === usdc).map(t => [t.from, t.raw])], ['success', [[USER, 7_000_000n]]]);
  // From another sender, the account is what it was: its real code runs, whatever the calldata (the batch's too).
  const o = asOneTransaction(USER, DELEGATED, calls)!;
  const outside = (await sim.simulate({ chainId: 1, from: BOB, to: USER, data: viaSelf, value: 0n, stateOverrides: o.overrides }))!;
  assert.deepEqual([outside.status, outside.transfers.filter(t => t.asset === usdc).map(t => [t.from, t.raw])], ['success', [[USER, 7_000_000n]]]);
  const notTheAccount = (await sim.simulate({ chainId: 1, from: BOB, to: USER, data: batchData(calls), value: 0n, stateOverrides: o.overrides }))!;
  assert.deepEqual(notTheAccount.transfers, []);
  // What is set for the run: the account delegated to the batching code, which hands on to the code it delegated to.
  assert.deepEqual([Object.keys(o.overrides).sort(), o.overrides[USER].code, o.overrides[BATCHER].code!.includes(executor.slice(2))], [[USER, BATCHER].sort(), `0xef0100${BATCHER.slice(2)}`, true]);
  // A contract account's own code is moved for the run, and runs from there as the account.
  const CONTRACT = '0xc0de00000000000000000000000000000000c0de';
  const code = `0x${Buffer.from(await chain.evm.stateManager.getCode((await import('@ethereumjs/util')).createAddressFromString(executor))).toString('hex')}`;
  await chain.putCode(CONTRACT, code as Hex);
  await chain.exec(usdc, encodeFunctionData({ abi: T, functionName: 'mint', args: [CONTRACT as Hex, 50_000_000n] }));
  const moved = asOneTransaction(CONTRACT, code, [calls[0], { to: CONTRACT, value: 0n, data: viaSelf }, calls[2]])!;
  assert.deepEqual([Object.keys(moved.overrides).sort(), moved.overrides[MOVED].code], [[CONTRACT, BATCHER, MOVED].sort(), code]);
  const ran = (await sim.simulate({ chainId: 1, from: CONTRACT, to: CONTRACT, data: moved.data, value: 0n, stateOverrides: moved.overrides }))!;
  assert.deepEqual([ran.status, ran.transfers.filter(t => t.asset === usdc).map(t => [t.from, t.raw])], ['success', [[CONTRACT, 7_000_000n]]]);
  // A plain account's calls are a transaction each, and a creation isn't a call: neither is run so.
  assert.equal(asOneTransaction(USER, '0x', calls), null);
  assert.equal(asOneTransaction(USER, DELEGATED, [{ to: null, value: 0n, data: '0x6000' }]), null);
});

test('A wallet_sendCalls batch from an account with code that fails one transaction per call is shown as the one transaction it is', async () => {
  const deps: Dependencies = { tokens: new StaticTokenRegistry(), simulator: new RpcSimulator({ 1: URL_ }, { fetchImpl: chain.fetchImpl, fork: sim }), rpc: { has: () => true, call: async (_c: number, m: string, p: unknown[]) => {
    const r = await chain.fetchImpl(URL_, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) });
    const j = await r.json() as { result?: unknown; error?: { message: string } };
    if (j.error) throw new Error(j.error.message);
    return j.result;
  } } };
  const send = (cs: typeof calls, from = USER, atomicRequired = true) => previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x1', from, atomicRequired, calls: cs.map(c => ({ to: c.to, data: c.data, value: `0x${c.value.toString(16)}` })) }] }, { now: NOW }, deps);
  // It was "This batch is all-or-nothing, and call 3 is expected to fail": a danger, of a batch that goes through.
  const p = await send(calls);
  assert.equal(p.simulation?.status, 'success');
  assert.match(p.simulation?.source ?? '', /3 calls as one transaction$/);
  assert.ok(!codes(p).includes('batch_will_fail') && !codes(p).includes('simulation_reverted'), codes(p).join());
  assert.deepEqual(p.assetChanges.map(c => [c.asset, c.direction, c.raw, c.basis]), [[usdc, 'out', '5000000', 'simulated_state']], JSON.stringify(p.assetChanges));
  assert.match(p.decoding.notes.join(' '), /Run one transaction each, call 3 fails; run as one transaction, as an account with code runs a batch, they all go through/);
  // One that fails as one transaction too is the failure it was.
  const failing = await send([calls[1], calls[2]]);
  assert.deepEqual([failing.simulation?.status, codes(failing).includes('batch_will_fail')], ['reverted', true]);
  // A plain account's calls are a transaction each, where the batch needn't be all or nothing: nothing is run again.
  const PLAIN = '0x00000000000000000000000000000000000b0b00';
  await chain.setBalance(PLAIN, 10n ** 18n);
  await chain.exec(usdc, encodeFunctionData({ abi: T, functionName: 'mint', args: [PLAIN as Hex, 100_000_000n] }));
  const each = await send([calls[0], calls[2]], PLAIN, false);
  assert.deepEqual([each.simulation?.status, codes(each).includes('batch_partial_failure'), /as one transaction/.test(each.simulation?.source ?? '')], ['reverted', true, false]);

  // An all-or-nothing batch of a plain account's is one transaction: the wallet gives the account code for it
  // (EIP-7702). It was "call 3 is expected to fail, so none of the calls would take effect", of a batch that goes
  // through so: run on a stand-in for that code, the session the first call opens is there for the third.
  const atomic = await send(calls, PLAIN);
  assert.equal(atomic.simulation?.status, 'success');
  assert.match(atomic.simulation?.source ?? '', /3 calls as one transaction$/);
  assert.ok(!codes(atomic).includes('batch_will_fail') && !codes(atomic).includes('simulation_reverted'), codes(atomic).join());
  assert.deepEqual(atomic.assetChanges.map(c => [c.asset, c.direction, c.raw, c.basis]), [[usdc, 'out', '5000000', 'simulated_state']], JSON.stringify(atomic.assetChanges));
  assert.match(atomic.decoding.notes.join(' '), /Run one transaction each, call 3 fails\. The batch is all-or-nothing, which a wallet makes of a plain account's calls by giving the account smart-account code \(EIP-7702\) and running them as one transaction: run so, on a stand-in for that code \(which code is the wallet's choice\), they all go through/);
  // One that fails as one transaction too is the failure it was.
  const stillFails = await send([calls[1], calls[2]], PLAIN);
  assert.deepEqual([stillFails.simulation?.status, codes(stillFails).includes('batch_will_fail')], ['reverted', true]);

  // And the other way: calls that go through a transaction each, and fail as the one transaction, where a contract
  // takes no caller that has code (EXTCODESIZE of its caller). Shown as run, a transaction each, with that said.
  const NO_CODE_ONLY = '0x0c0de00000000000000000000000000000000001';
  await chain.putCode(NO_CODE_ONLY, '0x333b600657005b60006000fd');
  const picky = await send([{ to: NO_CODE_ONLY, value: 0n, data: '0x' }, calls[1]], PLAIN);
  assert.equal(picky.simulation?.status, 'success');
  assert.match(picky.simulation?.source ?? '', /2 calls in order$/);
  assert.match(picky.warnings.find(w => w.code === 'atomic_batch_fails_as_one')?.message ?? '', /Run so here, on a stand-in for that code \(which code is the wallet's choice\), call 1 fails, and with it the whole batch: a contract can refuse or treat differently a caller that has code\. What is shown is the calls run a transaction each, which go through\.$/);
  assert.equal(picky.attention, 'caution');
  // (Not said of a batch that goes through both ways, nor of one that needn't be all or nothing.)
  assert.ok(!codes(await send([calls[1]].concat([calls[1]]), PLAIN)).includes('atomic_batch_fails_as_one'));
  assert.ok(!codes(await send([{ to: NO_CODE_ONLY, value: 0n, data: '0x' }, calls[1]], PLAIN, false)).includes('atomic_batch_fails_as_one'));
});

test('The stand-in for the code a wallet gives a plain account: coin is taken, and a call is answered with its selector', async () => {
  const PLAIN = '0x00000000000000000000000000000000000b0b01';
  await chain.setBalance(PLAIN, 10n ** 18n);
  const o = asOneTransactionOfPlain(PLAIN, calls)!;
  assert.deepEqual([Object.keys(o.overrides).sort(), o.overrides[PLAIN].code, o.overrides[MOVED].code], [[PLAIN, BATCHER, MOVED].sort(), `0xef0100${BATCHER.slice(2)}`, accountStandInCode()]);
  // From outside, as a token asks an account that has code whether it takes a transfer (onERC721Received), or a
  // contract whether a signature is the account's (isValidSignature): its own selector, in a word.
  for (const selector of ['150b7a02', '1626ba7e', 'f23a6e61']) {
    const asked = (await sim.simulate({ chainId: 1, from: BOB, to: PLAIN, data: `0x${selector}${'00'.repeat(96)}`, value: 0n, stateOverrides: o.overrides }))!;
    assert.deepEqual([asked.status, asked.returnData], ['success', `0x${selector}${'00'.repeat(28)}`]);
  }
  // Coin sent to it is taken.
  await chain.setBalance(BOB, 10n ** 18n);
  const paid = (await sim.simulate({ chainId: 1, from: BOB, to: PLAIN, data: '0x', value: 5n, stateOverrides: o.overrides }))!;
  assert.equal(paid.status, 'success');
  // A creation isn't a call.
  assert.equal(asOneTransactionOfPlain(PLAIN, [{ to: null, value: 0n, data: '0x6000' }]), null);
  // What the batching code reverts with says which call failed, and what it returned.
  assert.deepEqual(failedCall(`0x${'00'.repeat(31)}02deadbeef`), { index: 2, data: '0xdeadbeef' });
  assert.deepEqual(failedCall(`0x${'00'.repeat(32)}`), { index: 0, data: '0x' });
  assert.deepEqual([failedCall('0x08c379a0'), failedCall(undefined), failedCall(`0x${'ff'.repeat(32)}`)], [null, null, null]);
});

test('A payment made to the account on a transfer’s 2,300 gas still reaches it in the one transaction', async () => {
  // A contract that pays its caller 1 wei the way a wrapped coin's withdraw does (a call with no gas but the 2,300
  // a transfer of value carries), and an account whose code takes coin (delegated to code that stops). The account's
  // own code takes the payment; handed on cold from the batching code it didn't (2,600 for the first touch of the
  // real code), and a batch of open, withdraw, close stayed "expected to fail".
  const PAYER = '0x0000000000000000000000000000000000ba1e12', TAKES = '0x00000000000000000000000000000000007a4e50', HOLDER = '0x00000000000000000000000000000000000a11cf';
  await chain.putCode(PAYER, '0x60006000600060006001336000f160165760006000fd5b00');
  await chain.putCode(TAKES, '0x00');
  const code = `0xef0100${TAKES.slice(2)}` as Hex;
  await chain.putCode(HOLDER, code);
  await chain.setBalance(PAYER, 10n ** 18n);
  await chain.setBalance(HOLDER, 10n ** 18n);
  const withdraw = { to: PAYER, value: 0n, data: '0x' };
  // Alone, from the account as it is: paid.
  assert.equal((await sim.simulate({ chainId: 1, from: HOLDER, to: PAYER, data: '0x', value: 0n }))!.status, 'success');
  // As one transaction, between the calls that need it to be one: paid too, 1 wei in.
  const whole = (await one([calls[0], withdraw, calls[2]], code, HOLDER))!;
  assert.deepEqual([whole.status, whole.transfers.filter(t => t.asset === 'native').map(t => [t.to, t.raw])], ['success', [[HOLDER, 1n]]]);
  // And first in the batch, before anything else was handed on.
  assert.equal((await one([withdraw, calls[0], calls[2]], code, HOLDER))!.status, 'success');
});

test("An account whose code is a proxy takes a payment on a transfer's 2,300 gas when its own code makes the call, and a batch of one call is run so too", async () => {
  // On Ethereum (2026-12-09) an account running Coinbase's EIP-7702 proxy unwrapped 0.0324 WETH in a batch of one
  // call, mined going through, and was previewed "expected to fail: execution reverted". The proxy reads its
  // implementation's address from the account's storage and hands on to it: cold, the read (2,100) and the hand-on
  // (2,600) each take more than the 2,300 gas a transfer carries, so the payment fails in a transaction straight
  // from the account to the wrapped coin, as that one would on the chain. When the account's own code makes the
  // call, it ran through the proxy first and both are warm. (Measured on the latest state for that account: the
  // payment fits only with the proxy, the account's implementation slot and the implementation all warm.)
  const PAYER = '0x0000000000000000000000000000000000ba1e13', IMPLEMENTATION = '0x00000000000000000000000000000000007a4e51', PROXY = '0x0000000000000000000000000000000000c0b0a5', HOLDER = '0x00000000000000000000000000000000000a11d0';
  const SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
  // The payer, as in the test above. The implementation takes coin and anything else (it stops). The proxy:
  //   calldatacopy(0, 0, calldatasize); ok = delegatecall(gas, sload(SLOT), 0, calldatasize, 0, 0);
  //   returndatacopy(0, 0, returndatasize); if (ok) return(0, returndatasize) else revert(0, returndatasize)
  await chain.putCode(PAYER, '0x60006000600060006001336000f160165760006000fd5b00');
  await chain.putCode(IMPLEMENTATION, '0x00');
  await chain.putCode(PROXY, `0x366000600037600060003660007f${SLOT.slice(2)}545af43d600060003e603e573d6000fd5b3d6000f3`);
  const code = `0xef0100${PROXY.slice(2)}` as Hex;
  await chain.putCode(HOLDER, code);
  await chain.evm.stateManager.putStorage(createAddressFromString(HOLDER), hexToBytes(SLOT), hexToBytes(IMPLEMENTATION as Hex));
  await chain.setBalance(PAYER, 10n ** 18n);
  await chain.setBalance(HOLDER, 10n ** 18n);
  const withdraw = { to: PAYER, value: 0n, data: '0x' };
  // A transaction straight from the account to the payer: the payment doesn't reach the account's code.
  assert.equal((await sim.simulate({ chainId: 1, from: HOLDER, to: PAYER, data: '0x', value: 0n }))!.status, 'reverted');
  // As the one transaction: paid, 1 wei in. Between calls that need it to be one, and first in the batch.
  const whole = (await one([calls[0], withdraw, calls[2]], code, HOLDER))!;
  assert.deepEqual([whole.status, whole.transfers.filter(t => t.asset === 'native').map(t => [t.to, t.raw])], ['success', [[HOLDER, 1n]]]);
  assert.equal((await one([withdraw, calls[0], calls[2]], code, HOLDER))!.status, 'success');
  assert.equal((await one([withdraw], code, HOLDER))!.status, 'success');
  // What the load-up call can't do: change anything. An implementation that logs when it is paid fails it (a log in
  // a call that may change nothing), is cold again, and the payment fails as it did; the batch is what it was.
  const LOGS = '0x00000000000000000000000000000000007a4e52', LOGGER = '0x00000000000000000000000000000000000a11d1';
  await chain.putCode(LOGS, '0x60006000a000');
  await chain.putCode(LOGGER, code);
  await chain.evm.stateManager.putStorage(createAddressFromString(LOGGER), hexToBytes(SLOT), hexToBytes(LOGS as Hex));
  await chain.setBalance(LOGGER, 10n ** 18n);
  assert.equal((await one([withdraw], code, LOGGER))!.status, 'reverted');

  const deps: Dependencies = { tokens: new StaticTokenRegistry(), simulator: new RpcSimulator({ 1: URL_ }, { fetchImpl: chain.fetchImpl, fork: sim }), rpc: { has: () => true, call: async (_c: number, m: string, p: unknown[]) => {
    const r = await chain.fetchImpl(URL_, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) });
    const j = await r.json() as { result?: unknown; error?: { message: string } };
    if (j.error) throw new Error(j.error.message);
    return j.result;
  } } };
  const send = (cs: typeof calls, from: string, atomicRequired = false) => previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x1', from, atomicRequired, calls: cs.map(c => ({ to: c.to, data: c.data, value: `0x${c.value.toString(16)}` })) }] }, { now: NOW }, deps);
  // The batch of one call: it was "The transaction is expected to fail", a danger. Shown as the account's own code
  // makes it, with what it pays the account, and a caution that says how it fails sent the other way.
  const p = await send([withdraw], HOLDER);
  assert.deepEqual([p.simulation?.status, p.attention], ['success', 'caution'], JSON.stringify([p.simulation, p.warnings]));
  assert.match(p.simulation?.source ?? '', /the call as the account's own code makes it$/);
  assert.ok(!codes(p).includes('simulation_reverted') && !codes(p).includes('batch_will_fail'), codes(p).join());
  assert.deepEqual(p.assetChanges.map(c => [c.asset, c.direction, c.raw, c.basis]), [['native', 'in', '1', 'simulated_state']], JSON.stringify(p.assetChanges));
  assert.match(p.decoding.notes.join(' '), /Sent as a transaction of its own, straight from your account to 0x0000…1e13, the call fails; made by your account's own code, as a batch from an account with code is sent \(one transaction, the account calling itself\), it goes through\. What is shown is of that transaction\./);
  assert.match(p.warnings.find(w => w.code === 'batch_call_fails_alone')?.message ?? '', /^This call goes through when your account's own code makes it, .* Sent instead as a plain transaction from your account to 0x0000…1e13, it fails: .* Which of the two your wallet does with a batch of one call isn't known here\.$/);
  // In a batch of several it is one transaction for sure: shown so, with no caution of this kind.
  const several = await send([calls[0], withdraw, calls[2]], HOLDER);
  assert.deepEqual([several.simulation?.status, codes(several).includes('batch_call_fails_alone')], ['success', false], JSON.stringify([several.simulation, several.warnings]));
  assert.match(several.simulation?.source ?? '', /3 calls as one transaction$/);
  // A single call that fails either way is the failure it was, and one that goes through alone is shown as it ran.
  const fails = await send([calls[2]], HOLDER);
  assert.deepEqual([fails.simulation?.status, codes(fails).includes('simulation_reverted'), codes(fails).includes('batch_call_fails_alone')], ['reverted', true, false], JSON.stringify(fails.warnings));
  const fine = await send([calls[0]], HOLDER);
  assert.deepEqual([fine.simulation?.status, codes(fine).includes('batch_call_fails_alone'), /as the account's own code/.test(fine.simulation?.source ?? '')], ['success', false, false]);
  // A plain account's single call is a transaction of its own, whatever the batch asks: nothing is run again.
  const PLAIN = '0x00000000000000000000000000000000000b0b01';
  await chain.setBalance(PLAIN, 10n ** 18n);
  const plain = await send([calls[2]], PLAIN, true);
  assert.deepEqual([plain.simulation?.status, codes(plain).includes('batch_call_fails_alone'), /as one transaction|own code makes it/.test(plain.simulation?.source ?? '')], ['reverted', false, false]);
});

test("A batch of one call is run as the account's own code makes it only where that run is of what the call's own was: not after pending transactions, with an authorization, or failing at its price", async () => {
  // Found in review (2026-12-11). The call's own run is after the wallet's pending transactions, with the call's own
  // authorizations applied, and at the price it would pay; the one transaction was run on the latest state alone, as
  // the account is, and kept as it went at no price. So a call that fails for what a pending transaction did, for
  // the code its authorization gives the account, or at the price alone was shown going through, "sent instead as a
  // plain transaction … it fails", where it fails however it is sent.
  const rpc = (fees: boolean): Dependencies['rpc'] => ({ has: () => true, call: async (_c: number, m: string, p: unknown[]) => {
    const r = await chain.fetchImpl(URL_, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) });
    const j = await r.json() as { result?: unknown; error?: { message: string } };
    if (j.error) throw new Error(j.error.message);
    // (The chain's base fee is 0, at which nothing is priced: with `fees`, a base fee and a tip, as a chain has.)
    if (fees && m === 'eth_maxPriorityFeePerGas') return '0x3b9aca00';
    if (fees && m === 'eth_getBlockByNumber' && j.result) return { ...(j.result as object), baseFeePerGas: '0x3b9aca00' };
    return j.result;
  } });
  const send = (from: string, call: Record<string, unknown>, context: { pendingTransactions?: { to: string; data: string; value: string }[] } = {}, fees = false) => previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x1', from, calls: [call] }] },
    { now: NOW, ...context }, { tokens: new StaticTokenRegistry(), simulator: new RpcSimulator({ 1: URL_ }, { fetchImpl: chain.fetchImpl, fork: sim }), rpc: rpc(fees) });
  const shown = (p: Awaited<ReturnType<typeof send>>) => [p.simulation?.status, codes(p).includes('simulation_reverted'), codes(p).includes('batch_call_fails_alone')];
  // After a pending transfer of all the account's USDC, a transfer of 5: it goes through alone, and fails after it.
  const five = { to: usdc, data: transfer(5_000_000n), value: '0x0' };
  assert.equal((await send(USER, five)).simulation?.status, 'success');
  const after = await send(USER, five, { pendingTransactions: [{ to: usdc, data: transfer(1000_000_000n), value: '0x0' }] });
  assert.deepEqual(shown(after), ['reverted', true, false], JSON.stringify([after.simulation, after.warnings]));
  // A contract that reverts where the transaction pays a price (GASPRICE), as a token with a limit on it does.
  const PRICEY = '0x00000000000000000000000000000000009a5001';
  await chain.putCode(PRICEY, '0x3a600557005b60006000fd');
  const pricey = { to: PRICEY, data: '0x', value: '0x0' };
  assert.equal((await send(USER, pricey)).simulation?.status, 'success');
  const atPrice = await send(USER, pricey, {}, true);
  assert.deepEqual(shown(atPrice), ['reverted', true, false], JSON.stringify([atPrice.simulation, atPrice.warnings]));
  // So too between calls that need to be one transaction: at no price they all go through as one, and at the price
  // the batch would pay it fails, so it isn't shown going through.
  const between = (fees: boolean) => previewRequest({ method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x1', from: USER, calls: [calls[0], pricey, calls[2]].map(c => ({ to: c.to, data: c.data, value: '0x0' })) }] },
    { now: NOW }, { tokens: new StaticTokenRegistry(), simulator: new RpcSimulator({ 1: URL_ }, { fetchImpl: chain.fetchImpl, fork: sim }), rpc: rpc(fees) });
  assert.match((await between(false)).simulation?.source ?? '', /3 calls as one transaction$/);
  const priced = await between(true);
  assert.deepEqual([priced.simulation?.status, /as one transaction/.test(priced.simulation?.source ?? ''), codes(priced).includes('batch_partial_failure')], ['reverted', false, true], JSON.stringify([priced.simulation, priced.warnings]));
  // An account whose code takes coin, and a call with an authorization for code that refuses it: the payment fails.
  const PAYER = '0x0000000000000000000000000000000000ba1e14', TAKES = '0x00000000000000000000000000000000007a4e53', REFUSES = '0x00000000000000000000000000000000007a4e54', HOLDER = '0x00000000000000000000000000000000000a11d2';
  await chain.putCode(PAYER, '0x60006000600060006001336000f160165760006000fd5b00');
  await chain.putCode(TAKES, '0x00');
  await chain.putCode(REFUSES, '0x60006000fd');
  await chain.putCode(HOLDER, `0xef0100${TAKES.slice(2)}` as Hex);
  await chain.setBalance(PAYER, 10n ** 18n);
  await chain.setBalance(HOLDER, 10n ** 18n);
  const paid = { to: PAYER, data: '0x', value: '0x0' };
  assert.equal((await send(HOLDER, paid)).simulation?.status, 'success');
  const authorized = await send(HOLDER, { ...paid, authorizationList: [{ address: REFUSES, chainId: '0x1' }] });
  assert.deepEqual(shown(authorized), ['reverted', true, false], JSON.stringify([authorized.simulation, authorized.warnings]));
});
