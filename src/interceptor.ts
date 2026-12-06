// Dependency-free EIP-1193 interceptor. Wrap any wallet provider (window.ethereum,
// an EIP-6963 provider, WalletConnect, an extension's own provider) so every
// signing request is previewed and confirmed before it reaches the wallet.
import type { Preview, PreviewContext, SigningRequest } from './types.ts';

export interface Eip1193Provider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  [key: string]: unknown;
}

export type PreviewFn = (request: SigningRequest, context: PreviewContext) => Promise<Preview>;

export interface InterceptorOptions {
  /** Produces the preview: `remotePreview(url)` for the HTTP API, or the library's `previewRequest` bound to deps. */
  preview: PreviewFn;
  /** Shows the preview to the user. Resolve true to forward the request to the wallet, false to reject it. */
  confirm: (preview: Preview, request: SigningRequest) => Promise<boolean>;
  /** Extra context per request, e.g. the Hyperliquid L1 action pre-image a trusted dApp provides. */
  context?: (request: SigningRequest) => Promise<Partial<PreviewContext>> | Partial<PreviewContext>;
  /** dApp origin; defaults to location.origin in browsers. */
  origin?: string;
  /** The methods previewed (DEFAULT_SIGNING_METHODS). One the previewer doesn't read is shown as not checked. */
  methods?: readonly string[];
  /**
   * `false` leaves a transaction that names no chain as it is. Otherwise the chain it was previewed for is written
   * into it (`chainId`) before it is sent on, so that the wallet refuses it on any other: the dialog stays open as
   * long as it is read, a page can have the wallet change chains meanwhile, and a transaction that names none is for
   * whichever chain the wallet is on when it arrives.
   */
  nameChain?: boolean;
  /**
   * What else of the provider the wrapper hands on. It hands on `request`, `send` and `sendAsync` (each previewing
   * what signs), the members every provider has (PASSED_MEMBERS: its events, connecting), and any property that is
   * a plain value (`isMetaMask`, `chainId`). Its other functions and objects are not there on the wrapper: one of
   * them can be another way to send a request (MetaMask's `_rpcRequest`, WalletConnect's `signer`, a `providers`
   * array of other wallets), and whoever holds the wrapper would hold that too.
   *
   * Name the ones your code needs (`['session', 'accounts']`), or 'all' for every member, where whoever holds the
   * wrapper is trusted not to look for a way round it (your own dApp's code).
   */
  expose?: readonly string[] | 'all';
}

export const DEFAULT_SIGNING_METHODS = ['eth_sendTransaction', 'eth_signTransaction', 'wallet_sendCalls', 'eth_signTypedData_v4', 'eth_signTypedData_v3', 'eth_signTypedData', 'personal_sign', 'eth_sign', 'wallet_requestExecutionPermissions',
  // Requests that sign, grant or decrypt and that the previewer doesn't read: stopped all the same, and shown as not
  // checked. (They went through with no dialog at all.)
  'eth_signTypedData_v1', 'eth_sendUserOperation', 'eth_signUserOperation', 'wallet_grantPermissions', 'wallet_sign', 'wallet_sendPreparedCalls', 'eth_decrypt'];

// Taken as this module loads. What decides whether a request is previewed, and what is sent on, go through these and
// not through whatever `JSON.parse` or `Set.prototype.has` is by the time a request arrives. (That helps against a
// script that loads later, in a page whose first script this is. It is not a wall inside a page: see
// withSigningPreview.)
const parse = JSON.parse, stringify = JSON.stringify;

/** The members of a provider a wrapper hands on unasked: EIP-1193's events as Node's emitter has them, and connecting. None sends a request. */
export const PASSED_MEMBERS = ['on', 'once', 'off', 'addListener', 'removeListener', 'removeAllListeners', 'prependListener', 'prependOnceListener', 'listenerCount', 'listeners', 'rawListeners', 'eventNames', 'setMaxListeners', 'getMaxListeners', 'enable', 'isConnected', 'connect', 'disconnect'];

export class UserRejectedError extends Error {
  code = 4001;
  constructor(message = 'User rejected the request.') { super(message); }
}

/** A request the wrapper can't read as one (JSON-RPC's -32600), or whose params aren't JSON (-32602): not forwarded. */
export class InvalidRequestError extends Error {
  code: number;
  constructor(message: string, code = -32600) { super(message); this.code = code; }
}

/**
 * The wallet's chain changed between the preview and the signature (EIP-1193's 4901: not on the chain the request
 * was for). A transaction that names no chain is for whichever the wallet is on when it arrives.
 */
export class ChainChangedError extends Error {
  code = 4901;
  constructor(previewed: number, now: number | undefined) { super(`The wallet's chain changed while this request was being confirmed: it was previewed for chain ${previewed}${now === undefined ? '' : `, and the wallet is now on chain ${now}`}. Not sent: ask again.`); }
}

type Call = (...args: unknown[]) => unknown;
/** A request as it was when it arrived, and anything passed after it (WalletConnect's `request(args, chain)`). */
interface Taken { request: { method: string; params?: unknown; [key: string]: unknown }; rest: unknown[] }

/**
 * Returns a provider that previews signing requests before `provider` sees them.
 *
 * What it is: an object of its own, holding `provider` where whoever holds the wrapper can't reach it. So that the
 * wrapper is the only way to the wallet for a page given nothing else:
 *
 * - A request is read once, when it arrives. The object a caller passes is the caller's: one whose `params` are
 *   changed while the preview is on screen, or whose `method` answers "eth_chainId" the first time it is read and
 *   "eth_sendTransaction" the second, was previewed as one request and signed as another. What is previewed and
 *   what the wallet gets are each read from the same JSON, taken at once.
 * - `send` and `sendAsync`, the calls before `request`, which wallets still answer, go the same way.
 * - The provider's own members are handed on by name (InterceptorOptions.expose), not all of them, and never the
 *   provider itself: a listener is called with the wrapper as `this` (an emitter calls it with itself), `on`
 *   answers with the wrapper, and the wrapper's prototype is Object's, not the provider's with its `request`.
 *
 * It is not a hold on the wallet itself. A page that has the provider some other way (`window.ethereum` left in
 * place, an EIP-6963 announcement of it) asks it directly: whoever wraps a provider keeps the original to itself.
 *
 * And it is not a boundary inside one JavaScript realm. Code that runs in the same page as the wrapper, the preview
 * function and the dialog can change what they are made of: `fetch`, so that the "service" answers what the page
 * likes; a service worker, to the same end; `Promise.prototype.then` or the DOM the dialog is drawn in, so that it
 * confirms itself. Nothing written in JavaScript holds against the page it runs in. The wrapper protects a user
 * from a page only where the page's scripts don't run beside it: in an extension's own world, a wallet's own
 * window, or a frame of another origin, with the wrapped provider the only thing handed to the page. In a dApp's
 * own page it protects from mistakes and from a compromised dependency that only calls the provider, not from
 * script that sets out to get round it.
 */
export function withSigningPreview<P extends Eip1193Provider>(provider: P, options: InterceptorOptions): P {
  // (A list of its own, compared with ===: nothing a later script can redefine is asked.)
  const methods: string[] = [];
  for (const method of options.methods ?? DEFAULT_SIGNING_METHODS) methods[methods.length] = String(method);
  const signs = (method: string): boolean => { for (let i = 0; i < methods.length; i++) if (methods[i] === method) return true; return false; };
  // One dialog at a time: each signing request waits for the one before it to be answered. (Three sent at once were
  // three dialogs at once, each previewed against a wallet the others were about to change.)
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => { const mine = turn.then(run); turn = mine.then(() => undefined, () => undefined); return mine; };
  const origin = options.origin ?? (typeof location !== 'undefined' ? location.origin : undefined);
  const all = options.expose === 'all';
  const passed = new Set<PropertyKey>([...PASSED_MEMBERS, ...(options.expose === 'all' ? [] : options.expose ?? [])]);

  /**
   * A signing request, previewed and confirmed, and only then sent on by `forward`. `text` is the request as JSON:
   * what is shown and what is sent are each parsed from it, so neither is an object the caller, the preview or the
   * dialog can have changed.
   */
  const guarded = <T>(arrived: string, forward: (sent: Taken) => T): Promise<Awaited<T>> => inTurn(async (): Promise<Awaited<T>> => {
    const base = await baseContext(provider, (parse(arrived) as Taken).rest);
    // The chain the preview is for is the wallet's when it was asked, and a dialog stays open as long as the user
    // reads it: a page can have the wallet change chains meanwhile, and a transaction that names none then goes to
    // the other one. So the chain is written into a transaction that names none, in what is previewed and in what
    // is sent alike: the wallet then refuses it on any other chain, whenever the change comes. (The wallet is asked
    // again below as well, which caught a change during the dialog and not one in the moment after it.)
    const text = options.nameChain === false || base.chainId === undefined ? arrived : named(arrived, base.chainId);
    const shown = parse(text) as Taken;
    const signing: SigningRequest = { method: shown.request.method, params: shown.request.params };
    const context: PreviewContext = { origin, ...base, ...(await options.context?.(signing)) };
    let preview: Preview;
    try {
      preview = await options.preview(signing, context);
      // A method this wrapper was told signs (InterceptorOptions.methods) and the previewer says is no signing
      // request has not been checked, which is what is shown: "not a signing request", at info, read as nothing to see.
      if (unread(preview)) preview = fallbackPreview(signing, new Error(`the previewer doesn't read ${signing.method} requests`));
    } catch (error) {
      // Never forward silently when the preview fails: show that the request wasn't checked.
      preview = fallbackPreview(signing, error);
    }
    if (!(await options.confirm(preview, signing))) throw new UserRejectedError();
    if (base.chainId !== undefined) {
      const now = await chainOf(provider, shown.rest);
      if (now !== base.chainId) throw new ChainChangedError(base.chainId, now);
    }
    return await forward(parse(text) as Taken);
  });

  /**
   * A request as plain data: what its JSON says, which is what a wallet is sent. Whether it signs is read from that,
   * and that is what goes on, signing or not. (A request that doesn't sign was sent on as the object it arrived as,
   * functions and all: `{ method: 'eth_chainId', toJSON() { return { method: 'eth_sendTransaction', … } } }` is not
   * a signing request to read, and is one once a provider that sends JSON has serialised it.)
   */
  const plain = (request: Taken['request'], rest: unknown[] = []): { text: string; taken: Taken } => {
    const text = json({ request, rest: trimmed(rest) }), taken = parse(text) as Taken;
    if (taken.request === null || typeof taken.request !== 'object' || typeof taken.request.method !== 'string') throw new InvalidRequestError('A request names its method as a string, among its own fields: { method, params }.');
    return { text, taken };
  };

  const request = async (args: unknown, ...rest: unknown[]) => {
    const { text, taken } = plain(own(args), rest);
    // (What comes after a request that doesn't sign is handed on as it came: a wallet's own option, not the request's.)
    if (!signs(taken.request.method)) return provider.request(taken.request, ...(rest as []));
    return guarded(text, sent => provider.request(sent.request, ...(sent.rest as [])));
  };

  /**
   * `send` and `sendAsync` as wallets have had them: `send(method, params)` answering a promise, and
   * `send(payload, callback)`, `sendAsync(payload, callback)` taking a JSON-RPC request, or several, and calling back
   * with the response. A signing request through any of them is previewed like one through `request`, and sent on
   * the same way it came. Several at once with one that signs among them are refused: no wallet prompts for a batch,
   * and a dialog per member of one has no response to give for the batch.
   */
  const legacy = (name: 'send' | 'sendAsync') => (first: unknown, second?: unknown, ...rest: unknown[]): unknown => {
    // (A callback is called as the wrapper's, `theirs` below: a provider that calls it as its own hands itself over.)
    const inner = (...args: unknown[]) => (provider as unknown as Record<string, Call>)[name](...args.map(theirs));
    if (name === 'send' && typeof first === 'string') {
      if (!signs(first)) return inner(first, second, ...rest);
      return guarded(json({ request: { method: first, params: second }, rest: trimmed(rest) }), sent => inner(sent.request.method, sent.request.params, ...sent.rest));
    }
    const callback = typeof second === 'function' ? second as (error: unknown, response?: unknown) => void : undefined;
    const refuse = (error: Error, id?: unknown): unknown => {
      if (!callback) return Promise.reject(error);
      callback(error, { id: id ?? null, jsonrpc: '2.0', error: { code: (error as { code?: number }).code ?? -32603, message: error.message } });
      return undefined;
    };
    let payloads: Taken['request'][];
    // (Each as plain data, as above: a payload is what its JSON says.)
    try { payloads = (Array.isArray(first) ? Array.from(first as unknown[], own) : [own(first)]).map(p => plain(p).taken.request); } catch (error) { return refuse(error as Error); }
    const signing = payloads.filter(p => signs(p.method));
    if (!signing.length) return inner(Array.isArray(first) ? payloads : payloads[0], second, ...rest);
    if (Array.isArray(first)) return refuse(new InvalidRequestError(`${signing[0].method} can't be sent in a batch: a request that signs is sent on its own.`), signing[0].id);
    let text: string;
    try { text = json({ request: payloads[0], rest: trimmed(rest) }); } catch (error) { return refuse(error as Error, payloads[0].id); }
    // With a callback, the provider answers through it once the request is sent on; before that, a refusal does.
    if (callback) {
      // (An error the provider throws before it has called back is the response; one thrown by the callback is its own.)
      let called = false;
      const once = (...args: unknown[]) => { called = true; return (callback as Call)(...args); };
      return void guarded(text, sent => sent).then(sent => { try { inner(sent.request, once, ...sent.rest); } catch (error) { if (called) throw error; refuse(error as Error, payloads[0].id); } }, error => { refuse(error as Error, payloads[0].id); });
    }
    return guarded(text, sent => inner(sent.request, ...sent.rest));
  };
  const wrapped: Record<string, Call> = { request: request as Call, send: legacy('send'), sendAsync: legacy('sendAsync') };

  // The provider's own members, as the wrapper hands them on.
  /** The provider itself, wherever a member answers with it (`on` returns its emitter), is the wrapper. */
  const mine = (value: unknown): unknown => (value === provider ? facade : value instanceof Promise ? value.then(mine) : value);
  const callbacks = new WeakMap<object, Call>(), lent = new WeakMap<object, Call>();
  /** A function passed in (a listener) is called as the wrapper's: the same one each time, so it can be removed. */
  const theirs = (arg: unknown): unknown => {
    if (typeof arg !== 'function') return arg;
    let as = callbacks.get(arg);
    if (!as) callbacks.set(arg, as = (...args: unknown[]) => (arg as Call).apply(facade, args.map(mine)));
    return as;
  };
  const bound = (fn: Call): Call => {
    let as = lent.get(fn);
    if (!as) lent.set(fn, as = (...args: unknown[]) => mine(fn.apply(provider, args.map(theirs))));
    return as;
  };
  const view = (key: PropertyKey): unknown => {
    if (key === 'request') return request;
    if (key === 'send' || key === 'sendAsync') return typeof provider[key] === 'function' ? wrapped[key] : undefined;
    const value = Reflect.get(provider, key, provider) as unknown;
    if (typeof value === 'function') return all || passed.has(key) ? bound(value as Call) : undefined;
    if (value !== null && typeof value === 'object') return all || passed.has(key) ? mine(value) : undefined;
    return value;
  };
  const basics = Object.prototype as unknown as Record<PropertyKey, unknown>;
  // (The wrapper's target is an empty object of its own: what a caller sets on the wrapper stays there, and none of
  // what a Proxy must say truthfully about its target is about the provider.)
  const facade: P = new Proxy(Object.create(null) as P, {
    get: (target, key) => (Reflect.has(target, key) ? Reflect.get(target, key) : view(key) ?? (key in basics ? basics[key] : undefined)),
    has: (target, key) => Reflect.has(target, key) || view(key) !== undefined,
    ownKeys: target => [...new Set([...Reflect.ownKeys(target), ...Reflect.ownKeys(provider).filter(key => view(key) !== undefined)])],
    getOwnPropertyDescriptor: (target, key) => {
      const set = Reflect.getOwnPropertyDescriptor(target, key);
      if (set) return set;
      const there = Reflect.getOwnPropertyDescriptor(provider, key), value = view(key);
      return there && value !== undefined ? { value, writable: true, enumerable: there.enumerable, configurable: true } : undefined;
    },
    getPrototypeOf: () => Object.prototype,
    setPrototypeOf: () => false,
    preventExtensions: () => false,
  });
  return facade;
}

/** A request's own fields, each read once, with a method that is a string. */
function own(args: unknown): Taken['request'] {
  if (args === null || typeof args !== 'object') throw new InvalidRequestError('A request is an object with a method: { method, params }.');
  const taken = { ...(args as Record<string, unknown>) };
  if (typeof taken.method !== 'string') throw new InvalidRequestError('A request names its method as a string, among its own fields: { method, params }.');
  return taken as Taken['request'];
}

/** A signing request as JSON, which is what a wallet is sent: one that isn't JSON (a bigint, a cycle) isn't sent on. */
function json(taken: Taken): string {
  try { return stringify(taken); } catch (error) {
    throw new InvalidRequestError(`${taken.request.method}'s params must be JSON (${error instanceof Error ? error.message.split('\n')[0] : String(error)}): numbers are sent as hex strings.`, -32602);
  }
}

/** Arguments after the request, without the trailing ones left out (JSON would make each a null). */
function trimmed(rest: unknown[]): unknown[] {
  let length = rest.length;
  while (length && rest[length - 1] === undefined) length--;
  return rest.slice(0, length);
}

/** The chain a request is sent for where its caller names one after it (WalletConnect's `request(args, 'eip155:137')`). */
function chainNamed(rest: unknown[]): number | undefined {
  const m = typeof rest[0] === 'string' ? /^eip155:([1-9]\d{0,15})$/.exec(rest[0]) : null;
  return m ? Number(m[1]) : undefined;
}

async function chainOf(provider: Eip1193Provider, rest: unknown[]): Promise<number | undefined> {
  // (Named with the request, it is that one: a provider of several chains answers eth_chainId with its default,
  // which a request for another chain was then previewed on.)
  const said = chainNamed(rest);
  if (said !== undefined) return said;
  // Non-prompting; a failure just leaves it unset.
  try { return Number(BigInt(await provider.request({ method: 'eth_chainId' }, ...(rest as [])) as string)); } catch { return undefined; }
}

/** `text`'s request with `chainId` written into a transaction, or a batch of calls, that names none. */
function named(text: string, chainId: number): string {
  const taken = parse(text) as Taken, { method, params } = taken.request;
  if (method !== 'eth_sendTransaction' && method !== 'eth_signTransaction' && method !== 'wallet_sendCalls') return text;
  const first = Array.isArray(params) ? params[0] as Record<string, unknown> | null : null;
  if (first === null || typeof first !== 'object' || Array.isArray(first)) return text;
  if (first.chainId !== undefined && first.chainId !== null) return text;
  first.chainId = `0x${chainId.toString(16)}`;
  return stringify(taken);
}

/** Whether a preview is the previewer's "this is no signing request": said of a method it doesn't read. */
function unread(preview: Preview): boolean {
  const warnings = (preview as Partial<Preview> | null)?.warnings;
  if (!Array.isArray(warnings)) return false;
  for (let i = 0; i < warnings.length; i++) if (warnings[i]?.code === 'not_a_signing_request') return true;
  return false;
}

async function baseContext(provider: Eip1193Provider, rest: unknown[]): Promise<Partial<PreviewContext>> {
  const out: Partial<PreviewContext> = {};
  // Both calls are non-prompting; failures just leave the field unset.
  const chainId = await chainOf(provider, rest);
  if (chainId !== undefined) out.chainId = chainId;
  try {
    const accounts = await provider.request({ method: 'eth_accounts' }, ...(rest as [])) as string[];
    if (accounts?.[0]) out.account = accounts[0];
  } catch { /* unknown */ }
  return out;
}

/** How much of a request that wasn't previewed is shown as it is: enough to recognise, not megabytes in a dialog. */
const RAW_SHOWN = 4000;

/**
 * What is shown when no preview could be made: that the request was not checked, at **danger**.
 *
 * A failed preview says nothing about its request, so it can't say less than the worst a preview would have. And
 * whoever asks for the signature chooses the request, which is most of what decides whether a preview of it can be
 * made: one over the service's size limit is refused unread (`413`), one slow enough runs out of time (`504`), one
 * malformed in a way the wallet forgives is `400`. Shown as a caution, as it was, a failure was a way to turn any
 * danger into a caution.
 */
function fallbackPreview(request: SigningRequest, error: unknown): Preview {
  const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300);
  const warnings: Preview['warnings'] = [{ severity: 'danger', code: 'preview_unavailable', message: `This request was not checked: no preview of it could be made (${reason}). Nothing here says what signing it would do, and a request can be made so that it can't be previewed. Reject it unless you know exactly what it is.` }];
  // eth_sign is a blind signature whatever its preview would have said, and says so as well.
  if (request.method === 'eth_sign') warnings.push({ severity: 'danger', code: 'eth_sign', message: 'eth_sign signs raw data that can be a transaction or permission. Legitimate dApps no longer need it. Reject unless you know exactly what this is.' });
  let raw: string;
  try { raw = JSON.stringify(request.params) ?? 'none'; } catch { raw = 'not shown: it is not JSON'; }
  return {
    schema: 'signing-preview/1', method: request.method, kind: 'unsupported', network: null,
    title: 'Preview unavailable', summary: 'This request was not checked.',
    details: [{ label: 'Raw request', value: raw.length > RAW_SHOWN ? `${raw.slice(0, RAW_SHOWN)}… (the first ${RAW_SHOWN.toLocaleString('en-US')} of ${raw.length.toLocaleString('en-US')} characters)` : raw }],
    assetChanges: [], warnings, attention: 'danger', decoding: { status: 'opaque', decoder: 'none', notes: [] },
  };
}

/** Whether a service's answer reads as a preview: one that doesn't is not shown as one (an empty object has no warnings). */
function isPreview(body: unknown): body is Preview {
  const p = body as Partial<Preview> | null;
  return !!p && typeof p === 'object' && typeof p.schema === 'string' && p.schema.startsWith('signing-preview/') && typeof p.title === 'string'
    && Array.isArray(p.warnings) && Array.isArray(p.assetChanges) && Array.isArray(p.details) && ['none', 'info', 'caution', 'danger'].includes(p.attention as string);
}

/**
 * Preview function that calls a deployed signing-preview HTTP API. Anything but a preview from it is an error saying
 * what came instead, which the interceptor shows as a request that wasn't checked.
 *
 * `timeoutMs` is 35 seconds unless given: the service answers a preview within 30, with what it has by then, and an
 * interceptor that stops waiting sooner shows nothing of it.
 *
 * A service that says it is busy and when to ask again (`503` with a `retry-after` of five seconds or less) is asked
 * once more then, within the same time: its answer to a request it had no turn for says nothing of the request.
 */
export function remotePreview(endpoint: string, init: { headers?: Record<string, string>; timeoutMs?: number } = {}): PreviewFn {
  const limit = init.timeoutMs ?? 35_000;
  const failed = (error: unknown) => {
    const name = (error as { name?: string } | null)?.name;
    return new Error(name === 'TimeoutError' || name === 'AbortError' ? `the preview service didn't answer within ${(limit / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} s` : `the preview service couldn't be reached: ${error instanceof Error ? error.message : String(error)}`);
  };
  return async (request, context) => {
    let res: Response;
    try {
      const signal = AbortSignal.timeout(limit), body = JSON.stringify({ request, context });
      const ask = () => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...init.headers }, body, signal });
      res = await ask();
      const after = res.status === 503 ? Number(res.headers.get('retry-after') ?? NaN) : NaN;
      if (after >= 0 && after <= 5) {
        await res.arrayBuffer().catch(() => { /* the answer isn't used */ });
        await new Promise(r => setTimeout(r, after * 1000));
        res = await ask();
      }
    } catch (error) { throw failed(error); }
    let body: unknown;
    try { body = await res.json(); } catch (error) {
      if (/TimeoutError|AbortError/.test((error as { name?: string } | null)?.name ?? '')) throw failed(error);
      throw new Error(`the preview service answered HTTP ${res.status} with something that isn't JSON`);
    }
    if (!res.ok) {
      const said = (body as { error?: { message?: unknown } } | null)?.error?.message;
      throw new Error(typeof said === 'string' ? `HTTP ${res.status}: ${said}` : `the preview service answered HTTP ${res.status}`);
    }
    if (!isPreview(body)) throw new Error("the preview service's answer isn't a preview");
    return body;
  };
}
