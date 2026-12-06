import { concatHex, encodeAbiParameters, getTypesForEIP712Domain, keccak256, toHex, validateTypedData, type Hex } from 'viem';
import type { PreviewBuilder } from '../format.ts';
import { shown } from '../names.ts';
import type { ApprovalChange, AssetChange, Dependencies, Network, PreviewContext } from '../types.ts';

export interface TypedField { name: string; type: string }

export interface TypedData {
  types: Record<string, TypedField[]>;
  primaryType: string;
  domain: Record<string, unknown>;
  message: Record<string, unknown>;
}

export interface TypedEnv {
  deps: Dependencies;
  context: PreviewContext;
  /** Address asked to sign (from the request params). */
  signer: string | null;
  now: number;
}

export interface TypedDecoded {
  title: string;
  summary: string;
  decoder: string;
  status: 'full' | 'partial' | 'opaque';
  b: PreviewBuilder;
  network: Network | null;
  assetChanges?: AssetChange[];
  /** Permissions the signed message's calls would leave (a delegation's exact calls, simulated). */
  approvals?: ApprovalChange[];
}

export type TypedAdapter = (data: TypedData, env: TypedEnv) => Promise<TypedDecoded | null>;

/** Accepts the typed-data object or its JSON string; validates the basic shape. */
export function parseTypedData(value: unknown): TypedData {
  const parsed = typeof value === 'string' ? safeJson(value) : value;
  if (!parsed || typeof parsed !== 'object') throw new TypedDataError('Typed data must be a JSON object');
  const d = parsed as Record<string, unknown>;
  if (!d.types || typeof d.types !== 'object' || Array.isArray(d.types)) throw new TypedDataError('Typed data is missing "types"');
  if (typeof d.primaryType !== 'string') throw new TypedDataError('Typed data is missing "primaryType"');
  if (!d.message || typeof d.message !== 'object') throw new TypedDataError('Typed data is missing "message"');
  const types = d.types as Record<string, unknown>;
  for (const [name, fields] of Object.entries(types)) {
    if (!Array.isArray(fields) || !fields.every(f => f && typeof f.name === 'string' && typeof f.type === 'string')) throw new TypedDataError(`Type ${name} is malformed`);
  }
  if (!Object.hasOwn(types, d.primaryType)) throw new TypedDataError(`primaryType ${d.primaryType.slice(0, 80)} is not defined in types`);
  if (d.domain !== undefined && d.domain !== null && (typeof d.domain !== 'object' || Array.isArray(d.domain))) throw new TypedDataError('Typed data has a "domain" that is not an object');
  // (The types are kept on an object with no prototype: a type named "constructor" or "toString" isn't defined by a
  // message that doesn't define it, wherever a type is looked up by a name the message chose.)
  return { types: Object.assign(Object.create(null), types) as TypedData['types'], primaryType: d.primaryType, domain: (d.domain ?? {}) as Record<string, unknown>, message: d.message as Record<string, unknown> };
}

export class TypedDataError extends Error {
  code = 'INVALID_REQUEST';
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new TypedDataError('Typed data is not valid JSON'); }
}

/**
 * Why a type can't be read as a struct's, or null: it declares one field name twice. No struct has two fields of a
 * name, and anything that follows the types down a message takes such a field's value once for each declaration: a
 * type of two fields `a`, nested twenty deep in 1.4 kB of JSON, was a million walks of the innermost value and took
 * the digest 57 seconds (and each level more doubled it). Such typed data isn't walked at all (previewTypedData).
 */
export function malformedTypes(data: TypedData): string | null {
  for (const [name, fields] of Object.entries(data.types)) {
    const seen = new Set<string>();
    for (const f of fields) {
      if (seen.has(f.name)) return `the type ${quoted(name)} declares the field ${quoted(f.name)} twice`;
      seen.add(f.name);
    }
  }
  return null;
}

const quoted = (text: string) => JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}…` : text);

/** A type with its array suffixes ("[]", "[3]") taken off the end, one character at a time (see `mismatch`). */
function elementType(type: string): string {
  let end = type.length;
  while (end > 0 && type[end - 1] === ']') {
    let i = end - 2;
    while (i >= 0 && type[i] >= '0' && type[i] <= '9') i--;
    if (i < 0 || type[i] !== '[') break;
    end = i;
  }
  return type.slice(0, end);
}

/**
 * Why the message (or the domain) isn't an instance of its types, or null when it is: each struct a JSON object with
 * every field its type declares (its own: not `constructor`, which every object has), each array an array. EIP-712
 * hashes nothing else, and the check is what bounds the work of everything that follows the types down the message:
 * a message that is an instance of its types has a value of its own for every field visited, so the visits are no
 * more than the message is long. One that isn't cost the product of the two instead: 4,000 fields each given as `{}`,
 * of a type declaring 4,000 fields, were 16 million visits (8.5 seconds for a digest that was never going to exist).
 * The check stops at the first thing missing.
 *
 * It also refuses a type written with brackets anywhere but in array suffixes at its end ("T[2]x", "a[1]b[]"): the
 * pattern viem's validation strips the suffixes with takes time quadratic in such a name's length, for every field.
 */
export function mismatch(data: TypedData): string | null {
  const malformed = malformedTypes(data);
  if (malformed) return malformed;
  for (const [name, fields] of Object.entries(data.types)) {
    for (const f of fields) if (/[[\]]/.test(elementType(f.type))) return `the field ${quoted(f.name)} of ${quoted(name)} has a type with brackets inside its name`;
  }
  const check = (type: string, value: unknown, at: string): string | null => {
    if (Object.hasOwn(data.types, type)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `${at || 'the message'} is not an object (its type, ${quoted(type)}, is a struct)`;
      for (const f of data.types[type]) {
        if (!Object.hasOwn(value, f.name) || (value as Record<string, unknown>)[f.name] === undefined) return `${at || 'the message'} has no ${quoted(f.name)}, which its type (${quoted(type)}) declares`;
        const inner = check(f.type, (value as Record<string, unknown>)[f.name], at ? `${at}.${f.name}` : f.name);
        if (inner) return inner;
      }
      return null;
    }
    if (type.endsWith(']')) {
      if (!Array.isArray(value)) return `${at || 'the message'} is not an array (its type is ${quoted(type)})`;
      const of = type.slice(0, type.lastIndexOf('['));
      for (let i = 0; i < value.length; i++) {
        const inner = check(of, value[i], `${at}[${i}]`);
        if (inner) return inner;
      }
      return null;
    }
    // A string is text. Hashing takes anything else that has a `length` for bytes and walks it: a field given as
    // { "length": "0xabab…ab" }, 60 bytes of request, was ten seconds building half a gigabyte of text before
    // failing, the thread held throughout.
    if (type === 'string' && value !== null && typeof value === 'object') return `${at || 'the message'} is not text (its type is "string")`;
    return null;
  };
  try {
    return (Object.hasOwn(data.types, 'EIP712Domain') ? check('EIP712Domain', data.domain, 'the domain') : null) ?? check(data.primaryType, data.message, '');
  } catch {
    return 'the message is nested too deeply to follow';
  }
}

/** How many structs and lists deep the signed part of a message is followed (signedPart). */
const NESTED_MOST = 200;

/** The fields a domain has where the types declare none (the digest's: viem's getTypesForEIP712Domain). */
const DOMAIN_FIELDS = new Set(['name', 'version', 'chainId', 'verifyingContract', 'salt']);

/**
 * The typed data with nothing in its message and its domain but what a signature over it covers. A struct is hashed
 * as the fields its type declares, and no other key of the object given for it is looked at: by this digest, by
 * viem's, by ethers' or by MetaMask's. So a key the types don't declare is no part of what is signed, and anything
 * that read one showed what the request said beside the message, not the message. A USDC permit for an unlimited
 * amount, given an undeclared `allowed: false`, read "Revoke USDC permission" with nothing to look at, under the
 * digest of the unlimited permit; an undeclared `deadline` hid a long one, and an undeclared list in a Permit2
 * witness stood for what a swap would pay. Everything that reads typed data reads this (previewTypedData).
 *
 * `unsigned` names the first few keys left out (as text safe to show), `count` how many there were. The work is the
 * message's length: each key of each object given for a struct is looked up once, and what the types don't declare
 * is not gone into. Throws a RangeError where the declared part of the message is nested more than NESTED_MOST deep
 * (Seaport's bulk order, the deepest in use, is 24 lists down): what is handed on can be followed by code that
 * calls itself at each level, where a message 3,000 levels down ended one adapter with the stack and was a fault.
 */
export function signedPart(data: TypedData): { data: TypedData; unsigned: string[]; count: number } {
  const unsigned: string[] = [], path: string[] = [];
  let count = 0;
  const declared = new Map<string, Map<string, string>>();
  const fieldsOf = (type: string): Map<string, string> => {
    let fields = declared.get(type);
    if (!fields) declared.set(type, fields = new Map(data.types[type].map(f => [f.name, f.type])));
    return fields;
  };
  const left = (key: string) => {
    if (count++ < 4) unsigned.push([...path.slice(0, 6), shown(key, 40) || '(an empty name)'].join('.'));
  };
  const kept = (type: string, value: unknown, depth: number): unknown => {
    if (depth > NESTED_MOST) throw new RangeError('the message is nested too deeply to follow');
    if (Object.hasOwn(data.types, type)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const fields = fieldsOf(type), own: [string, unknown][] = [];
      for (const [key, inner] of Object.entries(value)) {
        const of = fields.get(key);
        if (of === undefined) { left(key); continue; }
        path.push(shown(key, 40));
        own.push([key, kept(of, inner, depth + 1)]);
        path.pop();
      }
      // (Object.fromEntries defines each key as the object's own: a field named "__proto__" stays a field.)
      return Object.fromEntries(own);
    }
    if (type.endsWith(']') && Array.isArray(value) && Object.hasOwn(data.types, elementType(type))) {
      const of = type.slice(0, type.lastIndexOf('['));
      return value.map(item => kept(of, item, depth + 1));
    }
    return value;
  };
  path.push('message');
  const message = kept(data.primaryType, data.message, 0) as TypedData['message'];
  path[0] = 'domain';
  const domain = Object.hasOwn(data.types, 'EIP712Domain')
    ? kept('EIP712Domain', data.domain, 0) as TypedData['domain']
    : Object.fromEntries(Object.entries(data.domain).filter(([key]) => DOMAIN_FIELDS.has(key) || (left(key), false)));
  return { data: { types: data.types, primaryType: data.primaryType, domain, message }, unsigned, count };
}

/**
 * The most characters of type strings hashed for one digest. A struct's type hash is over its own declaration and
 * that of every struct it refers to, directly or not, so a chain of n types referring each to the next has type
 * strings of n²/2 declarations between them: nothing computes those hashes in less. Seaport's order types, the
 * 24-level bulk order among them, come to 1,323 characters; past a million, no digest is computed.
 */
const TYPE_STRING_BUDGET = 1_000_000;

/**
 * EIP-712's hashStruct over `types`, as viem's hashTypedData computes it (utils/signature/hashTypedData.js, followed
 * line for line: the same lookups, the same encoder), but with each type hashed once. viem hashes a struct's type
 * (the string of its declaration and those of all it refers to) anew for every instance: 3,000 array items, each
 * holding an empty array of a type with 1,000 fields, were 115 kB of JSON and 12.5 seconds on the server's only thread.
 * Types are looked up as their own properties only. Throws what viem throws on a value that doesn't fit its type,
 * and when the type strings run past TYPE_STRING_BUDGET.
 */
export function structHasher(types: Record<string, readonly TypedField[]>): (type: string, value: unknown) => Hex {
  const own = (type: string) => (Object.hasOwn(types, type) ? types[type] : undefined);
  const hashes = new Map<string, Hex>();
  let budget = TYPE_STRING_BUDGET;
  const dependencies = (of: string, found: Set<string>): Set<string> => {
    const type = of.match(/^\w*/u)![0];
    const fields = own(type);
    if (found.has(type) || fields === undefined) return found;
    found.add(type);
    for (const field of fields) dependencies(field.type, found);
    return found;
  };
  const typeHash = (primary: string): Hex => {
    let hash = hashes.get(primary);
    if (hash) return hash;
    const deps = dependencies(primary, new Set());
    deps.delete(primary);
    let text = '';
    for (const type of [primary, ...[...deps].sort()]) {
      text += `${type}(${own(type)!.map(f => `${f.type} ${f.name}`).join(',')})`;
      if (text.length > budget) throw new TypeStringsTooLong();
    }
    budget -= text.length;
    hashes.set(primary, hash = keccak256(toHex(text)));
    return hash;
  };
  const encodeData = (primary: string, data: Record<string, unknown>): Hex => {
    const kinds: { type: string }[] = [{ type: 'bytes32' }], values: unknown[] = [typeHash(primary)];
    for (const field of own(primary)!) {
      const [kind, value] = encodeField(field.type, data[field.name]);
      kinds.push(kind);
      values.push(value);
    }
    return encodeAbiParameters(kinds, values);
  };
  const encodeField = (type: string, value: unknown): [{ type: string }, unknown] => {
    if (own(type) !== undefined) return [{ type: 'bytes32' }, keccak256(encodeData(type, value as Record<string, unknown>))];
    if (type === 'bytes') return [{ type: 'bytes32' }, keccak256(value as Hex)];
    if (type === 'string') {
      // (An object is not text, and its `length` is not a number of bytes to walk: see `mismatch`.)
      if (value !== null && typeof value === 'object') throw new TypeError('a string field was given an object');
      return [{ type: 'bytes32' }, keccak256(toHex(value as string))];
    }
    if (type.lastIndexOf(']') === type.length - 1) {
      const of = type.slice(0, type.lastIndexOf('['));
      const pairs = (value as unknown[]).map(item => encodeField(of, item));
      return [{ type: 'bytes32' }, keccak256(encodeAbiParameters(pairs.map(([kind]) => kind), pairs.map(([, v]) => v)))];
    }
    return [{ type }, value];
  };
  return (type, value) => keccak256(encodeData(type, value as Record<string, unknown>));
}

class TypeStringsTooLong extends Error {}

/** A typed value with its integers as bigints (typed data carries them as strings or numbers), for hashing. */
export function coerceIntegers(types: TypedData['types'], type: string, value: unknown): unknown {
  if (type.endsWith(']')) return Array.isArray(value) ? value.map(v => coerceIntegers(types, type.slice(0, type.lastIndexOf('[')), v)) : value;
  if (/^u?int\d*$/.test(type) && (typeof value === 'string' || typeof value === 'number')) return BigInt(value);
  const struct = Object.hasOwn(types, type) ? types[type] : undefined;
  if (struct && value && typeof value === 'object') return Object.fromEntries(struct.map(f => [f.name, coerceIntegers(types, f.type, (value as Record<string, unknown>)[f.name])]));
  return value;
}

/**
 * EIP-712 digest, or why there is none. Integer fields given as decimal/hex strings are coerced first. The digest is
 * viem's hashTypedData's (the same domain type where the types declare none, the same validation of addresses, byte
 * lengths and integer ranges), for a message that is an instance of its types (`mismatch`), by `structHasher`.
 */
export function typedDataDigestOrWhy(data: TypedData): { digest: Hex } | { digest: null; why: string } {
  const why = mismatch(data);
  if (why) return { digest: null, why };
  try {
    const declared = Object.hasOwn(data.types, 'EIP712Domain');
    const domain = (declared ? coerceIntegers(data.types, 'EIP712Domain', data.domain) : { ...data.domain, ...(data.domain.chainId !== undefined && { chainId: BigInt(data.domain.chainId as string) }) }) as Record<string, unknown>;
    const message = coerceIntegers(data.types, data.primaryType, data.message) as Record<string, unknown>;
    const types = { EIP712Domain: getTypesForEIP712Domain({ domain }), ...data.types };
    validateTypedData({ domain, message, primaryType: data.primaryType, types } as unknown as Parameters<typeof validateTypedData>[0]);
    const hash = structHasher(types);
    const parts: Hex[] = ['0x1901', hash('EIP712Domain', domain)];
    if (data.primaryType !== 'EIP712Domain') parts.push(hash(data.primaryType, message));
    return { digest: keccak256(concatHex(parts)) };
  } catch (e) {
    return { digest: null, why: e instanceof TypeStringsTooLong ? `its types' type strings (each struct's declaration with those of all it refers to) run past ${TYPE_STRING_BUDGET.toLocaleString('en-US')} characters, more than are hashed here` : 'a value does not fit its type, or the types are malformed' };
  }
}

/** EIP-712 digest (typedDataDigestOrWhy), or null. */
export function typedDataDigest(data: TypedData): Hex | null {
  return typedDataDigestOrWhy(data).digest;
}

/**
 * The chain a domain names, read as the digest takes it (`big`): " 1", "0b1", true and [1] are chain 1 to the digest,
 * and read as no chain at all they left a signature for Ethereum previewed on whatever chain the wallet was on.
 */
export function domainChainId(data: TypedData): number | null {
  const id = big(data.domain.chainId);
  return id === null ? null : Number(id);
}

/**
 * The name a request to sign gives its application (its domain's `name`), fit to show; '' when it gives none. It
 * is the request's own word: any page can ask for a signature under any name, so what shows it says whose word it
 * is, or shows it beside the address the signature is for. (Compared, it is compared as signed: `domain.name`.)
 */
export const domainName = (data: { domain: Record<string, unknown> }): string => shown(str(data.domain.name));
/** A domain's version, fit to show. */
export const domainVersion = (data: { domain: Record<string, unknown> }): string => shown(str(data.domain.version), 32);

export function str(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * An unsigned integer, read as the digest is computed (typedDataDigest, viem): BigInt() of a string, which takes
 * surrounding whitespace and 0x, 0o or 0b, and an empty string as 0; a whole JSON number, however large; and, as
 * BigInt() takes them, a JSON boolean (true is 1) and an array (its elements joined: [1] is 1). Read otherwise, the
 * same signed message could show other amounts than it signs: a Safe transaction whose operation was written `true`
 * was previewed as a plain call under the digest of a delegatecall.
 */
export function big(value: unknown): bigint | null {
  try {
    if (typeof value === 'bigint') return value >= 0n ? value : null;
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return BigInt(value);
    if (typeof value === 'boolean') return value ? 1n : 0n;
    if (Array.isArray(value)) return big(String(value));
    if (typeof value === 'string') {
      // (However long with zeros before it: a number padded with them is the same number to the digest. What is left
      // is bounded: a uint256 in binary, the longest form, is 258 characters.)
      const text = value.length <= 300 ? value : value.trim().replace(/^(0[xXoObB])?0+(?=[0-9a-fA-F])/, '$1');
      if (text.length > 300) return null;
      const v = BigInt(text);
      return v >= 0n ? v : null;
    }
  } catch { /* fallthrough */ }
  return null;
}
