import { attentionOf, PreviewBuilder, sameAddress, shortAddress } from './format.ts';
import { spelled } from './names.ts';
import type { Preview, PreviewContext } from './types.ts';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function hexToUtf8(hex: string): string | null {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(hex)) return null;
  const bytes = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Treat as text only if it is mostly printable.
    return /^[\P{C}\n\r\t]*$/u.test(text) ? text : null;
  } catch {
    return null;
  }
}

/** personal_sign and eth_sign. */
export function previewMessage(method: string, params: unknown[], context: PreviewContext): Preview {
  const b = new PreviewBuilder();
  const base = { schema: 'signing-preview/1' as const, method, kind: 'message' as const, network: null, assetChanges: [] };
  // Which account is asked to sign is the request's own word. One that isn't the account the wallet is showing is
  // said: the request went by with "Account 0x…" among its details, to be compared by eye.
  const signer = (address: unknown) => {
    if (typeof address === 'string' && ADDRESS.test(address) && typeof context.account === 'string' && ADDRESS.test(context.account) && !sameAddress(address, context.account)) {
      b.warn('caution', 'signer_mismatch', `The request asks ${address} to sign, which is not the connected account (${context.account}).`);
    }
  };
  if (method === 'eth_sign') {
    const [address, hash] = params as [string, string];
    b.detail('Account', String(address)).detail('Data', String(hash));
    signer(address);
    b.warn('danger', 'eth_sign', 'eth_sign signs raw data that can be a transaction or permission. Legitimate dApps no longer need it. Reject unless you know exactly what this is.');
    return { ...base, title: 'Sign raw data (blind)', summary: 'Signs an arbitrary hash that could authorise anything.', details: b.details, warnings: b.warnings, attention: attentionOf(b.warnings), decoding: { status: 'opaque', decoder: 'eth_sign', notes: [] } };
  }
  // personal_sign is [message, address], but some dApps send [address, message].
  let [message, address] = params as [string, string];
  if (ADDRESS.test(String(message)) && !ADDRESS.test(String(address))) [message, address] = [address, message];
  const text = typeof message === 'string' && message.startsWith('0x') ? hexToUtf8(message) : typeof message === 'string' ? message : null;
  if (address) b.detail('Account', String(address));
  signer(address);
  if (text === null) {
    b.detail('Message (hex)', String(message));
    // 32 bytes that aren't text are a hash, and a signature over a hash approves what it is the hash of: an
    // operation of a smart account the signer owns (EntryPoint v0.6 and v0.7 accounts check exactly this signature),
    // a Safe transaction, an order. With the operation supplied it is read (src/userop-hash.ts); without, it was
    // "a binary message", at caution.
    if (typeof message === 'string' && /^0x[0-9a-fA-F]{64}$/.test(message)) {
      b.warn('danger', 'hash_message', "The message is 32 bytes that aren't text: a hash. A signature over a hash approves whatever it is the hash of, and nothing here can show what that is: it can be a smart account's operation, a Safe transaction or an order that moves funds. Reject it unless you know exactly what it is.");
      return { ...base, title: 'Sign a hash (blind)', summary: 'Signs a hash of something that is not shown.', details: b.details, warnings: b.warnings, attention: attentionOf(b.warnings), decoding: { status: 'opaque', decoder: 'personal_sign', notes: [] } };
    }
    b.warn('caution', 'binary_message', 'The message is not readable text. It may be a hash; signing it can be equivalent to blind signing.');
    return { ...base, title: 'Sign a binary message', summary: 'The message cannot be displayed as text.', details: b.details, warnings: b.warnings, attention: attentionOf(b.warnings), decoding: { status: 'opaque', decoder: 'personal_sign', notes: [] } };
  }
  // What is signed is the message's every character. One that doesn't show, or that turns the text around it right
  // to left, is written out where it stands: "Send 1 ETH to alice" on a screen can be other letters in another
  // order. (A message given as hex with such characters is shown as hex, above; one given as text was shown as it
  // read.)
  const { text: read, hidden } = spelled(text);
  if (hidden) b.warn('caution', 'message_hidden_characters', `This message has ${hidden === 1 ? 'a character that doesn\'t show' : `${hidden.toLocaleString('en-US')} characters that don't show`}, or that turn${hidden === 1 ? 's' : ''} the text around ${hidden === 1 ? 'it' : 'them'} right to left: read on a screen, it can say something other than what is signed. ${hidden === 1 ? 'It is' : 'Each is'} written here as its code point, where it stands ("[U+202E]").`);
  // 32 bytes that read as text can still be a hash made to: one can be found whose bytes are all printable. Not one
  // whose bytes are all letters, digits and spaces, so a message of those is what it reads as.
  if (new TextEncoder().encode(text).length === 32 && !/^[A-Za-z0-9 _.:,/+=-]*$/.test(text)) {
    b.warn('caution', 'hash_sized_message', 'This message is exactly 32 bytes, the size of a hash, and a hash can be made whose bytes read as text. If it is one, signing it approves whatever it is the hash of, which nothing here can show. Sign it only if you know what it is.');
  }
  const siwe = parseSiwe(read);
  if (siwe) {
    b.detail('Website', siwe.domain).detail('Account', siwe.address);
    for (const [k, v] of Object.entries(siwe.fields)) b.detail(k, v);
    if (siwe.statement) b.detail('Statement', siwe.statement);
    // What else the sign-in names (EIP-4361's Resources), which went unshown. A capability among them (EIP-5573, a
    // "ReCap") is more than a sign-in: the signature authorizes whoever the message's URI names to act as the
    // account, for what the capability lists.
    if (siwe.resources.length) b.detail('Resources', `${siwe.resources.slice(0, RESOURCES_SHOWN).map(r => (r.length > 200 ? `${r.slice(0, 200)}…` : r)).join('\n')}${siwe.resources.length > RESOURCES_SHOWN ? `\n… and ${(siwe.resources.length - RESOURCES_SHOWN).toLocaleString('en-US')} more` : ''}`);
    const grants = siwe.resources.filter(r => /^urn:recap:/i.test(r));
    if (grants.length) {
      const abilities = grants.flatMap(recapAbilities);
      if (abilities.length) b.detail('Abilities granted', `${abilities.slice(0, RESOURCES_SHOWN).join('\n')}${abilities.length > RESOURCES_SHOWN ? `\n… and ${(abilities.length - RESOURCES_SHOWN).toLocaleString('en-US')} more` : ''}`);
      b.warn('caution', 'siwe_grants_abilities', `This is more than a sign-in: its resources carry ${grants.length === 1 ? 'a capability' : `${grants.length} capabilities`} (a ReCap), so signing authorizes ${siwe.fields.URI ? siwe.fields.URI.slice(0, 200) : 'whoever the message names'} to act as your account for what ${grants.length === 1 ? 'it lists' : 'they list'}${abilities.length ? '' : ", which couldn't be read here"}. Check that list against what you mean to allow.`);
    }
    // The site a sign-in message names is the whole of what it is checked for: a page that relays another site's
    // message gets a signature that signs its user in there. Where the asking site isn't known, that check wasn't
    // made, and the preview says so. (It said nothing: with no origin given, and with one that is no site's address,
    // as a sandboxed frame's "null" is, a sign-in for any site read "Sign in to …. No funds move." with no warning.)
    let host: string | null = null;
    if (typeof context.origin === 'string') { try { host = new URL(context.origin).host || null; } catch { /* not a site's address */ } }
    if (host && host !== siwe.domain) b.warn('danger', 'siwe_domain_mismatch', `This sign-in message is for ${siwe.domain}, but the request comes from ${host}. This is a common phishing pattern.`);
    else if (!host) b.warn('caution', 'siwe_origin_unknown', `This sign-in message is for ${siwe.domain}, and ${context.origin ? "what this previewer was told of the site asking for it isn't a site's address" : "this previewer wasn't told which site is asking for it"}, so it wasn't checked that the two are the same. A page that asks you to sign another site's sign-in message is a common phishing pattern: sign only if the page you are on is ${siwe.domain}.`);
    if (address && !sameAddress(String(address), siwe.address)) b.warn('caution', 'siwe_account_mismatch', 'The account in the message is not the signing account.');
    return { ...base, title: `Sign in to ${siwe.domain}`, summary: grants.length ? `Proves to ${siwe.domain} that you control ${shortAddress(siwe.address)}, and authorizes it to act as that account for the abilities listed.` : `Proves to ${siwe.domain} that you control ${shortAddress(siwe.address)}. No funds move.`, details: b.details, warnings: b.warnings, attention: attentionOf(b.warnings), decoding: { status: 'full', decoder: 'siwe', notes: [] } };
  }
  b.detail('Message', read);
  b.note('Plain-text signatures do not move funds by themselves, but they can be used as login or consent proofs.');
  return { ...base, title: 'Sign a message', summary: read.length > 140 ? read.slice(0, 137) + '…' : read, details: b.details, warnings: b.warnings, attention: attentionOf(b.warnings), decoding: { status: 'full', decoder: 'personal_sign', notes: b.notes } };
}

/** How many of a sign-in's resources, and of the abilities they grant, are listed. */
const RESOURCES_SHOWN = 12;

/**
 * What a ReCap resource (EIP-5573: "urn:recap:" and base64url of JSON) grants, a line an ability: "crud/read on
 * https://example.com/pictures". Nothing where it isn't one that can be read.
 */
function recapAbilities(resource: string): string[] {
  try {
    const encoded = resource.slice('urn:recap:'.length).replace(/-/g, '+').replace(/_/g, '/');
    if (encoded.length > 20_000) return [];
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const att = (JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as { att?: unknown } | null)?.att;
    if (!att || typeof att !== 'object') return [];
    const out: string[] = [];
    for (const [target, abilities] of Object.entries(att as Record<string, unknown>)) {
      if (!abilities || typeof abilities !== 'object') continue;
      for (const ability of Object.keys(abilities)) {
        out.push(`${spelled(ability.slice(0, 80)).text} on ${spelled(target.slice(0, 160)).text}`.replace(/\s+/g, ' '));
        if (out.length > 64) return out;
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Minimal EIP-4361 (Sign-In with Ethereum) parser. */
function parseSiwe(text: string): { domain: string; address: string; statement?: string; fields: Record<string, string>; resources: string[] } | null {
  const lines = text.split('\n');
  const head = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(\S+) wants you to sign in with your Ethereum account:$/.exec(lines[0] ?? '');
  if (!head || !ADDRESS.test(lines[1] ?? '')) return null;
  const fields: Record<string, string> = {};
  const resources: string[] = [];
  let statement: string | undefined, listing = false;
  for (const line of lines.slice(2)) {
    const kv = /^(URI|Version|Chain ID|Nonce|Issued At|Expiration Time|Not Before|Request ID): (.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2];
    else if (line === 'Resources:') listing = true;
    // (Resources are the lines after "Resources:", each "- " and a URI.)
    else if (listing && line.startsWith('- ')) { if (resources.length < 256) resources.push(line.slice(2).trim()); }
    else if (line.trim() && !line.startsWith('- ') && !statement) statement = line.trim();
  }
  return { domain: head[1], address: lines[1], statement, fields, resources };
}
