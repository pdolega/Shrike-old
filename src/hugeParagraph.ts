import type { MarkdownConfig } from "@lezer/markdown";

/** Huge paragraphs (#19, docs/specs/2026-10-20-huge-paragraphs-design.md). @lezer/markdown's
 *  inline parse is superlinear in one inline section's length, and every edit re-parses the whole
 *  paragraph it is in, so typing in a very long paragraph stalls. An inline section (a paragraph,
 *  heading, table cell or task) longer than the threshold is left without inline nodes: plain text
 *  in both views. Its block structure is unchanged. */

/** UTF-16 code units of one inline section's text; longer is not inline-parsed. See the spec for
 *  the numbers behind it. */
export const HUGE_PARAGRAPH = 32 * 1024;

/** The section's text length: line breaks count, the spaces and tabs that start a continuation
 *  line don't — Lezer puts block prefixes there (`> `, list indentation) as spaces, and in a
 *  paragraph they are not content either. Only counted when the raw length is over `limit`. */
export function sectionLength(text: string, limit: number): number {
  let n = text.length;
  if (n <= limit) return n;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    let j = i + 1;
    while (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9) j++;
    n -= j - i - 1;
  }
  return n;
}

/** The markdown extension: an inline parser tried before every other one that, in a section over
 *  `threshold`, consumes the whole section and emits nothing. */
export function hugeParagraph(threshold = HUGE_PARAGRAPH): MarkdownConfig {
  return {
    parseInline: [{ name: "HugeParagraph", before: "Escape", parse: (cx, _next, pos) => (pos === cx.offset && sectionLength(cx.text, threshold) > threshold ? cx.end : -1) }],
  };
}
