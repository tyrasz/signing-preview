// Browser bundles:
//   dist/interceptor.js     – dependency-free EIP-1193 wrapper (for dApps, extensions, wallets)
//   dist/signing-preview.js – the full previewer, for running locally inside a wallet/extension without the API
import { build } from 'esbuild';

// A bundle is often copied on its own, so each says in its first line whose it is and on what terms. The full
// previewer holds code of others (THIRD-PARTY-NOTICES.md, which scripts/build-notices.ts writes from its source map).
const REPOSITORY = 'https://github.com/tyrasz/signing-preview';
const common = { bundle: true, format: 'esm', platform: 'browser', target: 'es2022', sourcemap: true, logLevel: 'info' } as const;
await build({ ...common, entryPoints: ['src/interceptor.ts'], outfile: 'dist/interceptor.js',
  banner: { js: `/*! signing-preview's interceptor (${REPOSITORY}): MIT licence. */` } });
await build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/signing-preview.js', minify: true,
  banner: { js: `/*! signing-preview (${REPOSITORY}): MIT licence, with code of others on their terms, among it ERC-4337 EntryPoint contract code under the GNU GPL, version 3. THIRD-PARTY-NOTICES.md, in the package and the repository, has each one's notice, licence and source. */` } });
