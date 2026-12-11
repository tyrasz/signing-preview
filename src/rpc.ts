import { answered, NODE_ANSWER_MOST, readJson, unsaid, withhold } from './upstream.ts';

/** Minimal JSON-RPC client shared by token, proxy and ABI lookups. Read-only methods only. */
export interface RpcClient {
  call(chainId: number, method: string, params: unknown[]): Promise<unknown>;
  has(chainId: number): boolean;
}

/**
 * True when the node answered with a JSON-RPC error (e.g. "execution reverted"): a definitive answer about the
 * contract. Anything else (timeout, HTTP error, rate limit) is transient and must not be cached as a negative result.
 */
export const isRpcError = (e: unknown): boolean => !!e && typeof e === 'object' && 'rpcError' in e;

/** How long a node is taken not to do what it once refused (Lapsing), before it is asked again. */
export const ASK_AGAIN_MS = 10 * 60_000;

/**
 * What a node was found not to do (it has no eth_simulateV1, it ignores state overrides, it won't build a call with
 * blob hashes, it has no eth_createAccessList, it takes no gas from a simulated call's sender), remembered for a time
 * and then asked of it again.
 *
 * These were sets, added to and never taken from: for the life of the process. A node is found not to have a method
 * by what it says when asked, and what refuses for another reason can say the same ("transaction type not
 * supported", of one call, reads as a method that isn't; so does a gateway's backend that is a version behind the
 * others). One such answer moved a chain onto the slower way, its previews made by the local EVM from then on, until
 * the process was restarted, and nothing said so. Asked again every ten minutes, a node that has the method after
 * all is back on it; one that hasn't costs a request.
 */
export class Lapsing<K> {
  private until = new Map<K, number>();
  private ms: number;
  constructor(ms: number = ASK_AGAIN_MS) { this.ms = ms; }
  has(key: K): boolean {
    const until = this.until.get(key);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.until.delete(key);
    return false;
  }
  add(key: K): void { this.until.set(key, Date.now() + this.ms); }
  delete(key: K): void { this.until.delete(key); }
  clear(): void { this.until.clear(); }
}

/**
 * A small TTL cache. Entries can shorten their own lifetime, so transient failures are retried soon.
 *
 * It holds `max` entries at most, and `maxWeight` of whatever its entries are said to weigh (`weigh`: nothing, unless
 * said), letting go of the oldest. Entries past their time are let go of every few hundred sets, not only when their
 * own key is asked for again. (It was bounded by count alone: 5,000 contract ABIs of 70 kB each were half a gigabyte,
 * and an ABI can be megabytes. And an entry nobody asked for again stayed for good.)
 */
export class TtlCache<T> {
  private map = new Map<string, { at: number; ttl: number; value: T; weight: number }>();
  private max: number;
  private maxWeight: number;
  private weight = 0;
  private sets = 0;
  constructor(options: { max?: number; maxWeight?: number } = {}) { this.max = options.max ?? 5000; this.maxWeight = options.maxWeight ?? Infinity; }
  get size(): number { return this.map.size; }
  get(key: string): T | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (Date.now() - e.at < e.ttl) return e.value;
    this.drop(key);
    return undefined;
  }
  /** Stores value and returns a function that changes how long it is kept. */
  set(key: string, value: T, ttl: number): (ttl: number) => void {
    this.drop(key);
    const e = { at: Date.now(), ttl, value, weight: 0 };
    this.map.set(key, e);
    if (++this.sets % 256 === 0) for (const [k, old] of this.map) if (e.at - old.at >= old.ttl) this.drop(k);
    this.trim();
    return t => { e.ttl = t; };
  }
  /** What the entry weighs, said once it is known (a lookup's answer has arrived): only while `value` is still what is kept for `key`. */
  weigh(key: string, value: T, weight: number): void {
    const e = this.map.get(key);
    if (!e || e.value !== value) return;
    this.weight += weight - e.weight;
    e.weight = weight;
    this.trim();
  }
  private drop(key: string): void {
    const e = this.map.get(key);
    if (!e) return;
    this.weight -= e.weight;
    this.map.delete(key);
  }
  private trim(): void {
    while (this.map.size > this.max || (this.weight > this.maxWeight && this.map.size)) this.drop(this.map.keys().next().value!);
  }
}

/**
 * A Map that lets go of its oldest entry past `max`, for what is kept by a value a request chooses (an account, a
 * factory, a paymaster). Setting a key again makes it the newest.
 */
export class BoundedMap<K, V> extends Map<K, V> {
  private most: number;
  constructor(most: number) { super(); this.most = most; }
  override set(key: K, value: V): this {
    super.delete(key);
    super.set(key, value);
    if (this.size > this.most) super.delete(this.keys().next().value as K);
    return this;
  }
}

export class JsonRpcClient implements RpcClient {
  private urls: Record<number, string>;
  private fetchImpl: typeof fetch;
  private timeoutMs: number;
  private retries: number;
  private retryDelayMs: number;
  private retryAfterMostMs: number;
  /**
   * `retryAfterMostMs`: the longest wait a node may ask for (Retry-After) that is waited before asking again (30 s).
   * Asked for longer, the call fails at once: a server whose previews have ten seconds gives 5 s (liveSetup).
   */
  constructor(urls: Record<number, string>, options: { fetchImpl?: typeof fetch; timeoutMs?: number; retries?: number; retryDelayMs?: number; retryAfterMostMs?: number } = {}) {
    this.urls = urls;
    withhold(...Object.values(urls));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.retries = options.retries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 400;
    this.retryAfterMostMs = options.retryAfterMostMs ?? 30_000;
  }
  has(chainId: number) { return !!this.urls[chainId]; }
  /**
   * Public RPCs (HyperEVM's in particular) rate-limit; a throttled call is retried a few times, briefly (after
   * the wait the node names, if it names one). So is one answered by a load-balanced node a block behind the others
   * ("invalid block height", "header not found", and reth's "block not found": publicnode's Ethereum and Sepolia
   * endpoints answered so, now and then, for the parent of the newest block they had just served). And one a
   * gateway failed in passing (HTTP 502, 503 or 504), twice at most.
   */
  async call(chainId: number, method: string, params: unknown[]): Promise<unknown> {
    const url = this.urls[chainId];
    if (!url) throw new Error(`No RPC URL for chain ${chainId}`);
    for (let attempt = 0; ; attempt++) {
      // (What a failure says is read without where the node is: src/upstream.ts.)
      const res = await this.fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).catch((e: unknown) => { throw unsaid(e); });
      const limited = res.status === 429;
      // A gateway's passing failure (502, 503, 504: a load balancer with no backend for a moment) is asked again
      // too, twice at most. Thrown at once, most callers took it for "not read" and went on without what they
      // asked: an account's code unread, its stand-in then the plain one, its validation reverting on that, and the
      // operation previewed as its calls alone (an Alchemy Modular Account on Ethereum, 2026-11-30, in an hour its
      // public node answered 503 now and then; a fresh operation of the same account validated).
      // (How long the node asks to be left alone, where it says: longer than is waited, and it isn't asked again.)
      const asked = Number(res.headers?.get?.('retry-after'));
      const tooLong = asked * 1000 > this.retryAfterMostMs;
      const passing = (res.status === 502 || res.status === 503 || res.status === 504) && attempt < Math.min(this.retries, 2) && !tooLong;
      const body = limited ? undefined : res.ok ? answered(await readJson(res, NODE_ANSWER_MOST).catch((e: unknown) => { throw unsaid(e); }) as { result?: unknown; error?: { code?: number; message?: string } } | null) : undefined;
      if (passing || ((limited || /rate limit|too many requests|invalid block height|header not found|block not found/i.test(body?.error?.message ?? '')) && attempt < this.retries && !tooLong)) {
        // As long as the node asks (Retry-After), else twice as long each time; spread by a quarter either way, so
        // that callers refused together don't all come back together. (A wait asked for was cut to 30 seconds and
        // then asked again, of a node that had said it wouldn't answer yet.)
        const wait = asked > 0 ? asked * 1000 : this.retryDelayMs * 2 ** attempt;
        await new Promise(r => setTimeout(r, wait * (0.75 + Math.random() / 2)));
        continue;
      }
      if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
      // (JSON that is no answer, `null` or a list: it was a TypeError where its error was looked for.)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(`${method}: the node's answer is not a JSON-RPC answer`);
      if (body!.error && !/rate limit|too many requests/i.test(body!.error.message ?? '')) throw Object.assign(new Error(`${method}: ${body!.error.message ?? 'error'}`), { rpcError: body!.error });
      if (body!.error) throw new Error(`${method}: rate limited`);
      return body!.result;
    }
  }
}
