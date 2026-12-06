// What a failure of a service the previewer asks says, with nothing in it of where the service is or what it is
// asked with.
//
// A node's own words for a failure are kept, as they are what a caller needs ("execution reverted", "insufficient
// funds for gas * price + value", "historical state is not available"): they go into previews (simulation.error, a
// note, a warning) and into the error bodies of /v1/replay, which anyone who can ask for a preview reads. But a
// failure can say where it happened as well. A gateway refusing a key names the key or the URL it came with
// ("invalid API key in https://…/v2/<key>"); one that lost its backend names the backend ("backend
// eth-node-7.internal:8545 unreachable"); a URL configured without its scheme is quoted whole by fetch ("Failed to
// parse URL from eth-mainnet.example/v2/<key>"); a refused connection names an address inside the operator's network.
// All of those were answered to the caller.
//
// So what a service says is read through here, where it is read (the JSON-RPC clients: src/rpc.ts, src/simulation.ts,
// src/fork-simulator.ts; src/hyperliquid/info.ts), and again where an error's text goes out (a preview's
// simulation.error, a replay's error). Two things are taken out:
// - what was configured: each URL the previewer was given, its host, its password, and the parts of its path and
//   query long enough to be a key (`withhold`, called by whatever is constructed with a URL or a key);
// - what looks like a place: a URL, a host with a port, an IP address, and the name after a network error's code.
// A chain's addresses, hashes, amounts and revert strings are none of those, and stay.

const configured = new Set<string>();
let configuredPattern: RegExp | undefined;

const WITHHELD = '(withheld)';
/** Long enough, or mixed enough, to be a key and not a route's name ("v2", "rpc", "ext", "mainnet"). */
const keyLike = (part: string) => part.length >= 16 || (part.length >= 8 && /\d/.test(part) && /[a-z]/i.test(part));
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Keeps `value` (a service's URL, or a key) out of what `withheld` returns: the whole of it, and of a URL its host,
 * its password, and each part of its user name, path and query that could be a key.
 */
export function withhold(...values: (string | undefined | null)[]): void {
  const before = configured.size;
  const add = (part: string | undefined | null) => { if (part && part.length >= 4) configured.add(part); };
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;
    add(value);
    let url: URL | undefined;
    // (One given without its scheme is still a host and a path: it is what fetch quotes whole.)
    try { url = new URL(value); } catch { try { url = new URL(`https://${value}`); } catch { /* not a URL: kept out whole */ } }
    if (!url) continue;
    add(url.host); add(url.hostname);
    for (const part of [url.username, url.password, ...url.pathname.split('/'), ...url.searchParams.values()]) {
      let plain = part;
      try { plain = decodeURIComponent(part); } catch { /* as written */ }
      // (A password whatever it looks like; a user name only where it could be a key, as "user" is also a word.)
      if ((part && part === url.password) || keyLike(plain)) { add(part); add(plain); }
    }
  }
  if (configured.size !== before) configuredPattern = new RegExp([...configured].sort((a, b) => b.length - a.length).map(escaped).join('|'), 'gi');
}

const PLACES: [RegExp, string][] = [
  // fetch's own words for a URL it couldn't read, which quote it.
  [/Failed to parse URL from .*/gi, "the service's URL isn't one that can be asked"],
  [/Invalid URL:? .*/gi, "the service's URL isn't one that can be asked"],
  // scheme://anything
  [/\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>()[\]{}]+/gi, WITHHELD],
  // The name or address after a network error's code: "connect ECONNREFUSED 10.1.2.3:8545", "getaddrinfo ENOTFOUND rpc.internal".
  [/\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_[A-Z]+|ETIMEDOUT|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|EPROTO|EPIPE)\s+(?!\(withheld\))[^\s,;)]+/g, `$1 ${WITHHELD}`],
  // An IPv6 address in brackets, an IPv4 address, each with its port if it has one.
  [/\[(?=[0-9a-f:.]*:[0-9a-f:.]*:)[0-9a-f:.]{2,45}\](?::\d{1,5})?/gi, WITHHELD],
  [/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?![\w.])/g, WITHHELD],
  // A named host with a port.
  [/(?<![\w.-])(?:(?:[a-z0-9-]+\.)+[a-z0-9-]+|localhost):\d{2,5}(?!\d)/gi, WITHHELD],
];
/** The most of one failure's text that is kept (a node's are a line; a gateway's can be a page). */
const SAID_MOST = 1000;

/** `text` without what was configured (`withhold`) and without what looks like a place. */
export function withheld(text: string): string {
  // (Read twice, where a failure is read and where its text goes out, it is the same the second time.)
  let out = text.length > SAID_MOST ? `${text.slice(0, SAID_MOST)}…` : text;
  for (const [pattern, to] of PLACES) out = out.replace(pattern, to);
  if (configuredPattern) out = out.replace(configuredPattern, WITHHELD);
  return out;
}

/**
 * A failed request's error, its message without them. The same error, changed in place: its name and its other
 * fields are what callers tell failures apart by (a timeout, an abort, a node's own error).
 */
export function unsaid<T>(error: T): T {
  if (error instanceof Error) {
    try { error.message = withheld(error.message); } catch { /* a message that can't be set is left */ }
  }
  return error;
}

/** A JSON-RPC answer, or a batch of them: each error's message without them, changed in place. */
export function answered<T>(body: T): T {
  const one = (answer: unknown) => {
    const error = (answer as { error?: { message?: unknown } } | null)?.error;
    if (error && typeof error === 'object' && typeof error.message === 'string') {
      try { error.message = withheld(error.message); } catch { /* as above */ }
    }
  };
  if (Array.isArray(body)) body.forEach(one); else one(body);
  return body;
}

/** The most of a node's answer that is read: a block with its transactions, or all of a block's receipts, is a few MB. */
export const NODE_ANSWER_MOST = 32 * 1024 * 1024;
/** ...of a lookup service's (an ABI, with Etherscan the source beside it; a list of signatures; Hyperliquid's markets). */
export const LOOKUP_ANSWER_MOST = 8 * 1024 * 1024;

/** An answer longer than what is read of one: its text says the limit and nothing of the answer. */
export class AnswerTooLarge extends Error {
  constructor(most: number) {
    super(`the answer was longer than the ${Math.round(most / (1024 * 1024))} MB read of one`);
    this.name = 'AnswerTooLarge';
  }
}

/**
 * A service's answer, read as JSON, of which at most `most` bytes are read: a longer one is given up on where the
 * limit is passed (AnswerTooLarge) and never parsed.
 *
 * `res.json()` reads whatever comes. An answer is the service's to size, and one of 150 MB from a node (an error page
 * of a gateway's, a block of a chain this wasn't made for, a node that is not what it was set up as) took a previewer
 * of 150 MB to 1.7 GB while it was parsed, for one request.
 */
export async function readJson(res: Response, most: number): Promise<unknown> {
  const declared = Number(res.headers?.get?.('content-length') ?? NaN);
  const reader = res.body?.getReader?.();
  // (A fetch of the caller's own that answers with something else than a Response's stream is read as it gives it.)
  if (!reader) {
    if (declared > most) throw new AnswerTooLarge(most);
    return res.json();
  }
  const give = () => void reader.cancel().catch(() => { /* already over */ });
  if (declared > most) { give(); throw new AnswerTooLarge(most); }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > most) { give(); throw new AnswerTooLarge(most); }
    chunks.push(value);
  }
  let all: Uint8Array;
  if (chunks.length === 1) all = chunks[0];
  else { all = new Uint8Array(size); let at = 0; for (const c of chunks) { all.set(c, at); at += c.byteLength; } }
  return JSON.parse(new TextDecoder().decode(all));
}
