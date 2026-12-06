// personal_sign and eth_sign, on what a message's preview can't vouch for: a hash, characters that don't show, an
// account that isn't the connected one, and what a sign-in grants besides signing in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewRequest } from '../src/preview.ts';
import { spelled } from '../src/names.ts';
import type { PreviewContext } from '../src/types.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { codes, detail, mockDeps, NOW } from './helpers.ts';

const deps = mockDeps();
const hex = (text: string) => `0x${Buffer.from(text, 'utf8').toString('hex')}`;
const sign = (message: string, context: PreviewContext = {}, account = ALICE) => previewRequest({ method: 'personal_sign', params: [message, account] }, { now: NOW, ...context }, deps);
// (Written by code point: none of these characters is in this file.)
const RLO = String.fromCodePoint(0x202e), ZWSP = String.fromCodePoint(0x200b), ZWJ = String.fromCodePoint(0x200d), TAG_A = String.fromCodePoint(0xe0041);

test('32 bytes that are not text are a hash, signed blind', async () => {
  const hash = `0x${'c3a1f0'.repeat(10)}9d8e`;
  assert.equal(hash.length, 66);
  // It was "Sign a binary message", at caution. A signature over a hash approves what it is the hash of: an operation
  // of a smart account the signer owns, a Safe transaction, an order.
  const p = await sign(hash);
  assert.deepEqual([p.title, p.summary, p.attention, p.kind, p.decoding.status], ['Sign a hash (blind)', 'Signs a hash of something that is not shown.', 'danger', 'message', 'opaque']);
  assert.deepEqual(p.warnings, [{ severity: 'danger', code: 'hash_message', message: "The message is 32 bytes that aren't text: a hash. A signature over a hash approves whatever it is the hash of, and nothing here can show what that is: it can be a smart account's operation, a Safe transaction or an order that moves funds. Reject it unless you know exactly what it is." }]);
  assert.equal(detail(p, 'Message (hex)'), hash);
  // In the other order some dApps send, too.
  assert.deepEqual(codes(await previewRequest({ method: 'personal_sign', params: [ALICE, hash] }, { now: NOW }, deps)), ['hash_message']);
  // Other lengths that aren't text are what they were: binary, at caution.
  for (const other of [hash.slice(0, 64), `${hash}ff`, '0xff', `0x${'c3a1f0'.repeat(22)}`]) {
    const q = await sign(other);
    assert.deepEqual([q.title, q.attention, codes(q)], ['Sign a binary message', 'caution', ['binary_message']], other);
  }

  // A hash can be made whose bytes read as text: printable ones, or valid UTF-8. So 32 bytes of text say so, given as
  // hex or as text, unless they are of letters, digits and spaces, which no hash can be made to be.
  for (const text of ['p@ss!w0rd#p@ss!w0rd#p@ss!w0rd#12', 'é'.repeat(16), `{"k":"${'v'.repeat(24)}"}`]) {
    assert.equal(Buffer.from(text, 'utf8').length, 32);
    for (const form of [hex(text), text]) {
      const q = await sign(form);
      assert.deepEqual([q.title, q.attention, codes(q)], ['Sign a message', 'caution', ['hash_sized_message']], text);
      assert.equal(q.warnings[0].message, 'This message is exactly 32 bytes, the size of a hash, and a hash can be made whose bytes read as text. If it is one, signing it approves whatever it is the hash of, which nothing here can show. Sign it only if you know what it is.');
      assert.equal(detail(q, 'Message'), text);
    }
  }
  for (const text of ['0123456789abcdef0123456789abcdef', 'Login nonce 4f2a'.padEnd(32, '7'), 'Sign in to Example: 2026-12-06 Z']) {
    assert.equal(text.length, 32);
    for (const form of [hex(text), text]) assert.deepEqual([(await sign(form)).attention, codes(await sign(form))], ['none', []], text);
  }
  // Of another length, text is text.
  assert.deepEqual(codes(await sign('p@ss!w0rd#p@ss!w0rd#p@ss!w0rd#123')), []);
});

test('Characters of a message that do not show are written out where they stand', async () => {
  // Read on a screen: "Send 1 ETH to alice". Signed: other letters, in another order.
  const turned = `Send 1 ETH to ${RLO}ecila`;
  const p = await sign(turned);
  assert.deepEqual([p.title, p.summary, p.attention], ['Sign a message', 'Send 1 ETH to [U+202E]ecila', 'caution']);
  assert.equal(detail(p, 'Message'), 'Send 1 ETH to [U+202E]ecila');
  assert.deepEqual(p.warnings, [{ severity: 'caution', code: 'message_hidden_characters', message: 'This message has a character that doesn\'t show, or that turns the text around it right to left: read on a screen, it can say something other than what is signed. It is written here as its code point, where it stands ("[U+202E]").' }]);
  const several = await sign(`Approve${ZWSP} nothing${TAG_A}${TAG_A}`);
  assert.equal(detail(several, 'Message'), 'Approve[U+200B] nothing[U+E0041][U+E0041]');
  assert.equal(several.warnings[0].message, 'This message has 3 characters that don\'t show, or that turn the text around them right to left: read on a screen, it can say something other than what is signed. Each is written here as its code point, where it stands ("[U+202E]").');
  // Nothing of the preview has the characters themselves.
  for (const q of [p, several]) assert.doesNotMatch(JSON.stringify(q), new RegExp(`[${RLO}${ZWSP}${TAG_A}]`, 'u'));

  // What does show is left as it is: line breaks and tabs, and the joiner that makes one emoji of several.
  const family = String.fromCodePoint(0x1f468) + ZWJ + String.fromCodePoint(0x1f469) + ZWJ + String.fromCodePoint(0x1f467);
  for (const text of ['Line one\nLine two\r\n\tindented', `Welcome ${family}`, 'café 你好']) {
    const q = await sign(text);
    assert.deepEqual([q.attention, codes(q), detail(q, 'Message')], ['none', [], text], text);
  }
  // The joiner anywhere else is hidden text like any other.
  assert.deepEqual(spelled(`a${ZWJ}b`), { text: 'a[U+200D]b', hidden: 1 });
  assert.deepEqual(codes(await sign(`pay${ZWJ}ee`)), ['message_hidden_characters']);
  // Given as hex, such a message is shown as hex, as before.
  assert.deepEqual([(await sign(hex(turned))).title, codes(await sign(hex(turned)))], ['Sign a binary message', ['binary_message']]);

  // A sign-in whose site is written with one: the site it names is not the one it reads as.
  const siwe = `app.example${ZWSP} wants you to sign in with your Ethereum account:\n${ALICE}\n\nSign in.\n\nURI: https://app.example\nVersion: 1\nChain ID: 1\nNonce: 12345678\nIssued At: 2026-12-06T12:00:00Z`;
  const s = await sign(siwe, { origin: 'https://app.example' });
  assert.deepEqual([s.title, s.attention, codes(s)], ['Sign in to app.example[U+200B]', 'danger', ['message_hidden_characters', 'siwe_domain_mismatch']]);
});

test('The account asked to sign is not the connected one', async () => {
  const p = await sign('hello', { account: ALICE }, BOB);
  assert.deepEqual(p.warnings, [{ severity: 'caution', code: 'signer_mismatch', message: `The request asks ${BOB} to sign, which is not the connected account (${ALICE}).` }]);
  assert.equal(detail(p, 'Account'), BOB);
  // The same account, however it is written; no account known; no account asked.
  assert.deepEqual(codes(await sign('hello', { account: ALICE.toUpperCase().replace('0X', '0x') })), []);
  assert.deepEqual(codes(await sign('hello', {}, BOB)), []);
  assert.deepEqual(codes(await previewRequest({ method: 'personal_sign', params: ['hello'] }, { now: NOW, account: ALICE }, deps)), []);
  // eth_sign, and a hash.
  assert.deepEqual(codes(await previewRequest({ method: 'eth_sign', params: [BOB, `0x${'ab'.repeat(32)}`] }, { now: NOW, account: ALICE }, deps)), ['signer_mismatch', 'eth_sign']);
  assert.deepEqual(codes(await sign(`0x${'c3a1f0'.repeat(10)}9d8e`, { account: ALICE }, BOB)), ['signer_mismatch', 'hash_message']);
});

test('A sign-in says what else it names, and what it grants besides signing in', async () => {
  const siwe = (resources: string[], before = '') => `app.example wants you to sign in with your Ethereum account:\n${ALICE}\n\nSign in to the app.\n\n${before}URI: https://app.example/login\nVersion: 1\nChain ID: 1\nNonce: 12345678\nIssued At: 2026-12-06T12:00:00Z${resources.length ? `\nResources:\n${resources.map(r => `- ${r}`).join('\n')}` : ''}`;
  const from = { origin: 'https://app.example', account: ALICE };
  const recap = (att: unknown) => `urn:recap:${Buffer.from(JSON.stringify({ att, prf: [] })).toString('base64url')}`;

  // Resources went unshown.
  const plain = await sign(siwe(['https://example.com/my-web2-claim.json', 'ipfs://bafybeiemxf5abjwjbikoz4mc3a3dla6ual3jsgpdr4cjr3oz3evfyavhwq/']), from);
  assert.deepEqual([plain.title, plain.summary, plain.attention, codes(plain)], ['Sign in to app.example', 'Proves to app.example that you control 0xa11c…0001. No funds move.', 'none', []]);
  assert.equal(detail(plain, 'Resources'), 'https://example.com/my-web2-claim.json\nipfs://bafybeiemxf5abjwjbikoz4mc3a3dla6ual3jsgpdr4cjr3oz3evfyavhwq/');
  assert.equal(detail(plain, 'Statement'), 'Sign in to the app.');
  assert.equal(detail(await sign(siwe([]), from), 'Resources'), undefined);

  // A capability among them (EIP-5573): the signature lets the message's URI act as the account. It read "Proves to
  // app.example that you control …. No funds move."
  const grant = recap({ 'https://example.com/pictures/': { 'crud/delete': [{}], 'crud/update': [{}], 'other/action': [{}] }, 'mailto:username@example.com': { 'msg/receive': [{ max_count: 5 }], 'msg/send': [{ to: 'someone@email.com' }] } });
  const p = await sign(siwe(['https://example.com/my-web2-claim.json', grant]), from);
  assert.deepEqual([p.title, p.attention, codes(p)], ['Sign in to app.example', 'caution', ['siwe_grants_abilities']]);
  assert.equal(p.summary, 'Proves to app.example that you control 0xa11c…0001, and authorizes it to act as that account for the abilities listed.');
  assert.equal(p.warnings[0].message, 'This is more than a sign-in: its resources carry a capability (a ReCap), so signing authorizes https://app.example/login to act as your account for what it lists. Check that list against what you mean to allow.');
  assert.equal(detail(p, 'Abilities granted'), ['crud/delete on https://example.com/pictures/', 'crud/update on https://example.com/pictures/', 'other/action on https://example.com/pictures/', 'msg/receive on mailto:username@example.com', 'msg/send on mailto:username@example.com'].join('\n'));
  assert.equal(detail(p, 'Resources'), `https://example.com/my-web2-claim.json\n${grant.slice(0, 200)}…`);

  // One that can't be read is still one; two are two.
  const unread = await sign(siwe(['urn:recap:!!!', recap({ 'https://example.com/': { 'kv/put': [{}] } })]), from);
  assert.equal(unread.warnings[0].message, 'This is more than a sign-in: its resources carry 2 capabilities (a ReCap), so signing authorizes https://app.example/login to act as your account for what they list. Check that list against what you mean to allow.');
  assert.equal(detail(unread, 'Abilities granted'), 'kv/put on https://example.com/');
  for (const broken of ['urn:recap:!!!', 'urn:recap:', `urn:recap:${Buffer.from('[1,2]').toString('base64url')}`, `urn:recap:${Buffer.from('{"att":5}').toString('base64url')}`, `URN:RECAP:${Buffer.from('not json').toString('base64url')}`]) {
    const q = await sign(siwe([broken]), from);
    assert.deepEqual([q.attention, codes(q), detail(q, 'Abilities granted')], ['caution', ['siwe_grants_abilities'], undefined], broken);
    assert.match(q.warnings[0].message, /to act as your account for what it lists, which couldn't be read here\. Check that list/);
  }
  // Many of either are cut, saying how many more.
  const many = await sign(siwe([...Array.from({ length: 40 }, (_, i) => `https://example.com/${i}`), recap(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`https://example.com/${i}`, { 'crud/read': [{}] }])))]), from);
  assert.match(String(detail(many, 'Resources')), /^(?:https:\/\/example\.com\/\d+\n){12}… and 29 more$/);
  assert.match(String(detail(many, 'Abilities granted')), /^(?:crud\/read on https:\/\/example\.com\/\d+\n){12}… and 18 more$/);
  // A line like a resource's before "Resources:" is none, and names with characters that don't show are written out.
  assert.equal(detail(await sign(siwe([], '- urn:recap:eyJhdHQiOnt9fQ\n'), from), 'Resources'), undefined);
  assert.deepEqual(codes(await sign(siwe([], '- urn:recap:eyJhdHQiOnt9fQ\n'), from)), []);
  assert.equal(detail(await sign(siwe([recap({ [`https://example.com/${RLO}`]: { [`crud/${ZWSP}read`]: [{}] } })]), from), 'Abilities granted'), 'crud/[U+200B]read on https://example.com/[U+202E]');
});
