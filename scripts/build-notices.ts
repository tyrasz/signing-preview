// Writes THIRD-PARTY-NOTICES.md: what the package carries that isn't this project's own, where, and on what terms.
//
//   npm run build:notices              (writes the file)
//   npm run build:notices -- --check   (fails if the committed file differs)
//
// Run it after `npm run build`: the packages whose code is in the browser bundles are read from the bundles' source
// maps (dist/*.js.map), each at the version installed and with its licence's text from node_modules. So a dependency
// that starts being bundled, or is bumped, changes this file, and --check (npm run check:package, in CI) fails until
// it is written again. It also fails if the package wouldn't carry the files the notices name (package.json's
// "files").
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const text = (path: string) => read(path).replace(/\r\n/g, '\n').trim();

type Bundled = { name: string; version: string; license: string; dir: string; licenceText: string };
/** The packages a bundle holds code of, and whether it holds a file of this project's. */
function bundle(file: string): { packages: Bundled[]; own: (source: string) => boolean } {
  const { sources } = JSON.parse(read(`${file}.map`)) as { sources: string[] };
  const paths = sources.map(s => normalize(join('dist', s)));
  const dirs = new Set<string>();
  for (const p of paths) {
    const at = p.lastIndexOf('node_modules/');
    if (at < 0) { if (!p.startsWith('src/') && !p.startsWith('mocks/')) throw new Error(`${file}: ${p} is neither this project's nor a package's`); continue; }
    const parts = p.slice(at + 'node_modules/'.length).split('/');
    dirs.add(p.slice(0, at + 'node_modules/'.length) + parts.slice(0, parts[0].startsWith('@') ? 2 : 1).join('/'));
  }
  const packages = [...dirs].map(dir => {
    const { name, version, license } = JSON.parse(read(`${dir}/package.json`)) as { name: string; version: string; license?: string };
    const licence = readdirSync(join(root, dir)).find(f => /^licen[cs]e(\.md|\.txt)?$/i.test(f));
    if (!licence || typeof license !== 'string') throw new Error(`${dir}: no licence file, or no licence named in its package.json`);
    return { name, version, license, dir, licenceText: text(`${dir}/${licence}`) };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return { packages, own: source => paths.includes(source) };
}

const full = bundle('dist/signing-preview.js');
const interceptor = bundle('dist/interceptor.js');
if (interceptor.packages.length) throw new Error(`dist/interceptor.js now holds ${interceptor.packages.map(p => p.name).join(', ')}: say so in the notices`);
if (!full.own('src/entrypoint-simulations.ts')) throw new Error("dist/signing-preview.js no longer holds the EntryPoint simulation code: the notices say it does");
if (full.own('src/b20-reference.ts')) throw new Error('dist/signing-preview.js now holds the B20 reference code: the notices say it does not');

// What the notices point at goes with the package.
const { files } = JSON.parse(read('package.json')) as { files: string[] };
for (const needed of ['THIRD-PARTY-NOTICES.md', 'LICENSES', 'vendor/entrypoint-simulations']) {
  if (!files.includes(needed)) throw new Error(`package.json's "files" must name ${needed}: the notices point at it`);
}
for (const needed of ['LICENSE', 'LICENSES/GPL-3.0.txt', 'LICENSES/LGPL-3.0.txt', 'vendor/entrypoint-simulations/README.md', 'vendor/base-std/LICENSE']) {
  if (!existsSync(join(root, needed))) throw new Error(`${needed} is missing: the notices point at it`);
}

const quoted = (s: string) => s.split('\n').map(l => (l ? `    ${l}` : '')).join('\n');
const notices = `# Third-party notices

signing-preview's own code is under the MIT licence ([LICENSE](LICENSE)). The package also carries work of others,
on their terms. This file names each such work: what it is, where it is in the package, and its licence.
\`scripts/build-notices.ts\` writes it (\`npm run build:notices\`), and \`npm run check:package\` fails if it is out
of date.

The packages this one depends on (\`dependencies\` in \`package.json\`) are installed by npm beside it, each with
its own licence, and aren't listed here, except those whose code is copied into the browser bundle.

## Compiled contract code

### ERC-4337 EntryPoint simulation code (GNU GPL, version 3)

- **Where:** \`dist/lib/src/entrypoint-simulations.js\` (from \`src/entrypoint-simulations.ts\`), and inside the
  browser bundle \`dist/signing-preview.js\`. It is not in \`dist/interceptor.js\`.
- **What:** EVM runtime code for the ERC-4337 EntryPoints v0.6, v0.7, v0.8 and v0.9: four hexadecimal strings. A
  simulation hands one to the chain's node, or to the local EVM, as the code at the EntryPoint's address; it runs
  there, as a contract. It is compiled from eth-infinitism's
  [account-abstraction](https://github.com/eth-infinitism/account-abstraction) contracts and
  [OpenZeppelin Contracts](https://github.com/OpenZeppelin/openzeppelin-contracts), with changes to four files.
- **Licence:** the EntryPoint's source files are marked \`GPL-3.0\`, with files marked \`LGPL-3.0-only\` and \`MIT\`
  among those they import (OpenZeppelin's are MIT). This compiled code is therefore passed on under the GNU General
  Public License, version 3, whose text is in [LICENSES/GPL-3.0.txt](LICENSES/GPL-3.0.txt); the Lesser GPL's is
  in [LICENSES/LGPL-3.0.txt](LICENSES/LGPL-3.0.txt). It comes with no warranty (sections 15 and 16 of the GPL).
- **Source:** [vendor/entrypoint-simulations](vendor/entrypoint-simulations) holds every source file the code is
  compiled from, as compiled, and its README names the packages they came from, the compilers and settings, and
  what was changed and when. The folder is in the package and in the repository
  (https://github.com/tyrasz/signing-preview), where \`scripts/build-entrypoint-simulations.ts\` builds the code
  and CI checks that the folder is exactly what it was compiled from. OpenZeppelin's package carries no licence
  file: the notice kept for its code is the header of each of its files there.
- **If you pass it on:** whoever passes on this code, in the package or in a bundle of their own, passes it on
  under the GPL: with this notice, the licence's text and the source (or an offer of it, as the licence's section 6
  sets out). Whether the GPL's terms reach the rest of a program that includes this code is a question this
  project doesn't answer for you; it depends on how you combine and distribute it, and is yours to settle.

### Base B20 reference code (MIT)

- **Where:** \`dist/lib/src/b20-reference.js\` (from \`src/b20-reference.ts\`). It is in neither browser bundle.
- **What:** EVM runtime code the local EVM runs in place of Base's native B20 tokens and their registries,
  compiled from the Solidity references of the [Base Standard Library](https://github.com/base/base-std), with the
  changes \`scripts/build-b20.ts\` lists. The sources are in the repository, in \`vendor/base-std\`.
- **Licence:**

${quoted(text('vendor/base-std/LICENSE'))}

## JavaScript copied into \`dist/signing-preview.js\`

The browser bundle holds this project's code and the code it imports from these packages, minified.
\`dist/interceptor.js\` holds this project's code only.

${full.packages.map(p => `### ${p.name} ${p.version} (${p.license})\n\n${quoted(p.licenceText)}`).join('\n\n')}

## Not in the package

The repository's tests use contract code and sources of others as fixtures, on their own terms:
[test/fixtures/README.md](https://github.com/tyrasz/signing-preview/blob/main/test/fixtures/README.md) lists them.
`;

const target = join(root, 'THIRD-PARTY-NOTICES.md');
if (process.argv.includes('--check')) {
  if (!existsSync(target) || readFileSync(target, 'utf8') !== notices) {
    console.error('THIRD-PARTY-NOTICES.md is out of date: run `npm run build` and then `npm run build:notices`');
    process.exit(1);
  }
  console.log(`THIRD-PARTY-NOTICES.md names what the package carries (${full.packages.map(p => `${p.name} ${p.version}`).join(', ')})`);
} else {
  writeFileSync(target, notices);
  console.log(`THIRD-PARTY-NOTICES.md: ${full.packages.length} bundled packages`);
}
