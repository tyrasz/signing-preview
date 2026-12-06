// Names their owners chose: a token's symbol, the name a contract's published source gives it, the name a request
// to sign gives its application. Each is its author's word and no more, and each comes from someone who may want
// it misread. What is done about that, here: a name is made fit to show (`shown`), wherever it came from, and the
// dependencies a preview reads names through hand them on that way (`presentable`). What a preview then says of a
// name, that it is the contract's own and whose it is not, is said where the name is used.
import type { AbiResolver, ContractAbi, Dependencies, TokenInfo, TokenRegistry } from './types.ts';

/**
 * Characters with no form of their own on a screen: controls, formatting characters (the ones that turn the text
 * around them right to left among them, U+202E, and the ones of no width, U+200B), line and paragraph separators,
 * private-use and unassigned code points, and halves of a surrogate pair.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}]/u;
const UNSEEN_ALL = new RegExp(UNSEEN.source, 'gu');

/** Whether text has characters that don't show, or that change how the text around them is laid out. */
export function hasUnseen(text: string): boolean {
  // (A line break or a tab is seen, as a space is: `shown` makes it one.)
  return UNSEEN.test(text.replace(/[\t\n\r]/g, ' '));
}

/**
 * A name as it may be shown: on one line, without the characters that don't show (`hasUnseen`), and no longer than
 * `max` characters ("…" where it was cut). '' when nothing is left, or when it was no text.
 *
 * "USDC" written right to left behind U+202E reads USDC on a screen and is the letters CDSU: what is shown is the
 * letters. A name with a line break in it would start a line of its own in whatever shows it, under a title it
 * could then be taken for part of.
 */
export function shown(text: unknown, max = 64): string {
  if (typeof text !== 'string') return '';
  // (Bounded before it is searched: a name is a few dozen characters, and what is past eight times that isn't shown.)
  const s = text.slice(0, max * 8).replace(/\s+/gu, ' ').replace(UNSEEN_ALL, '').replace(/ {2,}/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max).join('').trimEnd()}…` : s;
}

// (Written by code point, so that none of the characters themselves is in this file.)
const JOINER = String.fromCodePoint(0x200d), AS_EMOJI = String.fromCodePoint(0xfe0f);
/**
 * The same characters where they stand in text that is signed (a message), but for the one use of them that is
 * seen: the joiner between two pictographs, which makes one emoji of them.
 */
const UNSEEN_IN_TEXT = new RegExp(`(?<!\\p{Extended_Pictographic}${AS_EMOJI}?)${JOINER}|${JOINER}(?!\\p{Extended_Pictographic})|(?!${JOINER}|[\\t\\n\\r])${UNSEEN.source}`, 'gu');

/**
 * Text that a signature would cover, as it may be shown: every character of it, with each that doesn't show, or that
 * turns the text around it right to left, written as its code point where it stands ("[U+202E]"). `hidden` says how
 * many there were.
 *
 * A name is shown without them (`shown`). A message can't be: what is signed is the message with them, and "Send 1
 * ETH to alice" on a screen can be other letters in another order. Line breaks and tabs are a message's own.
 */
export function spelled(text: string): { text: string; hidden: number } {
  let hidden = 0;
  const out = text.replace(UNSEEN_IN_TEXT, c => { hidden++; return `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`; });
  return { text: out, hidden };
}

/** What a contract's source may call it: a name as Solidity and Vyper have them. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

/**
 * The name a resolved ABI comes with, fit to show. From a source of the deployment's own (`source` 'user': names the
 * operator wrote) it is theirs to word; from anywhere else it is a contract's name as a compiler takes one, an
 * identifier, or it is no name: what the address is shown as then is the address.
 */
export function contractName(c: Pick<ContractAbi, 'name' | 'source'> | null | undefined): string | undefined {
  if (!c || typeof c.name !== 'string') return undefined;
  if (/^user\b/.test(c.source ?? '')) return shown(c.name) || undefined;
  return IDENTIFIER.test(c.name) ? c.name : undefined;
}

function presentableToken(info: TokenInfo): TokenInfo | undefined {
  if (!info || typeof info.symbol !== 'string') return undefined;
  const symbol = shown(info.symbol), name = info.name === undefined ? undefined : shown(info.name) || undefined;
  if (!symbol) return undefined;
  if (symbol === info.symbol && name === info.name) return info;
  return { ...info, symbol, name, ...(hasUnseen(info.symbol) && { hidden: true }) };
}

const tokenRegistries = new WeakMap<TokenRegistry, TokenRegistry>();
const abiResolvers = new WeakMap<AbiResolver, AbiResolver>();

function presentableTokens(base: TokenRegistry): TokenRegistry {
  let made = tokenRegistries.get(base);
  if (!made) {
    made = {
      get: async (chainId, address) => { const info = await base.get(chainId, address); return info ? presentableToken(info) : info; },
      ...(base.collection && {
        collection: async (chainId: number, address: string) => {
          const c = await base.collection!(chainId, address);
          if (!c) return c;
          const symbol = shown(c.symbol) || undefined, name = shown(c.name) || undefined;
          return symbol || name ? { symbol, name } : undefined;
        },
      }),
    };
    tokenRegistries.set(base, made);
    tokenRegistries.set(made, made);
  }
  return made;
}

function presentableAbis(base: AbiResolver): AbiResolver {
  let made = abiResolvers.get(base);
  if (!made) {
    const named = (c: ContractAbi | null): ContractAbi | null => {
      if (!c || c.name === undefined) return c;
      const name = contractName(c);
      return name === c.name ? c : { ...c, name };
    };
    made = {
      resolve: async (chainId, address) => named(await base.resolve(chainId, address)),
      ...(base.resolveCall && { resolveCall: async (chainId: number, address: string, selector: string) => named(await base.resolveCall!(chainId, address, selector)) }),
    };
    abiResolvers.set(base, made);
    abiResolvers.set(made, made);
  }
  return made;
}

/**
 * The dependencies with every name read through them made fit to show: a token's symbol and name, an NFT
 * collection's, a contract's. A token whose symbol has nothing to show is no token here (its amounts are base
 * units of its address), and one whose symbol had characters that don't show says so (`TokenInfo.hidden`).
 */
export function presentable(deps: Dependencies): Dependencies {
  const tokens = deps.tokens && presentableTokens(deps.tokens), abis = deps.abis && presentableAbis(deps.abis);
  return tokens === deps.tokens && abis === deps.abis ? deps : { ...deps, ...(tokens && { tokens }), ...(abis && { abis }) };
}
