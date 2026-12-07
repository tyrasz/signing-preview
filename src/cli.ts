#!/usr/bin/env node
// `signing-preview` (npx signing-preview, or npm start): the HTTP API and demo.
//   SIGNING_PREVIEW_MODE=live  use real RPCs and Hyperliquid's /info API (see liveSetup) instead of mock data. Unset
//                              or "mock" is mock data; anything else is refused (a mistyped "Live" served mock data,
//                              which answers every request as if it had read a chain)
//   PORT (8787), HOST (127.0.0.1), CORS_ORIGIN (*)
//   ALLOWED_HOSTS              the names the server answers to, by a request's Host header (comma-separated, "*" for
//                              any). Unset: localhost, 127.0.0.1 and [::1] when HOST is a loopback address, any otherwise
//   SIGNING_PREVIEW_MAX_CONCURRENT (16)  previews and replays worked on at once; as many wait, 5 s at most (503 BUSY)
//   SIGNING_PREVIEW_RECEIVE_TIMEOUT_MS (15000)  how long a request has to arrive (408 REQUEST_TIMEOUT)
//   SIGNING_PREVIEW_BUILD          what the deployment calls its build (a commit, a tag): said by GET /v1/health and at start
//   SIGNING_PREVIEW_DRAIN_MS (0)   asked to stop, how long it goes on answering while GET /v1/ready says 503, before it
//                                  stops taking connections: the time a load balancer takes to stop sending to it
//   SIGNING_PREVIEW_FORK_CACHE  live mode's local EVM cache (~/.cache/signing-preview/fork-cache.json; "off" for none):
//                              saved within a minute of a simulation and when the command is asked to stop
//   SIGNING_PREVIEW_LOG=json    a line of JSON on stdout for each request answered: route, status, time taken and, for a
//                               preview, its kind and how it went. Nothing of the request itself (src/request-log.ts)
//   SIGNING_PREVIEW_LOG_ERRORS=1  what was thrown, for each 500, on stderr. Its message can quote the request
//   SIGNING_PREVIEW_METRICS=1   counts of the requests answered at GET /v1/metrics (Prometheus text format)
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPreviewServer, liveSetup, LOOPBACK_HOSTS, MAX_CONCURRENT, packageVersion, PREVIEW_TIMEOUT_MS, readiness, RECEIVE_TIMEOUT_MS, REPLAY_TIMEOUT_MS } from './server.ts';
import { chainName, EVM_RPCS, StaticTokenRegistry } from './chains.ts';
import { ChainedSignatures } from './abi.ts';
import type { CheckedFetch } from './node-chain.ts';
import type { ForkSimulator } from './fork-simulator.ts';
import type { NodeCounts } from './node-pace.ts';
import type { Dependencies } from './types.ts';

/** What is wrong with how the command was started: said on stderr, and the command ends (status 78, a configuration error). */
function refuse(why: string): never {
  process.stderr.write(`signing-preview: ${why}\n`);
  process.exit(78);
}
// (A log's reader that has gone away, `| head`, is not the server's failure: a write to a closed pipe is an error
// event, and one with no listener ended the process.)
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => { /* nothing to tell it with */ });

// Which build is answering: the package's version, and what the deployment calls its own build (a commit, a tag, an
// image's), where it says. Both are in the health check's answer and the line written at start: during a rollout,
// and when two instances answer differently, that is the first thing asked.
const version = packageVersion();
const build = process.env.SIGNING_PREVIEW_BUILD?.trim() || undefined;
if (build !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._+:@/-]{0,79}$/.test(build)) refuse('SIGNING_PREVIEW_BUILD must be a build\'s name: up to 80 letters, digits and . _ + : @ / -');
const asked = process.env.SIGNING_PREVIEW_MODE?.trim() ?? '';
if (asked !== '' && asked !== 'mock' && asked !== 'live') refuse(`SIGNING_PREVIEW_MODE must be "live" or "mock" (it is ${JSON.stringify(asked.slice(0, 40))})`);
const mode = asked === 'live' ? 'live' : 'mock';
const { buildSamples, mockHyperEvmRpc, mockHyperliquidInfo, mockPrices, mockSimulator } = await import('../mocks/data.ts');
// Live mode warms the HyperEVM simulator's caches in the background, so first previews there are fast.
// It also keeps that simulator's caches in a file (SIGNING_PREVIEW_FORK_CACHE, "off" for none), so restarts stay fast.
const cacheHome = process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache');
const env = { ...process.env, SIGNING_PREVIEW_FORK_CACHE: process.env.SIGNING_PREVIEW_FORK_CACHE ?? join(cacheHome, 'signing-preview', 'fork-cache.json') };
let nodes: CheckedFetch | undefined;
let fork: ForkSimulator | undefined;
let upstream: (() => Record<string, NodeCounts>) | undefined;
let deps: Dependencies;
if (mode === 'live') {
  let said: string[];
  try { ({ deps, nodes, fork, said, upstream } = liveSetup(env, { warmUp: true })); } catch (e) { refuse(e instanceof Error ? e.message : String(e)); }
  // What is no reason not to start, and is said: a cache file that can't be read as one (the caches start empty, and
  // the next save writes over it), entries of the token list that were left out.
  for (const what of said) process.stderr.write(`signing-preview: ${what}\n`);
  // Each node is asked which chain it is on before the server listens. One on another chain than its variable's is a
  // deployment's mistake, and the server doesn't start on it: its previews of that chain would be of another's
  // state. One that doesn't answer is said, and asked again by the first preview that needs it.
  const stand = await nodes.check();
  const named = (chainId: number) => `${EVM_RPCS[chainId].env} (${chainName(chainId)})`;
  const wrong = stand.filter(n => n.state === 'wrong_chain');
  if (wrong.length) refuse(wrong.map(n => `${named(n.chainId)}: ${n.error}`).join('; '));
  for (const n of stand) if (n.state !== 'ok') process.stderr.write(`signing-preview: ${named(n.chainId)} didn't say which chain it is on (${n.error}); nothing is read from it until it does\n`);
  if (!stand.length) process.stderr.write(`signing-preview: live mode with no RPC URL set (${Object.values(EVM_RPCS).map(c => c.env).join(', ')}): nothing is simulated, and each preview of a call that runs code says so\n`);
} else {
  deps = { tokens: new StaticTokenRegistry(), signatures: new ChainedSignatures([]), simulator: mockSimulator(), hyperliquid: { mainnet: mockHyperliquidInfo() }, rpc: mockHyperEvmRpc(), prices: mockPrices() };
}
// (An empty PORT is unset, as an unset secret is: it was port 0, any free port.)
const portAsked = process.env.PORT?.trim() || '8787';
if (!/^\d{1,5}$/.test(portAsked) || Number(portAsked) > 65535) refuse(`PORT must be a port's number (it is ${JSON.stringify(portAsked.slice(0, 20))})`);
const port = Number(portAsked);
const host = process.env.HOST?.trim() || '127.0.0.1';
const drainAsked = process.env.SIGNING_PREVIEW_DRAIN_MS?.trim() || '0';
if (!/^\d{1,6}$/.test(drainAsked) || Number(drainAsked) > 600_000) refuse(`SIGNING_PREVIEW_DRAIN_MS must be a time in milliseconds, ten minutes at most (it is ${JSON.stringify(drainAsked.slice(0, 20))})`);
const drainMs = Number(drainAsked);
const LIMITS = { SIGNING_PREVIEW_TIMEOUT_MS: 'previewTimeoutMs', SIGNING_PREVIEW_REPLAY_TIMEOUT_MS: 'replayTimeoutMs', SIGNING_PREVIEW_RECEIVE_TIMEOUT_MS: 'receiveTimeoutMs', SIGNING_PREVIEW_MAX_CONCURRENT: 'maxConcurrent' } as const;
const limit = (name: keyof typeof LIMITS) => { const v = process.env[name]?.trim(); return v !== undefined && /^\d{1,9}$/.test(v) ? { [LIMITS[name]]: Number(v) } : {}; };
// The names the server answers to. On loopback (the default) only this machine reaches it, and what it has to be kept
// from is a page in this machine's browser whose own name was made to resolve here: such a request has that page's
// name in its Host header. Listening wider, it is reached by whatever name its deployment gave it, which only
// ALLOWED_HOSTS can say.
const hostsAsked = process.env.ALLOWED_HOSTS?.trim() ?? '';
const hostNames = hostsAsked.split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
for (const h of hostNames) if (h !== '*' && !/^(?:[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*|\[[0-9a-f:.]+\])$/.test(h)) refuse(`ALLOWED_HOSTS must be host names or addresses with no port, separated by commas, or "*" (it has ${JSON.stringify(h.slice(0, 60))})`);
const loopback = /^(?:localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i.test(host);
const allowedHosts = hostNames.includes('*') ? undefined : hostNames.length ? hostNames : loopback ? LOOPBACK_HOSTS : undefined;
const log = process.env.SIGNING_PREVIEW_LOG === 'json';
const line = (stream: NodeJS.WriteStream, record: object) => void stream.write(`${JSON.stringify(record)}\n`);
let stopping = false;
let server: ReturnType<typeof createPreviewServer>;
try {
  server = createPreviewServer({
  deps, corsOrigin: process.env.CORS_ORIGIN?.trim() || '*', samples: () => buildSamples(), serveDemo: true, demoData: mode, ...limit('SIGNING_PREVIEW_TIMEOUT_MS'), ...limit('SIGNING_PREVIEW_REPLAY_TIMEOUT_MS'),
  ...limit('SIGNING_PREVIEW_RECEIVE_TIMEOUT_MS'), ...limit('SIGNING_PREVIEW_MAX_CONCURRENT'), ...(allowedHosts && { allowedHosts }),
  // What its previews are made from, and how each chain's node stands: a health check that can't tell mock data from
  // a chain's says "ok" of a deployment that isn't one.
  health: () => ({ data: mode, version, ...(build && { build }), ...(nodes && { nodes: nodes.states() }) }),
  // Whether it should be sent requests, for a load balancer to ask by status (GET /v1/ready): not once it was asked
  // to stop, and not where the check asks for other data or a chain's node that hasn't said it is that chain's.
  ready: readiness({ data: mode, ...(nodes && { nodes }), stopping: () => stopping }),
  ...(log && { onRequest: entry => line(process.stdout, entry) }),
  ...(process.env.SIGNING_PREVIEW_LOG_ERRORS === '1' && { onError: (error, request) => line(process.stderr, { time: new Date().toISOString(), ...request, error: error instanceof Error ? error.stack ?? error.message : String(error) }) }),
  metrics: process.env.SIGNING_PREVIEW_METRICS === '1', ...(upstream && { upstream }),
  });
} catch (e) { refuse(`CORS_ORIGIN: ${e instanceof Error ? e.message : String(e)}`); }
server.on('error', e => refuse(`can't listen on ${host}:${port} (${(e as NodeJS.ErrnoException).code ?? e.message})`));
// What it starts as, for whoever reads the log: the build, where it listens, the chains it has a node for, and the
// limits it holds requests to, as resolved (a variable that wasn't a number left its default).
const limits = { previewTimeoutMs: PREVIEW_TIMEOUT_MS, replayTimeoutMs: REPLAY_TIMEOUT_MS, receiveTimeoutMs: RECEIVE_TIMEOUT_MS, maxConcurrent: MAX_CONCURRENT,
  ...limit('SIGNING_PREVIEW_TIMEOUT_MS'), ...limit('SIGNING_PREVIEW_REPLAY_TIMEOUT_MS'), ...limit('SIGNING_PREVIEW_RECEIVE_TIMEOUT_MS'), ...limit('SIGNING_PREVIEW_MAX_CONCURRENT') };
const started = () => ({ event: 'listening', data: mode, version, ...(build && { build }), host, port, ...(allowedHosts && { allowedHosts }),
  ...(nodes && { chains: Object.keys(nodes.states()).map(Number) }), limits, ...(drainMs > 0 && { drainMs }), metrics: process.env.SIGNING_PREVIEW_METRICS === '1' });
server.listen(port, host, () => (log ? line(process.stdout, { time: new Date().toISOString(), ...started() })
  : console.log(`signing-preview ${version}${build ? ` (build ${build})` : ''} (${mode} data) on http://${host}:${port}  ·  POST /v1/preview  ·  GET /v1/openapi.json`)));
// Asked to stop (a deployment replacing it, Ctrl-C), it takes no new connections, lets the requests it has finish, and
// ends; ten seconds on it ends whatever is left. (It had no handler: the process was killed with previews half
// answered.) What the simulator's caches hold is saved to their file on the way out, so the next start is as fast as
// this one had become. (They were saved only by a timer that a process ending doesn't wait for.)
//
// From the moment it is asked, GET /v1/ready answers 503. With SIGNING_PREVIEW_DRAIN_MS it goes on taking
// connections and answering for that long first: what is in front of it stops sending when its readiness check
// fails, which takes it a check or two, and requests sent meanwhile to a server that had closed were refused.
const end = () => { fork?.persist(); process.exit(0); };
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) process.exit(1);
    stopping = true;
    setTimeout(() => {
      server.close(end);
      server.closeIdleConnections();
      setTimeout(end, 10_000).unref();
    }, drainMs);
  });
}
