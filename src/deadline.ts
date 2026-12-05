import type { Dependencies, SimulationRequest, Simulator } from './types.ts';

/** How long past its time a preview is given to say what it has (previewRequest's `timeoutMs`). */
export const DEADLINE_GRACE_MS = 1500;

/** A preview's time was up: what was being waited for is given up on (withDeadline), or the preview itself is (previewRequest). */
export class PreviewTimeout extends Error {
  readonly ms: number;
  constructor(ms: number) {
    super(`the preview's time (${(ms / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} s) was up before this finished`);
    this.name = 'PreviewTimeout';
    this.ms = ms;
  }
}

/**
 * What is left of `ms` before the deadline `deps` carries (all of it where they carry none): how long one of the
 * previewer's own waits may be. A wait dependencies answer ends at the deadline by itself (withDeadline); one that
 * is only time passing, before a node is asked once more or while a lookup shared with other previews may still
 * answer, doesn't, and those left to run to their end (1.5 to 2.5 seconds each) held a preview past its time and
 * past its grace, to no preview at all: one in a hundred previews of an operation whose node failed in passing,
 * the deadline landing anywhere (measured with dependencies answering at random delays).
 */
export const left = (ms: number, deps?: { until?: number }): number => Math.max(0, Math.min(ms, (deps?.until ?? Infinity) - Date.now()));

/** A pause of `ms`, over at the deadline `deps` carry: what is asked after it is then refused at once. */
export const pause = (ms: number, deps?: { until?: number }): Promise<void> => new Promise(resolve => setTimeout(resolve, left(ms, deps)));

/**
 * `deps` for one preview that has `ms` from now: everything a preview waits on (the simulator, the chain's node,
 * lookups of names, ABIs and prices) answers within that time or fails with PreviewTimeout, and nothing is asked
 * once it is up. A preview is a chain of such waits, each with a limit of its own (8 seconds for a read of the
 * node, 20 for a simulation, 20 for a run in the local EVM), and how many it makes is the request's to decide: an
 * operation with a paymaster and a batch behind it is a dozen simulations. Their sum had no limit.
 *
 * A preview treats a wait that fails as it always has (a simulation that fails is "could not be simulated", a name
 * that isn't found is an address), so one out of time says what it found and what it couldn't, rather than nothing.
 *
 * The work given up on isn't waited for, but only what honours the deadline stops: a simulation request carries it
 * (SimulationRequest.until), and the local EVM, the one thing here that computes rather than waits, stops its run
 * there. A request already sent to a node ends at its own limit. The previewer's own pauses end there as well
 * (`until` on what is returned, read by `left` and `pause` above).
 */
export function withDeadline(deps: Dependencies, ms: number): Dependencies {
  const until = Date.now() + ms;
  // The time is up from the first wait that was given up on, not only by the clock: a timer can fire a millisecond
  // before Date.now() reaches the time it was set for (Node's timers count from the loop's own clock, read at the
  // start of a turn), and what was asked in that millisecond was asked after a wait had been told the time was up.
  // (Seen once, on Node 22: an ABI lookup made right after such a refusal was answered.)
  let over = false;
  const up = (): boolean => over || (over = Date.now() >= until);
  /** A refusal nothing has to handle: one a caller doesn't wait for isn't an unhandled rejection. */
  const late = <T>(): Promise<T> => { const p = Promise.reject<T>(new PreviewTimeout(ms)); p.catch(() => { /* see above */ }); return p; };
  const within = <T>(work: Promise<T>): Promise<T> => {
    const left = until - Date.now();
    if (up() || left <= 0) { work.catch(() => { /* given up on */ }); return late(); }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ends = new Promise<T>((_, reject) => { timer = setTimeout(() => { over = true; reject(new PreviewTimeout(ms)); }, left); });
    const out = Promise.race([work, ends]).finally(() => clearTimeout(timer));
    out.catch(() => { /* as `late`: whoever waits is told, and a wait nothing waits for any more ends no process */ });
    return out;
  };
  const thenable = (v: unknown): v is Promise<unknown> => !!v && typeof (v as { then?: unknown }).then === 'function';
  /**
   * `target` with each method's promise held to the deadline, and no method called past it. (`get` and `has` are
   * the two that answer at once in some implementations, a token list's lookup and whether a chain has a node:
   * they are always asked, and held to the deadline only where they return a promise.)
   */
  const held = <T extends object>(target: T | undefined): T | undefined => target && new Proxy(target, {
    get(t, key) {
      const value = Reflect.get(t, key, t) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (key !== 'get' && key !== 'has' && up()) return late();
        const out = (value as (...a: unknown[]) => unknown).apply(t, args);
        return thenable(out) ? within(out) : out;
      };
    },
  });
  const stamped = (r: SimulationRequest): SimulationRequest => ({ ...r, until: Math.min(r.until ?? Infinity, until) });
  const sim = deps.simulator;
  const simulator: Simulator | undefined = sim && {
    simulate: r => (up() ? late() : within(sim.simulate(stamped(r)))),
    ...(sim.covers && { covers: (chainId: number) => sim.covers!(chainId) }),
    ...(sim.simulateBatch && { simulateBatch: rs => (up() ? late() : within(sim.simulateBatch!(rs.map(stamped)))) }),
    ...(sim.trace && { trace: (rs, options) => (up() ? late() : within(sim.trace!(rs.map(stamped), options))) }),
  };
  return {
    ...deps,
    until: Math.min(deps.until ?? Infinity, until),
    ...(deps.rpc && { rpc: held(deps.rpc) }),
    ...(deps.tokens && { tokens: held(deps.tokens) }),
    ...(deps.abis && { abis: held(deps.abis) }),
    ...(deps.signatures && { signatures: held(deps.signatures) }),
    ...(deps.prices && { prices: held(deps.prices) }),
    ...(deps.hyperliquid && { hyperliquid: { ...(deps.hyperliquid.mainnet && { mainnet: held(deps.hyperliquid.mainnet) }), ...(deps.hyperliquid.testnet && { testnet: held(deps.hyperliquid.testnet) }) } }),
    ...(simulator && { simulator }),
  };
}
