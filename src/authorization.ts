// What makes an EIP-7702 authorization's signature one the chain applies, and the account it recovers to.
import type { Hex } from 'viem';
import { recoverAuthorizationAddress } from 'viem/utils';

/** secp256k1's group order, and half of it: the most `s` may be (EIP-2's low-s rule, which EIP-7702 applies). */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n, HALF_N = N / 2n;

/**
 * Whether the chain applies an authorization so signed: EIP-7702 has a node skip one whose y_parity isn't 0 or 1, or
 * whose s is over half the group order (or r or s out of range). The local EVM, the previews and the replays had
 * recovered an authority from either and applied it: on Ethereum (2026-11-16) an authorization with s replaced by
 * n - s, or its parity given as 27, delegated the account locally (code size 23, 81,362 gas) where the node skipped
 * it (no code, 49,127 gas). None of 2,434 mined authorizations had either form.
 */
export function appliedSignature(sig: { r: Hex | string; s: Hex | string; yParity?: number | bigint | string }): boolean {
  try {
    const r = BigInt(sig.r), s = BigInt(sig.s);
    if (r <= 0n || r >= N || s <= 0n || s > HALF_N) return false;
    if (sig.yParity !== undefined && sig.yParity !== null) { const y = BigInt(sig.yParity); if (y !== 0n && y !== 1n) return false; }
    return true;
  } catch { return false; }
}

/** A signed authorization as a node's JSON has it, or as a request's was read (quantities as numbers or hex). */
export interface SignedAuthorization { address: string; chainId: number | bigint | string; nonce: number | bigint | string; r: string; s: string; yParity: number | bigint | string }

/** How many recovered authorities are kept, and how many recoveries are made before the event loop gets a turn. */
const KEPT = 2048, AT_ONCE = 8;
const recovered = new Map<string, string | null>();
let recoveries = 0;
const turn = (): Promise<void> => new Promise(resolve => {
  const immediate = (globalThis as { setImmediate?: (f: () => void) => unknown }).setImmediate;
  if (immediate) immediate(resolve); else setTimeout(resolve, 0);
});

/**
 * The account an authorization's signature recovers to (lower case), which is the account it changes: null where
 * the chain doesn't apply the signature (appliedSignature) or nothing can be recovered from it.
 *
 * Recovered once, and not all in one stretch. A recovery is arithmetic that nothing interrupts (a millisecond
 * where this was measured), a transaction's gas pays for 670 authorizations on Ethereum (25,000 each of
 * 16,777,216) and more elsewhere, and a request's size allows 1,300. A preview recovered each for what it says of
 * it, again to learn what the sender's own account delegates to where the transaction calls it, and again for each
 * simulation's overrides and the local EVM's run: 923 authorizations were 1,048 ms (2,178 ms in a call to the
 * sender's account) in which the process answered nothing else, a health check included. What a signature
 * recovers to depends on nothing but the authorization, so it is kept (the last KEPT), and every AT_ONCE
 * recoveries the event loop gets a turn: the same 923 took 763 ms, 13 ms at most without a turn, and 12 ms again.
 */
export async function authorityOf(a: SignedAuthorization): Promise<string | null> {
  let key: string;
  try { key = `${BigInt(a.chainId)}:${a.address.toLowerCase()}:${BigInt(a.nonce)}:${BigInt(a.r)}:${BigInt(a.s)}:${BigInt(a.yParity)}`; } catch { return null; }
  const known = recovered.get(key);
  if (known !== undefined) return known;
  let authority: string | null = null;
  if (appliedSignature(a)) {
    if (++recoveries % AT_ONCE === 0) await turn();
    try {
      authority = (await recoverAuthorizationAddress({ authorization: { address: a.address as Hex, chainId: Number(a.chainId), nonce: Number(a.nonce) }, signature: { r: a.r as Hex, s: a.s as Hex, yParity: Number(a.yParity) } })).toLowerCase();
    } catch { /* nothing recovers from it: the chain skips it */ }
  }
  if (recovered.size >= KEPT) recovered.delete(recovered.keys().next().value!);
  recovered.set(key, authority);
  return authority;
}
