// The name a contract's published source gives it is its author's choice. Verification says the source is the
// code's, not whose the code is: anyone can publish a contract named Permit2. A preview that shows such a name says
// whose word it is, and says so louder where the name is that of a contract this previewer knows at another address.
import { builtinTokens, PERMIT2 } from '../chains.ts';
import { type PreviewBuilder, sameAddress } from '../format.ts';
import type { ContractAbi } from '../types.ts';
import { UNIVERSAL_ROUTERS, wrappedNative } from './universal-router.ts';
import { ROUTERS } from './uniswap-routers.ts';

/** ERC-4337's EntryPoints, v0.6 to v0.9: the same addresses on every chain. */
const ENTRY_POINTS = ['0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789', '0x0000000071727de22e5e9d8baf0edac6f37da032', '0x4337084d9e255ff0702461cf8895ce9e3b5ff108', '0x433709009b8330fda32311df1c2afa402ed8d009'];
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const letters = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * The contract this previewer knows by address that a name is the name of, on a chain: a few that are one
 * deployment everywhere, Uniswap's routers, and the chain's curated tokens (a contract named USDC). Not every
 * well-known contract, and it needn't be: what isn't here is said to be the contract's own word (info), and what
 * is here and elsewhere is a caution.
 */
function known(chainId: number, name: string): { what: string; addresses: string[] } | null {
  const n = name.toLowerCase();
  if (n === 'permit2') return { what: 'Permit2', addresses: [PERMIT2] };
  if (n === 'entrypoint') return { what: "ERC-4337's EntryPoint", addresses: ENTRY_POINTS };
  if (n === 'multicall3') return { what: 'Multicall3', addresses: [MULTICALL3] };
  if (n === 'universalrouter') {
    const addresses = Object.entries(UNIVERSAL_ROUTERS).filter(([, r]) => r.chains.includes(chainId)).map(([a]) => a);
    return addresses.length ? { what: "Uniswap's UniversalRouter", addresses } : null;
  }
  // Uniswap's routers before the Universal Router, as their sources name them (forks keep the names).
  const kind = ({ uniswapv2router02: 'v2', swaprouter: 'v3', swaprouter02: 'v3-02' } as const)[n];
  if (kind) {
    const addresses = Object.entries(ROUTERS).filter(([, r]) => r.kind === kind && r.chains.includes(chainId)).map(([a]) => a);
    return addresses.length ? { what: `Uniswap's ${name}`, addresses } : null;
  }
  if (n === 'weth9') { const weth = wrappedNative(chainId); return weth ? { what: "the chain's wrapped native token", addresses: [weth] } : null; }
  const sym = letters(name), token = sym.length >= 3 ? builtinTokens(chainId).find(t => letters(t.symbol) === sym) : undefined;
  return token ? { what: `the token ${token.symbol}`, addresses: [token.address] } : null;
}

/** Whether the name is one the deployment's operator gave (a 'user' ABI source), or the account's own delegate's. */
const ownWord = (c: ContractAbi) => !/^user\b/.test(c.source) && !/the code your account delegates to/.test(c.source);

/**
 * Says of a name shown for `address` whose word it is. Nothing where the contract has no name, where the name is
 * the operator's own, or where the contract is the known one of that name.
 */
export function contractNameWarnings(b: PreviewBuilder, chainId: number, address: string, contract: ContractAbi | null | undefined): void {
  if (!contract?.name || !ownWord(contract)) return;
  const k = known(chainId, contract.name);
  if (k?.addresses.some(a => sameAddress(a, address))) return;
  if (k) {
    b.warn('caution', 'contract_name_shared', `This contract's published source names it ${contract.name}, but it is not ${k.what} (${k.addresses[0]}${k.addresses.length > 1 ? `, or another of the ${k.addresses.length} addresses it is known at` : ''}). A name is its author's choice: another contract can carry it honestly, as a copy of the code does, or to be taken for the first.`);
  } else {
    b.warn('info', 'contract_name_unverified', `"${contract.name}" is the name this contract's published source gives it. A name is its author's choice, and says nothing of whose contract it is: anyone can publish one under any name.`);
  }
}
