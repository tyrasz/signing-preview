// What the server can say of the requests it answered: a record of each (ServerOptions.onRequest) and counts of them
// (RequestMetrics, served at GET /v1/metrics). Neither holds a word of a request: no address, amount, origin, message
// or name, and nothing of who sent it. A previewer is shown what its callers are about to sign. What it keeps of that
// is how many there were, of what kinds, and how they went.
import { CHAINS } from './chains.ts';
import type { Preview } from './types.ts';

/** The routes the server has. A request's path is not kept: one that matched none of them is `other`. */
export type RequestRoute = 'preview' | 'replay' | 'health' | 'ready' | 'openapi' | 'metrics' | 'samples' | 'demo' | 'preflight' | 'other';

/**
 * What a preview was, as kinds. Every value is one of a set this previewer has (a method it previews, a chain it
 * knows, a decoder's name, a warning's code): where the request's own word would be the value, it is `other`.
 */
export interface PreviewFacts {
  /** The request's method, when it is one that is previewed (eth_sendTransaction, eth_signTypedData_v4, …); else `other`. */
  method: string;
  kind: Preview['kind'];
  /** A supported chain's ID ("1", "42161", …), `hypercore` or `hypercore-testnet`; `other` for a chain not known here, `none` where the preview names none. */
  chain: string;
  attention: Preview['attention'];
  decoding: Preview['decoding']['status'];
  decoder: string;
  /** How the simulation went; absent when there was none. */
  simulation?: 'success' | 'reverted' | 'unavailable';
  /** The warnings' codes, in the preview's order (at most 32). */
  warnings: string[];
  /** A batch's calls, or a permission request's permissions: how many. */
  calls?: number;
  /** The preview was on a past block (PreviewContext.block). */
  past?: true;
  /** A trace was asked for. */
  trace?: true;
}

/** One request, as it was answered. */
export interface RequestLogEntry {
  /** When it arrived (ISO 8601, UTC). */
  time: string;
  /** An ID of the server's making, which the answer carries as its `x-request-id` header: what a caller can quote. */
  id: string;
  route: RequestRoute;
  httpMethod: 'GET' | 'POST' | 'OPTIONS' | 'HEAD' | 'OTHER';
  /** The answer's status; 0 when the caller went away before one was sent. */
  status: number;
  /** The error's code, when the answer was an error (INVALID_REQUEST, TIMEOUT, INTERNAL, …). */
  code?: string;
  /** Milliseconds from its arrival to the end of its answer, or to the caller's going away. */
  durationMs: number;
  /** Bytes of the request's body that were read, and of the answer's body. */
  requestBytes: number;
  responseBytes: number;
  /** The caller went away before the answer was complete. */
  aborted?: true;
  /** For a preview that was made (a replay's too): what it was. */
  preview?: PreviewFacts;
  /**
   * For `500 INTERNAL`: the error's kind and where it was thrown, as places in this package's code. Its message is
   * not here, since a message can quote the request: ServerOptions.onError is handed the error itself.
   */
  error?: { name: string; at: string[] };
}

const METHODS = new Set(['eth_sendTransaction', 'eth_signTransaction', 'wallet_sendCalls', 'eth_signTypedData', 'eth_signTypedData_v3', 'eth_signTypedData_v4',
  'wallet_requestExecutionPermissions', 'personal_sign', 'eth_sign']);
/** A warning's code, as this previewer writes them, and a decoder's name (a Hyperliquid action's has the action's name in it: hyperliquid_usdSend). */
const OWN_WORD = /^[a-z][a-z0-9_]{0,63}$/;
const DECODER = /^[a-z][A-Za-z0-9_]{0,63}$/;
const KINDS = new Set(['transaction', 'batch', 'typed_data', 'message', 'unsupported']);
const ATTENTION = new Set(['none', 'info', 'caution', 'danger']);
const DECODING = new Set(['full', 'partial', 'opaque']);
const SIMULATION = new Set(['success', 'reverted', 'unavailable']);
const own = <T extends string>(set: Set<string>, value: unknown, otherwise: T): T => (typeof value === 'string' && set.has(value) ? value as T : otherwise);

function chainOf(network: Preview['network']): string {
  if (!network) return 'none';
  if (network.kind === 'hypercore') return network.testnet ? 'hypercore-testnet' : 'hypercore';
  return typeof network.chainId === 'number' && Object.hasOwn(CHAINS, network.chainId) ? String(network.chainId) : 'other';
}

/** What a preview was, as kinds (PreviewFacts). `asked`: what of its context is a kind too. */
export function previewFacts(preview: Preview, asked: { past?: boolean; trace?: boolean } = {}): PreviewFacts {
  const warnings = Array.isArray(preview.warnings) ? preview.warnings.slice(0, 32).map(w => (typeof w?.code === 'string' && OWN_WORD.test(w.code) ? w.code : 'other')) : [];
  const decoder = preview.decoding?.decoder;
  return {
    method: own(METHODS, preview.method, 'other'),
    kind: own<Preview['kind']>(KINDS, preview.kind, 'unsupported'),
    chain: chainOf(preview.network),
    attention: own<Preview['attention']>(ATTENTION, preview.attention, 'none'),
    decoding: own<Preview['decoding']['status']>(DECODING, preview.decoding?.status, 'opaque'),
    decoder: typeof decoder === 'string' && DECODER.test(decoder) ? decoder : 'other',
    ...(preview.simulation && { simulation: own<NonNullable<PreviewFacts['simulation']>>(SIMULATION, preview.simulation.status, 'unavailable') }),
    warnings,
    ...(Array.isArray(preview.calls) && { calls: preview.calls.length }),
    ...(asked.past && { past: true as const }),
    ...(asked.trace && { trace: true as const }),
  };
}

/** What an error was, without what it said: its kind, and the first places of its stack that are in code (`root`: a path to leave off them). */
export function errorPlace(error: unknown, root?: string): { name: string; at: string[] } {
  const name = error instanceof Error && /^[A-Za-z_$][\w$.]{0,63}$/.test(error.name) ? error.name : error instanceof Error ? 'Error' : typeof error;
  const stack = error instanceof Error && typeof error.stack === 'string' ? error.stack : '';
  // (A stack begins with the message, which can run over lines of its own: the frames are the lines that say where.)
  const at = stack.split('\n').map(l => /^\s+at (.{1,300})$/.exec(l)?.[1]).filter((l): l is string => !!l).slice(0, 6)
    .map(l => (root ? l.split(root).join('') : l).replace(/file:\/\//g, ''));
  return { name, at };
}

/** Upper bounds of the duration histogram's buckets, in seconds: a decoded preview is milliseconds, a simulated one a second or two, a replay up to its two minutes. */
const BUCKETS = [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120];
/** The most values a label may take here. Each is one of a fixed set already; this bounds what a set that grew wouldn't. */
const MOST = 512;

const escape = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labels = (pairs: Record<string, string | undefined>) => {
  const kept = Object.entries(pairs).filter((p): p is [string, string] => p[1] !== undefined);
  return kept.length ? `{${kept.map(([k, v]) => `${k}="${escape(v)}"`).join(',')}}` : '';
};

/**
 * Counts of the requests answered, kept in memory since the server started: how many by route, status and error
 * code, how long previews and replays took, and for previews how many of each kind, chain, attention level, decoding and simulation
 * outcome, and how often each warning was given. Counted from RequestLogEntry, so nothing of a request is in them.
 */
export class RequestMetrics {
  /** When counting began (ms since the epoch). */
  readonly since = Date.now();
  private readonly requests = new Map<string, { route: string; status: string; code?: string; n: number }>();
  private readonly durations = new Map<string, { buckets: number[]; sum: number; count: number }>();
  private readonly previews = new Map<string, { kind: string; chain: string; n: number }>();
  private readonly attention = new Map<string, number>();
  private readonly decoding = new Map<string, number>();
  private readonly simulation = new Map<string, number>();
  private readonly warnings = new Map<string, number>();
  private aborted = 0;
  private bytesIn = 0;
  private bytesOut = 0;

  /** Counts one answered request. */
  record(entry: RequestLogEntry): void {
    const route = String(entry.route), status = String(entry.status);
    const key = `${route} ${status} ${entry.code ?? ''}`;
    const r = this.requests.get(key) ?? (this.requests.size < MOST ? { route, status, ...(entry.code !== undefined && { code: entry.code }), n: 0 } : undefined);
    if (r) { r.n++; this.requests.set(key, r); }
    // (Timed: the two routes that do work. The others answer from memory or a file, in a millisecond.)
    let d = this.durations.get(route);
    if (!d && (route === 'preview' || route === 'replay')) this.durations.set(route, d = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 });
    if (d && Number.isFinite(entry.durationMs) && entry.durationMs >= 0) {
      const seconds = entry.durationMs / 1000;
      for (let i = 0; i < BUCKETS.length; i++) if (seconds <= BUCKETS[i]!) d.buckets[i]!++;
      d.sum += seconds; d.count++;
    }
    if (entry.aborted) this.aborted++;
    if (entry.requestBytes > 0) this.bytesIn += entry.requestBytes;
    if (entry.responseBytes > 0) this.bytesOut += entry.responseBytes;
    // (A replay's preview is of what was mined, at whatever attention it had then: counted as a request, not here.)
    const p = entry.route === 'preview' ? entry.preview : undefined;
    if (!p) return;
    const pk = `${p.kind} ${p.chain}`;
    const pv = this.previews.get(pk) ?? (this.previews.size < MOST ? { kind: p.kind, chain: p.chain, n: 0 } : undefined);
    if (pv) { pv.n++; this.previews.set(pk, pv); }
    const bump = (map: Map<string, number>, value: string) => {
      const k = map.has(value) || map.size < MOST ? value : 'other';
      map.set(k, (map.get(k) ?? 0) + 1);
    };
    bump(this.attention, p.attention);
    bump(this.decoding, p.decoding);
    bump(this.simulation, p.simulation ?? 'none');
    for (const code of p.warnings) bump(this.warnings, code);
  }

  /**
   * The counts in Prometheus's text format (version 0.0.4), which OpenMetrics readers take too.
   * `now`: the requests being answered at this moment, the previews and replays among them being worked on, and
   * those waiting their turn, which only the server knows; and what has been asked of each chain's node (`nodes`).
   */
  text(now: { inFlight?: number; working?: number; waiting?: number; nodes?: Record<string, { answered: number; refused: number; failed: number; held: number }> } = {}): string {
    const out: string[] = [];
    const family = (name: string, type: 'counter' | 'gauge' | 'histogram', help: string, lines: string[]) => {
      if (lines.length) out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines);
    };
    const n = (v: number) => (Number.isInteger(v) ? String(v) : String(Number(v.toFixed(6))));
    family('signing_preview_requests_total', 'counter', 'Requests answered, by route, status (0: the caller went away before one was sent) and error code.',
      [...this.requests.values()].map(r => `signing_preview_requests_total${labels({ route: r.route, status: r.status, code: r.code })} ${r.n}`));
    family('signing_preview_request_duration_seconds', 'histogram', 'Time from the arrival of a preview or replay request to the end of its answer.',
      [...this.durations].flatMap(([route, d]) => [
        ...BUCKETS.map((le, i) => `signing_preview_request_duration_seconds_bucket${labels({ route, le: String(le) })} ${d.buckets[i]}`),
        `signing_preview_request_duration_seconds_bucket${labels({ route, le: '+Inf' })} ${d.count}`,
        `signing_preview_request_duration_seconds_sum${labels({ route })} ${n(d.sum)}`,
        `signing_preview_request_duration_seconds_count${labels({ route })} ${d.count}`,
      ]));
    family('signing_preview_requests_aborted_total', 'counter', 'Requests whose caller went away before the answer was complete.', [`signing_preview_requests_aborted_total ${this.aborted}`]);
    family('signing_preview_request_bytes_total', 'counter', 'Bytes of request bodies read.', [`signing_preview_request_bytes_total ${this.bytesIn}`]);
    family('signing_preview_response_bytes_total', 'counter', 'Bytes of answers\' bodies written.', [`signing_preview_response_bytes_total ${this.bytesOut}`]);
    if (now.inFlight !== undefined) family('signing_preview_requests_in_flight', 'gauge', 'Requests being answered now.', [`signing_preview_requests_in_flight ${now.inFlight}`]);
    if (now.working !== undefined) family('signing_preview_requests_working', 'gauge', 'Previews and replays being worked on now.', [`signing_preview_requests_working ${now.working}`]);
    if (now.waiting !== undefined) family('signing_preview_requests_waiting', 'gauge', 'Previews and replays waiting their turn now.', [`signing_preview_requests_waiting ${now.waiting}`]);
    family('signing_preview_previews_total', 'counter', 'Previews made, by kind and chain.',
      [...this.previews.values()].map(p => `signing_preview_previews_total${labels({ kind: p.kind, chain: p.chain })} ${p.n}`));
    const counted = (name: string, label: string, help: string, map: Map<string, number>) =>
      family(name, 'counter', help, [...map].map(([value, count]) => `${name}${labels({ [label]: value })} ${count}`));
    counted('signing_preview_preview_attention_total', 'attention', 'Previews made, by their attention level.', this.attention);
    counted('signing_preview_preview_decoding_total', 'status', 'Previews made, by how much of the request was decoded.', this.decoding);
    counted('signing_preview_preview_simulation_total', 'status', 'Previews made, by how their simulation went (none: there was none).', this.simulation);
    counted('signing_preview_preview_warnings_total', 'code', 'Warnings given in previews, by code.', this.warnings);
    // What was asked of each chain's node (src/node-pace.ts): a node that refuses or doesn't answer is what a slow
    // or unsimulated preview is most often made of, and nothing of the server's said so.
    family('signing_preview_node_requests_total', 'counter', 'Requests to each chain\'s node, by outcome: answered, refused (429 or 503), failed (no answer), held (not sent while the node asked not to be asked).',
      Object.entries(now.nodes ?? {}).flatMap(([chain, c]) => (['answered', 'refused', 'failed', 'held'] as const)
        .map(outcome => `signing_preview_node_requests_total${labels({ chain, outcome })} ${c[outcome]}`)));
    family('signing_preview_start_time_seconds', 'gauge', 'When counting began, in seconds since the epoch.', [`signing_preview_start_time_seconds ${n(this.since / 1000)}`]);
    return `${out.join('\n')}\n`;
  }
}
