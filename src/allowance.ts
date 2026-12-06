// How much one preview looks up.
//
// What a request names is the request's to choose: an account's batch can make 200 calls to 200 contracts, and a
// wallet_sendCalls can hold 32 such batches. Each contract a preview hasn't seen is asked about: its ABI (Sourcify,
// Etherscan), whether it is a proxy (its code and four storage slots), what it says of itself as a token or which
// facet answers the call (two calls); and each selector is asked of two signature databases. One request of 90 kB
// was 2,212 requests to the node and the lookup services, and one of 279 kB was 6,722: the deployment's node and
// its keys for those services, spent by whoever sends the request.
//
// `sparing` gives a preview its dependencies with an allowance: the first 64 contracts it asks about are looked
// up, the first 64 selectors are asked of the databases, and the first 64 calls of their contract's facets. Past
// that a lookup is answered from what needs no asking (the built-in tokens and signatures, or the deployment's
// own: Dependencies.offline) or not at all, and the preview says how many were left (`left`). What is known
// without asking is never refused, and a token known so doesn't count.
//
// The allowance is by what the request names, not by what happens to be cached: the same request reads the same
// whether or not the answers were at hand.
import { ChainedSignatures } from './abi.ts';
import { StaticTokenRegistry } from './chains.ts';
import type { AbiResolver, Dependencies, SignatureResolver, TokenRegistry } from './types.ts';

/** How many contracts one preview looks up, and how many selectors. */
export const LOOKUPS_PER_PREVIEW = 64;

/** What one preview asked about past its allowance, and so didn't look up. */
export interface LeftOut {
  /** Contracts (by chain and address) that weren't looked up. */
  contracts: number;
  /** Selectors that weren't asked of the signature databases, or of a contract for the facet that answers them. */
  selectors: number;
  /** The allowance of each. */
  most: number;
}

let builtInTokens: TokenRegistry | undefined, builtInSignatures: SignatureResolver | undefined;

/**
 * `deps` for one preview, which looks up `most` contracts and `most` selectors and no more. `left()` is what it
 * asked about past that. (`most` of Infinity, or 0, is no allowance: `deps` as they are.)
 */
export function sparing(deps: Dependencies, most: number = LOOKUPS_PER_PREVIEW): { deps: Dependencies; left: () => LeftOut } {
  const contracts = new Set<string>(), selectors = new Set<string>(), facets = new Set<string>();
  const pastContracts = new Set<string>(), pastSelectors = new Set<string>(), pastFacets = new Set<string>();
  // (A selector left out of either lookup, the databases' or a contract's facets, is one selector left out.)
  const left = (): LeftOut => ({ contracts: pastContracts.size, selectors: new Set([...pastSelectors, ...[...pastFacets].map(k => k.slice(k.lastIndexOf(':') + 1))]).size, most });
  if (!(most > 0) || !Number.isFinite(most) || (!deps.abis && !deps.tokens && !deps.signatures)) return { deps, left };
  const take = (taken: Set<string>, past: Set<string>, key: string): boolean => {
    if (taken.has(key)) return true;
    if (taken.size < most) { taken.add(key); return true; }
    past.add(key);
    return false;
  };
  const of = (chainId: number, address: string) => `${chainId}:${String(address).toLowerCase()}`;
  const contract = (chainId: number, address: string) => take(contracts, pastContracts, of(chainId, address));
  const selector = (sel: string) => take(selectors, pastSelectors, String(sel).toLowerCase());
  const known = {
    tokens: deps.offline?.tokens ?? (builtInTokens ??= new StaticTokenRegistry()),
    signatures: deps.offline?.signatures ?? (builtInSignatures ??= new ChainedSignatures([])),
  };

  const a = deps.abis;
  const abis: AbiResolver | undefined = a && {
    resolve: (chainId, address) => (contract(chainId, address) ? a.resolve(chainId, address) : Promise.resolve(null)),
    // A call's ABI is the contract's, and where that lacks the function, the facet's that answers it: asking the
    // contract which is a lookup for each selector (two calls), with an allowance of its own.
    ...(a.resolveCall && {
      resolveCall: (chainId: number, address: string, sel: string) => (!contract(chainId, address) ? Promise.resolve(null)
        : take(facets, pastFacets, `${of(chainId, address)}:${String(sel).toLowerCase()}`) ? a.resolveCall!(chainId, address, sel)
        : a.resolve(chainId, address)),
    }),
  };

  const t = deps.tokens;
  const tokens: TokenRegistry | undefined = t && {
    get: async (chainId, address) => {
      // A token known without asking costs nothing, whichever registry answers it.
      if (contracts.has(of(chainId, address)) || await known.tokens.get(chainId, address)) return t.get(chainId, address);
      return contract(chainId, address) ? t.get(chainId, address) : undefined;
    },
    ...(t.collection && { collection: (chainId: number, address: string) => (contract(chainId, address) ? t.collection!(chainId, address) : Promise.resolve(undefined)) }),
  };

  const s = deps.signatures;
  const signatures: SignatureResolver | undefined = s && {
    lookup: sel => (selector(sel) ? s.lookup(sel) : known.signatures.lookup(sel)),
    ...(s.candidates && {
      candidates: (sel: string) => (selector(sel) ? s.candidates!(sel)
        : known.signatures.candidates ? known.signatures.candidates(sel)
        : known.signatures.lookup(sel).then(found => found.map(signature => ({ signature, tier: 2 as const })))),
    }),
  };

  return { deps: { ...deps, ...(abis && { abis }), ...(tokens && { tokens }), ...(signatures && { signatures }) }, left };
}

/** What a preview says of the lookups it didn't make. */
export function leftOutMessage(left: LeftOut): string {
  const count = (n: number, one: string) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;
  const what = [left.contracts > 0 && count(left.contracts, 'contract'), left.selectors > 0 && count(left.selectors, 'function selector')].filter(Boolean).join(' and ');
  return `This request names more than one preview looks up (${left.most} contracts and ${left.most} function selectors): ${what} ${left.contracts + left.selectors === 1 ? 'was' : 'were'} not looked up. `
    + 'Those are shown by address, and their calls by what is known without asking: a name, a token\'s symbol or a function\'s name that is missing for them may only not have been looked for.';
}
