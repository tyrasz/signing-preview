import { decodeAbiParameters, hexToString, type Hex } from 'viem';
import { builtinTokens, CHAINS } from './chains.ts';
import { isRpcError, TtlCache, type RpcClient } from './rpc.ts';
import type { TokenInfo, TokenRegistry } from './types.ts';

const SELECTORS = { symbol: '0x95d89b41', name: '0x06fdde03', decimals: '0x313ce567' } as const;

/** Decodes a `string` or legacy `bytes32` return value (e.g. MKR). Returns null for anything else. */
export function decodeStringOrBytes32(data: string): string | null {
  if (!/^0x([0-9a-f]{2})*$/i.test(data) || data.length < 66) return null;
  let text: string | null = null;
  if (data.length >= 130) {
    try { text = decodeAbiParameters([{ type: 'string' }], data as Hex)[0]; } catch { text = null; }
  }
  if (text === null && data.length === 66) text = hexToString(data as Hex, { size: 32 }).replace(/\0+$/, '');
  if (text === null) return null;
  text = text.trim();
  // Reject control characters and absurd lengths rather than displaying them.
  return text.length > 0 && text.length <= 64 && !/[\u0000-\u001f\u007f]/.test(text) ? text : null;
}

/**
 * Reads symbol(), decimals() and name() from the token contract. The values are whatever the contract says about
 * itself, so results are marked source 'onchain' (unverified). Results are cached, including "not a token" when the
 * node says so; a network failure or rate limit is retried after `retryMs` instead.
 */
export class OnchainTokenRegistry implements TokenRegistry {
  private rpc: RpcClient;
  private cache = new TtlCache<Promise<TokenInfo | undefined>>();
  private ttlMs: number;
  private retryMs: number;
  constructor(rpc: RpcClient, options: { ttlMs?: number; retryMs?: number } = {}) {
    this.rpc = rpc;
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.retryMs = options.retryMs ?? 30_000;
  }
  get(chainId: number, address: string): Promise<TokenInfo | undefined> {
    const key = `${chainId}:${address.toLowerCase()}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    let expire = (_ttl: number) => {};
    const value = this.read(chainId, address.toLowerCase()).catch(() => { expire(this.retryMs); return undefined; });
    expire = this.cache.set(key, value, this.ttlMs);
    return value;
  }
  private collections = new TtlCache<Promise<{ symbol?: string; name?: string } | undefined>>();
  /** NFT collection symbol/name (ERC-721 metadata; many ERC-1155 contracts have neither). Self-reported. */
  collection(chainId: number, address: string): Promise<{ symbol?: string; name?: string } | undefined> {
    const key = `${chainId}:${address.toLowerCase()}`;
    const hit = this.collections.get(key);
    if (hit) return hit;
    let expire = (_ttl: number) => {};
    const value = (async () => {
      if (!this.rpc.has(chainId)) return undefined;
      const call = (data: string) => this.rpc.call(chainId, 'eth_call', [{ to: address, data }, 'latest']).then(r => String(r), e => { if (isRpcError(e)) return '0x'; throw e; });
      const [sym, nm] = await Promise.all([call(SELECTORS.symbol), call(SELECTORS.name)]);
      const symbol = decodeStringOrBytes32(sym) ?? undefined, name = decodeStringOrBytes32(nm) ?? undefined;
      return symbol || name ? { symbol, name } : undefined;
    })().catch(() => { expire(this.retryMs); return undefined; });
    expire = this.collections.set(key, value, this.ttlMs);
    return value;
  }
  private async read(chainId: number, address: string): Promise<TokenInfo | undefined> {
    if (!this.rpc.has(chainId)) return undefined;
    // A revert means "no such function"; any other failure rejects, so the miss is not cached for long.
    const call = (data: string) => this.rpc.call(chainId, 'eth_call', [{ to: address, data }, 'latest']).then(r => String(r), e => { if (isRpcError(e)) return '0x'; throw e; });
    const [sym, dec, nm] = await Promise.all([call(SELECTORS.symbol), call(SELECTORS.decimals), call(SELECTORS.name)]);
    const symbol = decodeStringOrBytes32(sym);
    if (!symbol || !/^0x[0-9a-f]{64}$/i.test(dec)) return undefined;
    const decimals = BigInt(dec);
    if (decimals > 36n) return undefined;
    return { address, symbol, decimals: Number(decimals), name: decodeStringOrBytes32(nm) ?? undefined, source: 'onchain' };
  }
}

/** Standard token list (https://tokenlists.org schema: { tokens: [{ chainId, address, symbol, decimals, name }] }). */
export class TokenListRegistry implements TokenRegistry {
  private map = new Map<string, TokenInfo>();
  /**
   * How many of the list's entries weren't read as tokens, and so were left out: each needs a whole-number
   * `chainId`, a 20-byte `address`, a `symbol`, and whole-number `decimals` from 0 to 36. (A list whose numbers are
   * written as strings loaded as no tokens at all, with nothing said.)
   */
  readonly skipped: number = 0;
  constructor(list: { tokens?: { chainId: number; address: string; symbol: string; decimals: number; name?: string }[] }) {
    const tokens: unknown = (list as { tokens?: unknown } | null)?.tokens;
    for (const t of Array.isArray(tokens) ? tokens as ({ chainId?: unknown; address?: unknown; symbol?: unknown; decimals?: unknown; name?: unknown } | null)[] : []) {
      const decimals = t?.decimals;
      if (!t || typeof t !== 'object' || !Number.isSafeInteger(t.chainId) || typeof t.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(t.address) || typeof t.symbol !== 'string'
        || typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) { this.skipped++; continue; }
      this.map.set(`${t.chainId}:${t.address.toLowerCase()}`, { address: t.address.toLowerCase(), symbol: t.symbol, decimals, name: typeof t.name === 'string' ? t.name : undefined, source: 'tokenlist' });
    }
  }
  get size() { return this.map.size; }
  get(chainId: number, address: string): TokenInfo | undefined {
    return this.map.get(`${chainId}:${address.toLowerCase()}`);
  }
}

/** Tries registries in order (e.g. curated -> token list -> on-chain) and returns the first hit. */
export class ChainedTokenRegistry implements TokenRegistry {
  private registries: TokenRegistry[];
  constructor(registries: TokenRegistry[]) { this.registries = registries; }
  async get(chainId: number, address: string): Promise<TokenInfo | undefined> {
    for (const r of this.registries) {
      try {
        const hit = await r.get(chainId, address);
        if (hit) return hit;
      } catch { /* try the next source */ }
    }
    return undefined;
  }
  async collection(chainId: number, address: string): Promise<{ symbol?: string; name?: string } | undefined> {
    for (const r of this.registries) {
      if (!r.collection) continue;
      try { const hit = await r.collection(chainId, address); if (hit) return hit; } catch { /* next */ }
    }
    return undefined;
  }
}

/**
 * Letters and signs drawn as a Latin capital is, by the capital they are taken for. Not all there are: the ones
 * symbols are forged with (Cyrillic and Greek, whose capitals are mostly Latin's), and the ones real symbols are
 * written with (USD\u20AE0). A symbol in letters that aren't here is still not ASCII, which is a caution of its own
 * (token_symbol_lookalike): being here is what makes a copy of a known symbol a danger.
 */
const LOOKALIKES: Record<string, string> = {
  // Cyrillic capitals (the small letters are made capitals first)
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u0405': 'S', '\u0406': 'I', '\u0408': 'J', '\u041A': 'K', '\u041C': 'M', '\u041D': 'H', '\u041E': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T', '\u0423': 'Y', '\u0425': 'X', '\u04AE': 'Y', '\u04C0': 'I', '\u0500': 'D', '\u051A': 'Q', '\u051C': 'W',
  // Greek capitals
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H', '\u0399': 'I', '\u039A': 'K', '\u039C': 'M', '\u039D': 'N', '\u039F': 'O', '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y', '\u03A7': 'X', '\u03F9': 'C', '\u037F': 'J',
  // Armenian capitals
  '\u054D': 'U', '\u0555': 'O', '\u054F': 'S',
  // Lisu (the Fraser alphabet, drawn from Latin capitals)
  '\uA4D0': 'B', '\uA4D1': 'P', '\uA4D3': 'D', '\uA4D4': 'T', '\uA4D6': 'G', '\uA4D7': 'K', '\uA4D9': 'J', '\uA4DA': 'C', '\uA4DC': 'Z', '\uA4DD': 'F', '\uA4DF': 'M', '\uA4E0': 'N', '\uA4E1': 'L', '\uA4E2': 'S', '\uA4E3': 'R', '\uA4E6': 'V', '\uA4E7': 'H', '\uA4EA': 'W', '\uA4EB': 'X', '\uA4EC': 'Y', '\uA4EE': 'A', '\uA4F0': 'E', '\uA4F2': 'I', '\uA4F3': 'O', '\uA4F4': 'U',
  // Signs and letters with a stroke: tugrik, bitcoin, eth, D and L with strokes, O with a stroke
  '\u20AE': 'T', '\u20BF': 'B', '\u00D0': 'D', '\u0110': 'D', '\u00D8': 'O', '\u0141': 'L',
};
/** Small Greek letters taken for a Latin letter other than the one their capital is taken for: nu, upsilon, omega, eta. */
const SMALL: Record<string, string> = { '\u03BD': 'v', '\u03C5': 'u', '\u03C9': 'w', '\u03B7': 'n' };

/**
 * A symbol as the eye takes it, in Latin capitals and digits: written wide or in a mathematical alphabet (NFKD),
 * with its accents off, each look-alike as the letter it imitates, and nothing else kept.
 */
const normalise = (s: string) => Array.from(s.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[\u03BD\u03C5\u03C9\u03B7]/g, c => SMALL[c]).toUpperCase(), c => LOOKALIKES[c] ?? c).join('').replace(/[^A-Z0-9]/g, '');

/** What a symbol can be taken for: the whole of it and, where it is a phrase, each of its words ("USDC (verified)"). */
const readings = (symbol: string) => [normalise(symbol), ...(/\s/.test(symbol.trim()) ? symbol.split(/\s+/).map(normalise).filter(w => w.length >= 3) : [])].filter(Boolean);

const trusted = (info: TokenInfo) => info.source === 'builtin' || info.source === 'tokenlist';

/**
 * A token whose self-reported (on-chain) symbol copies a curated token on the same chain, from a different
 * address, is very likely a fake (common in airdrop and address-poisoning scams). A copy in another alphabet's
 * letters (a Cyrillic \u0421 for the C of USDC) or among other words ("USDC (verified)") is a copy.
 */
export function impersonatedToken(chainId: number, info: TokenInfo): TokenInfo | null {
  if (trusted(info)) return null;
  const read = readings(info.symbol);
  if (!read.length) return null;
  return builtinTokens(chainId).find(t => read.includes(normalise(t.symbol)) && t.address !== info.address.toLowerCase()) ?? null;
}

/**
 * Where a chain's own coin is also a token contract: Polygon's POL, at an address of the chain's own (it answers
 * symbol() with "POL": read 2026-12-05).
 */
const NATIVE_AS_TOKEN: Record<number, string> = { 137: '0x0000000000000000000000000000000000001010' };

/**
 * The chain's own coin, where a token contract calls itself by its symbol ("ETH" on Ethereum): the coin is no
 * token, so nothing at an address is it. null where the symbol isn't the coin's.
 */
export function impersonatedNative(chainId: number, info: TokenInfo): string | null {
  const native = CHAINS[chainId]?.nativeSymbol;
  if (!native || trusted(info) || NATIVE_AS_TOKEN[chainId] === info.address.toLowerCase()) return null;
  return normalise(info.symbol) === normalise(native) ? native : null;
}
