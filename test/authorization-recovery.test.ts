// An EIP-7702 authorization's signature is recovered once, and a long list of them leaves the event loop its turns.
// A recovery is arithmetic nothing interrupts (about a millisecond here), a request's size allows 1,300
// authorizations, and a preview recovered each once for what it says of it, again to learn what the sender's own
// account delegates to where the transaction calls it, and again for each simulation: 923 of them were 1.0 seconds
// (2.2 calling the sender's account) in which the server answered nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { privateKeyToAccount } from 'viem/accounts';
import { authorityOf } from '../src/authorization.ts';
import { previewRequest } from '../src/preview.ts';
import { createPreviewServer } from '../src/server.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { mockDeps, NOW } from './helpers.ts';

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const key = (i: number) => privateKeyToAccount(`0x${(i + 0x7702_0000).toString(16).padStart(64, '0')}`);
const delegateOf = (i: number) => `0x${(i + 0xde1e_0000).toString(16).padStart(40, '0')}`;
const sign = async (i: number, nonce = 0, chainId = 1) => {
  const a = await key(i).signAuthorization({ contractAddress: delegateOf(i) as `0x${string}`, chainId, nonce });
  return { chainId: `0x${chainId.toString(16)}`, address: a.address, nonce: `0x${nonce.toString(16)}`, r: a.r, s: a.s, yParity: `0x${a.yParity}` };
};
/** How many turns the event loop took while `work` ran. */
const turnsDuring = async <T>(work: () => Promise<T>): Promise<{ out: T; turns: number }> => {
  let turns = 0, on = true;
  const tick = () => { if (on) { turns++; setImmediate(tick); } };
  setImmediate(tick);
  const out = await work();
  on = false;
  return { out, turns };
};

test('The account an authorization changes: recovered from what was signed, and from nothing else', async () => {
  const a = await sign(1, 5);
  const signer = key(1).address.toLowerCase();
  assert.equal(await authorityOf(a), signer);
  // However its numbers are written.
  assert.equal(await authorityOf({ ...a, chainId: 1, nonce: 5n, yParity: Number(a.yParity) }), signer);
  assert.equal(await authorityOf({ ...a, address: a.address.toUpperCase().replace('0X', '0x') }), signer);
  // The same signature over anything else is another account's, not the one remembered for it.
  for (const other of [{ ...a, nonce: '0x6' }, { ...a, chainId: '0x0' }, { ...a, chainId: '0xa4b1' }, { ...a, address: delegateOf(2) }, { ...a, yParity: a.yParity === '0x0' ? '0x1' : '0x0' }]) {
    const authority = await authorityOf(other);
    assert.ok(authority !== signer && (authority === null || /^0x[0-9a-f]{40}$/.test(authority)), JSON.stringify(other));
    assert.equal(await authorityOf(other), authority);
  }
  assert.equal(await authorityOf(a), signer);
  // What the chain skips changes no account: a high s, a parity that isn't 0 or 1, an r or s out of range, an r
  // that is no point of the curve, values that aren't numbers.
  const highS = { ...a, s: `0x${(N - BigInt(a.s)).toString(16).padStart(64, '0')}`, yParity: a.yParity === '0x0' ? '0x1' : '0x0' };
  for (const skipped of [highS, { ...a, yParity: '0x1b' }, { ...a, r: `0x${'0'.repeat(64)}` }, { ...a, s: `0x${'0'.repeat(64)}` }, { ...a, r: `0x${N.toString(16)}` }, { ...a, r: 'zz' }, { ...a, nonce: 'five' }, { ...a, chainId: {} as never }]) {
    assert.equal(await authorityOf(skipped), null, JSON.stringify(skipped));
    assert.equal(await authorityOf(skipped), null);
  }
  let unrecoverable = 0;
  for (let i = 1; i <= 12; i++) if (await authorityOf({ ...a, r: `0x${i.toString(16).padStart(64, '0')}` }) === null) unrecoverable++;
  assert.ok(unrecoverable > 0 && unrecoverable < 12, `${unrecoverable} of 12 small r values recover to nothing`);
  // More of them than are remembered: the first is recovered again, to the same account.
  for (let i = 0; i < 2_100; i++) assert.equal(await authorityOf({ ...a, nonce: i + 100, yParity: 2 }), null);
  assert.equal(await authorityOf(a), signer);
});

test('A long authorization list is recovered once, with the event loop given its turns', async () => {
  const COUNT = 48;
  const signed = await Promise.all(Array.from({ length: COUNT }, (_, i) => sign(i + 10)));
  // A call to the sender's own account: each authority is asked for again, to learn what the account delegates to.
  const request = { method: 'eth_sendTransaction', params: [{ from: ALICE, to: ALICE, data: '0x12345678', chainId: '0x1', authorizationList: signed }] };
  const run = () => previewRequest(request as never, { now: NOW }, { tokens: new StaticTokenRegistry() });
  const first = await turnsDuring(run);
  // (Every eighth recovery waits for a turn; the list was one stretch, however long.)
  assert.ok(first.turns >= COUNT / 8 - 1, `${first.turns} turns`);
  const delegations = first.out.details.filter(d => d.label === 'EIP-7702 delegation').map(d => d.value);
  assert.deepEqual(delegations, signed.map((a, i) => `${key(i + 10).address.toLowerCase()} → ${a.address.toLowerCase()}, on Ethereum`));
  assert.deepEqual(first.out.warnings.filter(w => w.code === 'eip7702_bad_signature'), []);
  // Again, and as one of two at once: the same preview, with nothing recovered (no turn is waited for).
  const again = await turnsDuring(run);
  assert.ok(again.turns < first.turns, `${again.turns} turns, ${first.turns} the first time`);
  const [x, y] = await Promise.all([run(), run()]);
  for (const p of [again.out, x, y]) assert.deepEqual([p.title, p.details, p.warnings], [first.out.title, first.out.details, first.out.warnings]);

  // One of them unreadable, one the sender's own: said of each as before.
  const mine = { chainId: '0x1', address: delegateOf(99), nonce: '0x0' };
  const mixed = await previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: BOB, value: '0x1', chainId: '0x1', authorizationList: [signed[0], { ...signed[1], r: `0x${'0'.repeat(63)}5` }, mine] }] } as never, { now: NOW }, { tokens: new StaticTokenRegistry() });
  assert.deepEqual(mixed.details.filter(d => d.label === 'EIP-7702 delegation').map(d => d.value), [`${key(10).address.toLowerCase()} → ${signed[0].address.toLowerCase()}, on Ethereum`, `your account → ${delegateOf(99)}, on Ethereum`]);
  assert.deepEqual(mixed.warnings.filter(w => w.code === 'eip7702_bad_signature').map(w => w.message), ["Authorization 2 has a signature that can't be read, so the chain will skip it."]);
  assert.equal(mixed.attention, 'danger');
});

test('The server takes a request as large as the largest transaction a node takes', async () => {
  const server = createPreviewServer({ deps: mockDeps() });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (request: unknown, context: object = {}) => {
    const body = JSON.stringify({ request, context: { now: NOW, ...context } });
    const res = await fetch(`${url}/v1/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return { status: res.status, bytes: body.length, body: await res.json() as { title?: string; error?: { code: string; message: string } } };
  };
  try {
    // 131,072 bytes: a node's limit on a transaction (four 32 kB slots), and on a creation's initcode under
    // Amsterdam's rules. As a request's hex that is 262 kB, which the limit of 256 kB was under.
    const call = await post({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: BOB, data: `0x12345678${'ab'.repeat(131_068)}`, chainId: '0x1', gas: '0x1000000', nonce: '0x1', maxFeePerGas: '0x3b9aca00', maxPriorityFeePerGas: '0x3b9aca00', value: '0x0' }] });
    assert.deepEqual([call.status, call.body.title], [200, 'Call contract 0xb0b0…0002']);
    assert.ok(call.bytes > 256 * 1024, `${call.bytes} bytes`);
    // ...with a context of its own beside it.
    const pending = Array.from({ length: 200 }, () => ({ to: BOB, data: `0xa9059cbb${'0'.repeat(128)}` }));
    const creation = await post({ method: 'eth_sendTransaction', params: [{ from: ALICE, data: `0x${'60806040'.repeat(32_768)}`, chainId: '0x1' }] }, { pendingTransactions: pending });
    assert.deepEqual([creation.status, creation.body.title], [200, 'Deploy a contract']);
    assert.ok(creation.bytes > 290 * 1024 && creation.bytes < 320 * 1024, `${creation.bytes} bytes`);
    // Past it, unread.
    const over = await post({ method: 'personal_sign', params: [`0x${'41'.repeat(170_000)}`, ALICE] });
    assert.deepEqual([over.status, over.body.error?.message], [413, 'Body exceeds 327680 bytes']);
  } finally {
    server.close();
  }
});
