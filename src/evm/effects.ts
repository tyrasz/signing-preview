// What a simulated transaction does to the account: balance changes (fungible and NFT) and the permissions it
// leaves in place. Shared by single transactions and EIP-5792 batches.
import { formatUnits, groupThousands, isUnlimited, PreviewBuilder, sameAddress, shortAddress, utcDate } from '../format.ts';
import { chainName, CHAINS } from '../chains.ts';
import type { ApprovalChange, AssetChange, Dependencies, SimulatedApproval, SimulatedNftTransfer, SimulatedTransfer, SimulationResult, TokenInfo } from '../types.ts';
import { tokenInfo, tokenSourceWarnings } from './common.ts';
import { approvalKey } from '../simulation.ts';

interface Account { chainId: number; from: string }
/** simulated_events: from transfer logs; simulated_state: from balances read before and after (SimulationProbe). */
type Basis = 'simulated_events' | 'simulated_state';

/** Nets simulated fungible transfers into per-asset changes for the account. */
export async function netChanges(transfers: SimulatedTransfer[], account: Account, deps: Dependencies, b: PreviewBuilder, basis: Basis = 'simulated_events'): Promise<AssetChange[]> {
  const net = new Map<string, bigint>();
  for (const t of transfers) {
    const asset = t.asset.toLowerCase();
    if (sameAddress(t.from, account.from)) net.set(asset, (net.get(asset) ?? 0n) - t.raw);
    if (sameAddress(t.to, account.from)) net.set(asset, (net.get(asset) ?? 0n) + t.raw);
  }
  const out: AssetChange[] = [];
  const env = { deps, context: {} };
  for (const [asset, delta] of net) {
    if (delta === 0n) continue;
    const chain = CHAINS[account.chainId];
    const info = asset === 'native' ? { symbol: chain?.nativeSymbol ?? 'native', decimals: chain?.nativeDecimals ?? 18 } : await tokenInfo(env, account.chainId, asset);
    if (asset !== 'native') tokenSourceWarnings(b, account.chainId, info as TokenInfo | undefined);
    // A token with nothing to read and no code yet: the transaction itself creates it. Where a contract lands can
    // follow from who sends the transaction or when (an operation on Base minted a new token at one address in its
    // bundle and at another in each simulation), so the address shown is this simulation's.
    if (asset !== 'native' && !info && delta > 0n && await codeless(deps, account.chainId, asset)) {
      b.warn('info', 'token_created_here', `The token at ${asset} doesn't exist yet: it is created as this runs, so its name and decimals can't be read beforehand, and it can land at another address than the simulation's (where a contract is created can depend on who sends the transaction, and when).`);
    }
    const abs = delta < 0n ? -delta : delta;
    out.push({ direction: delta < 0n ? 'out' : 'in', account: account.from, amount: info ? formatUnits(abs, info.decimals) : abs.toString(), symbol: info?.symbol ?? asset, raw: abs.toString(), asset,
      standard: asset === 'native' ? 'native' : 'erc20', basis });
  }
  return out;
}

/** Whether the chain has no code at this address now (unknown counts as having some). */
export async function codeless(deps: Dependencies, chainId: number, address: string): Promise<boolean> {
  if (!deps.rpc?.has(chainId)) return false;
  try { return String(await deps.rpc.call(chainId, 'eth_getCode', [address, 'latest'])) === '0x'; } catch { return false; }
}

export const shortId = (id: bigint) => { const s = id.toString(); return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s; };

export async function collectionLabel(deps: Dependencies, chainId: number, address: string): Promise<{ label: string; named: boolean }> {
  try {
    const c = await deps.tokens?.collection?.(chainId, address);
    const name = c?.symbol || c?.name;
    if (name) return { label: name, named: true };
  } catch { /* unnamed */ }
  return { label: `NFT ${shortAddress(address)}`, named: false };
}

/** Nets NFT transfers per token ID: ERC-721 in/out, ERC-1155 by amount. Shown as e.g. "BAYC #42". */
export async function nftChanges(transfers: SimulatedNftTransfer[], account: Account, deps: Dependencies, b: PreviewBuilder, basis: Basis = 'simulated_events'): Promise<AssetChange[]> {
  const net = new Map<string, { t: SimulatedNftTransfer; delta: bigint }>();
  for (const t of transfers) {
    const key = `${t.standard}:${t.collection.toLowerCase()}:${t.tokenId}`;
    const e = net.get(key) ?? { t, delta: 0n };
    if (sameAddress(t.from, account.from)) e.delta -= t.amount;
    if (sameAddress(t.to, account.from)) e.delta += t.amount;
    net.set(key, e);
  }
  const out: AssetChange[] = [];
  let namedIncoming = false;
  for (const { t, delta } of net.values()) {
    if (delta === 0n) continue;
    const c = await collectionLabel(deps, account.chainId, t.collection);
    if (c.named && delta > 0n) namedIncoming = true;
    const abs = delta < 0n ? -delta : delta;
    // (An ERC-1155's amount with thousands separators, as a token's has: a prediction market's outcome tokens move by the million.)
    out.push({ direction: delta < 0n ? 'out' : 'in', account: account.from, amount: groupThousands(abs.toString()), symbol: `${c.label} #${shortId(t.tokenId)}`, raw: abs.toString(),
      asset: t.collection.toLowerCase(), standard: t.standard, tokenId: t.tokenId.toString(), basis });
  }
  // Scam airdrops copy famous collection names, so a received NFT's name proves nothing.
  if (namedIncoming) b.warn('info', 'nft_metadata_unverified', 'NFT collection names come from the contracts themselves and are easy to copy; check the collection address before trusting a received NFT.');
  return out;
}

/**
 * The permissions the account has granted when the transaction ends, for each token and spender (or NFT).
 * `state` (read from the tokens after the simulation) wins; otherwise the last approval event does. Events alone can
 * be stale: USDC, OpenZeppelin 5 tokens and Permit2 spend allowances without an event, while older OpenZeppelin
 * tokens emit one on every spend. `callTo` marks approvals that are the call itself (approve(), Permit2.approve).
 */
export async function approvalChanges(events: { approval: SimulatedApproval; callTo: string | null }[], account: Account, deps: Dependencies, state: SimulatedApproval[] = []): Promise<ApprovalChange[]> {
  const last = new Map<string, { approval: SimulatedApproval; direct: boolean; read: boolean } | null>();
  const isZero = (a: string) => /^0x0{40}$/.test(a);
  for (const { approval: a, callTo } of events) {
    if (!sameAddress(a.owner, account.from)) continue;
    // ERC-721 contracts clear a token's approval (to the zero address) on every transfer: not a user-facing change.
    if (a.kind === 'erc721' && isZero(a.spender)) { last.set(approvalKey(a), null); continue; }
    last.set(approvalKey(a), { approval: a, direct: sameAddress(a.emitter, callTo), read: false });
  }
  for (const s of state) {
    const key = approvalKey(s), entry = last.get(key);
    if (!entry || !sameAddress(s.owner, account.from)) continue;
    if (s.kind === 'erc721' && isZero(s.spender)) { last.set(key, null); continue; }
    last.set(key, { ...entry, approval: { ...entry.approval, spender: s.spender, amount: s.amount, approved: s.approved, expiration: s.expiration ?? entry.approval.expiration }, read: true });
  }
  const env = { deps, context: {} };
  const out: ApprovalChange[] = [];
  for (const entry of last.values()) {
    if (!entry) continue;
    const { approval: a, direct, read } = entry;
    const base = { kind: a.kind, owner: account.from, spender: a.spender, token: a.token, direct, basis: read ? 'simulated_state' as const : 'simulated_events' as const };
    if (a.kind === 'operator') {
      const c = await collectionLabel(deps, account.chainId, a.token);
      out.push({ ...base, symbol: c.label, allowance: a.approved ? 'all NFTs in the collection' : 'revoked', revoked: !a.approved });
    } else if (a.kind === 'erc721') {
      const c = await collectionLabel(deps, account.chainId, a.token);
      out.push({ ...base, symbol: c.label, allowance: `${c.label} #${shortId(a.tokenId ?? 0n)}`, tokenId: (a.tokenId ?? 0n).toString(), revoked: false });
    } else {
      const amount = a.amount ?? 0n;
      const info = await tokenInfo(env, account.chainId, a.token);
      const symbol = info?.symbol ?? shortAddress(a.token);
      const allowance = amount === 0n ? 'none' : isUnlimited(amount) ? 'unlimited' : info ? `${formatUnits(amount, info.decimals)} ${symbol}` : `${amount} (base units)`;
      out.push({ ...base, symbol, allowance, raw: amount.toString(), revoked: amount === 0n, ...(a.expiration && { expiration: a.expiration }) });
    }
  }
  return out;
}

/**
 * Warns about permissions granted along the way by another call (e.g. a router setting a Permit2 allowance, or a
 * smart account's execute()). Direct approve calls are already flagged by their decoders.
 */
export function approvalWarnings(b: PreviewBuilder, approvals: ApprovalChange[], nowMs = Date.now()) {
  // One warning per kind (the builder keeps one per code), listing every approval of that kind.
  const groups = new Map<string, { severity: 'info' | 'caution' | 'danger'; parts: string[] }>();
  const add = (severity: 'info' | 'caution' | 'danger', code: string, text: string) => {
    const g = groups.get(code) ?? { severity, parts: [] };
    g.parts.push(text);
    groups.set(code, g);
  };
  for (const a of approvals) {
    if (a.direct || a.revoked) continue;
    const who = shortAddress(a.spender);
    const date = a.expiration ? utcDate(a.expiration) : null;
    const until = a.expiration && a.expiration * 1000 > nowMs ? (date ? ` until ${date}` : ' with no expiry') : '';
    const via = a.kind === 'permit2' ? ' through Permit2' : '';
    if (a.kind === 'operator') add('danger', 'hidden_approval_for_all', `${who} can transfer every NFT you hold in ${a.symbol}`);
    else if (a.kind === 'erc721') add('caution', 'hidden_nft_approval', `${who} can transfer your ${a.allowance}`);
    else if (a.allowance === 'unlimited') add('caution', 'hidden_unlimited_approval', `${who} can spend an unlimited amount of your ${a.symbol}${via}${until}`);
    else add('info', 'hidden_approval', `${who} can spend up to ${a.allowance} from your account${via}${until}`);
  }
  const list = (parts: string[]) => parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join('; ')}; and ${parts[parts.length - 1]}`;
  for (const [code, g] of groups) {
    const tail = code === 'hidden_approval_for_all' ? ' This is the most common NFT drain pattern; only allow it for marketplaces you trust.' : '';
    b.warn(g.severity, code, `Set by this transaction along the way: after it, ${list(g.parts)}.${tail}`);
  }
}

/** A gas limit for a priced run of a call that used this much at no price: twice it, or 100,000 more if that is more. */
export const roomFor = (gasUsed: bigint): bigint => (gasUsed * 2n > gasUsed + 100_000n ? gasUsed * 2n : gasUsed + 100_000n);
/** The note on a run shown at a gas price because the price changes what it does. */
export const pricedNote = (what: 'transaction' | 'calls', price: { gasPrice: bigint; tip: bigint }): string => {
  const gwei = (v: bigint) => `${formatUnits(v, 9)} gwei`;
  const [does, pays, calls, was] = what === 'calls' ? ['these calls do', 'they pay', 'they call', 'they were'] : ['this transaction does', 'it pays', 'it calls', 'it was'];
  return `What ${does} depends on the fee ${pays} (a contract ${calls} reads the gas price): ${was} simulated at the price ${what === 'calls' ? 'they' : 'it'} would pay now, ${gwei(price.gasPrice)}${price.tip ? ` (the base fee plus a ${gwei(price.tip)} tip)` : ''}. At another price the result can differ.`;
};
/** What a simulated call did for an account, to compare two runs: its outcome, the account's net of each asset, NFTs and approvals. */
export function effectOf(r: SimulationResult, account: string): string {
  const net = new Map<string, bigint>();
  for (const t of r.transfers) {
    if (sameAddress(t.from, account)) net.set(t.asset, (net.get(t.asset) ?? 0n) - t.raw);
    if (sameAddress(t.to, account)) net.set(t.asset, (net.get(t.asset) ?? 0n) + t.raw);
  }
  return JSON.stringify([r.status, [...net].filter(([, v]) => v !== 0n).sort(([a], [z]) => (a < z ? -1 : 1)), r.nftTransfers ?? [], r.approvals ?? []], (_, v) => (typeof v === 'bigint' ? v.toString() : v));
}

/** Whether the simulator these dependencies have says it simulates nothing on the chain (Simulator.covers). */
export const uncovered = (deps: Dependencies, chainId: number): boolean => !!deps.simulator?.covers && !deps.simulator.covers(chainId);
/** What a simulation that wasn't run for that is called (a transaction's `simulation.error`). */
export const noNodeFor = (chainId: number): string => `no node is configured for ${chainName(chainId)}`;
/** ...and what a preview says of it, after saying that nothing was simulated. */
export const noNodeNote = (chainId: number): string => ` This previewer has no node for ${chainName(chainId)}, and simulates nothing on it.`;

/**
 * Said of an operation or a Safe transaction that had a simulator to run it and wasn't run: what its calls' code
 * would do was not checked, at caution, as a transaction that wasn't simulated says (src/evm/transaction.ts). Each
 * of them was shown from its decoded calls with nothing said, whatever kept the simulation from running.
 *
 * `failed`: a run of it was asked for and failed. Without one, a simulator that doesn't say what it covers
 * (Simulator.covers) had nothing to say of it, which is the decoded request alone, as it is for a transaction.
 */
export function unsimulated(b: PreviewBuilder, deps: Dependencies, chainId: number, what: string, failed: boolean): void {
  if (!failed && !deps.simulator?.covers) return;
  b.warn('caution', 'simulation_unavailable', `The ${what} could not be simulated, so balance changes are based on its decoded calls only: what the code they run would do was not checked.${uncovered(deps, chainId) ? noNodeNote(chainId) : ''}`);
}
