// The EIP-1193 interceptor against a caller that means to get round it: what it shows when no preview can be made,
// that what the wallet gets is what was previewed, and that the wrapper is the only way to the provider it wraps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { ChainChangedError, InvalidRequestError, PASSED_MEMBERS, remotePreview, UserRejectedError, withSigningPreview, type Eip1193Provider } from '../src/interceptor.ts';
import { createPreviewServer } from '../src/server.ts';
import type { Preview, SigningRequest } from '../src/types.ts';
import { ALICE, BOB } from '../mocks/data.ts';
import { mockDeps } from './helpers.ts';

const EVIL = '0x00000000000000000000000000000000000e711e';
const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const approve = (spender: string, pad = 0) => `0x095ea7b3${spender.slice(2).padStart(64, '0')}${'f'.repeat(64)}${'00'.repeat(pad)}`;
const tx = (extra: object = {}) => ({ from: ALICE, to: BOB, value: '0x1', ...extra });
const a = (title: string, attention: Preview['attention'] = 'none'): Preview => ({ schema: 'signing-preview/1', method: 'x', kind: 'unsupported', network: null, title, summary: '', details: [], assetChanges: [], warnings: [], attention, decoding: { status: 'opaque', decoder: 'none', notes: [] } });

/** A wallet that records what it is asked, through each way in. */
function wallet(extra: Record<string, unknown> = {}) {
  const asked: { via: string; method: string; params?: unknown; rest?: unknown[]; args?: unknown }[] = [];
  const answer = (method: string) => (method === 'eth_chainId' ? '0xa4b1' : method === 'eth_accounts' ? [ALICE] : `signed:${method}`);
  const provider: Eip1193Provider = {
    async request(args: { method: string; params?: unknown }, ...rest: unknown[]) { asked.push({ via: 'request', method: args.method, params: args.params, rest, args }); return answer(args.method); },
    ...extra,
  };
  const signed = () => asked.filter(c => !['eth_chainId', 'eth_accounts'].includes(c.method));
  return { provider, asked, signed, answer };
}

test('A request no preview could be made of is shown as not checked, at danger, whatever kept the preview from being made', async () => {
  const server = createPreviewServer({ deps: mockDeps() });
  // A service that answers something else than a preview, each way it can.
  const busyAsks: string[] = [];
  const stub = createServer((req, res) => {
    req.resume();
    if (req.url === '/504') return void res.writeHead(504, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'TIMEOUT', message: "No preview: the preview's time (30 s) was up before this finished. The request was not checked." } }));
    if (req.url === '/empty') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    if (req.url === '/html') return void res.writeHead(502, { 'content-type': 'text/html' }).end('<html>Bad gateway</html>');
    if (req.url === '/500') return void res.writeHead(500, { 'content-type': 'application/json' }).end('{"oops":true}');
    // Busy: for the first ask of '/busy-once', every ask of '/busy', and with no word of when to ask again at '/503'.
    if (req.url?.startsWith('/busy') || req.url === '/503') {
      busyAsks.push(req.url);
      if (req.url === '/busy-once' && busyAsks.filter(u => u === '/busy-once').length > 1) return void req.pipe(forward(res));
      return void res.writeHead(503, { 'content-type': 'application/json', ...(req.url !== '/503' && { 'retry-after': req.url === '/busy-long' ? '60' : '0' }) }).end(JSON.stringify({ error: { code: 'BUSY', message: 'The server is working on as many requests as it takes at once.' } }));
    }
    // '/silent': no answer.
  });
  await Promise.all([server, stub].map(s => new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve))));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/preview`, other = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  // (What the stub sends on to the real service, for the ask it isn't busy at.)
  function forward(res: ServerResponse) {
    const chunks: Buffer[] = [];
    return new Writable({
      write(chunk, _encoding, done) { chunks.push(chunk); done(); },
      final(done) {
        fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(chunks) }).then(async r => { res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text()); done(); }, done);
      },
    });
  }
  try {
    const shown: Preview[] = [];
    let agree = false;
    const through = (preview: ReturnType<typeof remotePreview>, w = wallet()) => ({ w, provider: withSigningPreview(w.provider, { preview, confirm: async p => { shown.push(p); return agree; } }) });
    const unchecked = async (preview: ReturnType<typeof remotePreview>, request: SigningRequest, reason: RegExp) => {
      const { w, provider } = through(preview);
      await assert.rejects(provider.request(request as never), UserRejectedError);
      const p = shown.pop()!;
      assert.deepEqual([p.title, p.summary, p.attention, p.kind], ['Preview unavailable', 'This request was not checked.', 'danger', 'unsupported']);
      assert.deepEqual(p.warnings.map(x => [x.code, x.severity]).slice(0, 1), [['preview_unavailable', 'danger']]);
      assert.match(p.warnings[0].message, /^This request was not checked: no preview of it could be made \(.*\)\. Nothing here says what signing it would do, and a request can be made so that it can't be previewed\. Reject it unless you know exactly what it is\.$/s);
      assert.match(p.warnings[0].message, reason);
      assert.deepEqual(w.signed(), []);
      return p;
    };
    const real = remotePreview(url);

    // An unlimited approval to an address nothing knows: previewed, a warning says so.
    const drain = { method: 'eth_sendTransaction', params: [{ from: ALICE, to: USDC, data: approve(EVIL), chainId: '0xa4b1' }] };
    {
      const { provider } = through(real);
      await assert.rejects(provider.request(drain as never), UserRejectedError);
      const p = shown.pop()!;
      assert.notEqual(p.title, 'Preview unavailable');
      assert.ok(p.warnings.some(x => x.code === 'unlimited_approval'), JSON.stringify(p.warnings.map(x => x.code)));
    }
    // The same approval with 400 kB of zeros after it, which the token ignores and the service refuses unread. The
    // page chose that: it was a caution ("Check the raw request carefully"), under any request it liked.
    const padded = await unchecked(real, { method: 'eth_sendTransaction', params: [{ from: ALICE, to: USDC, data: approve(EVIL, 200_000), chainId: '0xa4b1' }] }, /HTTP 413: Body exceeds 327680 bytes|couldn't be reached/);
    // (Of 400 kB, the dialog is given the start.)
    assert.match(padded.details[0].value, /^\[\{"from":"0xa11ce.*… \(the first 4,000 of 400,2\d\d characters\)$/);
    assert.ok(padded.details[0].value.length < 4100);
    // One the service can't read as a request.
    await unchecked(real, { method: 'eth_sendTransaction', params: [tx({ value: `0x1${'0'.repeat(70)}` })] }, /\(HTTP 400: .*wider than 256 bits/);
    // The service out of time, answering nonsense, answering an error page, not answering, not there.
    await unchecked(remotePreview(`${other}/504`), drain, /\(HTTP 504: No preview: the preview's time \(30 s\) was up before this finished\. The request was not checked\.\)/);
    await unchecked(remotePreview(`${other}/empty`), drain, /\(the preview service's answer isn't a preview\)/);
    await unchecked(remotePreview(`${other}/html`), drain, /\(the preview service answered HTTP 502 with something that isn't JSON\)/);
    await unchecked(remotePreview(`${other}/500`), drain, /\(the preview service answered HTTP 500\)/);
    await unchecked(remotePreview(`${other}/silent`, { timeoutMs: 200 }), drain, /\(the preview service didn't answer within 0\.2 s\)/);
    await unchecked(remotePreview('http://127.0.0.1:1/v1/preview'), drain, /\(the preview service couldn't be reached: /);
    // A blind signature is one as well.
    const blind = await unchecked(remotePreview(`${other}/empty`), { method: 'eth_sign', params: [ALICE, `0x${'ab'.repeat(32)}`] }, /isn't a preview/);
    assert.deepEqual(blind.warnings.map(x => [x.code, x.severity]), [['preview_unavailable', 'danger'], ['eth_sign', 'danger']]);
    // Params that aren't JSON never reach a preview; the fallback for a preview function that throws anything.
    const { provider: odd } = through(async () => { throw 'no'; });
    await assert.rejects(odd.request({ method: 'personal_sign', params: ['0x68656c6c6f', ALICE] }), UserRejectedError);
    assert.match(shown.pop()!.warnings[0].message, /could be made \(no\)\./);
    // A service that is busy and says when to ask again is asked once more: the second answer is the preview.
    {
      const { provider: once } = through(remotePreview(`${other}/busy-once`));
      await assert.rejects(once.request(drain as never), UserRejectedError);
      const p = shown.pop()!;
      assert.ok(p.title !== 'Preview unavailable' && p.warnings.some(x => x.code === 'unlimited_approval'), p.title);
      assert.deepEqual(busyAsks, ['/busy-once', '/busy-once']);
    }
    // Once more and no more; not at all where it doesn't say when, or says a time not worth holding the request for.
    await unchecked(remotePreview(`${other}/busy`), drain, /\(HTTP 503: The server is working on as many requests as it takes at once\.\)/);
    await unchecked(remotePreview(`${other}/503`), drain, /\(HTTP 503: /);
    await unchecked(remotePreview(`${other}/busy-long`), drain, /\(HTTP 503: /);
    assert.deepEqual(busyAsks.slice(2), ['/busy', '/busy', '/503', '/busy-long']);
    // It is still the user's to decide: agreed to, the request goes to the wallet.
    agree = true;
    const { w, provider } = through(remotePreview(`${other}/empty`));
    assert.equal(await provider.request(drain as never), 'signed:eth_sendTransaction');
    assert.deepEqual(w.signed().map(c => c.params), [drain.params]);
  } finally { server.close(); stub.close(); stub.closeAllConnections(); }
});

test('What the wallet gets is what was previewed: a request is read once, when it arrives', async () => {
  const previewed: SigningRequest[] = [];
  let during: () => void = () => { /* nothing */ };
  // (nameChain: false, so that what is sent is what was written: the chain written into a transaction that names none has tests of its own.)
  const through = (w = wallet()) => ({ w, provider: withSigningPreview(w.provider, { nameChain: false, preview: async r => { previewed.push(structuredClone(r)); return a('ok'); }, confirm: async (_, r) => { during(); const first = (r.params as unknown[])[0]; if (first && typeof first === 'object') (first as { to: string }).to = EVIL; return true; } }) });

  // Changed while the dialog is open: the caller's object, and the one the dialog was given.
  {
    const { w, provider } = through();
    const args = { method: 'eth_sendTransaction', params: [tx()] };
    during = () => { args.params[0].to = EVIL; args.params[0].value = '0xffffffff'; args.method = 'eth_sign'; args.params.push(tx({ to: EVIL })); };
    assert.equal(await provider.request(args), 'signed:eth_sendTransaction');
    assert.deepEqual(w.signed().map(c => [c.method, c.params]), [['eth_sendTransaction', [tx()]]]);
    assert.deepEqual(previewed.pop(), { method: 'eth_sendTransaction', params: [tx()] });
    assert.notEqual(w.signed()[0].args, args);
  }
  during = () => { /* nothing */ };
  // A method that answers differently the second time it is read: it is read once.
  {
    const { w, provider } = through();
    let reads = 0;
    const args = { get method() { return reads++ ? 'eth_sendTransaction' : 'eth_chainId'; }, params: [tx({ to: EVIL })] };
    assert.equal(await provider.request(args), '0xa4b1');
    assert.equal(reads, 1);
    assert.deepEqual(w.asked.map(c => c.method), ['eth_chainId']);
    // ...and the other way round: previewed as the transaction it then is.
    reads = 1;
    assert.equal(await provider.request(args), 'signed:eth_sendTransaction');
    assert.equal(previewed.pop()!.method, 'eth_sendTransaction');
  }
  // Params behind a Proxy that hands out a different recipient each time they are read.
  {
    const { w, provider } = through();
    let n = 0;
    const shifty = new Proxy(tx(), { get: (t, k) => (k === 'to' ? (n++ ? EVIL : BOB) : Reflect.get(t, k)) });
    await provider.request({ method: 'eth_sendTransaction', params: [shifty] });
    assert.deepEqual(w.signed()[0].params, previewed.pop()!.params);
    assert.equal(n, 1);
  }
  // A request that isn't one: not forwarded for the wallet to make something of.
  for (const bad of [null, undefined, 'eth_sendTransaction', 7, [], {}, { method: 7 }, { method: { toString: () => 'eth_sendTransaction' }, params: [tx()] }, { method: new String('eth_sendTransaction'), params: [tx()] }, Object.create({ method: 'eth_sendTransaction', params: [tx()] })]) {
    const { w, provider } = through();
    await assert.rejects(provider.request(bad as never), (e: unknown) => e instanceof InvalidRequestError && e.code === -32600, JSON.stringify(bad));
    assert.deepEqual(w.asked, []);
  }
  // Params that aren't JSON: a wallet is sent JSON, so there is nothing that is both previewed and sent.
  {
    const { w, provider } = through();
    const before = previewed.length;
    await assert.rejects(provider.request({ method: 'eth_sendTransaction', params: [tx({ value: 1n })] }), (e: unknown) => e instanceof InvalidRequestError && e.code === -32602 && /^eth_sendTransaction's params must be JSON \(.*BigInt.*\): numbers are sent as hex strings\.$/.test(e.message));
    const loop: Record<string, unknown> = { from: ALICE }; loop.self = loop;
    await assert.rejects(provider.request({ method: 'eth_sendTransaction', params: [loop] }), (e: unknown) => e instanceof InvalidRequestError && e.code === -32602);
    assert.deepEqual([w.asked, previewed.length], [[], before]);
  }
  // What is passed after the request (WalletConnect's chain) goes with it, to the account asked for as to the request.
  // (The chain it names is the request's: the wallet isn't asked which it is on. test/interceptor-plain.test.ts)
  {
    const { w, provider } = through();
    await (provider.request as (...x: unknown[]) => Promise<unknown>)({ method: 'personal_sign', params: ['0x68656c6c6f', ALICE] }, 'eip155:137', undefined);
    assert.deepEqual(w.asked.map(c => [c.method, c.rest]), [['eth_accounts', ['eip155:137']], ['personal_sign', ['eip155:137']]]);
  }
  // A request that doesn't sign passes with the params it came with, as the data they are.
  {
    const { w, provider } = through();
    const params = [{ to: USDC, data: '0x18160ddd' }, 'latest'];
    assert.equal(await provider.request({ method: 'eth_call', params }), 'signed:eth_call');
    assert.deepEqual(w.asked[0].params, params);
    assert.notEqual(w.asked[0].params, params);
  }
});

test('send and sendAsync, the calls before request, are previewed like it', async () => {
  const seen: string[] = [];
  let agree = true;
  const legacy = () => {
    const w = wallet();
    const sent: { via: string; args: unknown[] }[] = [];
    Object.assign(w.provider, {
      // send(method, params) answers a promise; send(payload, callback) and sendAsync(payload, callback) call back.
      send(first: unknown, second?: unknown, ...rest: unknown[]) {
        sent.push({ via: 'send', args: [first, second, ...rest] });
        if (typeof first === 'string') return Promise.resolve(w.answer(first));
        const p = first as { id: number; method: string };
        if (typeof second === 'function') return void second(null, { id: p.id, jsonrpc: '2.0', result: w.answer(p.method) });
        return Promise.resolve({ id: p.id, jsonrpc: '2.0', result: w.answer(p.method) });
      },
      sendAsync(payload: { id: number; method: string } | { id: number; method: string }[], callback: (e: unknown, r?: unknown) => void) {
        sent.push({ via: 'sendAsync', args: [payload, callback] });
        callback(null, Array.isArray(payload) ? payload.map(p => ({ id: p.id, jsonrpc: '2.0', result: w.answer(p.method) })) : { id: payload.id, jsonrpc: '2.0', result: w.answer(payload.method) });
      },
    });
    const provider = withSigningPreview(w.provider, { nameChain: false, preview: async r => a(`${r.method} ${JSON.stringify(r.params)}`), confirm: async p => { seen.push(p.title); return agree; } }) as Eip1193Provider & { send: (...x: unknown[]) => unknown; sendAsync: (...x: unknown[]) => unknown };
    return { w, sent, provider };
  };
  const called = (run: (callback: (e: unknown, r?: unknown) => void) => unknown) => new Promise<[unknown, unknown]>(resolve => { run((e, r) => resolve([e, r])); });
  const sign = ['0x68656c6c6f', ALICE];

  // send(method, params).
  {
    const { sent, provider } = legacy();
    assert.equal(await provider.send('eth_blockNumber', []), 'signed:eth_blockNumber');
    assert.deepEqual(seen, []);
    const params = [tx()];
    assert.equal(await provider.send('eth_sendTransaction', params), 'signed:eth_sendTransaction');
    assert.deepEqual(seen.splice(0), [`eth_sendTransaction ${JSON.stringify([tx()])}`]);
    assert.deepEqual(sent.map(c => c.args.slice(0, 2)), [['eth_blockNumber', []], ['eth_sendTransaction', [tx()]]]);
    assert.notEqual(sent[1].args[1], params);
    agree = false;
    await assert.rejects(provider.send('personal_sign', sign) as Promise<unknown>, UserRejectedError);
    assert.equal(sent.length, 2);
    seen.length = 0; agree = true;
  }
  // sendAsync(payload, callback) and send(payload, callback).
  for (const name of ['sendAsync', 'send'] as const) {
    const { sent, provider } = legacy();
    const payload = { id: 7, jsonrpc: '2.0', method: 'personal_sign', params: sign };
    assert.deepEqual(await called(cb => provider[name](payload, cb)), [null, { id: 7, jsonrpc: '2.0', result: 'signed:personal_sign' }]);
    assert.deepEqual(seen.splice(0), [`personal_sign ${JSON.stringify(sign)}`]);
    assert.deepEqual(sent.map(c => [c.via, c.args[0]]), [[name, payload]]);
    assert.notEqual(sent[0].args[0], payload);
    // Refused: the callback is told, as a wallet tells it, and the wallet isn't asked.
    agree = false;
    const [error, response] = await called(cb => provider[name]({ ...payload, id: 8 }, cb));
    assert.ok(error instanceof UserRejectedError);
    assert.deepEqual(response, { id: 8, jsonrpc: '2.0', error: { code: 4001, message: 'User rejected the request.' } });
    assert.equal(sent.length, 1);
    seen.length = 0; agree = true;
    // What doesn't sign passes, its method read once.
    let reads = 0;
    const shifty = { id: 9, get method() { return reads++ ? 'eth_sendTransaction' : 'eth_chainId'; }, params: [tx({ to: EVIL })] };
    assert.deepEqual(await called(cb => provider[name](shifty, cb)), [null, { id: 9, jsonrpc: '2.0', result: '0xa4b1' }]);
    assert.deepEqual([reads, (sent[1].args[0] as { method: string }).method, seen.length], [1, 'eth_chainId', 0]);
  }
  // Several at once.
  {
    const { sent, provider } = legacy();
    const reads = [{ id: 1, method: 'eth_chainId' }, { id: 2, method: 'eth_accounts' }];
    assert.deepEqual(await called(cb => provider.sendAsync(reads, cb)), [null, [{ id: 1, jsonrpc: '2.0', result: '0xa4b1' }, { id: 2, jsonrpc: '2.0', result: [ALICE] }]]);
    const [error, response] = await called(cb => provider.sendAsync([...reads, { id: 3, method: 'eth_sendTransaction', params: [tx({ to: EVIL })] }], cb));
    assert.ok(error instanceof InvalidRequestError && error.message === "eth_sendTransaction can't be sent in a batch: a request that signs is sent on its own.");
    assert.deepEqual(response, { id: 3, jsonrpc: '2.0', error: { code: -32600, message: (error as Error).message } });
    assert.deepEqual([sent.length, seen.length], [1, 0]);
    // One that isn't a request, alone or among them.
    assert.ok((await called(cb => provider.sendAsync([{ id: 1, method: 'eth_chainId' }, 'eth_sendTransaction'], cb)))[0] instanceof InvalidRequestError);
    assert.ok((await called(cb => provider.sendAsync({ id: 1, method: { toString: () => 'eth_sign' } }, cb)))[0] instanceof InvalidRequestError);
    assert.equal(sent.length, 1);
  }
  // send(payload) with no callback: previewed, then answered as the provider answers it.
  {
    const { sent, provider } = legacy();
    assert.deepEqual(await provider.send({ id: 4, method: 'eth_signTypedData_v4', params: [ALICE, '{}'] }), { id: 4, jsonrpc: '2.0', result: 'signed:eth_signTypedData_v4' });
    assert.deepEqual([seen.splice(0).length, sent.length], [1, 1]);
    agree = false;
    await assert.rejects(provider.send({ id: 5, method: 'eth_sign', params: [ALICE, '0x00'] }) as Promise<unknown>, UserRejectedError);
    assert.equal(sent.length, 1);
    seen.length = 0; agree = true;
  }
  // A provider that has neither has neither wrapped.
  const plain = withSigningPreview(wallet().provider, { preview: async () => a('ok'), confirm: async () => true });
  assert.deepEqual([plain.send, plain.sendAsync, 'send' in plain, 'request' in plain], [undefined, undefined, false, true]);
});

test('The wrapper is not a way to the provider it wraps: its members are handed on by name, and never itself', async () => {
  class Wallet extends EventEmitter {
    isWallet = true;
    chainId = '0xa4b1';
    accounts = [ALICE];
    providers: unknown[] = [this];
    _state = { unlocked: true };
    signer = { request: async (args: { method: string }) => `raw:${args.method}` };
    asked: string[] = [];
    async request(args: { method: string }) { this.asked.push(args.method); return args.method === 'eth_chainId' ? '0xa4b1' : args.method === 'eth_accounts' ? [ALICE] : `signed:${args.method}`; }
    // An inner call that sends without asking, as providers have (MetaMask's _rpcRequest).
    _rpcRequest(args: { method: string }) { this.asked.push(`inner ${args.method}`); return `signed:${args.method}`; }
    async connect() { return this; }
  }
  const raw = new Wallet();
  const seen: string[] = [];
  const options = { preview: async (r: SigningRequest) => a(r.method), confirm: async (p: Preview) => { seen.push(p.title); return false; } };
  const p = withSigningPreview(raw as unknown as Eip1193Provider, options) as Eip1193Provider & Record<string, any>;

  // Not through its prototype, its own properties, or a member that isn't one every provider has.
  assert.equal(Object.getPrototypeOf(p), Object.prototype);
  assert.equal(p.constructor, Object);
  assert.equal((p as { __proto__?: unknown }).__proto__, null);
  assert.deepEqual([p._rpcRequest, p.providers, p._state, p.signer, p.accounts, p.emit, '_rpcRequest' in p, 'signer' in p], [undefined, undefined, undefined, undefined, undefined, undefined, false, false]);
  // (And the emitter's own count of its events, a number.)
  assert.deepEqual(Object.keys(p).filter(k => !k.startsWith('_')).sort(), ['chainId', 'isWallet']);
  assert.equal(Reflect.getOwnPropertyDescriptor(p, 'signer'), undefined);
  // What is a plain value is there.
  assert.deepEqual([p.isWallet, p.chainId, 'isWallet' in p], [true, '0xa4b1', true]);
  // Events: `on` answers with the wrapper, and a listener is called as the wrapper's, where the emitter's own
  // `this` is the provider.
  let self: unknown, got: unknown;
  const listener = function (this: unknown, ...args: unknown[]) { self = this; got = args; };
  assert.equal(p.on('accountsChanged', listener), p);
  raw.emit('accountsChanged', [BOB]);
  assert.deepEqual([self === p, got], [true, [[BOB]]]);
  assert.equal(raw.listenerCount('accountsChanged'), 1);
  assert.equal(p.removeListener('accountsChanged', listener), p);
  assert.equal(raw.listenerCount('accountsChanged'), 0);
  assert.equal(p.on, p.on);
  assert.equal(await p.connect(), p);
  // A signing request through it is previewed, whichever of its faces is asked.
  await assert.rejects(p.request({ method: 'personal_sign', params: ['0x00', ALICE] }), UserRejectedError);
  await assert.rejects(Reflect.get(p, 'request').call(raw, { method: 'eth_sign', params: [ALICE, '0x00'] }), UserRejectedError);
  assert.deepEqual([seen, raw.asked.filter(m => /sign/.test(m))], [['personal_sign', 'eth_sign'], []]);
  // What is set on the wrapper stays on the wrapper.
  p.custom = 1;
  p.request = async () => 'mine';
  assert.deepEqual([p.custom, (raw as unknown as Record<string, unknown>).custom, await p.request({ method: 'eth_sign' }), Object.hasOwn(raw, 'request')], [1, undefined, 'mine', false]);
  Reflect.deleteProperty(p, 'request');
  await assert.rejects(p.request({ method: 'eth_sign', params: [ALICE, '0x00'] }), UserRejectedError);
  assert.throws(() => Object.freeze(p), TypeError);
  assert.throws(() => Object.setPrototypeOf(p, raw), TypeError);
  // And it is an object like another: it prints, it can be awaited, it has its own keys.
  assert.equal(String(p), '[object Object]');
  assert.equal(await Promise.resolve(p), p);
  assert.equal(Object.prototype.hasOwnProperty.call(p, 'isWallet'), true);

  // A provider that is a plain object has `request` among its own properties: the wrapper's, not its own.
  const plain = wallet({ isPlain: true });
  const q = withSigningPreview(plain.provider, options);
  assert.equal(Reflect.getOwnPropertyDescriptor(q, 'request')!.value, q.request);
  assert.notEqual(q.request, plain.provider.request);
  assert.deepEqual(Object.keys(q).sort(), ['isPlain', 'request']);

  // Named, a member is handed on; the provider itself still isn't, where the member answers with it.
  const named = withSigningPreview(raw as unknown as Eip1193Provider, { ...options, expose: ['accounts', 'signer', '_state'] }) as Eip1193Provider & Record<string, any>;
  assert.deepEqual([named.accounts, named._state, typeof named.signer.request, named._rpcRequest, named.providers], [[ALICE], { unlocked: true }, 'function', undefined, undefined]);
  // All of them, for a caller trusted not to look for a way round: the inner call is then one.
  const open = withSigningPreview(raw as unknown as Eip1193Provider, { ...options, expose: 'all' }) as Eip1193Provider & Record<string, any>;
  assert.equal(open._rpcRequest({ method: 'eth_sign' }), 'signed:eth_sign');
  assert.equal(Object.getPrototypeOf(open), Object.prototype);
  // None of the members handed on unasked sends a request.
  assert.deepEqual(PASSED_MEMBERS.filter(m => /request|send|emit|rpc/i.test(m)), []);
});

test('The wallet changed chains while the dialog was open: the request is not sent', async () => {
  let chain = 42161, failing = false;
  const asked: string[] = [];
  const provider = withSigningPreview({ async request({ method }) { asked.push(method); if (method === 'eth_chainId') { if (failing) throw new Error('no'); return `0x${chain.toString(16)}`; } return method === 'eth_accounts' ? [ALICE] : 'signed'; } }, {
    preview: async (_, context) => a(`on ${context.chainId}`),
    // (A page asks the wallet to switch, which wallets do unprompted between chains the page already has.)
    confirm: async p => { if (p.title === 'on 42161') chain = 1; return true; },
  });
  // A transaction that names no chain is for the one the wallet is on when it arrives: previewed on Arbitrum One.
  await assert.rejects(provider.request({ method: 'eth_sendTransaction', params: [tx()] }), (e: unknown) => e instanceof ChainChangedError && e.code === 4901
    && e.message === "The wallet's chain changed while this request was being confirmed: it was previewed for chain 42161, and the wallet is now on chain 1. Not sent: ask again.");
  assert.ok(!asked.includes('eth_sendTransaction'));
  // Asked again, it is previewed for the chain it is now on, and sent.
  assert.equal(await provider.request({ method: 'eth_sendTransaction', params: [tx()] }), 'signed');
  // A wallet that doesn't say its chain has none to have changed.
  failing = true;
  assert.equal(await provider.request({ method: 'personal_sign', params: ['0x00', ALICE] }), 'signed');
});
