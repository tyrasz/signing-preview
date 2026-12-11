import { VIEW_READER } from '../src/simulation.ts';

type Call = { from?: string; to?: string; data?: string; [field: string]: unknown };
type Result = { status: string; returnData?: string; [field: string]: unknown };

/**
 * For a mocked node written to answer each read as a call of its own (a balanceOf, a getEthBalance, an allowance,
 * each from the zero address). The simulator sends a run of reads as one call to VIEW_READER, which makes them as
 * static calls (a read mustn't be able to change what the calls after it do). This hands the mock the reads apart,
 * as it was written for, and hands back its answers as VIEW_READER's one: for each read a word for whether it went
 * through, a word for the length of what it returned, and the first 96 bytes of that.
 */
export function readsApart(fetchImpl: typeof fetch): typeof fetch {
  return (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    let body: { method?: string; params?: [{ blockStateCalls?: { calls: Call[]; stateOverrides?: Record<string, unknown> }[] }, ...unknown[]] };
    try { body = JSON.parse(String(init?.body)); } catch { return fetchImpl(url, init); }
    const blocks = body?.method === 'eth_simulateV1' ? body.params?.[0]?.blockStateCalls : undefined;
    if (!blocks) return fetchImpl(url, init);
    const shape = blocks.map(block => {
      const counts: number[] = [], calls: Call[] = [];
      for (const c of block.calls) {
        if (c.to?.toLowerCase() !== VIEW_READER) { counts.push(-1); calls.push(c); continue; }
        const packed = (c.data ?? '0x').slice(2), n = packed.length / 384;
        counts.push(n);
        for (let k = 0; k < n; k++) {
          const view = packed.slice(k * 384, (k + 1) * 384), size = Number(BigInt(`0x${view.slice(64, 128)}`));
          calls.push({ from: c.from, to: `0x${view.slice(24, 64)}`, data: `0x${view.slice(128, 128 + 2 * size)}` });
        }
      }
      block.calls = calls;
      // (The reader's code is the simulator's own: the mock is shown the overrides the request's calls had.)
      if (block.stateOverrides) { delete block.stateOverrides[VIEW_READER]; if (!Object.keys(block.stateOverrides).length) delete block.stateOverrides; }
      return counts;
    });
    const res = await fetchImpl(url, { ...init, body: JSON.stringify(body) });
    const answer = await res.json() as { result?: { calls?: Result[] }[] };
    const whole = Array.isArray(answer?.result) && answer.result.every((b, i) => Array.isArray(b?.calls) && b.calls.length === blocks[i]?.calls.length);
    if (whole) answer.result!.forEach((block, i) => {
      const out: Result[] = [];
      let at = 0;
      for (const n of shape[i]) {
        if (n < 0) { out.push(block.calls![at++]); continue; }
        const views = block.calls!.slice(at, at + n);
        at += n;
        out.push({ status: '0x1', gasUsed: '0x0', logs: [], returnData: `0x${views.map(v => {
          const ok = v?.status === '0x1', data = ok ? (v.returnData ?? '0x').slice(2) : '';
          return `${(ok ? 1 : 0).toString(16).padStart(64, '0')}${(data.length / 2).toString(16).padStart(64, '0')}${data.slice(0, 192).padEnd(192, '0')}`;
        }).join('')}` });
      }
      block.calls = out;
    });
    return new Response(JSON.stringify(answer), { status: res.status, headers: res.headers });
  }) as typeof fetch;
}
