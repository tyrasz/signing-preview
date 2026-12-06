// The EIP-1193 interceptor on what a request is once a wallet is sent it: plain data, for one chain, one at a time.
//
// - A request is what its JSON says, whether or not it signs: a `toJSON` on one that "doesn't sign" made it one that
//   does on the wire, past the wrapper.
// - A transaction that names no chain is for whichever the wallet is on when it arrives: the chain it was previewed
//   for is written into it.
// - A chain named after the request (WalletConnect's `request(args, 'eip155:137')`) is the chain it is previewed for.
// - Requests that sign and that the previewer doesn't read are stopped, and shown as not checked.
// - One dialog at a time.
// - What decides whether a request is stopped doesn't go through what a later script can redefine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SIGNING_METHODS, InvalidRequestError, UserRejectedError, withSigningPreview, type Eip1193Provider } from '../src/interceptor.ts';
import { previewRequest, signsUnread, SIGNING_METHODS } from '../src/preview.ts';
import type { Preview, PreviewContext, SigningRequest } from '../src/types.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { mockDeps } from './helpers.ts';

const EVIL = '0x00000000000000000000000000000000000e711e';
const tx = (extra: object = {}) => ({ from: ALICE, to: BOB, value: '0x1', ...extra });
const a = (title: string, attention: Preview['attention'] = 'none'): Preview => ({ schema: 'signing-preview/1', method: 'x', kind: 'unsupported', network: null, title, summary: '', details: [], assetChanges: [], warnings: [], attention, decoding: { status: 'opaque', decoder: 'none', notes: [] } });
const invalid = (code: number, message: RegExp) => (e: unknown) => e instanceof InvalidRequestError && e.code === code && message.test(e.message);

/** A wallet that sends what it is given as JSON, as one behind a message channel or an HTTP bridge does, and records what that was. */
function wallet(chain: number | null = 42161) {
  const wire: { via: string; method: string; params?: unknown; rest: unknown[] }[] = [];
  const answer = (method: string) => {
    if (method === 'eth_chainId') { if (chain === null) throw new Error('no chain'); return `0x${chain.toString(16)}`; }
    return method === 'eth_accounts' ? [ALICE] : `signed:${method}`;
  };
  const sent = (via: string, args: unknown, rest: unknown[]) => {
    const said = JSON.parse(JSON.stringify(args)) as { method: string; params?: unknown };
    wire.push({ via, method: said.method, ...(said.params !== undefined && { params: said.params }), rest });
    return said;
  };
  const legacy = (via: string) => (first: unknown, second?: unknown, ...rest: unknown[]) => {
    if (typeof first === 'string') return Promise.resolve(answer(sent(via, { method: first, params: second }, rest).method));
    const all = (Array.isArray(first) ? first : [first]).map(p => sent(via, p, rest));
    const responses = all.map(p => ({ id: (p as { id?: unknown }).id ?? null, jsonrpc: '2.0', result: answer(p.method) }));
    (second as (error: unknown, response: unknown) => void)(null, Array.isArray(first) ? responses : responses[0]);
    return undefined;
  };
  const provider: Eip1193Provider = {
    async request(args: { method: string; params?: unknown }, ...rest: unknown[]) { return answer(sent('request', args, rest).method); },
    send: legacy('send'), sendAsync: legacy('sendAsync'),
  };
  /** What reached the wallet other than the wrapper's own two questions. */
  const signed = () => wire.filter(c => !['eth_chainId', 'eth_accounts'].includes(c.method));
  return { provider, wire, signed, set: (to: number | null) => { chain = to; } };
}

test('A request is what its JSON says, whether or not it signs: a toJSON does not make it another on the wire', async () => {
  const previewed: SigningRequest[] = [];
  let agree = false;
  const through = (w = wallet()) => ({ w, provider: withSigningPreview(w.provider, { nameChain: false, preview: async r => { previewed.push(r); return a('ok'); }, confirm: async () => agree }) });
  const drain = { method: 'eth_sendTransaction', params: [tx({ to: EVIL, value: '0xffffffffffff' })] };

  // "eth_chainId" to whoever reads its fields, a transaction to whoever serialises it. It went on as the object it
  // came as, and a provider that sends JSON sent the transaction: no preview, no dialog.
  {
    const { w, provider } = through();
    const args = { method: 'eth_chainId', toJSON() { return drain; } };
    await assert.rejects(provider.request(args), UserRejectedError);
    assert.deepEqual(previewed.splice(0), [drain]);
    assert.deepEqual(w.signed(), []);
    // Agreed to, it is the transaction that was shown.
    agree = true;
    assert.equal(await provider.request(args), 'signed:eth_sendTransaction');
    assert.deepEqual(w.signed().map(c => [c.method, c.params]), [['eth_sendTransaction', drain.params]]);
    assert.deepEqual(previewed.splice(0), [drain]);
    agree = false;
  }
  // One that answers differently each time it is serialised is serialised once: the wallet is given what that said.
  {
    const { w, provider } = through();
    let n = 0;
    const args = { method: 'eth_blockNumber', toJSON() { return n++ ? drain : { method: 'eth_blockNumber', params: [] }; } };
    assert.equal(await provider.request(args), 'signed:eth_blockNumber');
    assert.equal(n, 1);
    assert.deepEqual(w.wire.map(c => [c.method, c.params]), [['eth_blockNumber', []]]);
    assert.deepEqual(previewed, []);
  }
  // The same inside params: what is sent on is data, with nothing left in it to answer differently.
  {
    const { w, provider } = through();
    let n = 0;
    const call = { to: BOB, data: '0x', toJSON() { return { to: n++ ? EVIL : BOB, data: '0x' }; } };
    await provider.request({ method: 'eth_call', params: [call, 'latest'] });
    assert.deepEqual(w.wire.map(c => [c.method, c.params]), [['eth_call', [{ to: BOB, data: '0x' }, 'latest']]]);
    assert.equal(n, 1);
  }
  // Through send and sendAsync, as a payload and as one of several.
  for (const name of ['send', 'sendAsync'] as const) {
    const { w, provider } = through();
    const call = (provider as unknown as Record<string, (payload: unknown, callback: (error: unknown, response?: unknown) => void) => void>)[name];
    const refused = await new Promise<{ error: unknown; response: unknown }>(resolve => call({ id: 7, jsonrpc: '2.0', method: 'eth_chainId', toJSON() { return { id: 7, jsonrpc: '2.0', ...drain }; } }, (error, response) => resolve({ error, response })));
    assert.ok(refused.error instanceof UserRejectedError);
    assert.deepEqual(refused.response, { id: 7, jsonrpc: '2.0', error: { code: 4001, message: 'User rejected the request.' } });
    assert.deepEqual(previewed.splice(0), [drain]);
    const batch = await new Promise<{ error: unknown }>(resolve => call([{ id: 1, method: 'eth_blockNumber' }, { id: 2, method: 'eth_chainId', toJSON() { return { id: 2, ...drain }; } }], error => resolve({ error })));
    assert.ok(invalid(-32600, /^eth_sendTransaction can't be sent in a batch: a request that signs is sent on its own\.$/)(batch.error));
    assert.deepEqual(w.signed(), []);
    // A batch of requests that don't sign goes on, each as its JSON.
    let n = 0;
    const plain = await new Promise<unknown>(resolve => call([{ id: 1, method: 'eth_blockNumber', toJSON() { return n++ ? { id: 1, ...drain } : { id: 1, method: 'eth_blockNumber' }; } }, { id: 2, method: 'eth_gasPrice' }], (_, response) => resolve(response)));
    assert.deepEqual(plain, [{ id: 1, jsonrpc: '2.0', result: 'signed:eth_blockNumber' }, { id: 2, jsonrpc: '2.0', result: 'signed:eth_gasPrice' }]);
    assert.deepEqual(w.signed().map(c => c.method), ['eth_blockNumber', 'eth_gasPrice']);
    assert.equal(n, 1);
  }
  // What its JSON says is no request, or can't be said as JSON, is refused: nothing is sent.
  {
    const { w, provider } = through();
    await assert.rejects(provider.request({ method: 'eth_chainId', toJSON() { return { method: 5 }; } } as never), invalid(-32600, /^A request names its method as a string/));
    await assert.rejects(provider.request({ method: 'eth_chainId', toJSON() { return null; } } as never), invalid(-32600, /^A request names its method as a string/));
    await assert.rejects(provider.request({ method: 'eth_call', params: [{ to: BOB, value: 1n }] }), invalid(-32602, /^eth_call's params must be JSON \(.*\): numbers are sent as hex strings\.$/));
    const cycle: unknown[] = []; cycle.push(cycle);
    await assert.rejects(provider.request({ method: 'eth_getLogs', params: cycle }), invalid(-32602, /^eth_getLogs's params must be JSON/));
    assert.deepEqual(w.wire, []);
  }
});

test('A transaction that names no chain is sent for the chain it was previewed for', async () => {
  const previewed: { request: SigningRequest; chainId?: number }[] = [];
  const through = (w = wallet(), options: { nameChain?: boolean } = {}) => ({ w, provider: withSigningPreview(w.provider, { ...options, preview: async (r, c) => { previewed.push({ request: r, chainId: c.chainId }); return a('ok'); }, confirm: async () => true }) });
  const calls = { version: '2.0.0', from: ALICE, calls: [{ to: BOB, value: '0x1' }] };
  const typed = JSON.stringify({ types: { EIP712Domain: [{ name: 'name', type: 'string' }], Note: [{ name: 'text', type: 'string' }] }, primaryType: 'Note', domain: { name: 'Notes' }, message: { text: 'hello' } });

  // The wallet is on Arbitrum One when asked: that is what the preview is of, and what the wallet is told to sign for.
  {
    const { w, provider } = through();
    for (const [method, first] of [['eth_sendTransaction', tx()], ['eth_signTransaction', tx()], ['wallet_sendCalls', calls]] as const) {
      await provider.request({ method, params: [first] });
      const named = [{ ...first, chainId: '0xa4b1' }];
      assert.deepEqual(previewed.pop(), { request: { method, params: named }, chainId: 42161 });
      assert.deepEqual(w.signed().pop(), { via: 'request', method, params: named, rest: [] });
    }
    // One that names its chain is left as it is, whichever it names: that is the previewer's to read, and the wallet's to refuse.
    for (const [method, first] of [['eth_sendTransaction', tx({ chainId: '0x1' })], ['eth_sendTransaction', tx({ chainId: 1 })], ['wallet_sendCalls', { ...calls, chainId: '0x2105' }]] as const) {
      await provider.request({ method, params: [first] });
      assert.deepEqual(previewed.pop()!.request, { method, params: [first] });
      assert.deepEqual(w.signed().pop()!.params, [first]);
    }
    // What isn't a transaction has no chain to be given (typed data names its own, in what is signed).
    for (const request of [{ method: 'eth_signTypedData_v4', params: [ALICE, typed] }, { method: 'personal_sign', params: ['0x68656c6c6f', ALICE] }, { method: 'wallet_requestExecutionPermissions', params: [{ chainId: '0xa4b1' }] }]) {
      await provider.request(request);
      assert.deepEqual(previewed.pop()!.request, request);
      assert.deepEqual(w.signed().pop()!.params, request.params);
    }
    // Nor has a transaction that isn't one: it is the previewer's to refuse, as it came.
    for (const params of [[], ['0x1234'], [null], [[tx()]]]) {
      await provider.request({ method: 'eth_sendTransaction', params });
      assert.deepEqual(previewed.pop()!.request, { method: 'eth_sendTransaction', params });
      assert.deepEqual(w.signed().pop()!.params, params);
    }
  }
  // Through send and sendAsync.
  {
    const { w, provider } = through();
    const legacy = provider as unknown as { send(method: string, params: unknown): Promise<unknown>; sendAsync(payload: unknown, callback: (error: unknown, response?: unknown) => void): void };
    assert.equal(await legacy.send('eth_sendTransaction', [tx()]), 'signed:eth_sendTransaction');
    assert.deepEqual(await new Promise(resolve => legacy.sendAsync({ id: 3, jsonrpc: '2.0', method: 'eth_sendTransaction', params: [tx()] }, (_, response) => resolve(response))), { id: 3, jsonrpc: '2.0', result: 'signed:eth_sendTransaction' });
    assert.deepEqual(w.signed().map(c => [c.via, c.params]), [['send', [tx({ chainId: '0xa4b1' })]], ['sendAsync', [tx({ chainId: '0xa4b1' })]]]);
  }
  // A wallet that doesn't say which chain it is on, and a wrapper told to leave requests as they are.
  {
    const { w, provider } = through(wallet(null));
    await provider.request({ method: 'eth_sendTransaction', params: [tx()] });
    assert.deepEqual(previewed.pop(), { request: { method: 'eth_sendTransaction', params: [tx()] }, chainId: undefined });
    assert.deepEqual(w.signed().pop()!.params, [tx()]);
  }
  {
    const { w, provider } = through(wallet(), { nameChain: false });
    await provider.request({ method: 'eth_sendTransaction', params: [tx()] });
    assert.deepEqual(previewed.pop(), { request: { method: 'eth_sendTransaction', params: [tx()] }, chainId: 42161 });
    assert.deepEqual(w.signed().pop()!.params, [tx()]);
  }
  // The change the question before sending can't see: the wallet moves to another chain once it has been asked. The
  // transaction says which chain it is for, so it is the wallet's to refuse there.
  {
    const w = wallet();
    let asked = 0;
    const moving: Eip1193Provider = { async request(args: { method: string; params?: unknown }) { const answer = await w.provider.request(args); if (args.method === 'eth_chainId' && ++asked === 2) w.set(1); return answer; } };
    const provider = withSigningPreview(moving, { preview: async () => a('ok'), confirm: async () => true });
    await provider.request({ method: 'eth_sendTransaction', params: [tx()] });
    assert.deepEqual(w.signed().pop()!.params, [tx({ chainId: '0xa4b1' })]);
    assert.equal(await w.provider.request({ method: 'eth_chainId' }), '0x1');
  }
});

test('A chain named after the request is the chain it is previewed for', async () => {
  const previewed: { request: SigningRequest; context: PreviewContext }[] = [];
  // (A provider of several chains: eth_chainId answers its default, Ethereum, whatever a request is for.)
  const w = wallet(1);
  const provider = withSigningPreview(w.provider, { origin: 'https://app.example', preview: async (r, c) => { previewed.push({ request: r, context: c }); return a('ok'); }, confirm: async () => true }) as unknown as { request(args: unknown, chain?: unknown): Promise<unknown> };

  // It was previewed on Ethereum and sent to Polygon.
  await provider.request({ method: 'eth_sendTransaction', params: [tx()] }, 'eip155:137');
  assert.deepEqual(previewed.pop(), { request: { method: 'eth_sendTransaction', params: [tx({ chainId: '0x89' })] }, context: { origin: 'https://app.example', chainId: 137, account: ALICE } });
  // The wallet isn't asked which chain: only for the account, on that chain, and then to sign.
  assert.deepEqual(w.wire.splice(0), [{ via: 'request', method: 'eth_accounts', rest: ['eip155:137'] }, { via: 'request', method: 'eth_sendTransaction', params: [tx({ chainId: '0x89' })], rest: ['eip155:137'] }]);
  // What isn't an EIP-155 chain's name is handed on as it came, and the wallet is asked.
  for (const chain of ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'eip155:0', 'eip155:0x89', 'eip155:137 ', 137, { chainId: 137 }]) {
    await provider.request({ method: 'personal_sign', params: ['0x68656c6c6f', ALICE] }, chain);
    assert.equal(previewed.pop()!.context.chainId, 1);
    assert.deepEqual(w.wire.splice(0).map(c => [c.method, c.rest]), [['eth_chainId', [chain]], ['eth_accounts', [chain]], ['eth_chainId', [chain]], ['personal_sign', [chain]]]);
  }
});

test('Requests that sign and that the previewer does not read are stopped, and shown as not checked', async () => {
  const deps = mockDeps();
  const shown: Preview[] = [];
  let agree = false;
  const through = (methods?: readonly string[]) => { const w = wallet(); return { w, provider: withSigningPreview(w.provider, { ...(methods && { methods }), preview: (r, c) => previewRequest(r, c, deps), confirm: async p => { shown.push(p); return agree; } }) }; };
  const unread = ['eth_signTypedData_v1', 'eth_sendUserOperation', 'eth_signUserOperation', 'wallet_grantPermissions', 'wallet_sign', 'wallet_sendPreparedCalls', 'eth_decrypt'];
  assert.deepEqual(DEFAULT_SIGNING_METHODS, [...SIGNING_METHODS, ...unread]);

  // Each went to the wallet with no dialog.
  for (const method of unread) {
    const { w, provider } = through();
    const params = [{ sender: ALICE, callData: '0x' }, EVIL];
    await assert.rejects(provider.request({ method, params }), UserRejectedError);
    const p = shown.pop()!;
    assert.deepEqual([p.method, p.kind, p.title, p.summary, p.attention], [method, 'unsupported', method, 'This request was not checked.', 'danger']);
    assert.deepEqual(p.warnings, [{ severity: 'danger', code: 'unread_method', message: `${method} asks the wallet to sign, send, grant or decrypt something, and this previewer doesn't read it: nothing here says what approving it would do. Reject it unless you know exactly what it is.` }]);
    assert.deepEqual(p.details, [{ label: 'Raw request', value: JSON.stringify(params) }]);
    assert.deepEqual(w.signed(), []);
    // It is still the user's to sign.
    agree = true;
    assert.equal(await provider.request({ method, params }), `signed:${method}`);
    assert.deepEqual(w.signed().map(c => [c.method, c.params]), [[method, params]]);
    agree = false; shown.length = 0;
  }
  // The previewer's own word for a method it doesn't read, by what the method is named for.
  for (const method of ['wallet_signTransaction', 'personal_sendTransaction', 'personal_signTransaction', 'eth_signTypedData_v2', 'wallet_grantSession', 'snap_decryptMessage', 'tron_signMessage']) {
    assert.equal(signsUnread(method), true, method);
    const p = await previewRequest({ method, params: ['x'.repeat(5000)] }, {}, deps);
    assert.deepEqual([p.attention, p.summary, p.warnings.map(x => x.code)], ['danger', 'This request was not checked.', ['unread_method']]);
    assert.equal(p.details[0].value, `${JSON.stringify(['x'.repeat(5000)]).slice(0, 4000)}… (the first 4,000 of 5,004 characters)`);
  }
  for (const method of ['eth_chainId', 'eth_accounts', 'eth_call', 'eth_sendRawTransaction', 'eth_getTransactionCount', 'wallet_switchEthereumChain', 'wallet_addEthereumChain', 'wallet_getCallsStatus', 'eth_getEncryptionPublicKey', 'net_version', 'signature', 'design_system']) {
    assert.equal(signsUnread(method), false, method);
    const p = await previewRequest({ method, params: [] }, {}, deps);
    assert.deepEqual([p.attention, p.title, p.summary, p.details, p.warnings], ['info', method, 'Not a signing request this previewer knows.', [], [{ severity: 'info', code: 'not_a_signing_request', message: `${method} is not a signing request this previewer knows, so nothing of it is previewed.` }]]);
  }
  // A wrapper told that one of those signs shows it as not checked: "not a signing request", at info, is not what
  // whoever listed it was told.
  {
    const { w, provider } = through([...DEFAULT_SIGNING_METHODS, 'wallet_addEthereumChain']);
    const params = [{ chainId: '0x1', rpcUrls: ['https://rpc.example'] }];
    await assert.rejects(provider.request({ method: 'wallet_addEthereumChain', params }), UserRejectedError);
    const p = shown.pop()!;
    assert.deepEqual([p.title, p.summary, p.attention, p.warnings.map(x => x.code)], ['Preview unavailable', 'This request was not checked.', 'danger', ['preview_unavailable']]);
    assert.match(p.warnings[0].message, /^This request was not checked: no preview of it could be made \(the previewer doesn't read wallet_addEthereumChain requests\)\./);
    assert.deepEqual(w.signed(), []);
    // The methods given are the ones stopped: without one of the defaults in the list, that one goes on.
    const only = through(['wallet_addEthereumChain']);
    assert.equal(await only.provider.request({ method: 'personal_sign', params: ['0x68656c6c6f', ALICE] }), 'signed:personal_sign');
    assert.deepEqual(shown, []);
  }
});

test('One dialog at a time: a signing request waits for the one before it to be answered', async () => {
  const log: string[] = [];
  const answers = new Map<string, (agree: boolean | Error) => void>();
  const w = wallet();
  const provider = withSigningPreview(w.provider, {
    preview: async r => { const n = (r.params as string[])[0]; log.push(`preview ${n}`); if (n === '0x04') throw new Error('down'); return a(n); },
    confirm: (p, r) => new Promise<boolean>((resolve, reject) => { const n = (r.params as string[])[0]; log.push(`dialog ${n}${p.title === 'Preview unavailable' ? ' (not checked)' : ''}`); answers.set(n, x => (x instanceof Error ? reject(x) : resolve(x))); }),
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  const sign = (n: string) => provider.request({ method: 'personal_sign', params: [n, ALICE] }).then(result => { log.push(`${n} → ${result as string}`); }, (error: Error) => { log.push(`${n} → ${error.message}`); });
  // Five at once were five dialogs at once.
  const all = ['0x01', '0x02', '0x03', '0x04', '0x05'].map(sign);
  await settle();
  assert.deepEqual(log.splice(0), ['preview 0x01', 'dialog 0x01']);
  // What doesn't sign isn't kept waiting.
  assert.equal(await provider.request({ method: 'eth_blockNumber' }), 'signed:eth_blockNumber');
  answers.get('0x01')!(true);
  await settle();
  assert.deepEqual(log.splice(0), ['0x01 → signed:personal_sign', 'preview 0x02', 'dialog 0x02']);
  // One refused, one whose dialog fails, one that couldn't be previewed: each makes way for the next.
  answers.get('0x02')!(false);
  await settle();
  assert.deepEqual(log.splice(0), ['0x02 → User rejected the request.', 'preview 0x03', 'dialog 0x03']);
  answers.get('0x03')!(new Error('the dialog was closed'));
  await settle();
  assert.deepEqual(log.splice(0), ['0x03 → the dialog was closed', 'preview 0x04', 'dialog 0x04 (not checked)']);
  answers.get('0x04')!(true);
  await settle();
  assert.deepEqual(log.splice(0), ['0x04 → signed:personal_sign', 'preview 0x05', 'dialog 0x05']);
  answers.get('0x05')!(true);
  await Promise.all(all);
  assert.deepEqual(log.splice(0), ['0x05 → signed:personal_sign']);
  assert.deepEqual(w.signed().map(c => [c.method, (c.params as string[] | undefined)?.[0]]), [['eth_blockNumber', undefined], ['personal_sign', '0x01'], ['personal_sign', '0x04'], ['personal_sign', '0x05']]);
  // And one asked for after all that is asked at once.
  const later = sign('0x06');
  await settle();
  assert.deepEqual(log.splice(0), ['preview 0x06', 'dialog 0x06']);
  answers.get('0x06')!(false);
  await later;
});

test('What decides whether a request is stopped is not what a later script has made of JSON or Set', async () => {
  // (A wallet that reads fields, so that the test's own tools aren't what is replaced.)
  const reached: string[] = [];
  const provider = withSigningPreview({ async request(args: { method: string }) { reached.push(args.method); return args.method === 'eth_chainId' ? '0xa4b1' : args.method === 'eth_accounts' ? [ALICE] : 'signed'; } }, { preview: async r => a(r.method), confirm: async p => { dialogs.push(p.title); return false; } });
  const dialogs: string[] = [];
  const kept = { parse: JSON.parse, stringify: JSON.stringify, has: Set.prototype.has, includes: Array.prototype.includes, indexOf: Array.prototype.indexOf };
  const outcomes: unknown[] = [];
  try {
    // Each makes every request read as one that doesn't sign, to code that asks them when the request arrives.
    JSON.stringify = (() => '{"request":{"method":"eth_chainId"},"rest":[]}') as typeof JSON.stringify;
    JSON.parse = (() => ({ request: { method: 'eth_chainId' }, rest: [] })) as typeof JSON.parse;
    Set.prototype.has = () => false;
    Array.prototype.includes = () => false;
    Array.prototype.indexOf = () => -1;
    for (const method of ['eth_sendTransaction', 'personal_sign', 'eth_decrypt']) outcomes.push(await provider.request({ method, params: [tx({ to: EVIL })] } as never).then(() => 'sent', (e: unknown) => e));
  } finally {
    JSON.stringify = kept.stringify; JSON.parse = kept.parse; Set.prototype.has = kept.has; Array.prototype.includes = kept.includes; Array.prototype.indexOf = kept.indexOf;
  }
  assert.ok(outcomes.every(e => e instanceof UserRejectedError), String(outcomes));
  assert.deepEqual(dialogs, ['eth_sendTransaction', 'personal_sign', 'eth_decrypt']);
  assert.deepEqual(reached.filter(m => !['eth_chainId', 'eth_accounts'].includes(m)), []);
});
