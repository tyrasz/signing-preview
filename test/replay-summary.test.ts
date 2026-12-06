// scripts/replay-summary.ts: the table across a replay run's reports, and the lists under it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('The replay summary: a row per chain and EntryPoint version, then what differed, was warned and fell back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-summary-'));
  const write = (name: string, rows: unknown[]) => { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, 'report.json'), JSON.stringify(rows)); };
  write('replay-1-v0.7', [
    { hash: '0xa1', kind: 'hash', outcome: true, whole: true, standIn: 'validated', gas: { percent: 0.01 }, tokens: 'exact' },
    { hash: '0xa2', kind: 'hash', outcome: true, whole: true, standIn: 'validated', gas: { percent: 0.3 }, tokens: 'fee' },
    // (With how it fared run as mined, and what it was and its preview said: a job's artifact isn't always at hand.)
    { hash: '0xa3', kind: 'hash', outcome: false, whole: true, standIn: 'validated', differs: ['outcome'], minedOutcome: 'as on the chain; from another sender than its bundler too',
      digest: 'sender 0x5e | bundler 0xb0 | preview "Sign a UserOperation" | simulation reverted (out of gas)' },
    { hash: '0xa4', kind: 'hash', outcome: false, whole: true, standIn: 'validated', warned: 'outcome' },
    // In a bundle of several: its gas isn't judged, so not in the gas columns.
    { hash: '0xa5', kind: 'hash', outcome: true, whole: true, standIn: 'validated', gas: { percent: 6.6 }, tokens: 'fee', bundle: { size: 2, index: 1 } },
    { hash: '0xa6', kind: 'hash', outcome: true, whole: false, callsOnlyBecause: "The account's validation reverts on a stand-in" },
  ]);
  writeFileSync(join(dir, 'replay-1-v0.7', 'report.skipped.json'), JSON.stringify({ 'its state is no longer served by the node': 2 }));
  write('replay-42161-v0.6', [{ hash: '0xb1', kind: 'SafeOp', outcome: true, whole: true, standIn: 'validated', gas: { percent: 0.02 }, tokens: 'exact' }]);
  mkdirSync(join(dir, 'unrelated'));
  const out = execFileSync(process.execPath, [new URL('../scripts/replay-summary.ts', import.meta.url).pathname, dir], { encoding: 'utf8' });
  assert.match(out, /^## UserOperation replays: 7 operations, 1 differing from their receipts/);
  assert.match(out, /\| Ethereum \| v0\.7 \| 6 \| 4\/6 \| 5\/6 \| 5\/5 \| 2\/2 \| 1\/2 \| 3\/3 \| 1 \| 2 \|/);
  assert.match(out, /\| Arbitrum One \| v0\.6 \| 1 \| 1\/1 \| 1\/1 \| 1\/1 \| 1\/1 \| 1\/1 \| 1\/1 \|  \|  \|/);
  // (What a chain or a node can have chosen is written as code: scripts/summary-text.ts, and the test below.)
  assert.match(out, /Not replayed[\s\S]*- 2: `its state is no longer served by the node`/);
  assert.match(out, /Previews that differed[\s\S]*`0xa3`: outcome differs \(as mined: `as on the chain; from another sender than its bundler too`\)\n  - `sender 0x5e \| bundler 0xb0 \| preview "Sign a UserOperation" \| simulation reverted \(out of gas\)`/);
  assert.match(out, /Reported, not failed[\s\S]*`0xa4`/);
  assert.match(out, /simulated alone[\s\S]*`0xa6`/);
  assert.doesNotMatch(out, /`0xa5`/);
});

test('The transaction replay summary: a row per chain and simulator, what differed, and gas reported but not failed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-tx-summary-'));
  const write = (name: string, rows: unknown[]) => { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, 'report.json'), JSON.stringify(rows)); };
  const sim = (x: Record<string, unknown> = {}) => ({ outcome: true, status: 'success', tokens: 1, tokenTotal: 1, tokenDiffs: [], native: true, approvals: 0, approvalTotal: 0, gas: true, ...x });
  write('replay-tx-1', [
    { hash: '0xa1', selector: '0xa9059cbb', receipt: 'success', eth_simulateV1: sim(), fork: sim() },
    { hash: '0xa2', selector: '0x12345678', receipt: 'success', eth_simulateV1: sim({ outcome: false, status: 'reverted', revert: 'STF', differs: ['outcome'] }), fork: sim({ gas: false, gasPercent: 0.4 }) },
    { hash: '0xa3', selector: '0x12345678', receipt: 'success', eth_simulateV1: { error: 'timeout' }, fork: sim() },
  ]);
  write('replay-tx-8453', [
    { hash: '0xb1', selector: '0x', receipt: 'success', l1Fee: { percent: 0 }, eth_simulateV1: sim({ tokens: 0, tokenTotal: 0 }) },
    { hash: '0xb2', selector: '0x', receipt: 'success', l1Fee: { percent: 6 }, eth_simulateV1: sim({ gas: false, gasPercent: 5.3 }) },
  ]);
  const out = execFileSync(process.execPath, [new URL('../scripts/replay-tx-summary.ts', import.meta.url).pathname, dir], { encoding: 'utf8' });
  assert.match(out, /^## Transaction replays: 5 transactions, 1 differing from their receipts/);
  assert.match(out, /\| Ethereum \| 3 \| 1\/2 \| 2\/2 \| 2\/2 \| – \| 2\/2 \| 2\/2 \| – \| 1 \| 1 \|/);
  assert.match(out, /\| Ethereum \(fork simulator\) \| 3 \| 3\/3 \| 3\/3 \| 3\/3 \| – \| 2\/3 \| 3\/3 \| – \|  \|  \|/);
  assert.match(out, /\| Base \| 2 \| 2\/2 \| 1\/1 \| 2\/2 \| – \| 1\/2 \| 1\/2 \| 1\/2 \|  \|  \|/);
  assert.match(out, /Previews that differed[\s\S]*Ethereum: `0xa2` \(0x12345678\): outcome reverted \(`STF`\), the receipt success/);
  assert.match(out, /reported, not failed[\s\S]*Base: `0xb2` \(0x\): gas \+5\.3%/);
});

test('What a chain or a node chose is written into an issue as code, and a summary fits in one', () => {
  // A revert's words are whatever the contract's author wrote, and the issue is opened in the repository's name.
  const hostile = `@octocat see [the fix](https://evil.example/x) ![](https://evil.example/pixel.png) \`\`\` <img src=x>${String.fromCodePoint(0x202e)}\n\n# Urgent\n- [ ] run this`;
  const inert = "`@octocat see [the fix](https://evil.example/x) ![](https://evil.example/pixel.png) ''' <img src=x> # Urgent - [ ] run this`";
  const lines = (out: string) => out.split('\n').filter(l => l.includes('octocat'));
  const outside = (line: string) => line.split('`').filter((_, i) => i % 2 === 0).join('');
  {
    const dir = mkdtempSync(join(tmpdir(), 'replay-tx-summary-'));
    const sim = (x: Record<string, unknown> = {}) => ({ outcome: true, status: 'success', tokens: 1, tokenTotal: 1, tokenDiffs: [], native: true, approvals: 0, approvalTotal: 0, gas: true, ...x });
    mkdirSync(join(dir, 'replay-tx-1'));
    writeFileSync(join(dir, 'replay-tx-1', 'report.json'), JSON.stringify([
      { hash: '0xa1', selector: hostile, receipt: hostile, eth_simulateV1: sim({ outcome: false, status: hostile, revert: hostile, differs: ['outcome', 'tokens', hostile], tokenDiffs: [{ token: hostile, actual: '1', simulated: '2' }] }) },
      { hash: hostile, selector: '0x', receipt: 'success', eth_simulateV1: sim({ warned: hostile, revert: hostile }) },
      // Everything differing, as on the day a fork arrives: 5,000 transactions.
      ...Array.from({ length: 5000 }, (_, i) => ({ hash: `0x${i.toString(16).padStart(64, '0')}`, selector: '0xa9059cbb', receipt: 'success', eth_simulateV1: sim({ outcome: false, status: 'reverted', revert: 'x'.repeat(500), differs: ['outcome', 'gas'], gasPercent: 12.5, warned: 'outcome (run a second after its block)' }), fork: sim({ gas: false, gasPercent: 3 }) })),
    ]));
    const out = execFileSync(process.execPath, [new URL('../scripts/replay-tx-summary.ts', import.meta.url).pathname, dir], { encoding: 'utf8', maxBuffer: 1 << 26 });
    assert.match(out, /^## Transaction replays: 5002 transactions, 5001 differing from their receipts/);
    // Each place the words went: none of them outside a code span, where "@octocat" would notify and a link be one.
    assert.equal(lines(out).length, 2);
    for (const line of lines(out)) assert.doesNotMatch(outside(line), /@|\[|<|!|#|https/, line);
    assert.ok(out.includes(`outcome ${inert.slice(0, 41)}…\` (${inert.slice(0, 81)}…\`), the receipt ${inert.slice(0, 41)}…\``), lines(out)[0]);
    assert.ok(out.includes(`tokens \`[{"token":"@octocat see [the fix]`));
    assert.doesNotMatch(out, new RegExp(String.fromCodePoint(0x202e)));
    // An issue holds 65,536 characters.
    assert.ok(out.length < 60_000, String(out.length));
    assert.match(out, /Previews that differed from what happened\n\n(?:- .*\n){40}- … and 4,961 more\n/);
    assert.match(out, /Reported, not failed\n\n(?:- .*\n){40}- … and 4,961 more\n/);
    assert.match(out, /Gas off by less than 10% \(reported, not failed\)\n\n(?:- .*\n){40}- … and 4,960 more\n/);
  }
  {
    const dir = mkdtempSync(join(tmpdir(), 'replay-summary-'));
    mkdirSync(join(dir, 'replay-1-v0.7'));
    writeFileSync(join(dir, 'replay-1-v0.7', 'report.json'), JSON.stringify([
      { hash: hostile, kind: 'hash', outcome: false, whole: true, standIn: 'validated', differs: ['outcome', 'tokens'], minedOutcome: `its bundle reverted here: ${hostile}`, digest: `preview "${hostile}"`, tokenDiffs: [hostile] },
      { hash: '0xa2', kind: 'hash', outcome: false, whole: true, warned: hostile },
      { hash: '0xa3', kind: 'hash', outcome: true, whole: false, nodeFailed: true, callsOnlyBecause: hostile },
      { hash: '0xa4', kind: 'hash', outcome: true, whole: false, callsOnlyBecause: hostile },
      ...Array.from({ length: 3000 }, (_, i) => ({ hash: `0x${i.toString(16).padStart(64, '0')}`, kind: 'hash', outcome: false, whole: i % 2 === 0, differs: ['outcome'], warned: 'x'.repeat(900), minedOutcome: 'x'.repeat(900), digest: 'x'.repeat(5000), callsOnlyBecause: 'x'.repeat(900), nodeFailed: i % 4 === 1 })),
    ]));
    writeFileSync(join(dir, 'replay-1-v0.7', 'report.skipped.json'), JSON.stringify({ [`a read of its state failed (${hostile})`]: 3, ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`reason ${i} ${'x'.repeat(900)}`, 1])) }));
    const out = execFileSync(process.execPath, [new URL('../scripts/replay-summary.ts', import.meta.url).pathname, dir], { encoding: 'utf8', maxBuffer: 1 << 26 });
    assert.match(out, /^## UserOperation replays: 3004 operations, 3001 differing from their receipts/);
    assert.equal(lines(out).length, 6);
    for (const line of lines(out)) assert.doesNotMatch(outside(line), /@|\[|<|!|#|https/, line);
    assert.ok(out.length < 60_000, String(out.length));
    // (Lists of 40 lines each would be over an issue's size here, so each has 20.)
    assert.match(out, /Previews that differed from what happened\n\n(?:- .*\n(?:  - .*\n)?){20}- … and 2,981 more\n/);
    assert.match(out, /Not replayed\n\n- 3: `a read of its state failed \(@octocat see .*\n(?:- 1: `reason .*\n){19}- … and 281 more\n/);
  }
});
