// node scripts/replay-summary.ts <dir>
//
// One Markdown table across the UserOperation replays of a run (.github/workflows/replay-4337.yml): <dir> holds a
// folder per job, named replay-<chain>-v<entrypoint>, each with the report.json that npm run accuracy:4337 --out
// wrote. A row per chain and EntryPoint version, then the operations whose preview differed from what happened.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chainName } from '../src/chains.ts';
import { fitted, listed, said } from './summary-text.ts';

type Row = {
  hash: string; kind: string; outcome: boolean; whole: boolean; standIn?: string; passkeyExtraKey?: boolean; passkeyVerifierAssumed?: boolean; zealFormAssumed?: string; notSimulated?: boolean; prefix?: string;
  bundle?: { size: number; index: number }; gas?: { percent: number }; timeBumped?: boolean; relayedBy?: string; tokens?: string; callsOnlyBecause?: string; tokenDiffs?: unknown;
  /** The node failed the whole operation's simulation (see scripts/accuracy-4337.ts): not the stand-in, not the account. */
  nodeFailed?: boolean;
  /** What the harness found the preview got wrong (see scripts/accuracy-4337.ts): 'outcome', 'gas', 'tokens'. */
  differs?: string[];
  /** For a differing operation: how it fared run as mined, and what it was and its preview said, in a line (see scripts/accuracy-4337.ts). */
  minedOutcome?: string; digest?: string;
  /** An outcome the preview got wrong while warning it might (see scripts/accuracy-4337.ts). */
  warned?: string;
};

const dir = process.argv[2];
if (!dir) throw new Error('usage: node scripts/replay-summary.ts <dir>');
const CHAINS = new Proxy({} as Record<string, string>, { get: (_, id: string) => chainName(Number(id)) });
const pct = (n: number, d: number) => (d ? `${n}/${d}` : '–');
const lines = ['| Chain | EntryPoint | Operations | Outcome matches | Ran whole | Stand-in validated | Gas within 0.5% | Gas within 0.05% | Token movements matched | Differing | Skipped |', '|---|---|---|---|---|---|---|---|---|---|---|'];
const differing: string[] = [], fallbacks: string[] = [], warned: string[] = [], nodeFailures: string[] = [];
const skips = new Map<string, number>();
let total = 0, wrongTotal = 0;
for (const name of readdirSync(dir).sort()) {
  // (A job run with --wallet-stub is named so: replay-<chain>-v<entrypoint>-wallet-stub.)
  const m = /^replay-(\d+)-v([\d.]+)(-wallet-stub)?$/.exec(name);
  if (m?.[3]) m[2] = `${m[2]} (wallet stubs)`;
  const file = join(dir, name, 'report.json');
  if (!m || !existsSync(file)) continue;
  const rows = JSON.parse(readFileSync(file, 'utf8')) as Row[];
  // Why operations weren't replayed (report.skipped.json, beside the report), if it's there.
  const skippedFile = join(dir, name, 'report.skipped.json');
  const skipped = existsSync(skippedFile) ? JSON.parse(readFileSync(skippedFile, 'utf8')) as Record<string, number> : {};
  const skippedTotal = Object.values(skipped).reduce((a, b) => a + b, 0);
  for (const [why, n] of Object.entries(skipped)) skips.set(why, (skips.get(why) ?? 0) + n);
  const judged = (r: Row) => r.whole && !r.prefix;
  // Gas is judged for operations alone in their bundle (see scripts/accuracy-4337.ts).
  // Not one run a second after its block (BNB Chain): what writes once a second costs more there.
  // Nor one whose account rejected the stand-in (its signature check didn't run).
  // Nor one relayed by a bundler's contract (it warms state before the EntryPoint runs).
  // Nor one whose passkey's clientDataJSON has the key Chrome adds to some, or whose ZeroDev passkey wallet verifies
  // another way than the preview, saying it didn't know, took it to, or whose Zeal passkey signed in another of
  // Zeal's apps than the one the preview, saying so, took it to (see scripts/accuracy-4337.ts).
  const gas = rows.filter(r => r.gas && !r.bundle && !r.relayedBy && !r.timeBumped && r.standIn !== 'rejected' && !r.passkeyExtraKey && !r.passkeyVerifierAssumed && !r.zealFormAssumed && judged(r));
  const tokens = rows.filter(r => r.tokens);
  const wrong = rows.filter(r => r.differs?.length);
  total += rows.length; wrongTotal += wrong.length;
  lines.push(`| ${CHAINS[m[1]] ?? m[1]} | v${m[2]} | ${rows.length} | ${pct(rows.filter(r => r.outcome).length, rows.length)} | ${pct(rows.filter(r => r.whole).length, rows.length)} | ${pct(rows.filter(r => r.standIn === 'validated').length, rows.filter(r => r.whole).length)} | ${pct(gas.filter(r => Math.abs(r.gas!.percent) < 0.5).length, gas.length)} | ${pct(gas.filter(r => Math.abs(r.gas!.percent) < 0.05).length, gas.length)} | ${pct(tokens.filter(r => r.tokens !== 'other').length, tokens.length)} | ${wrong.length || ''} | ${skippedTotal || ''} |`);
  // (What a chain or a node chose, a revert's words or a preview's line among it, is written as code: scripts/summary-text.ts.)
  for (const r of wrong) differing.push(`- ${CHAINS[m[1]] ?? m[1]} v${m[2]}: ${said(r.hash, 70)}${r.bundle ? ` (operation ${Number(r.bundle.index) + 1} of ${Number(r.bundle.size)})` : ''}: ${r.differs!.map(d => d === 'outcome' ? `outcome differs${r.minedOutcome ? ` (as mined: ${said(r.minedOutcome, 200)})` : ''}` : d === 'gas' ? `gas ${Number(r.gas?.percent)}%` : `tokens ${said(r.tokenDiffs, 600)}`).join('; ')}${r.digest ? `\n  - ${said(r.digest, 700)}` : ''}`);
  for (const r of rows.filter(x => x.warned)) warned.push(`- ${CHAINS[m[1]] ?? m[1]} v${m[2]}: ${said(r.hash, 70)}${r.warned !== 'outcome' ? `: ${said(r.warned, 300)}` : ''}`);
  for (const r of rows.filter(x => !x.whole && x.nodeFailed)) nodeFailures.push(`- ${CHAINS[m[1]] ?? m[1]} v${m[2]}: ${said(r.hash, 70)}: ${said(r.callsOnlyBecause ?? '', 160)}`);
  for (const r of rows.filter(x => !x.whole && !x.notSimulated && !x.nodeFailed)) fallbacks.push(`- ${CHAINS[m[1]] ?? m[1]} v${m[2]}: ${said(r.hash, 70)}: ${said(r.callsOnlyBecause ?? '', 160)}`);
}
const skipped = [...skips].sort((a, b) => b[1] - a[1]).map(([why, n]) => `- ${Number(n)}: ${said(why, 300)}`);
console.log(fitted(most => [
  `## UserOperation replays: ${total} operations${wrongTotal ? `, ${wrongTotal} differing from their receipts` : ', none differing from their receipts'}\n`,
  lines.join('\n'),
  ...(differing.length ? [`\n### Previews that differed from what happened\n\n${listed(differing, most)}`] : []),
  ...(warned.length ? [`\n### Reported, not failed (an outcome that differed where an account reads its stand-in signature while running its calls, unless another reason is given)\n\n${listed(warned, most)}`] : []),
  ...(skipped.length ? [`\n### Not replayed\n\n${listed(skipped, most)}`] : []),
  ...(nodeFailures.length ? [`\n### Operations the node failed to simulate whole (its failure, not the stand-in's or the account's)\n\n${listed(nodeFailures, most)}`] : []),
  ...(fallbacks.length ? [`\n### Operations whose calls were simulated alone (a signature shape the stand-in doesn't take, or a paymaster refusing)\n\n${listed(fallbacks, most)}`] : []),
].join('\n')));
