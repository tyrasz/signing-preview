#!/usr/bin/env node
// `signing-preview` (npx signing-preview, or npm start): the HTTP API and demo.
//   SIGNING_PREVIEW_MODE=live  use real RPCs and Hyperliquid's /info API (see liveDependencies) instead of mock data
//   PORT (8787), HOST (127.0.0.1), CORS_ORIGIN (*)
//   SIGNING_PREVIEW_FORK_CACHE  live mode's HyperEVM simulator cache (~/.cache/signing-preview/fork-cache.json; "off" for none)
//   SIGNING_PREVIEW_LOG=json    a line of JSON on stdout for each request answered: route, status, time taken and, for a
//                               preview, its kind and how it went. Nothing of the request itself (src/request-log.ts)
//   SIGNING_PREVIEW_LOG_ERRORS=1  what was thrown, for each 500, on stderr. Its message can quote the request
//   SIGNING_PREVIEW_METRICS=1   counts of the requests answered at GET /v1/metrics (Prometheus text format)
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPreviewServer, liveDependencies } from './server.ts';
import { StaticTokenRegistry } from './chains.ts';
import { ChainedSignatures } from './abi.ts';
import type { Dependencies } from './types.ts';

const mode = process.env.SIGNING_PREVIEW_MODE === 'live' ? 'live' : 'mock';
const { buildSamples, mockHyperEvmRpc, mockHyperliquidInfo, mockPrices, mockSimulator } = await import('../mocks/data.ts');
// Live mode warms the HyperEVM simulator's caches in the background, so first previews there are fast.
// It also keeps that simulator's caches in a file (SIGNING_PREVIEW_FORK_CACHE, "off" for none), so restarts stay fast.
const cacheHome = process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache');
const env = { ...process.env, SIGNING_PREVIEW_FORK_CACHE: process.env.SIGNING_PREVIEW_FORK_CACHE ?? join(cacheHome, 'signing-preview', 'fork-cache.json') };
const deps: Dependencies = mode === 'live' ? liveDependencies(env, { warmUp: true })
  : { tokens: new StaticTokenRegistry(), signatures: new ChainedSignatures([]), simulator: mockSimulator(), hyperliquid: { mainnet: mockHyperliquidInfo() }, rpc: mockHyperEvmRpc(), prices: mockPrices() };
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '127.0.0.1';
const limit = (name: string) => { const v = process.env[name]; return v !== undefined && /^\d+$/.test(v) ? { [name === 'SIGNING_PREVIEW_TIMEOUT_MS' ? 'previewTimeoutMs' : 'replayTimeoutMs']: Number(v) } : {}; };
const log = process.env.SIGNING_PREVIEW_LOG === 'json';
const line = (stream: NodeJS.WriteStream, record: object) => void stream.write(`${JSON.stringify(record)}\n`);
createPreviewServer({
  deps, corsOrigin: process.env.CORS_ORIGIN ?? '*', samples: () => buildSamples(), serveDemo: true, demoData: mode, ...limit('SIGNING_PREVIEW_TIMEOUT_MS'), ...limit('SIGNING_PREVIEW_REPLAY_TIMEOUT_MS'),
  ...(log && { onRequest: entry => line(process.stdout, entry) }),
  ...(process.env.SIGNING_PREVIEW_LOG_ERRORS === '1' && { onError: (error, request) => line(process.stderr, { time: new Date().toISOString(), ...request, error: error instanceof Error ? error.stack ?? error.message : String(error) }) }),
  metrics: process.env.SIGNING_PREVIEW_METRICS === '1',
}).listen(port, host, () => (log ? line(process.stdout, { time: new Date().toISOString(), event: 'listening', data: mode, host, port })
  : console.log(`signing-preview (${mode} data) on http://${host}:${port}  ·  POST /v1/preview  ·  GET /v1/openapi.json`)));
