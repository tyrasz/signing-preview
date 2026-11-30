import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JsonRpcClient } from '../src/rpc.ts';

test('The RPC client retries rate limits and lagging nodes, and reports other errors at once', async () => {
  const answers = [
    { status: 429, body: {} },
    { status: 200, body: { error: { code: -32005, message: 'rate limit exceeded' } } },
    // A load-balanced node a block behind (HyperEVM's public RPC does this).
    { status: 200, body: { error: { code: -32603, message: 'invalid block height: 50439414' } } },
    // A reth node behind publicnode's endpoint that hasn't the block yet (Ethereum, Sepolia).
    { status: 200, body: { error: { code: -32001, message: 'block not found: 0x193238a' } } },
    { status: 200, body: { result: '0x10' } },
  ];
  let calls = 0;
  const fetchImpl = (async () => { const a = answers[calls++]; return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...a.body }), { status: a.status }); }) as unknown as typeof fetch;
  const rpc = new JsonRpcClient({ 999: 'http://rpc.invalid' }, { fetchImpl, retryDelayMs: 1, retries: 4 });
  assert.equal(await rpc.call(999, 'eth_blockNumber', []), '0x10');
  assert.equal(calls, 5);
  const failing = new JsonRpcClient({ 999: 'http://rpc.invalid' }, { retryDelayMs: 1, fetchImpl: (async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } }))) as unknown as typeof fetch });
  await assert.rejects(failing.call(999, 'eth_call', []), /execution reverted/);
});

test('A rate-limited call waits as long as the node asks (Retry-After), not its own backoff', async () => {
  let calls = 0;
  const fetchImpl = (async () => calls++ === 0 ? new Response('busy', { status: 429, headers: { 'retry-after': '0.05' } }) : new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }))) as unknown as typeof fetch;
  // Its own first wait would be a minute.
  const rpc = new JsonRpcClient({ 999: 'http://rpc.invalid' }, { fetchImpl, retryDelayMs: 60_000 });
  const started = Date.now();
  assert.equal(await rpc.call(999, 'eth_blockNumber', []), '0x1');
  assert.equal(calls, 2);
  assert.ok(Date.now() - started < 5_000);
});

test('A gateway’s passing failure (502, 503, 504) is asked again, twice at most; any other failure is thrown at once', async () => {
  const answering = (statuses: number[]) => {
    const seen: number[] = [];
    const fetchImpl = (async () => {
      const status = statuses[Math.min(seen.length, statuses.length - 1)];
      seen.push(status);
      return status === 200 ? new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x6080' })) : new Response('', { status });
    }) as unknown as typeof fetch;
    return { seen, client: new JsonRpcClient({ 1: 'http://node.invalid' }, { fetchImpl, retryDelayMs: 1 }) };
  };
  // A 503 once, then the answer: the caller gets the answer (an account's code, where "not read" would have been taken for none).
  for (const status of [502, 503, 504]) {
    const { seen, client } = answering([status, 200]);
    assert.equal(await client.call(1, 'eth_getCode', ['0x00', 'latest']), '0x6080');
    assert.deepEqual(seen, [status, 200]);
  }
  // A node that keeps failing: asked three times in all, then the failure is the caller's to say.
  const down = answering([503]);
  await assert.rejects(down.client.call(1, 'eth_getCode', ['0x00', 'latest']), /eth_getCode: HTTP 503/);
  assert.deepEqual(down.seen, [503, 503, 503]);
  // A rate limit is asked again as often as it was (three times more).
  const limited = answering([429]);
  await assert.rejects(limited.client.call(1, 'eth_getCode', ['0x00', 'latest']));
  assert.equal(limited.seen.length, 4);
  // Any other failure isn't one that passes: thrown at once.
  for (const status of [500, 403, 404]) {
    const { seen, client } = answering([status, 200]);
    await assert.rejects(client.call(1, 'eth_getCode', ['0x00', 'latest']), new RegExp(`HTTP ${status}`));
    assert.deepEqual(seen, [status]);
  }
});
