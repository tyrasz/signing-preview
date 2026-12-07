import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewRequest } from './preview.ts';
import { deadline, DEADLINE_GRACE_MS, PreviewTimeout } from './deadline.ts';
import { ReplayError, replayTransaction } from './replay.ts';
import { RequestError } from './evm/transaction.ts';
import { CHAINS, chainName, EVM_RPCS, StaticTokenRegistry } from './chains.ts';
import { chainChecked, type CheckedFetch } from './node-chain.ts';
import { paced, type NodeCounts, type Paced, type PaceOptions } from './node-pace.ts';
import { HttpHyperliquidInfo, INFO_URLS } from './hyperliquid/info.ts';
import { RpcSimulator } from './simulation.ts';
import { ForkSimulator } from './fork-simulator.ts';
import type { Dependencies, PreviewContext, SimulationRequest, TokenRegistry } from './types.ts';
import { KINETIQ } from './evm/kinetiq.ts';
import { HYPERLEND } from './evm/hyperlend.ts';
import { JsonRpcClient } from './rpc.ts';
import { ChainedPrices, ChainlinkPrices, HyperliquidPrices } from './prices.ts';
import { ChainedTokenRegistry, OnchainTokenRegistry, TokenListRegistry } from './tokens.ts';
import { errorPlace, previewFacts, RequestMetrics, type PreviewFacts, type RequestLogEntry, type RequestRoute } from './request-log.ts';
import { ChainedSignatures, ContractAbiResolver, EtherscanAbiSource, FourByteSignatures, OpenChainSignatures, SourcifyAbiSource, type AbiSource } from './abi.ts';

/** The package root, where demo/ and openapi.json live: one level above src/, three above dist/lib/src/. */
const ROOT = [new URL('..', import.meta.url), new URL('../../..', import.meta.url)].map(u => fileURLToPath(u))
  .find(p => existsSync(join(p, 'openapi.json'))) ?? fileURLToPath(new URL('..', import.meta.url));
let openapi: string | undefined;
/** The OpenAPI 3.1 document for this server (openapi.json in the package). */
export function openApiDocument(): Record<string, unknown> {
  openapi ??= readFileSync(join(ROOT, 'openapi.json'), 'utf8');
  return JSON.parse(openapi);
}
let version: string | undefined;
/** This package's version, as its package.json has it ("unknown" where that can't be read). */
export function packageVersion(): string {
  if (version === undefined) {
    try { const v = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version?: unknown }).version; version = typeof v === 'string' && v ? v : 'unknown'; }
    catch { version = 'unknown'; }
  }
  return version;
}
/**
 * The most a request's body may be. The largest transaction a node takes is 128 kB (four 32 kB slots of its pool;
 * 131,072 bytes is also the most initcode a creation may have under Amsterdam's rules), which is 262 kB as the hex of a
 * request: this holds one with its context. (It was 256 kB, which such a transaction was a few hundred bytes over.)
 */
const MAX_BODY = 320 * 1024;
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json' };

export interface ServerOptions {
  deps: Dependencies;
  /** Value of Access-Control-Allow-Origin. "*" lets any wallet, extension or web app call the API. */
  corsOrigin?: string;
  /** Sample requests served at /v1/samples (demo only). */
  samples?: () => unknown;
  /** Serve the demo page and browser bundles. */
  serveDemo?: boolean;
  /** What the demo page says its previews are made from (served at /demo/config.json). Default "mock". */
  demoData?: 'mock' | 'live';
  /**
   * More for `GET /v1/health` to say, beside `status: "ok"`: what its previews are made from, and how each chain's
   * node stands (the command says `{ data, nodes }`: src/cli.ts). It is as open as the other routes.
   */
  health?: () => Record<string, unknown>;
  /**
   * Why the server shouldn't be sent requests now, for `GET /v1/ready` to answer by status: nothing (200), or the
   * reasons (503), given what the check asks (its query: ReadyAsked). The command's is `readiness` below. Without
   * it the server is ready while it listens, and of what a check asks it says what it was built with: `demoData`
   * for the data (where that is given), and for each chain whether `deps` have a node for it.
   */
  ready?: (asked: ReadyAsked) => NotReady[] | Promise<NotReady[]>;
  /**
   * How long a preview may take (ms; default PREVIEW_TIMEOUT_MS, 0 for no limit): when it is up, the preview says
   * what it has (previewRequest's `timeoutMs`), and one that still can't is answered `504 TIMEOUT`. A preview on a
   * past block (context.block), whose state is fetched as the transaction runs, has `replayTimeoutMs`, as has
   * /v1/replay (default REPLAY_TIMEOUT_MS), which is answered `504 TIMEOUT` when it is up.
   */
  previewTimeoutMs?: number;
  replayTimeoutMs?: number;
  /**
   * Called once for each request, when its answer has ended (or its caller has gone away): the route, the status and
   * error code, how long it took, and for a preview what kind it was and how it went (RequestLogEntry). Nothing of
   * the request is in it: no address, amount, origin or message, and not the caller's address either. What it throws
   * is dropped.
   */
  onRequest?: (entry: RequestLogEntry) => void;
  /**
   * Called with what was thrown when a request is answered `500 INTERNAL`, and the ID and route of that request.
   * Unlike `onRequest`'s record, an error's message can quote the request it was thrown over: keep it accordingly.
   */
  onError?: (error: unknown, request: { id: string; route: RequestRoute }) => void;
  /**
   * Keep counts of the requests answered and serve them at `GET /v1/metrics` in Prometheus's text format
   * (RequestMetrics). Off by default: the route is open to whoever can reach the server, as every route is.
   */
  metrics?: boolean;
  /**
   * What was asked of each chain's node, for the metrics to say (`signing_preview_node_requests_total`): requests
   * sent, refused for load, left unanswered, and held back while the node asked not to be asked. By chain ID
   * (liveSetup's `upstream`).
   */
  upstream?: () => Record<string, NodeCounts>;
  /**
   * How long a request has to arrive, its body with it (ms; default RECEIVE_TIMEOUT_MS, 0 for Node's own limits: a
   * minute for the headers, five for the whole). One whose body is still on its way then is answered
   * `408 REQUEST_TIMEOUT` and its connection closed: a body begun and never finished held its connection, and what
   * had arrived of it, for five minutes.
   */
  receiveTimeoutMs?: number;
  /**
   * How many previews and replays are worked on at once (default MAX_CONCURRENT; 0 for no limit). As many again wait
   * their turn, for at most `busyWaitMs` (default BUSY_WAIT_MS); one that gets none is answered `503 BUSY` with
   * `retry-after`. Everything is computed on the one thread, so each request worked on is time the others, and the
   * health check, wait for.
   */
  maxConcurrent?: number;
  busyWaitMs?: number;
  /**
   * The names the server answers to: a request whose `Host` header names another is answered `403 FORBIDDEN_HOST`
   * (each a host name or address as a header has it, without the port: "localhost", "127.0.0.1", "[::1]",
   * "preview.example"). Unset, any is answered. A server that only its own machine can reach is still reached by the
   * pages that machine's browser opens, and one whose name is made to resolve to 127.0.0.1 (DNS rebinding) has the
   * server's own origin in the browser's eyes: its `Host` header is the one thing that still says otherwise. The
   * command sets it to the loopback names when it listens on loopback only (src/cli.ts).
   */
  allowedHosts?: string[];
}
export { RequestMetrics, previewFacts, type PreviewFacts, type RequestLogEntry, type RequestRoute };
export { paced, type NodeCounts, type Paced, type PaceOptions };
/** How long a preview may take unless the server is told otherwise: most are ready within two seconds. */
export const PREVIEW_TIMEOUT_MS = 30_000;
/** ...and a replay, or a preview on a past block. */
export const REPLAY_TIMEOUT_MS = 120_000;
/** How long a request has to arrive unless the server is told otherwise: one of 320 kB arrives in well under a second. */
export const RECEIVE_TIMEOUT_MS = 15_000;
/**
 * How many previews and replays are worked on at once unless the server is told otherwise. Measured with previews of
 * a looping call on the local EVM, which gives the thread up every 20 ms: with no limit the health check's answer
 * took 1 ms with none, 0.4 s behind 10, 0.8 s behind 20 and 17 s behind 40; with this one, 0.6 s behind the same 40.
 */
export const MAX_CONCURRENT = 16;
/** ...and how long one more waits for its turn before it is answered `503 BUSY`. */
export const BUSY_WAIT_MS = 5_000;
/** The names a server on loopback answers to (ServerOptions.allowedHosts). */
export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The previews and replays worked on at once, and the line behind them (ServerOptions.maxConcurrent). A turn is
 * taken once the request has been read and found well-formed, and ended when its work has, which for one given up on
 * (its time up, its caller gone) is when the work has stopped and not when the answer was sent.
 */
class Turns {
  working = 0;
  private readonly line: { go: (end: (() => void) | undefined) => void }[] = [];
  private readonly most: number;
  private readonly waitMs: number;
  constructor(most: number, waitMs: number) { this.most = most; this.waitMs = waitMs; }
  get waiting(): number { return this.line.length; }
  /** A turn, as the function that ends it; undefined where none came in time, the line is full, or the caller went. */
  take(gone: AbortSignal): Promise<(() => void) | undefined> {
    if (!(this.most > 0)) return Promise.resolve(() => { /* no limit: nothing to end */ });
    if (gone.aborted) return Promise.resolve(undefined);
    if (this.working < this.most) { this.working++; return Promise.resolve(this.turn()); }
    if (this.line.length >= this.most || !(this.waitMs > 0)) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const entry = { go: (end: (() => void) | undefined) => { clearTimeout(timer); gone.removeEventListener('abort', leave); resolve(end); } };
      const leave = () => { const i = this.line.indexOf(entry); if (i >= 0) this.line.splice(i, 1); entry.go(undefined); };
      const timer = setTimeout(leave, this.waitMs);
      gone.addEventListener('abort', leave, { once: true });
      this.line.push(entry);
    });
  }
  private turn(): () => void {
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      // (The turn passes to the first in line, so the count of those working stays as it is.)
      const next = this.line.shift();
      if (next) next.go(this.turn()); else this.working--;
    };
  }
}
/** `503`: the request was not previewed, as with a time that is up. `retry-after` is a second: most previews take less than two. */
const busy = (res: ServerResponse) => {
  res.setHeader('retry-after', '1');
  return json(res, 503, { error: { code: 'BUSY', message: 'The server is working on as many requests as it takes at once, and this one\'s turn didn\'t come. The request was not checked: ask again shortly.' } });
};

/** What is known of a request so far, for its record (RequestLogEntry). */
interface Seen { route: RequestRoute; code?: string; requestBytes: number; responseBytes: number; preview?: PreviewFacts; error?: { name: string; at: string[] } }
const seen = new WeakMap<ServerResponse, Seen>();
/** A request's record, to add to (a throwaway one for a response that isn't the server's own). */
const note = (res: ServerResponse): Seen => seen.get(res) ?? { route: 'other', requestBytes: 0, responseBytes: 0 };
const HTTP_METHODS = new Set(['GET', 'POST', 'OPTIONS', 'HEAD']);

/**
 * What a readiness check asks for (the query of `GET /v1/ready`): the data previews must be made from, and chains
 * whose node must have said it is on that chain. Nothing asked: only that the server is not stopping.
 */
export interface ReadyAsked { data?: 'live' | 'mock'; chains?: number[] }
/** One reason a server is not ready. `code`: stopping, data, no_node, node_unchecked, node_unreachable, node_wrong_chain. */
export interface NotReady { code: string; message: string; chainId?: number }

const STOPPING: NotReady = { code: 'stopping', message: 'The server was asked to stop: it finishes the requests it has, and should be sent no more.' };

/**
 * Whether a server should be sent requests, as ServerOptions.ready takes it: from what its previews are made of
 * (`data`), how each chain's node stands (`nodes`: liveSetup's), and whether it was asked to stop (`stopping`).
 *
 * It is ready unless it is stopping, or the check asks for what it isn't: other data than it answers with (a
 * deployment started without SIGNING_PREVIEW_MODE=live answers every request from mock data, and says "ok"), or a
 * chain whose node hasn't said it is on that chain (none configured, not asked yet, not answering when asked, or
 * on another chain). A node that answered once is `ok` from then on: this is whether the server was set up to
 * read the chain, not whether the node answers now. (A node's passing failure is every instance's at once, and a
 * check that failed on it would take them all out together; the previews say what they couldn't read.)
 *
 * A node that hasn't answered is asked again from here, `askAgainMs` apart at most (5 s): a server kept out of
 * rotation is sent no previews, and it was a preview that asked again.
 */
export function readiness(of: { data?: 'live' | 'mock'; nodes?: Pick<CheckedFetch, 'states' | 'check'>; stopping?: () => boolean; askAgainMs?: number }): (asked: ReadyAsked) => NotReady[] {
  let askedAt = -Infinity;
  const named = (chainId: number) => (CHAINS[chainId] ? `${chainName(chainId)} (chain ${chainId})` : `chain ${chainId}`);
  return asked => {
    const why: NotReady[] = [];
    if (of.stopping?.()) why.push(STOPPING);
    if (asked.data !== undefined && asked.data !== of.data) why.push({ code: 'data', message: of.data ? `The check asks for ${asked.data} data, and this server answers with ${of.data} data.` : `The check asks for ${asked.data} data, and this server doesn't say what its previews are made from.` });
    const states = of.nodes?.states() ?? {};
    let again = false;
    for (const chainId of asked.chains ?? []) {
      const state = states[chainId];
      if (state === 'ok') continue;
      if (state === undefined) why.push({ code: 'no_node', chainId, message: `No node is configured for ${named(chainId)}.` });
      else if (state === 'wrong_chain') why.push({ code: 'node_wrong_chain', chainId, message: `The node configured for ${named(chainId)} says it is on another chain: nothing is read from it.` });
      else {
        again = true;
        why.push({ code: `node_${state}`, chainId, message: state === 'unchecked' ? `The node for ${named(chainId)} hasn't been asked which chain it is on yet.` : `The node for ${named(chainId)} didn't say which chain it is on when last asked.` });
      }
    }
    if (again && of.nodes && Date.now() - askedAt >= (of.askAgainMs ?? 5_000)) {
      askedAt = Date.now();
      void of.nodes.check().catch(() => { /* how each stands is read from states() */ });
    }
    return why;
  };
}

/**
 * What the query of `GET /v1/ready` asks, or what is wrong with it. A check that is mistyped is refused, not
 * passed: "?data=Live" read as nothing asked would answer 200 for a server on mock data.
 */
function readyAsked(url: URL): ReadyAsked | string {
  const asked: ReadyAsked = {}, given = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (key !== 'data' && key !== 'chains') return 'The check takes "data" (live or mock) and "chains" (chain IDs, separated by commas), and nothing else';
    if (given.has(key)) return `"${key}" is given twice`;
    given.add(key);
    if (key === 'data') {
      if (value !== 'live' && value !== 'mock') return '"data" must be "live" or "mock"';
      asked.data = value;
    } else {
      const ids = value.split(',');
      if (ids.length > 32 || !ids.every(id => /^[1-9]\d{0,14}$/.test(id))) return '"chains" must be chain IDs separated by commas, 32 at most';
      asked.chains = [...new Set(ids.map(Number))];
    }
  }
  return asked;
}

/** A readiness check's answer from a server that wasn't given one (ServerOptions.ready): by what it was built with. */
function readyAsBuilt(options: ServerOptions, asked: ReadyAsked): NotReady[] {
  const states = Object.fromEntries((asked.chains ?? []).filter(id => options.deps.rpc?.has(id)).map(id => [id, 'ok' as const]));
  return readiness({ data: options.demoData, nodes: { states: () => states, check: async () => [] } })(asked);
}

export function createPreviewServer(options: ServerOptions) {
  // (Set as a header on every answer: a value a header can't hold, a trailing carriage return from a file of
  // variables say, threw there, outside any request's own handling, and ended the process at its first request.)
  const cors = (options.corsOrigin ?? '*').trim();
  if (!/^[\x21-\x7e]+$/.test(cors)) throw new Error('corsOrigin must be "*" or one origin (https://app.example), with no spaces or other characters a header can\'t hold');
  const metrics = options.metrics ? new RequestMetrics() : undefined;
  const receiveMs = options.receiveTimeoutMs ?? RECEIVE_TIMEOUT_MS;
  const turns = new Turns(options.maxConcurrent ?? MAX_CONCURRENT, options.busyWaitMs ?? BUSY_WAIT_MS);
  // (Compared as a header has them: lower case, no port, no dot after the name.)
  const hosts = options.allowedHosts?.length ? new Set(options.allowedHosts.map(h => h.trim().toLowerCase())) : undefined;
  let inFlight = 0;
  // A request that isn't read here (a GET's body, one to no route) has Node's limits, set to the same: the headers
  // within the time, the whole within twice it, looked at often enough to hold either to a few seconds.
  const within = receiveMs > 0 && Number.isFinite(receiveMs) ? { headersTimeout: receiveMs, requestTimeout: 2 * receiveMs, connectionsCheckingInterval: Math.min(30_000, Math.max(1_000, Math.round(receiveMs / 3))) } : {};
  const server = createServer(within, async (req, res) => {
    const arrived = Date.now(), started = performance.now(), id = randomUUID();
    const s: Seen = { route: 'other', requestBytes: 0, responseBytes: 0 };
    seen.set(res, s);
    inFlight++;
    // 'close' comes once, after the answer's end or when the connection went first.
    res.once('close', () => {
      inFlight--;
      if (!metrics && !options.onRequest) return;
      const entry: RequestLogEntry = {
        time: new Date(arrived).toISOString(), id, route: s.route, httpMethod: HTTP_METHODS.has(req.method ?? '') ? req.method as RequestLogEntry['httpMethod'] : 'OTHER',
        status: res.headersSent ? res.statusCode : 0, ...(s.code !== undefined && { code: s.code }), durationMs: Math.round((performance.now() - started) * 10) / 10,
        requestBytes: s.requestBytes, responseBytes: s.responseBytes, ...(!res.writableFinished && { aborted: true as const }), ...(s.preview && { preview: s.preview }), ...(s.error && { error: s.error }),
      };
      metrics?.record(entry);
      try { options.onRequest?.(entry); } catch { /* a log that fails is not the request's failure */ }
    });
    const at = (route: RequestRoute) => { s.route = route; return true; };
    res.setHeader('x-request-id', id);
    res.setHeader('access-control-allow-origin', cors);
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-expose-headers', 'x-request-id, retry-after');
    res.setHeader('access-control-max-age', '600');
    // (No answer here is to be read as another type than the one it says: a browser guesses otherwise.)
    res.setHeader('x-content-type-options', 'nosniff');
    try {
      if (hosts && !hosts.has(hostName(req.headers.host))) return json(res, 403, { error: { code: 'FORBIDDEN_HOST', message: 'This server doesn\'t answer to the name in the request\'s Host header. Whoever runs it sets the names it answers to (ALLOWED_HOSTS).' } });
      // (A target that is no path, "//" or "/\", was the server's error, a 500, where the URL was read.)
      let url: URL;
      try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { return json(res, 400, { error: { code: 'INVALID_REQUEST', message: 'The request\'s target is not a path' } }); }
      if (req.method === 'OPTIONS' && at('preflight')) return void res.writeHead(204).end();
      if (req.method === 'GET' && url.pathname === '/v1/health' && at('health')) return json(res, 200, { ...options.health?.(), status: 'ok' });
      if (req.method === 'GET' && url.pathname === '/v1/ready' && at('ready')) {
        const asked = readyAsked(url);
        if (typeof asked === 'string') return json(res, 400, { error: { code: 'INVALID_REQUEST', message: asked } });
        // (A server that no longer listens is stopping, whoever stopped it; without `ready`, see ServerOptions.)
        const own = options.ready ? await options.ready(asked) : readyAsBuilt(options, asked);
        const why = [...(server.listening || own.some(w => w.code === 'stopping') ? [] : [STOPPING]), ...own];
        res.setHeader('cache-control', 'no-store');
        if (!why.length) return json(res, 200, { status: 'ready' });
        return json(res, 503, { status: 'not_ready', why, error: { code: 'NOT_READY', message: `Not ready: ${why.map(w => w.message).join(' ')}` } });
      }
      if (req.method === 'GET' && url.pathname === '/v1/openapi.json' && at('openapi')) return json(res, 200, openApiDocument());
      if (req.method === 'GET' && url.pathname === '/v1/metrics' && metrics && at('metrics')) return text(res, 200, metrics.text({ inFlight, working: turns.working, waiting: turns.waiting, nodes: options.upstream?.() }), 'text/plain; version=0.0.4; charset=utf-8');
      if (req.method === 'POST' && url.pathname === '/v1/preview' && at('preview')) return await handlePreview(req, res, options.deps, { latest: options.previewTimeoutMs ?? PREVIEW_TIMEOUT_MS, past: options.replayTimeoutMs ?? REPLAY_TIMEOUT_MS, receive: receiveMs }, turns);
      if (req.method === 'POST' && url.pathname === '/v1/replay' && at('replay')) return await handleReplay(req, res, options.deps, { replay: options.replayTimeoutMs ?? REPLAY_TIMEOUT_MS, receive: receiveMs }, turns);
      if (req.method === 'GET' && url.pathname === '/v1/samples' && options.samples && at('samples')) return json(res, 200, options.samples());
      if (req.method === 'GET' && options.serveDemo && url.pathname === '/demo/config.json' && at('demo')) return json(res, 200, { data: options.demoData ?? 'mock' });
      if (req.method === 'GET' && options.serveDemo && (!/^\/($|demo\/|dist\/)/.test(url.pathname) || at('demo'))) return await serveStatic(url.pathname, res);
      return json(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    } catch (error) {
      s.error = errorPlace(error, ROOT);
      try { options.onError?.(error, { id, route: s.route }); } catch { /* as above */ }
      // (What went wrong is the operator's to read, in onError and the request's record: an error's text can say
      // what the server is configured with, and a caller is told which request to ask about.)
      if (!res.headersSent) json(res, 500, { error: { code: 'INTERNAL', message: `Internal error (request ${id})` } });
    }
  });
  return server;
}

/**
 * The host a `Host` header names, as ServerOptions.allowedHosts has them: lower case, without the port or a dot
 * after the name ("LOCALHOST.:8787" is "localhost", "[::1]:8787" is "[::1]").
 */
const hostName = (header: string | undefined): string => (header ?? '').trim().toLowerCase().replace(/:\d*$/, '').replace(/\.$/, '');
/**
 * Whether a body is said to be JSON: `application/json`, with parameters or without. (It was any type with those
 * words in it, and `text/plain;charset=application/json` is one a page of any origin may send without the browser
 * asking the server first: CORS_ORIGIN then kept the answer from the page and not the request from the server.)
 */
const saysJson = (req: IncomingMessage): boolean => /^\s*application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '');

async function handlePreview(req: IncomingMessage, res: ServerResponse, deps: Dependencies, limits: { latest: number; past: number; receive: number }, turns: Turns) {
  if (!saysJson(req)) return json(res, 415, { error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Send application/json' } });
  const read = await jsonBody(req, res, limits.receive);
  if (!read) return;
  const body = read.value as { request?: unknown; context?: PreviewContext } | null;
  if (!body || typeof body !== 'object' || !body.request) return json(res, 400, { error: { code: 'INVALID_REQUEST', message: 'Body must be { request: { method, params }, context? }' } });
  const context = sanitizeContext(body.context);
  const gone = hungUp(res);
  const end = await turns.take(gone.signal);
  if (!end) return gone.signal.aborted ? undefined : busy(res);
  try {
    const preview = await previewRequest(body.request as never, context, deps, { timeoutMs: context.block !== undefined ? limits.past : limits.latest, signal: gone.signal });
    note(res).preview = previewFacts(preview, { past: context.block !== undefined, trace: context.trace === true });
    return json(res, 200, preview);
  } catch (error) {
    // (Nobody to answer: the work was given up on when the caller went, and what that threw is no fault.)
    if (gone.signal.aborted) return;
    if (error instanceof RequestError || (error as { code?: string })?.code === 'INVALID_REQUEST') return json(res, 400, { error: { code: 'INVALID_REQUEST', message: (error as Error).message } });
    if (error instanceof PreviewTimeout) return timedOut(res, error);
    throw error;
  } finally { end(); }
}
/**
 * A signal aborted when the request's caller goes away before it is answered. A preview goes no further then
 * (previewRequest's `signal`): it was worked on to its time limit, 30 seconds of a chain's node and the local EVM
 * for an answer with nowhere to go.
 */
function hungUp(res: ServerResponse): AbortController {
  const gone = new AbortController();
  if (res.destroyed && !res.writableFinished) gone.abort();
  else res.once('close', () => { if (!res.writableFinished) gone.abort(); });
  return gone;
}
/** `504`: the request was not previewed, which is not a preview of it. A caller shows it as unchecked. */
const timedOut = (res: ServerResponse, error: PreviewTimeout, replay = false) => json(res, 504, { error: { code: 'TIMEOUT', message: replay ? `No replay: ${error.message.replace("the preview's time", 'its time')}.` : `No preview: ${error.message}. The request was not checked.` } });

/** POST /v1/replay { chainId, hash, trace? }: a mined transaction run again where it ran, as a preview (src/replay.ts). */
async function handleReplay(req: IncomingMessage, res: ServerResponse, deps: Dependencies, limits: { replay: number; receive: number }, turns: Turns) {
  if (!saysJson(req)) return json(res, 415, { error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Send application/json' } });
  const read = await jsonBody(req, res, limits.receive);
  if (!read) return;
  const body = read.value as { chainId?: unknown; hash?: unknown; trace?: unknown } | null;
  if (!body || typeof body !== 'object') return json(res, 400, { error: { code: 'INVALID_REQUEST', message: 'Body must be { chainId, hash, trace? }' } });
  const limit = limits.replay;
  const gone = hungUp(res);
  const end = await turns.take(gone.signal);
  if (!end) return gone.signal.aborted ? undefined : busy(res);
  // (Ended when the work has, which is after the answer where its time was up: see Turns.)
  let working = false;
  try {
    // (A replay reads a block and runs what was mined before the transaction: held to its time as a whole. What it
    // was waiting on is given up on then, and the local EVM's runs stop.)
    const timed = limit > 0 && Number.isFinite(limit);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // (And given up on when its caller goes, as a preview is.)
    const held = deadline(deps, timed ? limit : Infinity);
    gone.signal.addEventListener('abort', () => held.cancel(), { once: true });
    if (gone.signal.aborted) held.cancel();
    const work = replayTransaction({ chainId: body.chainId as number, hash: body.hash as string }, { ...(body.trace === true && { trace: true }) }, held.deps);
    working = true;
    work.then(end, end);
    const up = new Promise<never>((_, reject) => { if (timed) timer = setTimeout(() => reject(new PreviewTimeout(limit)), limit + DEADLINE_GRACE_MS); });
    try {
      const replayed = await Promise.race([work, up]);
      note(res).preview = previewFacts(replayed, { past: true, trace: body.trace === true });
      return json(res, 200, replayed);
    } finally { clearTimeout(timer); work.catch(() => { /* given up on, or thrown above */ }); }
  } catch (error) {
    if (gone.signal.aborted) return;
    if (error instanceof ReplayError) return json(res, REPLAY_STATUS[error.code], { error: { code: error.code, message: error.message } });
    if (error instanceof PreviewTimeout) return timedOut(res, error, true);
    throw error;
  } finally { if (!working) end(); }
}
const REPLAY_STATUS = { INVALID_REQUEST: 400, NOT_FOUND: 404, PENDING: 409, UNSUPPORTED: 422, UNAVAILABLE: 503 } as const;

/** A chain ID: a positive integer (the EntryPoint hashes it as a uint256, which a negative one can't be). */
const chainIdOf = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

function sanitizeContext(raw: unknown): PreviewContext {
  if (!raw || typeof raw !== 'object') return {};
  const c = raw as Record<string, unknown>;
  const out: PreviewContext = {};
  if (chainIdOf(c.chainId)) out.chainId = c.chainId;
  if (typeof c.origin === 'string') out.origin = c.origin.slice(0, 256);
  if (typeof c.account === 'string' && /^0x[0-9a-fA-F]{40}$/.test(c.account)) out.account = c.account;
  if (c.trace === true) out.trace = true;
  // Checked by previewRequest, which refuses a malformed one (400).
  if (c.stateOverrides !== undefined) out.stateOverrides = c.stateOverrides as PreviewContext['stateOverrides'];
  if ((typeof c.block === 'number' && Number.isSafeInteger(c.block) && c.block >= 0) || (typeof c.block === 'string' && /^(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.test(c.block))) out.block = c.block;
  const hl = c.hyperliquid as Record<string, unknown> | undefined;
  if (hl && typeof hl === 'object' && hl.action && typeof hl.action === 'object' && typeof hl.nonce === 'number') {
    out.hyperliquid = {
      action: hl.action as Record<string, unknown>, nonce: hl.nonce,
      vaultAddress: typeof hl.vaultAddress === 'string' && /^0x[0-9a-fA-F]{40}$/.test(hl.vaultAddress) ? hl.vaultAddress : null,
      expiresAfter: typeof hl.expiresAfter === 'number' ? hl.expiresAfter : null,
    };
  }
  if (Array.isArray(c.pendingTransactions)) {
    out.pendingTransactions = c.pendingTransactions.slice(0, 16).filter(t => t && typeof t === 'object').map(t => {
      const r = t as Record<string, unknown>;
      return { to: typeof r.to === 'string' && /^0x[0-9a-fA-F]{40}$/.test(r.to) ? r.to : null, ...(typeof r.data === 'string' && { data: r.data }), ...(typeof r.value === 'string' && { value: r.value }) };
    });
  }
  const uo = c.userOperation as Record<string, unknown> | undefined;
  if (uo && typeof uo === 'object' && typeof uo.entryPoint === 'string' && /^0x[0-9a-fA-F]{40}$/.test(uo.entryPoint) && uo.operation && typeof uo.operation === 'object' && !Array.isArray(uo.operation)) {
    out.userOperation = { entryPoint: uo.entryPoint, operation: uo.operation as Record<string, unknown>, ...(chainIdOf(uo.chainId) && { chainId: uo.chainId }) };
  }
  // At most 64 operations: a larger tree can't be checked here, so its root stays a danger mismatch.
  if (Array.isArray(c.safeOperations)) {
    out.safeOperations = c.safeOperations.slice(0, 64).filter(o => o && typeof o === 'object').map(o => o as Record<string, unknown>)
      .filter(o => chainIdOf(o.chainId) && o.operation && typeof o.operation === 'object' && !Array.isArray(o.operation))
      .map(o => ({ chainId: o.chainId as number, operation: o.operation as Record<string, unknown> }));
  }
  // At most 64 operations, each proof at most 32 hashes (a tree of 2^32 leaves).
  if (Array.isArray(c.meeOperations)) {
    const bound = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) || (typeof v === 'string' && /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(v));
    out.meeOperations = c.meeOperations.slice(0, 64).filter(o => o && typeof o === 'object').map(o => o as Record<string, unknown>)
      .filter(o => chainIdOf(o.chainId) && typeof o.entryPoint === 'string' && /^0x[0-9a-fA-F]{40}$/.test(o.entryPoint) && o.operation && typeof o.operation === 'object' && !Array.isArray(o.operation))
      .map(o => ({ chainId: o.chainId as number, entryPoint: o.entryPoint as string, operation: o.operation as Record<string, unknown>,
        ...(Array.isArray(o.proof) && o.proof.length <= 32 && o.proof.every(h => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h)) && { proof: o.proof as string[] }),
        ...(bound(o.lowerBoundTimestamp) && { lowerBoundTimestamp: o.lowerBoundTimestamp as number | string }), ...(bound(o.upperBoundTimestamp) && { upperBoundTimestamp: o.upperBoundTimestamp as number | string }) }));
  }
  return out;
}

class BodyTooLarge extends Error {}
class BodyTooSlow extends Error {}

/** The request's body, read as JSON; undefined once it has been answered for (too large, too slow, not JSON). */
async function jsonBody(req: IncomingMessage, res: ServerResponse, withinMs: number): Promise<{ value: unknown } | undefined> {
  try { return { value: JSON.parse(await readBody(req, res, withinMs)) }; } catch (error) {
    // (What is left of such a body is not waited for: the connection ends with the answer.)
    if (error instanceof BodyTooLarge || error instanceof BodyTooSlow) res.setHeader('connection', 'close');
    if (error instanceof BodyTooSlow) return void json(res, 408, { error: { code: 'REQUEST_TIMEOUT', message: error.message } });
    return void json(res, error instanceof BodyTooLarge ? 413 : 400, { error: { code: 'INVALID_JSON', message: error instanceof Error ? error.message : 'Invalid JSON' } });
  }
}

function readBody(req: IncomingMessage, res: ServerResponse, withinMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, over = false;
    const timed = withinMs > 0 && Number.isFinite(withinMs);
    const timer = timed ? setTimeout(() => { over = true; chunks.length = 0; reject(new BodyTooSlow(`The request's body didn't arrive within ${withinMs / 1000} seconds`)); }, withinMs) : undefined;
    req.on('data', (chunk: Buffer) => {
      if (over) return; // discard the rest, so the client still receives the 413
      note(res).requestBytes = size += chunk.length;
      if (size > MAX_BODY) { over = true; clearTimeout(timer); chunks.length = 0; reject(new BodyTooLarge(`Body exceeds ${MAX_BODY} bytes`)); return; }
      chunks.push(chunk);
    });
    req.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', e => { clearTimeout(timer); reject(e); });
  });
}

async function serveStatic(pathname: string, res: ServerResponse) {
  const path = pathname === '/' ? '/demo/index.html' : pathname;
  if (!/^\/(demo|dist)\//.test(path)) return json(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  const file = normalize(join(ROOT, path));
  if (!file.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep)) return json(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  try {
    const content = await readFile(file);
    note(res).responseBytes = content.length;
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(content);
  } catch {
    json(res, 404, { error: { code: 'NOT_FOUND', message: path.startsWith('/dist/') ? 'Not built yet: run npm run build' : 'Not found' } });
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  // (Every error the server answers with is { error: { code, message } }: its code is the record's.)
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  if (typeof code === 'string') note(res).code = code;
  text(res, status, JSON.stringify(body), 'application/json');
}

function text(res: ServerResponse, status: number, body: string, type: string) {
  const length = note(res).responseBytes = Buffer.byteLength(body);
  res.writeHead(status, { 'content-type': type, 'content-length': length }).end(body);
}

/** Dependencies for live mode: Hyperliquid's public /info API and eth_simulateV1 against configured RPCs. */
/**
 * Dependencies for live mode. RPC URLs enable simulation, on-chain token metadata and proxy detection; ABIs come
 * from Sourcify (plus Etherscan when ETHERSCAN_API_KEY is set); TOKEN_LIST_FILE adds a tokenlists.org-format list.
 * Set SIGNING_PREVIEW_OFFLINE_LOOKUPS=1 to skip the public ABI and signature services. SIGNING_PREVIEW_FORK_CACHE names a
 * file that keeps the HyperEVM simulator's caches across restarts.
 */
export function liveDependencies(env = process.env, options: { warmUp?: boolean } = {}): Dependencies {
  return liveSetup(env, options).deps;
}

/**
 * Live mode's dependencies, and its nodes as they stand (`nodes.states()`, for a health check; `nodes.check()`, to
 * ask them all before serving). `said` is what the setup found that is no reason not to start and that whoever
 * starts it should hear: a cache file that wasn't read, entries of a token list that were left out. `upstream` is
 * what has been asked of each chain's node so far, for a server's metrics.
 *
 * Each `*_RPC_URL` must be an http(s) URL, or this throws, naming the variable and not its value: one written
 * without its scheme was a node that never answered, and every preview on its chain an error quoting the URL. And
 * each node is asked which chain it is on before anything is read from it (src/node-chain.ts): one that answers as
 * another chain is not read from.
 *
 * With no RPC URL at all there is still a simulator, one that covers no chain, so that a preview of a call that
 * runs code says it wasn't simulated. (There was none, and such a preview said nothing: "Send 1,000,000 USDC", with
 * no warning and no simulation, read the same as one that had been run.)
 */
export function liveSetup(env: Record<string, string | undefined> = process.env, options: { warmUp?: boolean; fetchImpl?: typeof fetch } = {}): { deps: Dependencies; nodes: CheckedFetch; fork: ForkSimulator; said: string[]; upstream: () => Record<string, NodeCounts> } {
  const rpcs: Record<number, string> = {};
  for (const [chainId, { env: name }] of Object.entries(EVM_RPCS)) {
    const value = env[name]?.trim();
    if (!value) continue;
    let url: URL | undefined;
    try { url = new URL(value); } catch { /* said below */ }
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) throw new Error(`${name} isn't an http(s) URL (it must start with https:// or http://)`);
    rpcs[Number(chainId)] = value;
  }
  // Requests to a node that refuses for load wait together (src/node-pace.ts), under the check of its chain.
  const pace = paced(options.fetchImpl ?? fetch);
  const nodes = chainChecked(rpcs, pace.fetch);
  const upstream = () => { const counts = pace.counts(); return Object.fromEntries(Object.entries(rpcs).map(([chainId, url]) => [chainId, counts.get(url) ?? { sent: 0, answered: 0, refused: 0, failed: 0, held: 0 }])); };
  const fetchImpl = nodes.fetch;
  const rpc = new JsonRpcClient(rpcs, { fetchImpl, retryAfterMostMs: 5_000 });
  const mainnet = new HttpHyperliquidInfo(INFO_URLS.mainnet);
  const cacheFile = env.SIGNING_PREVIEW_FORK_CACHE && env.SIGNING_PREVIEW_FORK_CACHE !== 'off' ? env.SIGNING_PREVIEW_FORK_CACHE : undefined;
  const fork = new ForkSimulator(rpcs, { cacheFile, fetchImpl });
  if (options.warmUp && rpcs[999]) setTimeout(() => warmHyperEvm(rpcs, fork, rpc).catch(() => { /* only warming */ }), 0).unref?.();
  const tokenSources: TokenRegistry[] = [new StaticTokenRegistry()];
  const said: string[] = [];
  if (fork.cacheUnread) said.push(`the cache file (SIGNING_PREVIEW_FORK_CACHE) was not read: ${fork.cacheUnread}. The caches start empty, and the next save writes over it.`);
  if (env.TOKEN_LIST_FILE) tokenSources.push(tokenList(env.TOKEN_LIST_FILE, said));
  // What is known without asking a chain: where a preview's lookups stop (src/allowance.ts), these still answer.
  const listed = new ChainedTokenRegistry([...tokenSources]);
  tokenSources.push(new OnchainTokenRegistry(rpc));
  const online = env.SIGNING_PREVIEW_OFFLINE_LOOKUPS !== '1';
  const abiSources: AbiSource[] = online ? [new SourcifyAbiSource(), ...(env.ETHERSCAN_API_KEY ? [new EtherscanAbiSource(env.ETHERSCAN_API_KEY)] : [])] : [];
  const deps: Dependencies = {
    rpc,
    tokens: new ChainedTokenRegistry(tokenSources),
    abis: new ContractAbiResolver({ sources: abiSources, rpc }),
    signatures: new ChainedSignatures(online ? [new OpenChainSignatures(), new FourByteSignatures()] : []),
    hyperliquid: { mainnet, testnet: new HttpHyperliquidInfo(INFO_URLS.testnet) },
    offline: { tokens: listed },
    // Dollar values: Chainlink's feeds through the same RPCs, Hyperliquid's mids on HyperEVM (SIGNING_PREVIEW_PRICES=off for none).
    ...(env.SIGNING_PREVIEW_PRICES !== 'off' && { prices: new ChainedPrices([new ChainlinkPrices(rpc), new HyperliquidPrices(mainnet)]) }),
    simulator: new RpcSimulator(rpcs, { fork, fetchImpl }),
  };
  return { deps, nodes, fork, said, upstream };
}

/**
 * TOKEN_LIST_FILE's tokens. A file that isn't a token list, or one with no entry that can be read as a token, throws
 * (naming the variable): amounts were shown by whatever each contract says of itself, with nothing said, because a
 * list had its tokens under another name or its numbers written as strings. Entries left out of a list that has
 * some are counted into `said`.
 */
function tokenList(file: string, said: string[]): TokenListRegistry {
  const needs = 'each needs a whole-number "chainId", an "address", a "symbol" and whole-number "decimals" from 0 to 36';
  let list: unknown;
  try { list = JSON.parse(readFileSync(file, 'utf8')); } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    throw new Error(typeof code === 'string' ? `TOKEN_LIST_FILE couldn't be read (${code})` : 'TOKEN_LIST_FILE isn\'t JSON');
  }
  const tokens = (list as { tokens?: unknown } | null)?.tokens;
  if (!list || typeof list !== 'object' || !Array.isArray(tokens)) throw new Error('TOKEN_LIST_FILE isn\'t a token list: it must be an object with a "tokens" list (the tokenlists.org format)');
  const registry = new TokenListRegistry(list as ConstructorParameters<typeof TokenListRegistry>[0]);
  if (tokens.length && !registry.size) throw new Error(`TOKEN_LIST_FILE has no entry that can be read as a token, of ${tokens.length}: ${needs}`);
  if (registry.skipped) said.push(`TOKEN_LIST_FILE: ${registry.skipped} of its ${tokens.length} entries can't be read as tokens and were left out (${needs})`);
  return registry;
}

/**
 * Background simulations of HyperEVM's main protocol paths (a Kinetiq stake; HyperLend's reserves and their oracle
 * prices), so their first real previews get the fork simulator's full answer within its budget. Without a cache
 * from an earlier run, recent traffic is replayed too (see warmFromTraffic).
 */
export async function warmHyperEvm(rpcs: Record<number, string>, fork: ForkSimulator, rpc: JsonRpcClient, { traffic = !fork.loaded } = {}): Promise<void> {
  const view = (to: string, data: string) => [{ chainId: 999, from: '0x0000000000000000000000000000000000000000', to, data, value: 0n }];
  const word = (a: string) => a.slice(2).toLowerCase().padStart(64, '0');
  const batches: SimulationRequest[][] = [
    // From WHYPE's own address: it holds plenty of HYPE.
    [{ chainId: 999, from: '0x5555555555555555555555555555555555555555', to: KINETIQ[999].stakingManager, data: '0x3a4b66f1', value: 10n ** 19n }],
  ];
  const pool = HYPERLEND[999].pool;
  const list = String(await rpc.call(999, 'eth_call', [{ to: pool, data: '0xd1946dbc' }, 'latest']));
  const reserves = list.length > 130 ? Array.from({ length: Number(BigInt('0x' + list.slice(66, 130))) }, (_, i) => '0x' + list.slice(130 + 64 * i + 24, 130 + 64 * (i + 1))) : [];
  const oracle = '0x' + String(await rpc.call(999, 'eth_call', [{ to: HYPERLEND[999].addressesProvider, data: '0xfca513a8' }, 'latest'])).slice(26);
  // One batch: the calls share one fetch of each slot and contract, keeping a public RPC's rate limit in mind.
  batches[0].push(...reserves.flatMap(r => [...view(pool, `0x35ea6a75${word(r)}`), ...view(oracle, `0xb3596f07${word(r)}`)])); // getReserveData, getAssetPrice
  await fork.warm(batches);
  if (traffic) await warmFromTraffic(rpcs, rpc, 999);
  await fork.save();
}

/**
 * Replays one recent transaction to each of the contracts most used by different accounts on `chainId` (routers,
 * tokens, vaults: not one bot's own contract), so the shared caches hold what users' transactions read. With two
 * requests in flight at a time, to stay within a public RPC's rate limit.
 */
export async function warmFromTraffic(rpcs: Record<number, string>, rpc: JsonRpcClient, chainId: number, { blocks = 60, targets = 12 } = {}): Promise<number> {
  type T = { from: string; to: string | null; input: string; value: string };
  const head = Number(await rpc.call(chainId, 'eth_blockNumber', []));
  const senders = new Map<string, Set<string>>(), sample = new Map<string, T>();
  for (let n = head; n > head - blocks; n--) {
    const b = await rpc.call(chainId, 'eth_getBlockByNumber', [`0x${n.toString(16)}`, true]) as { transactions?: T[] } | null;
    for (const t of b?.transactions ?? []) {
      if (!t.to || t.input === '0x') continue;
      const to = t.to.toLowerCase();
      (senders.get(to) ?? senders.set(to, new Set()).get(to)!).add(t.from.toLowerCase());
      if (!sample.has(to)) sample.set(to, t);
    }
  }
  const busiest = [...senders].filter(([, s]) => s.size >= 2).sort((a, b) => b[1].size - a[1].size).slice(0, targets).map(([to]) => to);
  const gentle = new ForkSimulator(rpcs, { concurrency: 2 });
  for (const to of busiest) {
    const t = sample.get(to)!;
    await gentle.warm([[{ chainId, from: t.from.toLowerCase(), to, data: t.input, value: BigInt(t.value) }]]);
  }
  return busiest.length;
}
