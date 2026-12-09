import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { ALICE, buildSamples, mockHyperEvmRpc, mockHyperliquidInfo, mockSimulator } from '../mocks/data.ts';
import type { Dependencies, Preview, PreviewContext } from '../src/types.ts';

export const NOW = Date.UTC(2026, 10, 2, 12, 0, 0);

export function mockDeps(): Dependencies {
  return { tokens: new StaticTokenRegistry(), simulator: mockSimulator(), hyperliquid: { mainnet: mockHyperliquidInfo() }, rpc: mockHyperEvmRpc() };
}

/** Preview a named mock sample with deterministic time. */
export async function sample(id: string, extra: PreviewContext = {}, deps = mockDeps()): Promise<Preview> {
  const s = buildSamples(NOW).find(x => x.id === id);
  if (!s) throw new Error('unknown sample ' + id);
  return previewRequest(s.request, { chainId: s.chainId, account: ALICE, now: NOW, ...s.context, ...extra }, deps);
}

export const codes = (p: Preview) => p.warnings.map(w => w.code);
export const detail = (p: Preview, label: string) => p.details.find(d => d.label === label)?.value;

/**
 * A run in which every 32 random bytes drawn begin with `first`: a stand-in signature's first byte, chosen. A
 * stand-in's numbers are each run's own, random (src/erc4337-sim.ts, standInNumbers), and an account that reads a
 * signature's first byte as its kind or version does one thing for one value of it and another for the rest: a test
 * of what a preview says of such an account asks for the byte it means, or it fails one run in 256.
 */
export const drawing = async <T>(first: number, run: () => Promise<T>): Promise<T> => {
  const real = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  Object.defineProperty(globalThis.crypto, 'getRandomValues', { configurable: true, value: <A extends ArrayBufferView>(a: A): A => { real(a as never); if (a instanceof Uint8Array && a.length === 32) a[0] = first; return a; } });
  try { return await run(); } finally { delete (globalThis.crypto as { getRandomValues?: unknown }).getRandomValues; }
};
