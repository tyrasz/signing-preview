// What one request can make the decoder do, before anything is simulated: a number wider than any a transaction
// carries, typed data whose types don't describe its message, and types that make hashing them cost the product of
// their sizes. Each case here took seconds to forever on the server's only thread before it was bounded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashTypedData, type Hex } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { RequestError } from '../src/evm/transaction.ts';
import { formatUnits, groupThousands } from '../src/format.ts';
import { malformedTypes, mismatch, parseTypedData, structHasher, typedDataDigest, typedDataDigestOrWhy, type TypedData } from '../src/typed-data/common.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { codes, detail, NOW } from './helpers.ts';

type Field = { name: string; type: string };
type Raw = { types: Record<string, Field[]>; primaryType: string; domain: Record<string, unknown>; message: Record<string, unknown> };
const sign = (data: unknown) => previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, JSON.stringify(data)] }, { now: NOW }, {});
const fields = (spec: string): Field[] => (spec ? spec.split(',').map(s => ({ type: s.split(' ')[0], name: s.split(' ')[1] })) : []);

/** The digest as it was computed before: integers coerced, then viem's hashTypedData (null where it throws). */
function viemDigest(data: TypedData): Hex | null {
  try {
    const coerce = (type: string, value: unknown): unknown => {
      if (type.endsWith(']')) return Array.isArray(value) ? value.map(v => coerce(type.slice(0, type.lastIndexOf('[')), v)) : value;
      if (/^u?int\d*$/.test(type) && (typeof value === 'string' || typeof value === 'number')) return BigInt(value);
      const struct = data.types[type];
      if (struct && value && typeof value === 'object') return Object.fromEntries(struct.map(f => [f.name, coerce(f.type, (value as Record<string, unknown>)[f.name])]));
      return value;
    };
    const domain = data.types.EIP712Domain ? coerce('EIP712Domain', data.domain) : { ...data.domain, ...(data.domain.chainId !== undefined && { chainId: BigInt(data.domain.chainId as string) }) };
    return hashTypedData({ domain, types: { ...data.types }, primaryType: data.primaryType, message: coerce(data.primaryType, data.message) } as Parameters<typeof hashTypedData>[0]);
  } catch {
    return null;
  }
}

const MAIL: Raw = {
  types: {
    EIP712Domain: fields('string name,string version,uint256 chainId,address verifyingContract'),
    Person: fields('string name,address wallet'),
    Mail: fields('Person from,Person to,string contents'),
  },
  primaryType: 'Mail',
  domain: { name: 'Ether Mail', version: '1', chainId: 1, verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC' },
  message: { from: { name: 'Cow', wallet: '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826' }, to: { name: 'Bob', wallet: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB' }, contents: 'Hello, Bob!' },
};

test("The digest is EIP-712's: the specification's example, and viem's for every kind of field", () => {
  assert.equal(typedDataDigest(parseTypedData(MAIL)), '0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2');
  const b32 = `0x${'ab'.repeat(32)}`, domain = { name: 'App', version: '2', chainId: '0x2105', verifyingContract: BOB, salt: b32 };
  const cases: Raw[] = [
    MAIL,
    // Every kind of field: integers as strings, numbers and hex, signed ones, bytes of each kind, arrays of each kind.
    { types: { EIP712Domain: fields('string name,string version,uint256 chainId,address verifyingContract,bytes32 salt'), Leg: fields('address token,uint256 amount,int24 tick'), Order: fields('address maker,Leg[] legs,Leg[2] pair,Leg[][] grid,uint256[] nonces,uint8[3] triple,bytes data,bytes4 selector,bytes32 root,bool live,int256 delta,string memo,Empty nothing,string[] words,bytes[] blobs'), Empty: [] },
      primaryType: 'Order', domain,
      message: { maker: ALICE, legs: [{ token: BOB, amount: '1000000', tick: -887272 }, { token: ALICE, amount: '0xff', tick: 0 }], pair: [{ token: BOB, amount: 1, tick: 1 }, { token: BOB, amount: 2, tick: -1 }], grid: [[{ token: BOB, amount: '3', tick: 3 }], []], nonces: ['1', 2, '0x3'], triple: [1, 2, 3], data: '0x1234', selector: '0xa9059cbb', root: b32, live: true, delta: '-5', memo: 'héllo', nothing: {}, words: ['a', ''], blobs: ['0x', '0xff'] } },
    // No EIP712Domain among the types: the domain's type is taken from the fields it has.
    { types: { Permit: fields('address owner,address spender,uint256 value,uint256 nonce,uint256 deadline') }, primaryType: 'Permit', domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BOB },
      message: { owner: ALICE, spender: BOB, value: '115792089237316195423570985008687907853269984665640564039457584007913129639935', nonce: 0, deadline: '1900000000' } },
    { types: { Permit: fields('address owner') }, primaryType: 'Permit', domain: {}, message: { owner: ALICE } },
    // The domain itself as the message; a type whose name isn't an identifier (Hyperliquid's are written so).
    { types: { EIP712Domain: fields('string name,uint256 chainId') }, primaryType: 'EIP712Domain', domain: { name: 'x', chainId: 1 }, message: { name: 'x', chainId: 1 } },
    { types: { EIP712Domain: fields('string name'), 'HyperliquidTransaction:UsdSend': fields('string hyperliquidChain,string destination,string amount,uint64 time') }, primaryType: 'HyperliquidTransaction:UsdSend', domain: { name: 'HyperliquidSignTransaction' }, message: { hyperliquidChain: 'Mainnet', destination: BOB, amount: '1.5', time: 1_700_000_000_000 } },
    // A recursive type, and types that refer to each other.
    { types: { EIP712Domain: fields('string name'), Node: fields('uint256 value,Node[] children'), A: fields('B[] b,Node root'), B: fields('A[] a,uint8 x') }, primaryType: 'A', domain: { name: 'tree' },
      message: { b: [{ a: [{ b: [], root: { value: 1, children: [] } }], x: 7 }], root: { value: 2, children: [{ value: 3, children: [{ value: 4, children: [] }] }, { value: 5, children: [] }] } } },
    // Structs whose names begin as a Solidity type's does, which are structs (viem took them for types until 2.58:
    // "intent" had no digest).
    { types: { EIP712Domain: fields('string name'), T: fields('uint8x a,intent i,bytesInfo n'), uint8x: fields('bool b'), intent: fields('address to'), bytesInfo: fields('bytes32 h') }, primaryType: 'T', domain: { name: 'x' },
      message: { a: { b: true }, i: { to: BOB }, n: { h: b32 } } },
    // Fields a message has beyond its type's are not part of it.
    { types: { EIP712Domain: fields('string name'), T: fields('uint256 a') }, primaryType: 'T', domain: { name: 'x', version: 'ignored' }, message: { a: 1, b: 2 } },
  ];
  for (const raw of cases) {
    const data = parseTypedData(JSON.parse(JSON.stringify(raw)));
    const expected = viemDigest(data);
    assert.ok(expected, `viem hashes ${raw.primaryType}`);
    assert.equal(typedDataDigest(data), expected, raw.primaryType);
    assert.equal(mismatch(data), null);
  }
  // Values that don't fit their types have no digest, as before: neither is hashed as something else.
  const bad: [string, Raw][] = [
    ['an address that is not one', { ...MAIL, message: { ...MAIL.message, from: { name: 'Cow', wallet: '0x1234' } } }],
    ['an integer out of range', { types: { T: fields('uint8 a') }, primaryType: 'T', domain: {}, message: { a: 256 } }],
    ['a negative unsigned integer', { types: { T: fields('uint256 a') }, primaryType: 'T', domain: {}, message: { a: '-1' } }],
    ['bytes of the wrong length', { types: { T: fields('bytes4 a') }, primaryType: 'T', domain: {}, message: { a: '0x1234' } }],
    ['an integer type with no size', { types: { T: fields('uint a') }, primaryType: 'T', domain: {}, message: { a: 1 } }],
    ['a struct named as a Solidity type', { types: { T: fields('uint7 a'), uint7: fields('bool b') }, primaryType: 'T', domain: {}, message: { a: { b: true } } }],
    ['a struct named as bytes of a length', { types: { T: fields('bytes33 a'), bytes33: fields('bool b') }, primaryType: 'T', domain: {}, message: { a: { b: true } } }],
    ['a type that is no type', { types: { T: fields('tuple a') }, primaryType: 'T', domain: {}, message: { a: [] } }],
    ['a number that is not one', { types: { T: fields('uint256 a') }, primaryType: 'T', domain: {}, message: { a: 'ten' } }],
  ];
  for (const [what, raw] of bad) {
    const data = parseTypedData(JSON.parse(JSON.stringify(raw)));
    assert.equal(viemDigest(data), null, `viem: ${what}`);
    const hashed = typedDataDigestOrWhy(data);
    assert.equal(hashed.digest, null, what);
    assert.match((hashed as { why: string }).why, /does not fit its type/);
  }
});

test("Generated types and messages hash as viem hashes them", () => {
  // A small generator with a fixed seed: struct types that refer to later ones (and sometimes themselves, through an
  // array), and a message that is an instance of them.
  let seed = 0x5eed1234;
  const rand = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const ATOMS = ['uint256', 'uint8', 'int32', 'int256', 'address', 'bool', 'string', 'bytes', 'bytes32', 'bytes1', 'uint64'];
  const atom = (type: string): unknown => {
    switch (type) {
      case 'uint256': return [String(rand(1e9)), rand(1000), `0x${rand(1e9).toString(16)}`][rand(3)];
      case 'uint8': return rand(256);
      case 'uint64': return String(rand(2 ** 31));
      case 'int32': return rand(2) ? -rand(2 ** 31) : rand(2 ** 31);
      case 'int256': return rand(2) ? `-${rand(1e9)}` : String(rand(1e9));
      case 'address': return `0x${Array.from({ length: 40 }, () => rand(16).toString(16)).join('')}`;
      case 'bool': return rand(2) === 1;
      case 'string': return ['', 'a', 'hello wörld', 'x'.repeat(rand(70))][rand(4)];
      case 'bytes': return `0x${'c1'.repeat(rand(40))}`;
      case 'bytes32': return `0x${Array.from({ length: 64 }, () => rand(16).toString(16)).join('')}`;
      default: return `0x${rand(256).toString(16).padStart(2, '0')}`;
    }
  };
  let compared = 0;
  for (let round = 0; round < 150; round++) {
    const count = 1 + rand(5), names = Array.from({ length: count }, (_, i) => `T${i}`), types: Record<string, Field[]> = {};
    for (let i = 0; i < count; i++) {
      types[names[i]] = Array.from({ length: rand(5) }, (_, f) => {
        const pick = rand(10);
        // A later type (so instances end), or this one or an earlier one inside an array (which may be empty).
        const base = pick < 3 && i + 1 < count ? names[i + 1 + rand(count - i - 1)] : pick === 3 ? `${names[rand(i + 1)]}[]` : ATOMS[rand(ATOMS.length)];
        const suffix = base.endsWith(']') ? '' : ['', '', '', '[]', '[2]', '[][]', '[2][]'][rand(7)];
        return { name: `f${f}`, type: base + suffix };
      });
    }
    const value = (type: string, depth: number): unknown => {
      if (type.endsWith(']')) {
        const of = type.slice(0, type.lastIndexOf('[')), fixed = type.slice(type.lastIndexOf('[') + 1, -1);
        const length = fixed ? Number(fixed) : types[of.replace(/(\[\d*\])+$/, '')] && depth > 3 ? 0 : rand(3);
        return Array.from({ length }, () => value(of, depth + 1));
      }
      return types[type] ? Object.fromEntries(types[type].map(f => [f.name, value(f.type, depth + 1)])) : atom(type);
    };
    const declared = rand(2) === 1;
    const raw = { types: { ...(declared && { EIP712Domain: fields('string name,uint256 chainId') }), ...types }, primaryType: names[0], domain: declared ? { name: 'gen', chainId: String(rand(1e6)) } : [{ name: 'gen' }, { chainId: rand(1e6), verifyingContract: BOB }, {}][rand(3)], message: value(names[0], 0) };
    const data = parseTypedData(JSON.parse(JSON.stringify(raw)));
    const expected = viemDigest(data);
    assert.equal(typedDataDigest(data), expected, JSON.stringify(raw).slice(0, 400));
    if (expected) compared++;
  }
  assert.ok(compared > 120, `${compared} of 150 hashed`);
});

test('A type is hashed once, however many instances it has', () => {
  // 3,000 items, each with an empty array of a type of 1,000 fields: every item's type string runs through those
  // 1,000 fields. Hashed anew per item (as viem does), this was 3 seconds here and 12.5 behind the HTTP server.
  const big = Array.from({ length: 1000 }, (_, i) => ({ name: `a${i.toString(36)}`, type: 'uint8' }));
  let walked = 0;
  big.map = function (this: Field[], ...args: Parameters<Field[]['map']>) { walked++; return Array.prototype.map.apply(this, args); } as Field[]['map'];
  const raw = { types: { EIP712Domain: fields('string name'), P: fields('S[] items'), S: fields('T[] x'), T: big }, primaryType: 'P', domain: { name: 'x' }, message: { items: Array.from({ length: 3000 }, () => ({ x: [] })) } };
  const digest = typedDataDigest(parseTypedData(raw));
  assert.match(digest ?? '', /^0x[0-9a-f]{64}$/);
  assert.ok(walked <= 2, `T's fields were written out ${walked} times`);
  // The same shape, small enough to hash the old way too: the same digest.
  const small = { ...raw, types: { ...raw.types, T: big.slice(0, 20) }, message: { items: Array.from({ length: 30 }, () => ({ x: [] })) } };
  assert.equal(typedDataDigest(parseTypedData(small)), viemDigest(parseTypedData(small)));
  // And a supertransaction's items share one hasher: a struct hashed twice by it gives the same hash.
  const hash = structHasher({ T: fields('uint256 a'), U: fields('T t,T[] more') });
  assert.equal(hash('U', { t: { a: 1n }, more: [{ a: 2n }] }), hash('U', { t: { a: 1n }, more: [{ a: 2n }] }));
  assert.notEqual(hash('U', { t: { a: 1n }, more: [] }), hash('U', { t: { a: 1n }, more: [{ a: 2n }] }));
});

test('Types that refer to each other in a long chain: no digest past a million characters of type strings', () => {
  const chain = (n: number): Raw => {
    const types: Record<string, Field[]> = { EIP712Domain: fields('string name') };
    for (let i = 0; i < n; i++) types[`T${i}`] = [{ name: 'next', type: `T${i + 1}` }];
    types[`T${n}`] = fields('uint8 v');
    let message: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < n; i++) message = { next: message };
    return { types, primaryType: 'T0', domain: { name: 'x' }, message };
  };
  const short = parseTypedData(chain(40));
  assert.equal(typedDataDigest(short), viemDigest(short));
  const long = typedDataDigestOrWhy(parseTypedData(chain(700)));
  assert.equal(long.digest, null);
  assert.match((long as { why: string }).why, /type strings .* run past 1,000,000 characters/);
});

test('A field declared twice: nothing follows such types down the message', async () => {
  // Two fields `a` in each of forty nested types: followed, the innermost value is reached 2^40 times. (Twenty
  // levels, 1.4 kB of JSON, took the digest 57 seconds.)
  const depth = 40, types: Record<string, Field[]> = { EIP712Domain: fields('string name,uint256 chainId') };
  for (let i = 0; i < depth; i++) types[`A${i}`] = [{ name: 'a', type: `A${i + 1}` }, { name: 'a', type: `A${i + 1}` }];
  types[`A${depth}`] = fields('uint8 v');
  let message: Record<string, unknown> = { v: 1 };
  for (let i = 0; i < depth; i++) message = { a: message };
  const raw = { types, primaryType: 'A0', domain: { name: 'Twice', chainId: 8453 }, message };
  const data = parseTypedData(raw);
  assert.equal(malformedTypes(data), 'the type "A0" declares the field "a" twice');
  assert.equal(typedDataDigest(data), null);
  const p = await sign(raw);
  assert.equal(p.decoding.decoder, 'eip712_malformed');
  assert.equal(p.decoding.status, 'opaque');
  assert.equal(p.attention, 'danger');
  assert.equal(p.title, 'Sign A0 (types not well formed)');
  const w = p.warnings.find(x => x.code === 'typed_data_malformed')!;
  assert.equal(w.severity, 'danger');
  assert.match(w.message, /the type "A0" declares the field "a" twice/);
  assert.equal(detail(p, 'Application (self-named)'), 'Twice');
  assert.equal(p.network?.kind === 'evm' && p.network.chainId, 8453);
  assert.equal(detail(p, 'EIP-712 digest'), undefined);
  // A permit with its spender declared twice is not read as a permit.
  const permit = { types: { EIP712Domain: fields('string name,uint256 chainId,address verifyingContract'), Permit: fields('address owner,address spender,address spender,uint256 value,uint256 nonce,uint256 deadline') }, primaryType: 'Permit',
    domain: { name: 'USD Coin', chainId: 8453, verifyingContract: BOB }, message: { owner: ALICE, spender: BOB, value: '1', nonce: 0, deadline: 1_900_000_000 } };
  assert.deepEqual(codes(await sign(permit)), ['typed_data_malformed']);
});

test("A message that isn't an instance of its types: no digest, said why, and its fields counted only so far", async () => {
  // Field names every object has (constructor, toString…) are not fields the message gives: followed as if they
  // were, six of them over twenty-five nested types are 6^25 walks of JavaScript's own objects.
  const names = ['constructor', 'call', 'bind', 'apply', 'toString', 'valueOf'], depth = 25;
  const inherited: Record<string, Field[]> = { EIP712Domain: fields('string name'), P: [{ name: 'constructor', type: 'A0' }] };
  for (let i = 0; i < depth; i++) inherited[`A${i}`] = names.map(name => ({ name, type: `A${i + 1}` }));
  inherited[`A${depth}`] = [];
  const walked = typedDataDigestOrWhy(parseTypedData({ types: inherited, primaryType: 'P', domain: { name: 'x' }, message: {} }));
  assert.deepEqual(walked, { digest: null, why: 'the message has no "constructor", which its type ("P") declares' });

  const cases: [Raw, string][] = [
    [{ ...MAIL, message: { from: MAIL.message.from, contents: 'x' } }, 'the message has no "to", which its type ("Mail") declares'],
    [{ ...MAIL, message: { ...MAIL.message, to: { name: 'Bob' } } }, 'to has no "wallet", which its type ("Person") declares'],
    [{ ...MAIL, message: { ...MAIL.message, to: null } }, 'to is not an object (its type, "Person", is a struct)'],
    [{ ...MAIL, message: { ...MAIL.message, to: [MAIL.message.to] } }, 'to is not an object (its type, "Person", is a struct)'],
    [{ ...MAIL, message: { ...MAIL.message, to: 'Bob' } }, 'to is not an object (its type, "Person", is a struct)'],
    [{ ...MAIL, domain: { name: 'Ether Mail' } }, 'the domain has no "version", which its type ("EIP712Domain") declares'],
    [{ types: { T: fields('uint256[] a') }, primaryType: 'T', domain: {}, message: { a: 5 } }, 'a is not an array (its type is "uint256[]")'],
    [{ types: { T: fields('U[][] a'), U: fields('bool b') }, primaryType: 'T', domain: {}, message: { a: [[{ b: true }], [{}]] } }, 'a[1][0] has no "b", which its type ("U") declares'],
  ];
  for (const [raw, why] of cases) {
    const data = parseTypedData(JSON.parse(JSON.stringify(raw)));
    assert.equal(mismatch(data), why);
    assert.deepEqual(typedDataDigestOrWhy(data), { digest: null, why });
    assert.equal(viemDigest(data), null, `viem has no digest either: ${why}`);
  }
  const p = await sign(cases[0][0]);
  assert.equal(detail(p, 'EIP-712 digest'), undefined);
  assert.ok(p.decoding.notes.includes('The EIP-712 digest could not be computed: the message has no "to", which its type ("Mail") declares.'));

  // A type written with thousands of array suffixes and then something else: the pattern viem's validation strips
  // suffixes with takes time quadratic in it. It isn't given such a type.
  // (viem's encoder takes "uint8[1]x" for a uint256, so this is a digest fewer than it would compute.)
  for (const type of ['uint8[1]x', 'a[1]b[]', 'T]', `${'[1]'.repeat(40_000)}x`]) {
    assert.deepEqual(typedDataDigestOrWhy(parseTypedData({ types: { T: [{ name: 'a', type }] }, primaryType: 'T', domain: {}, message: { a: 1 } })), { digest: null, why: 'the field "a" of "T" has a type with brackets inside its name' });
  }

  // 3,000 structs given as `{}`, of a type declaring 3,000 fields: 9 million fields none of which the message has.
  const n = 3000, wide = Array.from({ length: n }, (_, i) => ({ name: `a${i.toString(36)}`, type: 'uint8' })), outer = Array.from({ length: n }, (_, i) => ({ name: `p${i.toString(36)}`, type: 'T' }));
  const empty = { types: { EIP712Domain: fields('string name'), P: outer, T: wide }, primaryType: 'P', domain: { name: 'Wide' }, message: Object.fromEntries(outer.map(f => [f.name, {}])) };
  const started = performance.now();
  const q = await sign(empty);
  assert.ok(performance.now() - started < 5000, `took ${Math.round(performance.now() - started)} ms`);
  assert.equal(q.decoding.decoder, 'eip712_generic');
  assert.equal(detail(q, 'More fields'), 'over 10,000');
  assert.match(q.warnings.find(w => w.code === 'unknown_typed_data')!.message, /Its first 59 fields are shown as signed, and over 10,000 more are signed with them/);
  assert.ok(q.decoding.notes.includes('The EIP-712 digest could not be computed: p0 has no "a0", which its type ("T") declares.'));
});

test("Types are the message's own: a name every object has is not a type, and a primary type must be declared", async () => {
  const data = parseTypedData({ types: { T: fields('constructor a,toString b,uint256 c') }, primaryType: 'T', domain: {}, message: { a: 1, b: 2, c: 3 } });
  assert.equal(data.types.constructor, undefined);
  assert.equal(typedDataDigest(data), null);
  const p = await sign({ types: { T: fields('constructor a,toString b,__proto__ d,uint256 c') }, primaryType: 'T', domain: { name: 'Odd' }, message: { a: { x: 1 }, b: 2, c: 3, d: { y: 1 } } });
  assert.equal(p.decoding.decoder, 'eip712_generic');
  assert.equal(detail(p, 'a'), '{"x":1}');
  for (const primaryType of ['constructor', 'toString', '__proto__', 'Missing']) {
    await assert.rejects(sign({ types: { T: fields('uint256 c') }, primaryType, domain: {}, message: { c: 3 } }), (e: unknown) => e instanceof RequestError && /is not defined in types/.test(e.message));
  }
  await assert.rejects(sign({ types: { T: fields('uint256 c') }, primaryType: 'T', domain: 'x', message: { c: 3 } }), (e: unknown) => e instanceof RequestError && /"domain" that is not an object/.test(e.message));
  // A type named __proto__ that the message does declare is a type like any other.
  const proto = parseTypedData(JSON.parse('{"types":{"T":[{"name":"p","type":"__proto__"}],"__proto__":[{"name":"v","type":"uint8"}]},"primaryType":"T","domain":{},"message":{"p":{"v":7}}}'));
  assert.deepEqual(proto.types.__proto__, [{ name: 'v', type: 'uint8' }]);
  assert.equal(mismatch(proto), null);
});

test('A transaction number wider than 256 bits is not read', async () => {
  const tx = (over: Record<string, unknown>) => previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to: BOB, value: '0x1', ...over }] }, { chainId: 1, now: NOW }, {});
  const MAX = (1n << 256n) - 1n;
  for (const [field, value] of [['value', '9'.repeat(250_000)], ['value', `0x${'f'.repeat(65)}`], ['value', (MAX + 1n).toString()], ['gas', `0x1${'0'.repeat(64)}`], ['nonce', '1'.repeat(79)], ['maxFeePerGas', `0x${'ab'.repeat(40_000)}`]] as const) {
    await assert.rejects(tx({ [field]: value }), (e: unknown) => e instanceof RequestError && e.message === `${field} is wider than 256 bits`, `${field} of ${value.length} characters`);
  }
  // The widest there is, and one written with zeros before it, are read as they were.
  const most = await tx({ value: MAX.toString() });
  assert.match(most.title, /115,792,089,237,316,195,423,570,985,008,687,907,853,269,984,665,640,564,039,457\.584007913129639935 ETH/);
  assert.equal((await tx({ value: `0x${MAX.toString(16)}` })).title, most.title);
  assert.equal((await tx({ value: `0x${'0'.repeat(5000)}de0b6b3a7640000` })).title, (await tx({ value: '0xde0b6b3a7640000' })).title);
  assert.equal((await tx({ value: `${'0'.repeat(5000)}1000000000000000000` })).title, (await tx({ value: '1000000000000000000' })).title);
  assert.equal((await tx({ value: '0x0' })).title, (await tx({ value: `0x${'0'.repeat(100)}` })).title);
});

test('Thousands are grouped in one pass, the same as before', () => {
  const before = (decimal: string) => {
    const [whole, fraction] = decimal.split('.');
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return fraction === undefined ? grouped : `${grouped}.${fraction}`;
  };
  for (const text of ['0', '7', '12', '123', '1234', '12345', '123456', '1234567', '1000000000000000000', '0.5', '1234.5678', '999999.000001', '1000.1', '100', '10000000']) assert.equal(groupThousands(text), before(text), text);
  let seed = 7;
  for (let i = 0; i < 300; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const digits = String(1 + (seed % 9)) + Array.from({ length: seed % 40 }, (_, k) => (seed >> (k % 20)) % 10 & 9).join('');
    assert.equal(groupThousands(digits), before(digits), digits);
    assert.equal(groupThousands(`${digits}.${digits}`), before(`${digits}.${digits}`));
  }
  assert.equal(formatUnits(1234567890123456789012n, 18), '1,234.567890123456789012');
  assert.equal(formatUnits(-1234567n, 0), '-1,234,567');
  // A number of 300,000 digits: 100,000 groups. (The pattern took 31 seconds over 250,000.)
  const long = groupThousands('1'.repeat(300_000));
  assert.equal(long.length, 300_000 + 99_999);
  assert.equal(long.slice(0, 8), '111,111,');
});
