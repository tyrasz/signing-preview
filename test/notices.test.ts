// What the repository carries of others' work is said where it is carried: contract code in src is this project's
// own or named in THIRD-PARTY-NOTICES.md, and each fixture holding deployed contract code is listed, with its
// sources' licences, in test/fixtures/README.md. A new one fails here until it is said too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url).pathname;
const read = (path: string) => readFileSync(`${root}${path}`, 'utf8');

test("Contract code in src is this project's own or named in the third-party notices", () => {
  const holding = (readdirSync(`${root}src`, { recursive: true }) as string[])
    .filter(f => f.endsWith('.ts') && /0x[0-9a-f]{1200,}/i.test(read(`src/${f}`))).sort();
  // probe-code.ts is compiled from contracts/SimulationProbe.sol, this project's own.
  assert.deepEqual(holding, ['b20-reference.ts', 'entrypoint-simulations.ts', 'probe-code.ts']);
  const notices = read('THIRD-PARTY-NOTICES.md');
  for (const f of ['src/entrypoint-simulations.ts', 'src/b20-reference.ts', 'LICENSES/GPL-3.0.txt', 'vendor/entrypoint-simulations']) assert.ok(notices.includes(f), f);
  assert.match(read('src/entrypoint-simulations.ts'), /^\/\/ SPDX-License-Identifier: GPL-3\.0-only\n/);
  assert.equal(JSON.parse(read('package.json')).license, 'MIT AND GPL-3.0-only');
  assert.match(read('LICENSES/GPL-3.0.txt'), /^\s+GNU GENERAL PUBLIC LICENSE\n\s+Version 3, 29 June 2007\n/);
});

test('Each fixture holding deployed contract code is listed with what its sources say of their licence', () => {
  const listed = read('test/fixtures/README.md');
  const missing: string[] = [];
  for (const file of readdirSync(`${root}test/fixtures`).filter(f => f.endsWith('.json'))) {
    const walk = (value: unknown, key: string, parent: Record<string, unknown> | undefined, parentKey: string): void => {
      if (typeof value === 'string') {
        // A contract's code: at least 1,000 bytes, under `code`, or under its address in `codes` or `contracts`.
        if (!/^0x[0-9a-f]{2000,}$/i.test(value) || !(key === 'code' || parentKey === 'codes' || parentKey === 'contracts')) return;
        const address = key === 'code' ? parent?.address : key;
        if (!listed.includes(`\`${file}\``)) missing.push(file);
        else if (typeof address === 'string' && !listed.includes(address.toLowerCase())) missing.push(`${file}: ${address}`);
      } else if (Array.isArray(value)) value.forEach(v => walk(v, key, undefined, key));
      else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, k, value as Record<string, unknown>, key);
    };
    walk(JSON.parse(read(`test/fixtures/${file}`)), '', undefined, '');
  }
  assert.deepEqual(missing, []);
});
