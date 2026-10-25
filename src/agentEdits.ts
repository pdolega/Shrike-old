import { codePointAt, codePointSize, type Text } from "@codemirror/state";
import type { Change } from "./bridge";

/** An `edit_document` edit: replace the unique occurrence of `oldText`, or the range `[from, to)`. */
export type AgentEdit = { oldText: string; newText: string } | { from: number; to: number; insert: string };
export type { Change };
export type EditError = { code: "out_of_range" | "no_match" | "ambiguous_match" | "overlapping_edits"; message: string };

const EOL = /\r\n?/g;

/** Agent text in the doc's form: `\r\n` and `\r` → `\n` (the file's EOL is re-applied on save). */
export function normalizeEol(s: string): string {
  return s.replace(EOL, "\n");
}

/** Every start of `needle` in `doc`, in order, overlapping ones included (as if the search
 *  restarted at match + 1); an empty needle occurs at every offset 0..doc.length. Linear time in
 *  `doc.length + needle.length` (Knuth–Morris–Pratt over UTF-16 units), however far it is run:
 *  `indexOf` is O(doc × needle) in the worst case — a near-miss or overlapping needle on
 *  repetitive text runs for minutes on the webview thread. Shared by #9 edits and #16 dim. */
export function* occurrences(doc: string, needle: string): Generator<number, void, undefined> {
  const m = needle.length;
  if (m === 0) {
    for (let i = 0; i <= doc.length; i++) yield i;
    return;
  }
  // fail[j]: length of the longest proper border of needle[0..j].
  const fail = new Int32Array(m);
  for (let j = 1, k = 0; j < m; j++) {
    while (k > 0 && needle.charCodeAt(j) !== needle.charCodeAt(k)) k = fail[k - 1];
    if (needle.charCodeAt(j) === needle.charCodeAt(k)) k++;
    fail[j] = k;
  }
  for (let i = 0, k = 0; i < doc.length; i++) {
    while (k > 0 && doc.charCodeAt(i) !== needle.charCodeAt(k)) k = fail[k - 1];
    if (doc.charCodeAt(i) === needle.charCodeAt(k)) k++;
    if (k === m) {
      yield i - m + 1;
      k = fail[k - 1]; // keep overlapping matches
    }
  }
}

/** [`occurrences`] counted, stopping at `limit`; `first` = the first match or -1. */
export function countOccurrences(doc: string, needle: string, limit: number): { count: number; first: number } {
  let count = 0;
  let first = -1;
  if (limit <= 0) return { count, first };
  for (const at of occurrences(doc, needle)) {
    if (count === 0) first = at;
    if (++count >= limit) break;
  }
  return { count, first };
}

/** Two occurrences already make an edit ambiguous: the scan stops there. */
export const AMBIGUOUS = 2;

/** Outside the doc, or between the two halves of a surrogate pair. */
function badOffset(doc: Text, pos: number): boolean {
  if (!Number.isInteger(pos) || pos < 0 || pos > doc.length) return true;
  const around = doc.sliceString(Math.max(0, pos - 1), pos + 1);
  return pos > 0 && around.length === 2 && codePointSize(codePointAt(around, 0)) === 2;
}

const fail = (code: EditError["code"], message: string): EditError => ({ code, message });

/** Resolve every edit against `doc` (pre-edit coordinates), in input order: a text edit → its
 *  unique match, a range edit → `[from, to)`. Agent text is EOL-normalized. */
export function resolveEdits(doc: Text, edits: readonly AgentEdit[]): Change[] | EditError {
  let text: string | undefined;
  const changes: Change[] = [];
  for (const [i, e] of edits.entries()) {
    if ("oldText" in e) {
      const needle = normalizeEol(e.oldText);
      text ??= doc.toString();
      const { count, first } = countOccurrences(text, needle, AMBIGUOUS);
      if (count === 0) return fail("no_match", `edit ${i}: oldText not found`);
      if (count > 1) return fail("ambiguous_match", `edit ${i}: oldText occurs more than once; add context to make it unique`);
      changes.push({ from: first, to: first + needle.length, insert: normalizeEol(e.newText) });
    } else {
      if (badOffset(doc, e.from) || badOffset(doc, e.to) || e.from > e.to)
        return fail("out_of_range", `edit ${i}: [${e.from}, ${e.to}) is not a range of the document (length ${doc.length})`);
      changes.push({ from: e.from, to: e.to, insert: normalizeEol(e.insert) });
    }
  }
  const order = byPosition(changes);
  for (let k = 1; k < order.length; k++)
    if (order[k].c.from < order[k - 1].c.to)
      return fail("overlapping_edits", `edits ${order[k - 1].i} and ${order[k].i} overlap`);
  return changes;
}

/** Changes with their input index, in the order the bridge applies them: by (from, to), equal
 *  positions in input order. */
function byPosition(changes: readonly Change[]): { c: Change; i: number }[] {
  return changes.map((c, i) => ({ c, i })).sort((a, b) => a.c.from - b.c.from || a.c.to - b.c.to || a.i - b.i);
}

/** Where each change's inserted text lands in the new document, in input order. */
export function insertedRanges(changes: readonly Change[]): { from: number; to: number }[] {
  const order = byPosition(changes);
  const out: { from: number; to: number }[] = new Array(changes.length);
  let delta = 0;
  for (const { c, i } of order) {
    const from = c.from + delta;
    out[i] = { from, to: from + c.insert.length };
    delta += c.insert.length - (c.to - c.from);
  }
  return out;
}

/** Exact serde_json bytes for one UTF-16 unit inside a string: ASCII 1; `"` `\` and \b \f \n \r \t
 *  2; other C0 6 (`\u00XX`); U+0080–07FF 2; other BMP 3; each half of a surrogate pair 2 (pair = 4);
 *  a lone surrogate 3 (sent as U+FFFD). */
export function jsonBytes(code: number): number {
  if (code === 0x22 || code === 0x5c) return 2;
  if (code < 0x20) return code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code >= 0xd800 && code <= 0xdfff) return 2;
  return 3;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Lone surrogates → U+FFFD (serde_json rejects them; same length in UTF-16 units). */
export function wellFormed(s: string): string {
  return s.replace(/\p{Cs}/gu, "�");
}

/** The character starting at `i` of `s`: its UTF-16 units (2 for a surrogate pair) and its
 *  serde_json bytes (a pair 4, a lone surrogate 3 as U+FFFD, else `jsonBytes`). */
function charAt(s: string, i: number): { units: 1 | 2; bytes: number } {
  const c = s.charCodeAt(i);
  if (isHigh(c) && i + 1 < s.length && isLow(s.charCodeAt(i + 1))) return { units: 2, bytes: 4 };
  return { units: 1, bytes: isHigh(c) || isLow(c) ? 3 : jsonBytes(c) };
}

/** Bytes `s` takes inside a serde_json string (without the quotes). */
export function stringBytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; ) {
    const ch = charAt(s, i);
    n += ch.bytes;
    i += ch.units;
  }
  return n;
}

/** The longest prefix of `s` taking at most `budget` bytes inside a serde_json string, never
 *  splitting a surrogate pair. */
export function prefixBytes(s: string, budget: number): string {
  let n = 0;
  let i = 0;
  while (i < s.length) {
    const ch = charAt(s, i);
    if (n + ch.bytes > budget) break;
    n += ch.bytes;
    i += ch.units;
  }
  return s.slice(0, i);
}

/** The first `max` units of `s`, never splitting a surrogate pair. */
export function prefixUnits(s: string, max: number): string {
  if (s.length <= max) return s;
  const end = max > 0 && isHigh(s.charCodeAt(max - 1)) && isLow(s.charCodeAt(max)) ? max - 1 : max;
  return s.slice(0, end);
}

/** `[from, to)` of `doc`: stops at `from + maxLength`, the end, or when the escaped bytes would
 *  exceed `byteBudget`; never splits a surrogate pair; at least one whole character when
 *  `from < length` (so paging always progresses). Lone surrogates come back as U+FFFD. */
export function readWindow(doc: Text, from: number, maxLength: number, byteBudget: number): { from: number; to: number; text: string } | EditError {
  if (!Number.isInteger(from) || from < 0 || from > doc.length || badOffset(doc, from))
    return fail("out_of_range", `from ${from} is not an offset of the document (length ${doc.length})`);
  const limit = Math.min(doc.length, from + maxLength);
  // Look one unit past the limit so a pair straddling it is seen whole.
  const s = doc.sliceString(from, Math.min(doc.length, limit + 1));
  let i = 0;
  let bytes = 0;
  while (from + i < limit) {
    const ch = charAt(s, i);
    if (from + i + ch.units > limit && i > 0) break;
    if (bytes + ch.bytes > byteBudget && i > 0) break;
    bytes += ch.bytes;
    i += ch.units;
  }
  return { from, to: from + i, text: wellFormed(s.slice(0, i)) };
}
