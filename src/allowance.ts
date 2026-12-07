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
//
// A preview also reads the chain's node for itself (Dependencies.rpc), and how often is the request's to choose as
// well: a decoder asks a call's own target what it is (an approval's, whether it is an NFT collection; a Compound
// market's, whether it is one), an operation's simulation reads its account, and so on for each call a request
// holds. 608 approvals of 608 tokens were 1,216 such reads, on top of the lookups. So those have an allowance too:
// the first 64 addresses a preview reads (a contract it calls, an account whose code, storage, balance or nonce it
// asks) are read, and 512 reads are made in all (eight for each address; of the 1,432 previews the tests make that
// read a node, the most reads is 129 and the most addresses 6). A read past either is refused here, as NotRead,
// without being sent: to the code that asked it is a read that failed, which each already has an answer for (a
// check that says it wasn't made, a simulation that says it couldn't run), and the preview says how many (`left`).
// The addresses at the top of the request (its account, and what it is sent to: `namedAtTop`) are not among the
// 64: what a preview reads of those (the account's nonce and balance, whether the target has code) it reads
// however many calls the request holds, and whichever is read first.
import { ChainedSignatures } from './abi.ts';
import { StaticTokenRegistry } from './chains.ts';
import type { RpcClient } from './rpc.ts';
import type { AbiResolver, Dependencies, SignatureResolver, TokenRegistry } from './types.ts';

/** How many contracts one preview looks up, how many selectors, and how many addresses it reads on the chain. */
export const LOOKUPS_PER_PREVIEW = 64;
/** How many reads of the chain's node one preview makes for itself, for each address it may read: 512 in all. */
export const READS_PER_ADDRESS = 8;

/**
 * A read of the chain that wasn't made: the preview had read as many addresses, or made as many reads, as one
 * preview does. Not an answer of the node's (it has no `rpcError`: nothing was said of the contract), and nothing
 * that passes (asking again is refused again).
 */
export class NotRead extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotRead';
  }
}

/** What one preview asked about past its allowance, and so didn't look up. */
export interface LeftOut {
  /** Contracts (by chain and address) that weren't looked up. */
  contracts: number;
  /** Selectors that weren't asked of the signature databases, or of a contract for the facet that answers them. */
  selectors: number;
  /** The allowance of each, and of addresses read. */
  most: number;
  /** Reads of the chain's node that weren't made (NotRead). */
  reads: number;
  /** The addresses those were of, past the `most` a preview reads (0 when only the count of reads ran out). */
  addresses: number;
  /** The reads one preview makes in all. */
  mostReads: number;
}

/** The address a read is of: the contract a call is to, or the account whose code, storage, balance or nonce is asked. */
function readOf(method: string, params: unknown[]): string | undefined {
  const first: unknown = Array.isArray(params) ? params[0] : undefined;
  const address = method === 'eth_call' || method === 'eth_estimateGas' || method === 'eth_createAccessList' ? (first as { to?: unknown } | null | undefined)?.to
    : method === 'eth_getCode' || method === 'eth_getStorageAt' || method === 'eth_getBalance' || method === 'eth_getTransactionCount' || method === 'eth_getProof' ? first
    : undefined;
  return typeof address === 'string' ? address.toLowerCase() : undefined;
}

let builtInTokens: TokenRegistry | undefined, builtInSignatures: SignatureResolver | undefined;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * The addresses at the top of a request: the account it is previewed for, a parameter that is an address (a
 * signer, an EntryPoint), and the `from`, `to` and `sender` of a parameter that is an object (a transaction, a
 * batch, an operation). Not what its calls name: those are as many as the request chooses.
 */
export function namedAtTop(request: unknown, context?: unknown): string[] {
  const out: string[] = [];
  const add = (v: unknown) => { if (typeof v === 'string' && ADDRESS.test(v)) out.push(v.toLowerCase()); };
  // (Read as data, whatever was passed: what isn't a request is refused where a request is read.)
  try {
    add((context as { account?: unknown } | null | undefined)?.account);
    const params = (request as { params?: unknown } | null | undefined)?.params;
    for (const param of Array.isArray(params) ? params.slice(0, 4) : []) {
      add(param);
      if (param !== null && typeof param === 'object' && !Array.isArray(param)) for (const key of ['from', 'to', 'sender']) add((param as Record<string, unknown>)[key]);
    }
  } catch { /* nothing named */ }
  return out;
}

/**
 * `deps` for one preview, which looks up `most` contracts and `most` selectors and no more, and reads `most`
 * addresses on the chain (and the request's `own`: namedAtTop), `reads` times in all (eight for each address,
 * unless said). `left()` is what it asked past that. (`most` of Infinity, or 0, is no allowance: `deps` as they are.)
 */
export function sparing(deps: Dependencies, most: number = LOOKUPS_PER_PREVIEW, options: { reads?: number; own?: Iterable<string> } = {}): { deps: Dependencies; left: () => LeftOut } {
  const mostReads = options.reads ?? most * READS_PER_ADDRESS, own = new Set([...options.own ?? []].map(a => String(a).toLowerCase()));
  const contracts = new Set<string>(), selectors = new Set<string>(), facets = new Set<string>(), read = new Set<string>();
  const pastContracts = new Set<string>(), pastSelectors = new Set<string>(), pastFacets = new Set<string>(), pastRead = new Set<string>();
  let reads = 0, notRead = 0;
  // (A selector left out of either lookup, the databases' or a contract's facets, is one selector left out.)
  const left = (): LeftOut => ({ contracts: pastContracts.size, selectors: new Set([...pastSelectors, ...[...pastFacets].map(k => k.slice(k.lastIndexOf(':') + 1))]).size, most, reads: notRead, addresses: pastRead.size, mostReads });
  if (!(most > 0) || !Number.isFinite(most) || (!deps.abis && !deps.tokens && !deps.signatures && !deps.rpc)) return { deps, left };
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

  const r = deps.rpc;
  const refused = (message: string): Promise<never> => {
    notRead++;
    // (One nothing waits for is no unhandled rejection: a caller can ask several reads and wait for them in turn.)
    const p = Promise.reject<never>(new NotRead(message));
    p.catch(() => { /* see above */ });
    return p;
  };
  const rpc: RpcClient | undefined = r && {
    has: chainId => r.has(chainId),
    call: (chainId, method, params) => {
      const address = readOf(method, params);
      if (address !== undefined && !own.has(address) && !take(read, pastRead, `${chainId}:${address}`)) return refused(`not read: one preview reads ${most} addresses on a chain, and this one has`);
      if (!(reads < mostReads)) return refused(`not read: one preview reads a chain's node ${mostReads} times, and this one has`);
      reads++;
      return r.call(chainId, method, params);
    },
  };

  return { deps: { ...deps, ...(abis && { abis }), ...(tokens && { tokens }), ...(signatures && { signatures }), ...(rpc && { rpc }) }, left };
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What a preview says of the reads of the chain it didn't make. */
export function notReadMessage(left: LeftOut): string {
  return `Previewing this request takes more reads of the chain than one preview makes (of ${count(left.most, 'address', 'addresses')} besides the request's own account and target, and ${count(left.mostReads, 'read')} in all): `
    + `${count(left.reads, 'read')} ${left.reads === 1 ? 'was' : 'were'} not made${left.addresses > 0 ? `, of ${count(left.addresses, 'more address', 'more addresses')}` : ''}. `
    + 'What rests on a read (whether an address is a contract, whether a token is an NFT collection, what an account holds, how an operation would run) was not checked where the read was not made, and is said as not read where the preview needed it.';
}

/** What a preview says of the lookups it didn't make. */
export function leftOutMessage(left: LeftOut): string {
  const what = [left.contracts > 0 && count(left.contracts, 'contract'), left.selectors > 0 && count(left.selectors, 'function selector')].filter(Boolean).join(' and ');
  return `This request names more than one preview looks up (${left.most} contracts and ${left.most} function selectors): ${what} ${left.contracts + left.selectors === 1 ? 'was' : 'were'} not looked up. `
    + 'Those are shown by address, and their calls by what is known without asking: a name, a token\'s symbol or a function\'s name that is missing for them may only not have been looked for.';
}
