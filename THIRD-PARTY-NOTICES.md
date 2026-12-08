# Third-party notices

signing-preview's own code is under the MIT licence ([LICENSE](LICENSE)). The package also carries work of others,
on their terms. This file names each such work: what it is, where it is in the package, and its licence.
`scripts/build-notices.ts` writes it (`npm run build:notices`), and `npm run check:package` fails if it is out
of date.

The packages this one depends on (`dependencies` in `package.json`) are installed by npm beside it, each with
its own licence, and aren't listed here, except those whose code is copied into the browser bundle.

## Compiled contract code

### ERC-4337 EntryPoint simulation code (GNU GPL, version 3)

- **Where:** `dist/lib/src/entrypoint-simulations.js` (from `src/entrypoint-simulations.ts`), and inside the
  browser bundle `dist/signing-preview.js`. It is not in `dist/interceptor.js`.
- **What:** EVM runtime code for the ERC-4337 EntryPoints v0.6, v0.7, v0.8 and v0.9: four hexadecimal strings. A
  simulation hands one to the chain's node, or to the local EVM, as the code at the EntryPoint's address; it runs
  there, as a contract. It is compiled from eth-infinitism's
  [account-abstraction](https://github.com/eth-infinitism/account-abstraction) contracts and
  [OpenZeppelin Contracts](https://github.com/OpenZeppelin/openzeppelin-contracts), with changes to four files.
- **Licence:** the EntryPoint's source files are marked `GPL-3.0`, with files marked `LGPL-3.0-only` and `MIT`
  among those they import (OpenZeppelin's are MIT). This compiled code is therefore passed on under the GNU General
  Public License, version 3, whose text is in [LICENSES/GPL-3.0.txt](LICENSES/GPL-3.0.txt); the Lesser GPL's is
  in [LICENSES/LGPL-3.0.txt](LICENSES/LGPL-3.0.txt). It comes with no warranty (sections 15 and 16 of the GPL).
- **Source:** [vendor/entrypoint-simulations](vendor/entrypoint-simulations) holds every source file the code is
  compiled from, as compiled, and its README names the packages they came from, the compilers and settings, and
  what was changed and when. The folder is in the package and in the repository
  (https://github.com/tyrasz/signing-preview), where `scripts/build-entrypoint-simulations.ts` builds the code
  and CI checks that the folder is exactly what it was compiled from. OpenZeppelin's package carries no licence
  file: the notice kept for its code is the header of each of its files there.
- **If you pass it on:** whoever passes on this code, in the package or in a bundle of their own, passes it on
  under the GPL: with this notice, the licence's text and the source (or an offer of it, as the licence's section 6
  sets out). Whether the GPL's terms reach the rest of a program that includes this code is a question this
  project doesn't answer for you; it depends on how you combine and distribute it, and is yours to settle.

### Base B20 reference code (MIT)

- **Where:** `dist/lib/src/b20-reference.js` (from `src/b20-reference.ts`). It is in neither browser bundle.
- **What:** EVM runtime code the local EVM runs in place of Base's native B20 tokens and their registries,
  compiled from the Solidity references of the [Base Standard Library](https://github.com/base/base-std), with the
  changes `scripts/build-b20.ts` lists. The sources are in the repository, in `vendor/base-std`.
- **Licence:**

    MIT License

    Copyright (c) 2026 Base

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## JavaScript copied into `dist/signing-preview.js`

The browser bundle holds this project's code and the code it imports from these packages, minified.
`dist/interceptor.js` holds this project's code only.

### @msgpack/msgpack 3.1.3 (ISC)

    Copyright 2019 The MessagePack Community.

    Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

    THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

### @noble/curves 1.9.1 (MIT)

    The MIT License (MIT)

    Copyright (c) 2022 Paul Miller (https://paulmillr.com)

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the “Software”), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in
    all copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
    THE SOFTWARE.

### @noble/hashes 1.8.0 (MIT)

    The MIT License (MIT)

    Copyright (c) 2022 Paul Miller (https://paulmillr.com)

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the “Software”), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in
    all copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
    THE SOFTWARE.

### abitype 1.2.3 (MIT)

    MIT License

    Copyright (c) 2022-present weth, LLC

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

### viem 2.58.10 (MIT)

    MIT License

    Copyright (c) 2023-present weth, LLC

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## Not in the package

The repository's tests use contract code and sources of others as fixtures, on their own terms:
[test/fixtures/README.md](https://github.com/tyrasz/signing-preview/blob/main/test/fixtures/README.md) lists them.
