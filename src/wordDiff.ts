// Word diff for the inline-assist preview (#15, docs/specs/2026-10-19-inline-assist-design.md).
// No dependency: grapheme-run tokens, a shortest edit script (Myers), a clean-up pass.

export type DiffOp = { type: "equal" | "delete" | "insert"; text: string };

/** Grapheme clusters (an emoji ZWJ sequence, a base with its marks or variation selector stay
 *  whole), grouped into runs by the class of their first code point: word (letters, digits, `_`),
 *  whitespace, anything else. The tokens concatenate to the text. */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const classOf = (g: string) => (/^[\p{L}\p{N}_]/u.test(g) ? 1 : /^\s/u.test(g) ? 2 : 3);

export function tokens(text: string): string[] {
  const out: string[] = [];
  let run = "";
  let cls = 0;
  for (const { segment } of graphemes.segment(text)) {
    const c = classOf(segment);
    if (c === cls) run += segment;
    else {
      if (run) out.push(run);
      run = segment;
      cls = c;
    }
  }
  if (run) out.push(run);
  return out;
}

/** Bound on the edit-search trace (Int32 cells, ≈ D² for D edits): beyond ~2 000 token edits the
 *  changed middle is one deletion and one insertion. Independent of the passage length, so a
 *  6 000-unit passage with a few edits still diffs word by word. */
export const MAX_CELLS = 1 << 22;

/** Edits turning `a` into `b`, word by word: equal runs, and each change region as one deletion
 *  followed by one insertion. Deletions + equals spell `a`; insertions + equals spell `b`. */
export function wordDiff(a: string, b: string): DiffOp[] {
  const x = tokens(a);
  const y = tokens(b);
  let pre = 0;
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (suf < x.length - pre && suf < y.length - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++;
  const xm = x.slice(pre, x.length - suf);
  const ym = y.slice(pre, y.length - suf);
  const raw: DiffOp[] = [];
  if (pre) raw.push({ type: "equal", text: x.slice(0, pre).join("") });
  raw.push(...middle(xm, ym));
  if (suf) raw.push({ type: "equal", text: x.slice(x.length - suf).join("") });
  return cleanUp(raw);
}

/** A shortest edit script over the middle tokens (Myers' O((N+M)·D) greedy search, keeping only
 *  the `[-d, d]` slice of each step for the backtrack, ≈ D² cells in all). */
function middle(x: string[], y: string[]): DiffOp[] {
  const n = x.length;
  const m = y.length;
  const coarse = () => [...x.map((text) => ({ type: "delete" as const, text })), ...y.map((text) => ({ type: "insert" as const, text }))];
  // No edit script is shorter than |n − m|: past the cap from the start, skip the search.
  if (n === 0 || m === 0 || (Math.abs(n - m) + 1) ** 2 > MAX_CELLS) return coarse();
  const off = n + m + 1;
  const v = new Int32Array(2 * off + 1);
  const trace: Int32Array[] = [];
  let cells = 0;
  let found = -1;
  for (let d = 0; d <= n + m && found < 0; d++) {
    if ((cells += 2 * d + 1) > MAX_CELLS) return coarse();
    for (let k = -d; k <= d; k += 2) {
      let i = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let j = i - k;
      while (i < n && j < m && x[i] === y[j]) i++, j++;
      v[off + k] = i;
      if (i >= n && j >= m) found = d;
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  const out: DiffOp[] = [];
  let i = n;
  let j = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1];
    const at = (k: number) => prev[k + d - 1];
    const k = i - j;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1;
    const pi = at(pk);
    const pj = pi - pk;
    // The snake after the move: it ends where the move does (one of i, j is one past it).
    while (i > pi && j > pj) out.push({ type: "equal", text: x[--i] }), j--;
    if (down) out.push({ type: "insert", text: y[--j] });
    else out.push({ type: "delete", text: x[--i] });
  }
  while (i > 0 && j > 0) out.push({ type: "equal", text: x[--i] }), j--;
  return out.reverse();
}

/** A whitespace-only equal run between two changes joins them ("~~quick brown~~ fast red", not
 *  "~~quick~~fast ~~brown~~red"); then each change region becomes one deletion and one insertion,
 *  and equal runs are merged. */
function cleanUp(ops: DiffOp[]): DiffOp[] {
  const isChange = (o: DiffOp | undefined) => o !== undefined && o.type !== "equal";
  // Equal runs first merged, so "between two changes" sees whole runs.
  const merged: DiffOp[] = [];
  for (const o of ops) {
    const last = merged[merged.length - 1];
    if (last?.type === "equal" && o.type === "equal") merged[merged.length - 1] = { type: "equal", text: last.text + o.text };
    else merged.push(o);
  }
  const out: DiffOp[] = [];
  let del = "";
  let ins = "";
  const flush = () => {
    if (del) out.push({ type: "delete", text: del });
    if (ins) out.push({ type: "insert", text: ins });
    del = ins = "";
  };
  merged.forEach((o, k) => {
    if (o.type === "delete") del += o.text;
    else if (o.type === "insert") ins += o.text;
    else if (/^\s+$/.test(o.text) && isChange(merged[k - 1]) && isChange(merged[k + 1])) {
      del += o.text;
      ins += o.text;
    } else {
      flush();
      out.push(o);
    }
  });
  flush();
  return out;
}
