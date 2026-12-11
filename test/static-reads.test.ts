import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RpcSimulator, VIEW_READER } from '../src/simulation.ts';
import type { SimulationResult } from '../src/types.ts';
import { testChain } from './evm-chain.ts';

const URL_ = 'http://node.invalid';

test('The reads around a call are static calls on every chain: code can’t be told by them that it is being simulated', async () => {
  // The reads (each token's balanceOf before and after a call, the coin's, an allowance's) went to the node as calls
  // of their own from the zero address, in the simulated block, before and after the request's call. A call can
  // change state, so code a read reached could note that the zero address had called it, and then do something else
  // when the request's call came: keep the coin it is sent on the chain, where nothing reads first, and send it back
  // in the run with the reads. The run was taken for the same execution by its status (and its gas, where the
  // request names no gas limit: a request can name one), and its balances replaced what the first run's events had
  // said. Measured on Ethereum's and Base's public nodes on 2026-12-11 with the code below put at an address by a
  // state override, and 1 ETH sent to it on a gas limit of 100,000: the sender's coin came out even, out 1 ETH and
  // in 1 ETH, where the chain takes the 1 ETH. Arbitrum One's reads were static already (they go packed into one
  // call to a reader that makes them with STATICCALL, for its node's cap on calls); now every chain's are.
  const chain = await testChain();
  chain.simulateV1 = true;
  const FROM = '0x00000000000000000000000000000000005e4de7', KEEPS = '0x0000000000000000000000000000000000e71100', MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
  // CALLER ISZERO → (SSTORE(0, 1); STOP) : SLOAD(0) → (send CALLVALUE back to CALLER; STOP) : STOP
  await chain.putCode(KEEPS, '0x3315600c57600054601357005b6001600055005b600060006000600034335af100');
  // getEthBalance(address), as Multicall3 answers it: BALANCE of the word after the selector.
  await chain.putCode(MULTICALL3, '0x6004353160005260206000f3');
  await chain.setBalance(FROM, 10n ** 19n);
  const asked: { from?: string; to?: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    for (const b of [body].flat()) if (b.method === 'eth_simulateV1') asked.push(...b.params[0].blockStateCalls.flatMap((s: { calls: { from?: string; to?: string }[] }) => s.calls));
    return chain.fetchImpl(url, init);
  }) as typeof fetch;
  const natives = (r: SimulationResult) => r.transfers.filter(t => t.asset === 'native').map(t => [t.from, t.to, t.raw]);
  for (const gas of [100_000n, undefined]) {
    const r = (await new RpcSimulator({ 1: URL_ }, { fetchImpl }).simulate({ chainId: 1, from: FROM, to: KEEPS, data: '0x', value: 10n ** 18n, ...(gas !== undefined && { gas }) }))!;
    assert.deepEqual([r.status, r.balancesRead, natives(r)], ['success', true, [[FROM, KEEPS, 10n ** 18n]]]);
  }
  // Nothing went from the zero address to anything but the reader, and the reader was asked.
  const fromZero = asked.filter(c => /^0x0{40}$/.test(c.from ?? ''));
  assert.ok(fromZero.length > 0 && fromZero.every(c => c.to?.toLowerCase() === VIEW_READER), JSON.stringify(fromZero.map(c => c.to)));
});
