// Requests to a node that is refusing for load wait together.
//
// A node sheds load by refusing: 429, or 503. Every request loop in the package backs off from a refusal of its
// own (JsonRpcClient, RpcSimulator, the fork simulator's batches), and none knew of another's. One preview through
// the local EVM, against a node answering 429 to everything, made 33 requests in 10.6 seconds; sixteen previews at
// once made sixteen times that, to a node that was saying it had too many.
//
// `paced` wraps the fetch those loops are built on, and keeps how each node stands:
// - a refusal pauses the node, for as long as it asked (Retry-After) or else 250 ms, doubling with each refusal
//   in a row up to 4 seconds. Requests for it wait the pause out, whoever makes them;
// - when the pause is over, one request is out at a time; each one answered lets one more be out together (two,
//   then three: about twice as many each round trip), and past 64 there is no limit again. So a node that is
//   still refusing refuses one request, not all that were waiting, and one that allows so many a second is asked
//   about that many. A request that has waited a second for its turn behind one still unanswered goes anyway:
//   an answer that is slow in coming is not a refusal. (Time spent waiting out a pause is not that wait);
// - a pause longer than a request should wait (5 seconds: only a node that asked for it) is not waited: the
//   request is refused here, as a 429 saying how long is left, and the node isn't asked. A loop that reads
//   Retry-After then knows at once whether its time is enough.
// Nothing else is changed: what a caller does with a refusal is still its own. A node that never refuses is asked
// exactly as before.
import { BoundedMap } from './rpc.ts';

/** What was asked of a node through `paced`, as counts since it was made. */
export interface NodeCounts {
  /** Requests sent to the node. */
  sent: number;
  /** Answers that were not a refusal for load (whatever else they were: a result, an error, another status). */
  answered: number;
  /** Answers that refused for load (429, 503). */
  refused: number;
  /** Requests that got no answer (the connection failed, the request timed out or was given up on). */
  failed: number;
  /** Requests refused here without asking the node, while it had asked not to be asked. */
  held: number;
}

export interface Paced {
  /** The fetch to build the clients on. */
  fetch: typeof fetch;
  /** Counts by URL, as the URLs were given. */
  counts(): Map<string, NodeCounts>;
}

export interface PaceOptions {
  /** The pause after a first refusal that names none (250 ms); doubled for each refusal in a row. */
  firstMs?: number;
  /** The longest pause of its own making (4 s). */
  mostMs?: number;
  /** The longest pause a node's Retry-After is taken at (60 s). */
  mostAskedMs?: number;
  /** The longest pause a request waits out; past it the request is refused here (5 s). */
  waitMs?: number;
  /** How long a request waits for its turn among those let out after a refusal, before it goes anyway (1 s). */
  turnMs?: number;
}

/** After a refusal, how many requests may be out together before there is no limit again. */
const OPEN_AT = 64;

interface Standing extends NodeCounts {
  /** No request is sent before this time. */
  until: number;
  /** Refusals in a row, and when the last was counted. */
  strikes: number;
  struck: number;
  /** How many requests may be out together (no limit until the node refuses), how many are, and those waiting. */
  most: number;
  out: number;
  line: (() => void)[];
}

const urlOf = (input: unknown): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : typeof (input as { url?: unknown })?.url === 'string' ? (input as { url: string }).url : '');

/** Retry-After in milliseconds: a number of seconds, or a date. Undefined where it says neither. */
export function retryAfterMs(header: string | null | undefined, now: number = Date.now()): number | undefined {
  if (header === null || header === undefined || !header.trim()) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** `ms` from now, or the signal's reason as soon as it is aborted. */
const pause = (ms: number, signal?: AbortSignal | null): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const stop = () => { clearTimeout(timer); reject(signal!.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

/** A turn among the requests let out to `node`: true when one came back and made room, false after `ms` without. */
const turn = (node: Standing, ms: number, signal?: AbortSignal | null): Promise<boolean> => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const leave = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); const at = node.line.indexOf(go); if (at >= 0) node.line.splice(at, 1); };
  const go = () => { leave(); resolve(true); };
  const stop = () => { leave(); reject(signal!.reason); };
  const timer = setTimeout(() => { leave(); resolve(false); }, ms);
  node.line.push(go);
  signal?.addEventListener('abort', stop, { once: true });
});

export function paced(fetchImpl: typeof fetch = fetch, options: PaceOptions = {}): Paced {
  const first = options.firstMs ?? 250, most = options.mostMs ?? 4_000, mostAsked = options.mostAskedMs ?? 60_000, waitMost = options.waitMs ?? 5_000, turnMost = options.turnMs ?? 1_000;
  // (By URL. The nodes of a deployment are a few; the bound is for a caller that gives it others.)
  const nodes = new BoundedMap<string, Standing>(256);
  const standing = (url: string): Standing => {
    let node = nodes.get(url);
    if (!node) nodes.set(url, node = { sent: 0, answered: 0, refused: 0, failed: 0, held: 0, until: 0, strikes: 0, struck: 0, most: Infinity, out: 0, line: [] });
    return node;
  };
  const paced = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const node = standing(urlOf(input)), signal = init?.signal;
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      const left = node.until - Date.now();
      if (left > waitMost) {
        node.held++;
        return new Response(null, { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': String(Math.ceil(left / 1000)) } });
      }
      if (left > 0) { await pause(left, signal); continue; }
      if (node.out < node.most) break;
      // (A second without a turn, and no pause in the way: the one that is out is slow in being answered.)
      if (!(await turn(node, turnMost, signal)) && node.until <= Date.now()) break;
    }
    const sent = Date.now();
    node.sent++;
    node.out++;
    try {
      const res = await fetchImpl(input, init);
      if (res.status === 429 || res.status === 503) {
        node.refused++;
        // A refusal in a row is one of a request sent since the last was counted: those that were out together
        // when the node began refusing are one refusal, not several.
        if (sent >= node.struck) { node.strikes++; node.struck = Date.now(); }
        node.most = 1;
        const asked = retryAfterMs(res.headers?.get?.('retry-after'));
        // (Its own pauses are spread by a quarter either way, as callers' are.)
        const length = asked !== undefined ? Math.min(asked, mostAsked) : Math.min(first * 2 ** (node.strikes - 1), most) * (0.75 + Math.random() / 2);
        node.until = Math.max(node.until, Date.now() + length);
        // Those in line wait the pause out as everyone does, and line up again after it. Left in line, the time
        // each had waited for a turn went on counting through pause after pause, and when it was up they went
        // "anyway", together: seven at once, to a node that had refused every request for a second.
        for (const go of [...node.line]) go();
      } else {
        node.answered++;
        if (sent >= node.struck) {
          node.strikes = 0;
          if (node.most < Infinity && ++node.most > OPEN_AT) node.most = Infinity;
        }
      }
      return res;
    } catch (e) {
      node.failed++;
      throw e;
    } finally {
      node.out--;
      // Whoever there is room for now. (Each looks again at how the node stands before it goes.)
      for (let room = Math.max(1, node.most - node.out); room > 0 && node.line.length; room--) node.line[0]();
    }
  };
  return {
    fetch: paced as typeof fetch,
    counts: () => new Map([...nodes].map(([url, n]) => [url, { sent: n.sent, answered: n.answered, refused: n.refused, failed: n.failed, held: n.held }])),
  };
}
