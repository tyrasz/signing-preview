// Text for the issues a workflow opens (scripts/replay-summary.ts, scripts/replay-tx-summary.ts).
//
// Part of what those summaries say was chosen by whoever sent a transaction, or by a node: a revert string, a token
// in a line of differences, an error quoting what it was asked. In an issue such text is more than text. "@name"
// notifies that person, as the repository's own workflow; a link is a link; an image is fetched by whoever opens the
// issue. A backslash doesn't stop a mention (it is found in the rendered text), so what a chain or a node chose is
// written as code, where none of that is read: on one line, without the characters that end a code span or can't be
// seen, and no longer than said.
//
// And an issue holds 65,536 characters: a run in which everything differs made a body over that, which is refused,
// so the day it mattered most there was no issue. Lists are cut to their first lines, saying how many are left out.

/** Characters that aren't shown, or that change the order of those that are. */
const unseen = (code: number) => code < 32 || (code >= 127 && code < 160) || code === 0xad || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff;

/** `text`, which a chain or a node chose, as Markdown that is read as nothing but its characters: a code span of at most `most` of them. */
export function said(text: unknown, most = 160): string {
  let flat = '';
  for (const c of typeof text === 'string' ? text : JSON.stringify(text) ?? '') {
    flat += unseen(c.codePointAt(0)!) ? ' ' : c === '`' ? "'" : c;
    if (flat.length > most) break;
  }
  flat = flat.replace(/ {2,}/g, ' ').trim();
  if (!flat) return '';
  return `\`${flat.length > most ? `${flat.slice(0, most)}…` : flat}\``;
}

/** A word of this package's own (a status, a selector's hex): as it is where it is one, as code where it isn't. */
export function word(text: unknown): string {
  return typeof text === 'string' && /^[a-z0-9][a-z0-9_ -]{0,39}$/i.test(text) ? text : said(text, 40);
}

/** The first `most` of `lines`, and how many more there are. */
export function listed(lines: string[], most = 40): string {
  return `${lines.slice(0, most).join('\n')}${lines.length > most ? `\n- … and ${(lines.length - most).toLocaleString('en-US')} more` : ''}`;
}

/** `write(most)`, a summary whose lists have at most `most` lines each, with the most lines that fit in an issue. */
export function fitted(write: (most: number) => string, limit = 60_000): string {
  let out = '';
  for (const most of [40, 20, 10, 5, 2]) {
    out = write(most);
    if (out.length <= limit) return out;
  }
  return `${out.slice(0, limit)}…`;
}
