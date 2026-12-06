// Typed data is read as what a signature over it covers: the fields its types declare, and nothing the request says
// beside them. A value a wallet's encoder would read another way than is shown is said to be one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashTypedData } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { signedPart, type TypedData } from '../src/typed-data/common.ts';
import { ALICE } from '../mocks/data.ts';
import { codes, detail, NOW } from './helpers.ts';

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', DAI = '0x6B175474E89094C44Da98b954EedeAC495271d0F', SPENDER = '0x00000000000000000000000000000000000e0001';
const DOMAIN = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
const PERMIT = [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }];
const DAI_PERMIT = [{ name: 'holder', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'expiry', type: 'uint256' }, { name: 'allowed', type: 'bool' }];
const SOON = Math.floor(NOW / 1000) + 1800, MAX = (2n ** 256n - 1n).toString();
const sign = (data: unknown, context: object = {}) => previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, JSON.stringify(data)] }, { now: NOW, ...context }, { tokens: new StaticTokenRegistry() });
const usdc = (message: object = {}, more: object = {}) => ({
  domain: { name: 'USD Coin', version: '2', chainId: 1, verifyingContract: USDC }, types: { EIP712Domain: DOMAIN, Permit: PERMIT }, primaryType: 'Permit',
  message: { owner: ALICE, spender: SPENDER, value: MAX, nonce: 0, deadline: SOON, ...message }, ...more,
});
const dai = (message: object = {}) => ({
  domain: { name: 'Dai Stablecoin', version: '1', chainId: 1, verifyingContract: DAI }, types: { EIP712Domain: DOMAIN, Permit: DAI_PERMIT }, primaryType: 'Permit',
  message: { holder: ALICE, spender: SPENDER, nonce: 0, expiry: SOON, allowed: true, ...message },
});

test('A field the types don’t declare is no part of the message: an unlimited permit stays one', async () => {
  const plain = await sign(usdc());
  assert.equal(plain.title, 'Allow 0x0000…0001 to spend unlimited USDC');
  assert.deepEqual([plain.attention, codes(plain)], ['caution', ['unlimited_permit']]);
  // `allowed: false` beside it, which the Permit type has no field for: the same digest (viem's too), and it read
  // "Revoke USDC permission" with nothing to look at.
  const decoy = await sign(usdc({ allowed: false }));
  assert.equal(decoy.title, plain.title);
  assert.deepEqual([decoy.attention, codes(decoy)], ['caution', ['unlimited_permit']]);
  assert.equal(detail(decoy, 'EIP-712 digest'), detail(plain, 'EIP-712 digest'));
  assert.equal(detail(decoy, 'EIP-712 digest'), hashTypedData({ domain: { ...usdc().domain, verifyingContract: USDC as `0x${string}` }, types: { Permit: PERMIT }, primaryType: 'Permit', message: { owner: ALICE, spender: SPENDER, value: BigInt(MAX), nonce: 0n, deadline: BigInt(SOON) } } as never));
  assert.ok(decoy.decoding.notes.some(n => n === "The request carries a field its types don't declare (message.allowed). A signature doesn't cover it, so nothing shown here is read from it."));
  assert.ok(!plain.decoding.notes.some(n => n.includes("types don't declare")));
  // A DAI permit that never expires, with a `deadline` beside it that has passed: it read "already expired".
  const forever = await sign(dai({ expiry: '281474976710655', deadline: 1 }));
  assert.ok(codes(forever).includes('no_expiry') && !codes(forever).includes('expired'));
  assert.equal(detail(forever, 'Signature valid until'), 'Never');
  // A domain's field its declared type leaves out is as little signed: the contract named is not what is shown.
  const loose = await sign({ ...usdc(), types: { EIP712Domain: DOMAIN.slice(0, 3), Permit: PERMIT } });
  assert.ok(!JSON.stringify(loose.details).toLowerCase().includes(USDC.toLowerCase()), 'an unsigned verifyingContract is not shown as the token');
  assert.ok(loose.decoding.notes.some(n => n.includes('domain.verifyingContract')));
  // Several are counted, and four of them named.
  const many = await sign(usdc({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }));
  assert.ok(many.decoding.notes.some(n => n.startsWith("The request carries 6 fields its types don't declare (message.a, message.b, message.c, message.d and 2 more). A signature doesn't cover them")));
});

test('signedPart: what the types declare, at any depth, in the time the message takes to read', () => {
  const types = { Outer: [{ name: 'inner', type: 'Inner[]' }, { name: 'n', type: 'uint256' }, { name: '__proto__', type: 'string' }], Inner: [{ name: 'to', type: 'address' }, { name: 'pair', type: 'uint256[2]' }] };
  const message = JSON.parse('{"inner":[{"to":"0x01","pair":[1,2],"extra":{"deep":[1]}},{"to":"0x02","pair":[3,4]}],"n":"5","__proto__":"kept","other":true}');
  const { data, unsigned, count } = signedPart({ types, primaryType: 'Outer', domain: { name: 'x', chainId: 1, colour: 'red' }, message } as unknown as TypedData);
  assert.deepEqual(Object.keys(data.message), ['inner', 'n', '__proto__']);
  assert.deepEqual([data.message.inner, data.message.n], [[{ to: '0x01', pair: [1, 2] }, { to: '0x02', pair: [3, 4] }], '5']);
  assert.equal(Object.getOwnPropertyDescriptor(data.message, '__proto__')?.value, 'kept', 'a declared field named __proto__ stays a field');
  assert.equal(Object.getPrototypeOf(data.message), Object.prototype);
  // With no EIP712Domain declared, a domain is the fields the digest takes for it.
  assert.deepEqual(data.domain, { name: 'x', chainId: 1 });
  assert.deepEqual([count, unsigned], [3, ['message.inner.extra', 'message.other', 'domain.colour']]);
  // A message that isn't one its types describe is left as it is where it differs (the digest's note says how).
  assert.deepEqual(signedPart({ types, primaryType: 'Outer', domain: {}, message: { inner: 'no list', n: [1] } } as unknown as TypedData).data.message, { inner: 'no list', n: [1] });
  // 4,000 structs each given as `{}`, of a type declaring 4,000 fields: the visits are the message's, not the product.
  const wide = { W: [{ name: 'items', type: 'I[]' }], I: Array.from({ length: 4000 }, (_, i) => ({ name: `f${i}`, type: 'uint256' })) };
  const started = performance.now();
  signedPart({ types: wide, primaryType: 'W', domain: {}, message: { items: Array.from({ length: 4000 }, () => ({})) } } as unknown as TypedData);
  assert.ok(performance.now() - started < 500, `took ${Math.round(performance.now() - started)} ms`);
  // A name that would not show is named as the letters it has, and no more than forty of them.
  const [named] = signedPart({ types, primaryType: 'Outer', domain: {}, message: { ['a\u202eb\n'.repeat(30)]: 1 } } as unknown as TypedData).unsigned;
  assert.match(named, /^message\.(ab ){13}a…$/);
});

test('A declared part nested too deeply to follow is the request’s error, and what is beside it is not gone into', async () => {
  const types = { EIP712Domain: DOMAIN, Node: [{ name: 'next', type: 'Node[]' }] };
  const nest = (depth: number) => `${'{"next":['.repeat(depth)}${']}'.repeat(depth)}`;
  const deep = (depth: number) => `{"domain":{"name":"x","version":"1","chainId":1,"verifyingContract":"${USDC}"},"primaryType":"Node","types":${JSON.stringify(types)},"message":${nest(depth)}}`;
  const asked = (depth: number) => previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, deep(depth)] }, { now: NOW }, {});
  // (Each level here is a struct and a list: 90 levels are 180 deep, 110 are 220.)
  assert.equal((await asked(90)).decoding.decoder, 'eip712_generic');
  // 3,000 levels ended an adapter with the stack, and was a fault (a 500 from the server), not the request's error.
  for (const depth of [110, 1_500, 3_000]) await assert.rejects(asked(depth), (e: Error & { code?: string }) => e.code === 'INVALID_REQUEST' && /nested too deeply/.test(e.message), String(depth));
  // The same depth under a key no type declares: not signed, not walked, and the permit beside it is shown.
  const beside = await previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, JSON.stringify(usdc()).replace('"message":{', `"message":{"junk":${nest(1_500)},`)] }, { now: NOW }, { tokens: new StaticTokenRegistry() });
  assert.equal(beside.title, 'Allow 0x0000…0001 to spend unlimited USDC');
});

test('Types that declare no domain: wallets differ on what they sign, and that is said', async () => {
  const { EIP712Domain: _, ...undeclared } = usdc().types;
  const p = await sign({ ...usdc(), types: undeclared });
  assert.equal(p.warnings.find(w => w.code === 'domain_undeclared')?.severity, 'caution');
  assert.ok(!codes(await sign(usdc())).includes('domain_undeclared'));
  // (With no domain given either, there is one reading: the empty domain.)
  assert.ok(!codes(await sign({ ...usdc(), types: undeclared, domain: {} })).includes('domain_undeclared'));
});

test('DAI’s permit: `allowed` that is neither true nor false is not a revocation', async () => {
  const grant = await sign(dai());
  assert.equal(grant.title, 'Allow 0x0000…0001 to spend unlimited DAI');
  assert.deepEqual(codes(grant), ['unlimited_permit']);
  const revoke = await sign(dai({ allowed: false }));
  assert.deepEqual([revoke.title, revoke.attention], ['Revoke DAI permission for 0x0000…0001', 'none']);
  // The text "false", "0", 1, "yes", a list: signed as true by the encoders wallets use (anything JavaScript calls
  // truthy), and no digest here. Each read "Revoke DAI permission" with nothing to look at.
  for (const allowed of ['false', '0', 1, 'yes', 'TRUE', [true], {}]) {
    const p = await sign(dai({ allowed }));
    assert.equal(p.title, 'Allow 0x0000…0001 to spend unlimited DAI', JSON.stringify(allowed));
    assert.equal(p.attention, 'danger', JSON.stringify(allowed));
    assert.ok(['permit_allowed_unclear', 'unlimited_permit', 'typed_data_unfit'].every(c => codes(p).includes(c)), JSON.stringify(allowed));
    assert.equal(detail(p, 'EIP-712 digest'), undefined);
  }
  assert.match((await sign(dai({ allowed: 'false' }))).warnings.find(w => w.code === 'permit_allowed_unclear')!.message, /"allowed" is "false", which is neither true nor false/);
  // 0, null and the empty text are false to those encoders, and still not a boolean: not called a revocation.
  for (const allowed of [0, null, '']) assert.equal((await sign(dai({ allowed }))).attention, 'danger', JSON.stringify(allowed));
});

test('A message its types don’t describe: what would be signed isn’t known, and that is a caution', async () => {
  // An address too short, an integer out of range: no digest, and a warning with the note.
  const short = await sign(usdc({ spender: '0x1234' }));
  assert.equal(short.warnings.find(w => w.code === 'typed_data_unfit')?.severity, 'caution');
  assert.ok(short.decoding.notes.some(n => n.startsWith('The EIP-712 digest could not be computed')));
  assert.ok(!codes(await sign(usdc())).includes('typed_data_unfit'));
});

test('A permit for another chain than the wallet’s is said to be', async () => {
  assert.ok(codes(await sign(usdc(), { chainId: 8453 })).includes('chain_mismatch'));
  assert.ok(!codes(await sign(usdc(), { chainId: 1 })).includes('chain_mismatch'));
  assert.ok(codes(await sign(dai(), { chainId: 8453 })).includes('chain_mismatch'));
});
