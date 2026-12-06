import { formatUnits, PreviewBuilder } from '../format.ts';
import type { AssetChange, Dependencies, PreviewContext, TokenInfo } from '../types.ts';
import { impersonatedNative, impersonatedToken } from '../tokens.ts';
import { CHAINS } from '../chains.ts';
import { isRpcError } from '../rpc.ts';

export interface Tx {
  chainId: number;
  from: string;
  /** Null for contract creation. */
  to: string | null;
  data: `0x${string}`;
  value: bigint;
  /** EIP-7702 authorization list (type-4 transactions). */
  authorizations?: AuthorizationRequest[];
  /** The request named an authorization list with nothing in it: a type-4 transaction the network refuses. */
  emptyAuthorizations?: true;
  /** The sender's code will be in place when this runs though the chain shows none yet (a UserOperation that deploys its account first). */
  codeInPlace?: boolean;
  /** The request's own gas limit, fees and nonce, when it sets them (wallets usually fill them in). */
  gas?: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  nonce?: bigint;
  /** The request's EIP-2930 access list: it costs gas up front and warms what it names, and adds to an OP Stack L1 fee. */
  accessList?: { address: string; storageKeys: string[] }[];
  /**
   * The transaction's own sender, where `from` stands for an account acting inside it: a call read as another
   * account's (src/evm/smart-account.ts, accountCallAdapter), which can come back into the sender's own account.
   */
  origin?: string;
  /** With `origin`: the authorizations the sender sends for its own account and has yet to sign, which aren't `from`'s. */
  originAuthorizations?: AuthorizationRequest[];
}

/** One EIP-7702 authorization, as requested: unsigned (the wallet signs it for the sender) or already signed. */
export interface AuthorizationRequest {
  /** The contract the account will delegate to; the zero address clears a delegation. */
  address: string;
  /** 0 means valid on every chain; undefined leaves it to the wallet (this chain). */
  chainId?: number;
  nonce?: bigint;
  signature?: { r: `0x${string}`; s: `0x${string}`; yParity: number };
}

export interface Decoded {
  title: string;
  summary: string;
  decoder: string;
  status: 'full' | 'partial' | 'opaque';
  b: PreviewBuilder;
  assetChanges: AssetChange[];
  /** Approvals the decoded request itself shows (e.g. a router's Permit2 permit step), so they aren't "hidden". */
  declaredApprovals?: { kind: 'erc20' | 'permit2' | 'erc721' | 'operator'; token: string; spender: string }[];
  /**
   * Tokens the call changes without naming them in its calldata (a lending pool's interest-bearing and debt tokens),
   * for simulators that read balances rather than logs.
   */
  watch?: string[];
  /**
   * The account the transaction has act, where that isn't its sender: a smart account whose own code makes the calls
   * the sender hands it (src/evm/smart-account.ts, accountCallAdapter). The decoded changes are that account's, and a
   * simulation's are told of it as well as of the sender (src/evm/transaction.ts).
   */
  account?: string;
  /**
   * Other accounts the transaction's calls have act: those a batch of the sender's own account hands calls on to
   * (src/evm/smart-account.ts). What they move isn't the sender's, and a simulation's changes are read for them too.
   */
  actors?: string[];
}

export interface AdapterEnv {
  deps: Dependencies;
  context: PreviewContext;
}

export type Adapter = (tx: Tx, env: AdapterEnv) => Promise<Decoded | null>;

/**
 * The block a decoder's own reads of the chain are of: for a replayed transaction, the block before its own (what
 * it found, but for the transactions before it in its block); else the latest. Read on the latest state, what a
 * replayed claim had already claimed was all of it: the claim itself.
 */
export const readsAt = (env: AdapterEnv): string => env.context.replay?.at.block ?? 'latest';

/**
 * Whether the contract says it is an NFT collection (ERC-721, asked by ERC-165). approve and transferFrom are spelled
 * there as a token's are, and their number is one NFT's ID, not an amount. Undefined where it can't be asked.
 */
export async function saysErc721(env: AdapterEnv, chainId: number, address: string): Promise<boolean | undefined> {
  const rpc = env.deps.rpc;
  if (!rpc?.has(chainId)) return undefined;
  try { return /^0x0{63}1$/.test(String(await rpc.call(chainId, 'eth_call', [{ to: address, data: `0x01ffc9a780ac58cd${'0'.repeat(56)}` }, readsAt(env)]))); }
  catch (e) { return isRpcError(e) ? false : undefined; }
}

export function decoded(partial: Omit<Decoded, 'b' | 'assetChanges'> & { b?: PreviewBuilder; assetChanges?: AssetChange[] }): Decoded {
  return { b: partial.b ?? new PreviewBuilder(), assetChanges: partial.assetChanges ?? [], ...partial } as Decoded;
}

export async function tokenInfo(env: AdapterEnv, chainId: number, address: string): Promise<TokenInfo | undefined> {
  try {
    return (await env.deps.tokens?.get(chainId, address)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** "100.5 USDC", or "1500000 raw units of token 0xabc…" when metadata is unknown. */
export function tokenAmount(raw: bigint, token: TokenInfo | undefined, address: string): string {
  return token ? `${formatUnits(raw, token.decimals)} ${token.symbol}` : `${raw.toString()} base units of token ${address}`;
}

export function nativeAmount(chainId: number, raw: bigint): string {
  const chain = CHAINS[chainId];
  return `${formatUnits(raw, chain?.nativeDecimals ?? 18)} ${chain?.nativeSymbol ?? 'native units'}`;
}

export function selectorOf(data: string): string | null {
  return data.length >= 10 ? data.slice(0, 10).toLowerCase() : null;
}

/**
 * Warnings about where a token's name came from. On-chain metadata is self-reported; a token copying a curated
 * symbol from a different address is almost always a fake, as is one named as the chain's own coin; non-ASCII
 * symbols can be homoglyph look-alikes, and a symbol can be a sentence about itself.
 */
export function tokenSourceWarnings(b: PreviewBuilder, chainId: number, info: TokenInfo | undefined) {
  if (!info) return;
  const chain = CHAINS[chainId]?.name ?? `chain ${chainId}`;
  const fake = impersonatedToken(chainId, info), coin = fake ? null : impersonatedNative(chainId, info);
  if (fake) {
    b.warn('danger', 'token_impersonation', `This token calls itself ${info.symbol}, but it is not the real ${fake.symbol} on ${chain} (${fake.address}). It is very likely a fake.`);
  } else if (coin) {
    b.warn('danger', 'token_impersonation', `This token calls itself ${info.symbol}, but ${coin} is ${chain}'s own coin, which is no token: the contract at ${info.address} is something else under its name. It is very likely a fake.`);
  } else if (info.source === 'onchain') {
    b.warn('info', 'token_metadata_unverified', `The name "${info.symbol}" and decimals were read from the token contract itself; anyone can deploy a token with any name.`);
  }
  if (info.hidden) b.warn('caution', 'token_symbol_hidden', `This token's symbol is written with characters that don't show, or that turn the text around them right to left. They are left out here: its letters are "${info.symbol}", whatever it looks like elsewhere.`);
  if (/[^\x20-\x7e]/.test(info.symbol)) b.warn('caution', 'token_symbol_lookalike', `The symbol "${info.symbol}" contains non-ASCII characters, which can be used to imitate well-known tokens.`);
  if (/\s/.test(info.symbol) && info.source !== 'builtin' && info.source !== 'tokenlist') b.warn('caution', 'token_symbol_phrase', `This token's symbol is a phrase ("${info.symbol}"), where a symbol is a word: it is the token's own text about itself, and no one else's.`);
}
