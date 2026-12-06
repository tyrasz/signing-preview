import type { ClearinghouseState, HyperliquidInfo, OutcomeMeta, PerpAssetMeta, PerpDex, SpotBalance, SpotPair, SpotToken } from '../types.ts';
import { readJson, unsaid, withhold } from '../upstream.ts';

export const INFO_URLS = {
  mainnet: 'https://api.hyperliquid.xyz/info',
  testnet: 'https://api.hyperliquid-testnet.xyz/info',
};

/** The most of one answer that is read (src/upstream.ts): the spot markets' list, the longest, is a MB or two. */
const INFO_ANSWER_MOST = 16 * 1024 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const listOf = (v: unknown, each: (item: Record<string, unknown>) => boolean): boolean => Array.isArray(v) && v.every(item => isObject(item) && each(item));
const amount = (v: unknown): boolean => typeof v === 'string' && v !== '' && Number.isFinite(Number(v));
const optional = (v: unknown, is: (v: unknown) => boolean): boolean => v === undefined || v === null || is(v);
const text = (v: unknown): boolean => typeof v === 'string';
const count = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);
/**
 * What each answer has to be for what reads it: the fields that are followed, as the things they are followed as.
 * An answer is typed as Hyperliquid documents it and was used as typed, so one of another shape (an error object
 * with a 200, a field renamed or left out, `null` for an account the API has nothing on) was a TypeError where it
 * was read, past what a failed request is caught by: a `500` for every preview of a Hyperliquid action. Checked
 * here, it is a failed request like any other, and the preview goes on without what it asked.
 */
const SHAPES: Record<string, (v: unknown) => boolean> = {
  meta: v => isObject(v) && listOf(v.universe, a => text(a.name)),
  spotMeta: v => isObject(v)
    && listOf(v.tokens, t => text(t.name) && count(t.index) && text(t.tokenId) && count(t.weiDecimals) && optional(t.evmContract, c => isObject(c) && text(c.address)))
    && listOf(v.universe, p => text(p.name) && count(p.index) && Array.isArray(p.tokens) && p.tokens.length === 2 && p.tokens.every(count)),
  allMids: isObject,
  clearinghouseState: v => isObject(v) && isObject(v.marginSummary) && amount(v.marginSummary.accountValue) && amount(v.withdrawable)
    && listOf(v.assetPositions, p => isObject(p.position) && text(p.position.coin) && amount(p.position.szi) && isObject(p.position.leverage) && count(p.position.leverage.value)
      && optional(p.position.entryPx, amount) && optional(p.position.liquidationPx, amount)),
  perpDexs: v => Array.isArray(v) && v.every(d => d === null || (isObject(d) && text(d.name) && optional(d.fullName, text))),
  outcomeMeta: v => isObject(v) && listOf(v.outcomes, o => count(o.outcome) && text(o.name) && text(o.description) && listOf(o.sideSpecs, side => text(side.name)))
    && listOf(v.questions, q => text(q.name) && optional(q.description, text) && Array.isArray(q.namedOutcomes)),
  spotClearinghouseState: v => isObject(v) && listOf(v.balances, b => count(b.token) && amount(b.total) && amount(b.hold)),
  userAbstraction: text,
  delegatorSummary: v => isObject(v) && amount(v.delegated) && amount(v.undelegated),
  delegations: v => listOf(v, d => text(d.validator) && amount(d.amount) && count(d.lockedUntilTimestamp)),
};

/** Read-only client for Hyperliquid's public /info endpoint, with short-lived caching of metadata. */
export class HttpHyperliquidInfo implements HyperliquidInfo {
  private cache = new Map<string, { at: number; value: Promise<unknown> }>();
  private url: string;
  private fetchImpl: typeof fetch;
  private ttlMs: number;
  private retries: number;
  private retryDelayMs: number;
  /** `retries` retries only HTTP 429 responses (off by default so previews stay fast). */
  constructor(url: string = INFO_URLS.mainnet, options: { fetchImpl?: typeof fetch; ttlMs?: number; retries?: number; retryDelayMs?: number } = {}) {
    this.url = url;
    withhold(url);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.ttlMs = options.ttlMs ?? 30_000;
    this.retries = options.retries ?? 0;
    this.retryDelayMs = options.retryDelayMs ?? 2000;
  }
  private post<T>(body: Record<string, unknown>, cacheable: boolean): Promise<T> {
    const key = JSON.stringify(body);
    const hit = this.cache.get(key);
    if (cacheable && hit && Date.now() - hit.at < this.ttlMs) return hit.value as Promise<T>;
    const attempt = async (n: number): Promise<T> => {
      const res = await this.fetchImpl(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: key, signal: AbortSignal.timeout(10_000) }).catch((e: unknown) => { throw unsaid(e); });
      if (res.status === 429 && n < this.retries) {
        await new Promise(r => setTimeout(r, this.retryDelayMs * (n + 1)));
        return attempt(n + 1);
      }
      if (!res.ok) throw new Error(`Hyperliquid info ${body.type} failed: HTTP ${res.status}`);
      const answer = await readJson(res, INFO_ANSWER_MOST);
      if (SHAPES[String(body.type)]?.(answer) === false) throw new Error(`Hyperliquid info ${body.type} answered something else than what it documents`);
      return answer as T;
    };
    const value = attempt(0);
    if (cacheable) {
      this.cache.set(key, { at: Date.now(), value });
      value.catch(() => this.cache.delete(key));
    }
    return value;
  }
  meta(dex?: string) { return this.post<{ universe: PerpAssetMeta[] }>(dex ? { type: 'meta', dex } : { type: 'meta' }, true); }
  spotMeta() { return this.post<{ tokens: SpotToken[]; universe: SpotPair[] }>({ type: 'spotMeta' }, true); }
  allMids(dex?: string) { return this.post<Record<string, string>>(dex ? { type: 'allMids', dex } : { type: 'allMids' }, false); }
  clearinghouseState(user: string, dex?: string) { return this.post<ClearinghouseState>(dex ? { type: 'clearinghouseState', user, dex } : { type: 'clearinghouseState', user }, false); }
  perpDexs() { return this.post<(PerpDex | null)[]>({ type: 'perpDexs' }, true); }
  outcomeMeta() { return this.post<OutcomeMeta>({ type: 'outcomeMeta' }, true); }
  spotClearinghouseState(user: string) { return this.post<{ balances: SpotBalance[] }>({ type: 'spotClearinghouseState', user }, false); }
  userAbstraction(user: string) { return this.post<'unifiedAccount' | 'portfolioMargin' | 'disabled' | 'default'>({ type: 'userAbstraction', user }, false); }
  delegatorSummary(user: string) { return this.post<{ delegated: string; undelegated: string; totalPendingWithdrawal: string; nPendingWithdrawals: number }>({ type: 'delegatorSummary', user }, false); }
  delegations(user: string) { return this.post<{ validator: string; amount: string; lockedUntilTimestamp: number }[]>({ type: 'delegations', user }, false); }
}

/** Fixed in-memory data, for tests and demos. */
export interface StaticInfoData {
  meta: { universe: PerpAssetMeta[] };
  spotMeta: { tokens: SpotToken[]; universe: SpotPair[] };
  allMids: Record<string, string>;
  clearinghouse: Record<string, ClearinghouseState>;
  perpDexs?: (PerpDex | null)[];
  /** Per HIP-3 DEX name. */
  dexMeta?: Record<string, { universe: PerpAssetMeta[] }>;
  dexMids?: Record<string, Record<string, string>>;
  outcomeMeta?: OutcomeMeta;
  spotBalances?: Record<string, SpotBalance[]>;
  abstraction?: Record<string, 'unifiedAccount' | 'portfolioMargin' | 'disabled' | 'default'>;
  /** Staking, by user. */
  staking?: Record<string, { undelegated: string; delegations: { validator: string; amount: string; lockedUntilTimestamp: number }[] }>;
}

export class StaticHyperliquidInfo implements HyperliquidInfo {
  private data: StaticInfoData;
  constructor(data: StaticInfoData) {
    this.data = data;
  }
  async meta(dex?: string) {
    if (!dex) return this.data.meta;
    const m = this.data.dexMeta?.[dex];
    if (!m) throw new Error('No mock meta for dex ' + dex);
    return m;
  }
  async spotMeta() { return this.data.spotMeta; }
  async allMids(dex?: string) { return dex ? this.data.dexMids?.[dex] ?? {} : this.data.allMids; }
  async clearinghouseState(user: string, dex?: string) {
    const state = this.data.clearinghouse[(dex ? dex + ':' : '') + user.toLowerCase()];
    if (!state) throw new Error('No mock clearinghouse state for ' + user);
    return state;
  }
  async perpDexs() { return this.data.perpDexs ?? [null]; }
  async outcomeMeta() { return this.data.outcomeMeta ?? { outcomes: [], questions: [] }; }
  async spotClearinghouseState(user: string) { return { balances: this.data.spotBalances?.[user.toLowerCase()] ?? [] }; }
  async userAbstraction(user: string) { return this.data.abstraction?.[user.toLowerCase()] ?? 'default'; }
  async delegatorSummary(user: string) {
    const st = this.data.staking?.[user.toLowerCase()];
    const delegated = (st?.delegations ?? []).reduce((t, d) => t + Number(d.amount), 0);
    return { delegated: String(delegated), undelegated: st?.undelegated ?? '0.0', totalPendingWithdrawal: '0.0', nPendingWithdrawals: 0 };
  }
  async delegations(user: string) { return this.data.staking?.[user.toLowerCase()]?.delegations ?? []; }
}
