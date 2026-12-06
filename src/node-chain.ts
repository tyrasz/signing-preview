// A node is asked which chain it is on before anything is read from it.
//
// Each chain's node is named by a URL, and nothing checked that the URL was that chain's. With Sepolia's node set
// as Ethereum's (two variables swapped in a deployment, a provider's "default network" changed) every preview on
// Ethereum was made of Sepolia's state: "Send 1,000,000 USDC", simulated as succeeding, no warning, for an account
// that holds none. The simulation is what a preview is believed for, so one run on another chain's state is worse
// than none.
//
// `chainChecked` wraps the fetch the clients are built on (JsonRpcClient, RpcSimulator, ForkSimulator). The first
// request to each configured URL waits for the node's own `eth_chainId`:
// - the chain it was configured as: remembered, and every request after goes straight through;
// - another chain: every request to that URL fails, saying so (`WrongChain`), for as long as the process runs. A
//   preview on that chain then says it couldn't be simulated, as for a node that is down;
// - no answer, or one that is no chain ID: this request fails as the node's failure, and the next asks again.
// `check()` asks them all at once, for a server to refuse to start on (src/cli.ts).
import { CHAINS, chainName } from './chains.ts';
import { readJson, withheld } from './upstream.ts';

/** A node configured for one chain that says it is on another. */
export class WrongChain extends Error {
  readonly configured: number;
  readonly answered: number;
  constructor(configured: number, answered: number) {
    super(`the node configured for ${chainName(configured)} (chain ${configured}) says it is on ${CHAINS[answered] ? `${chainName(answered)} (chain ${answered})` : `chain ${answered}`}: nothing is read from it`);
    this.name = 'WrongChain';
    this.configured = configured;
    this.answered = answered;
  }
}

/** How a configured node stands: not asked yet, on its chain, on another, or not answering when last asked. */
export type NodeState = 'unchecked' | 'ok' | 'wrong_chain' | 'unreachable';

export interface CheckedFetch {
  /** The fetch to build the clients on. */
  fetch: typeof fetch;
  /** Each configured chain's node, as it stands now. */
  states(): Record<string, NodeState>;
  /** Asks every node that hasn't answered yet, and returns how each stands and what went wrong where something did. */
  check(): Promise<{ chainId: number; state: NodeState; error?: string }[]>;
}

/** One URL named for two chains is a mistake whichever it is: said at once, by the chains' names. */
function twice(urls: Record<number, string>): string | undefined {
  const seen = new Map<string, number>();
  for (const [id, url] of Object.entries(urls)) {
    const other = seen.get(url);
    if (other !== undefined) return `${chainName(other)} and ${chainName(Number(id))} are configured with the same node: each chain needs its own`;
    seen.set(url, Number(id));
  }
  return undefined;
}

export function chainChecked(urls: Record<number, string>, fetchImpl: typeof fetch = fetch, options: { timeoutMs?: number } = {}): CheckedFetch {
  const same = twice(urls);
  if (same) throw new Error(same);
  const configured = new Map(Object.entries(urls).map(([id, url]) => [url, Number(id)]));
  const state = new Map<string, NodeState>([...configured.keys()].map(url => [url, 'unchecked']));
  const asking = new Map<string, Promise<void>>();
  const ask = async (url: string, chainId: number): Promise<void> => {
    let res: Response;
    // (A rate limit or a gateway's passing failure is asked again, twice: the first request of a process is often
    // one of several at once.)
    for (let attempt = 0; ; attempt++) {
      res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(options.timeoutMs ?? 8000), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if ((res.status !== 429 && res.status < 500) || attempt >= 2) break;
      await new Promise(r => setTimeout(r, 300 * 2 ** attempt));
    }
    if (!res.ok) throw new Error(`eth_chainId: HTTP ${res.status}`);
    const body = await readJson(res, 64 * 1024) as { result?: unknown; error?: { message?: unknown } } | null;
    const said = typeof body?.result === 'string' && /^0x[0-9a-f]{1,13}$/i.test(body.result) ? Number(body.result) : undefined;
    if (said === undefined) throw new Error(`eth_chainId: ${typeof body?.error?.message === 'string' ? body.error.message : 'the node gave no chain ID'}`);
    if (said !== chainId) throw new WrongChain(chainId, said);
  };
  const checked = (url: string, chainId: number): Promise<void> => {
    let pending = asking.get(url);
    if (!pending) {
      pending = ask(url, chainId).then(() => { state.set(url, 'ok'); }, (e: unknown) => {
        const wrong = e instanceof WrongChain;
        state.set(url, wrong ? 'wrong_chain' : 'unreachable');
        // (A wrong chain stays wrong; a node that didn't answer is asked again by the next request.)
        if (!wrong) asking.delete(url);
        if (e instanceof Error && !wrong) { try { e.message = withheld(e.message); } catch { /* left as it is */ } }
        throw e;
      });
      asking.set(url, pending);
    }
    return pending;
  };
  const urlOf = (input: unknown): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : typeof (input as { url?: unknown })?.url === 'string' ? (input as { url: string }).url : '');
  return {
    fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = urlOf(input), chainId = configured.get(url);
      if (chainId !== undefined && state.get(url) !== 'ok') await checked(url, chainId);
      return fetchImpl(input, init);
    }) as typeof fetch,
    states: () => Object.fromEntries([...configured].map(([url, id]) => [String(id), state.get(url)!])),
    check: () => Promise.all([...configured].map(async ([url, chainId]) => {
      try { await checked(url, chainId); return { chainId, state: 'ok' as const }; } catch (e) { return { chainId, state: state.get(url)!, error: e instanceof Error ? e.message : String(e) }; }
    })),
  };
}
