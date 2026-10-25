import { describe, expect, test } from "vitest";
import { Text } from "@codemirror/state";
import { AMBIGUOUS, countOccurrences, occurrences, insertedRanges, jsonBytes, normalizeEol, prefixUnits, readWindow, resolveEdits, stringBytes } from "./agentEdits";

const doc = (s: string) => Text.of(s.split("\n"));

describe("resolveEdits", () => {
  test("unique match, in pre-edit coordinates and input order", () => {
    expect(resolveEdits(doc("one two three"), [{ oldText: "three", newText: "3" }, { oldText: "one", newText: "1" }])).toEqual([
      { from: 8, to: 13, insert: "3" },
      { from: 0, to: 3, insert: "1" },
    ]);
  });

  test("no match and ambiguous match (overlapping occurrences count)", () => {
    expect(resolveEdits(doc("abc"), [{ oldText: "x", newText: "" }])).toMatchObject({ code: "no_match" });
    expect(resolveEdits(doc("a b a"), [{ oldText: "a", newText: "" }])).toMatchObject({ code: "ambiguous_match", message: expect.stringContaining("more than once") });
    expect(resolveEdits(doc("aaa"), [{ oldText: "aa", newText: "" }])).toMatchObject({ code: "ambiguous_match", message: expect.stringContaining("more than once") });
    expect(countOccurrences("aaaa", "aa", Infinity)).toEqual({ count: 3, first: 0 });
    expect(countOccurrences("aaaa", "aa", 2)).toEqual({ count: 2, first: 0 });
  });

  test("round 2 (R2-02): repetitive text can't stall the search — ambiguity stops at the second match", () => {
    const d = doc("a".repeat(4 * 1024 * 1024));
    const started = performance.now();
    const r = resolveEdits(d, [{ oldText: "a".repeat(100_000), newText: "" }]);
    expect(performance.now() - started).toBeLessThan(1000); // unbounded: minutes
    expect(r).toMatchObject({ code: "ambiguous_match", message: expect.stringContaining("more than once") });
  });

  test("round 2 (R2-02): ambiguity is decided at the second occurrence", () => {
    expect(AMBIGUOUS).toBe(2);
    expect(countOccurrences("a a a a a", "a", AMBIGUOUS)).toEqual({ count: 2, first: 0 });
  });

  test("round 3 (F2): a near-miss oldText on a long repetitive document is linear, not O(n·m)", () => {
    const d = doc("a".repeat(4 * 1024 * 1024));
    const started = performance.now();
    const r = resolveEdits(d, [{ oldText: "a".repeat(20_000) + "b" + "a".repeat(20_000), newText: "" }]);
    expect(performance.now() - started).toBeLessThan(1000); // indexOf: ~20 s
    expect(r).toMatchObject({ code: "no_match" });
  });

  test("Codex R4-02: long borders keep the one further overlapping match (UTF-16, incl. astral)", () => {
    for (const [unit, times] of [["a", 100000], ["😀", 40000]] as const) {
      const needle = unit.repeat(times);
      const text = needle + unit;
      expect(countOccurrences(text, needle, 2)).toEqual({ count: 2, first: 0 });
      expect(resolveEdits(Text.of([text]), [{ oldText: needle, newText: "replacement" }])).toMatchObject({ code: "ambiguous_match" });
    }
  });

  test("round 3 (F2): the search agrees with repeated indexOf (overlaps counted) on random strings", () => {
    let x = 0x9e3779b9;
    const rnd = (n: number) => ((x = (x * 1103515245 + 12345) >>> 0) >>> 8) % n;
    const str = (len: number, alpha: string) => Array.from({ length: len }, () => alpha[rnd(alpha.length)]).join("");
    const naive = (h: string, n: string, limit: number) => {
      let count = 0;
      let first = -1;
      for (let from = 0; count < limit; count++) {
        const i = h.indexOf(n, from);
        if (i < 0) break;
        if (count === 0) first = i;
        from = i + 1;
      }
      return { count, first };
    };
    for (let k = 0; k < 3000; k++) {
      const alpha = ["ab", "abc", "a😀"][k % 3];
      const hay = str(rnd(40), alpha);
      const needle = str(1 + rnd(5), alpha);
      for (const limit of [1, 2, 5, Infinity]) expect(countOccurrences(hay, needle, limit), `${hay} / ${needle} / ${limit}`).toEqual(naive(hay, needle, limit));
    }
  });

  test("overlap fails, touching is fine, equal insertion points keep input order", () => {
    expect(resolveEdits(doc("abcdef"), [{ from: 0, to: 3, insert: "" }, { from: 2, to: 4, insert: "" }])).toMatchObject({ code: "overlapping_edits" });
    expect(resolveEdits(doc("abcdef"), [{ from: 0, to: 3, insert: "X" }, { from: 3, to: 4, insert: "Y" }])).toHaveLength(2);
    const changes = resolveEdits(doc("ab"), [{ from: 1, to: 1, insert: "X" }, { from: 1, to: 1, insert: "Y" }]);
    expect(changes).toHaveLength(2);
    expect(insertedRanges(changes as never)).toEqual([{ from: 1, to: 2 }, { from: 2, to: 3 }]);
    // A text edit overlapping a range edit.
    expect(resolveEdits(doc("hello world"), [{ oldText: "lo w", newText: "" }, { from: 2, to: 4, insert: "" }])).toMatchObject({ code: "overlapping_edits" });
  });

  test("ranges beyond the doc or inside a surrogate pair are out_of_range", () => {
    expect(resolveEdits(doc("abc"), [{ from: 0, to: 4, insert: "" }])).toMatchObject({ code: "out_of_range" });
    expect(resolveEdits(doc("abc"), [{ from: 2, to: 1, insert: "" }])).toMatchObject({ code: "out_of_range" });
    expect(resolveEdits(doc("a😀b"), [{ from: 2, to: 2, insert: "x" }])).toMatchObject({ code: "out_of_range" });
    expect(resolveEdits(doc("a😀b"), [{ from: 1, to: 3, insert: "x" }])).toEqual([{ from: 1, to: 3, insert: "x" }]);
  });

  test("CRLF / CR in agent text is normalized, also in oldText", () => {
    expect(normalizeEol("a\r\nb\rc\n")).toBe("a\nb\nc\n");
    expect(resolveEdits(doc("x\ny"), [{ oldText: "x\r\ny", newText: "1\r\n2" }])).toEqual([{ from: 0, to: 3, insert: "1\n2" }]);
  });

  test("emoji before the edit point counts as two units", () => {
    expect(resolveEdits(doc("😀 old"), [{ oldText: "old", newText: "new" }])).toEqual([{ from: 3, to: 6, insert: "new" }]);
  });

  test("insertedRanges: post-edit positions in input order", () => {
    // "abcdef": replace "ef" by "XYZ", delete "a", insert "!" at 3.
    const changes = [{ from: 4, to: 6, insert: "XYZ" }, { from: 0, to: 1, insert: "" }, { from: 3, to: 3, insert: "!" }];
    const r = insertedRanges(changes);
    // New doc: "bc!dXYZ".
    expect(r).toEqual([{ from: 4, to: 7 }, { from: 0, to: 0 }, { from: 2, to: 3 }]);
  });
});

describe("readWindow", () => {
  const big = 1_000_000;
  test("defaults and limits", () => {
    const d = doc("x".repeat(40_000));
    expect(readWindow(d, 0, 16_000, big)).toMatchObject({ from: 0, to: 16_000 });
    expect(readWindow(d, 0, 32_000, big)).toMatchObject({ to: 32_000 });
    expect(readWindow(d, 39_990, 16_000, big)).toMatchObject({ to: 40_000 });
    expect(readWindow(d, 40_000, 16_000, big)).toEqual({ from: 40_000, to: 40_000, text: "" });
    expect(readWindow(d, 40_001, 16_000, big)).toMatchObject({ code: "out_of_range" });
  });

  test("never splits a surrogate pair, always progresses", () => {
    const d = doc("a😀b");
    expect(readWindow(d, 1, 2, big)).toEqual({ from: 1, to: 3, text: "😀" });
    expect(readWindow(d, 0, 2, big)).toEqual({ from: 0, to: 1, text: "a" });
    expect(readWindow(d, 2, 2, big)).toMatchObject({ code: "out_of_range" });
    // Budget smaller than one character: still one whole character.
    expect(readWindow(d, 1, 2, 0)).toEqual({ from: 1, to: 3, text: "😀" });
    expect(readWindow(doc("😀😀😀"), 0, 5, big)).toMatchObject({ to: 4 });
  });

  test("lone surrogates are sent as U+FFFD", () => {
    const d = doc("a\uD800b\uDC00");
    expect(readWindow(d, 0, 10, big)).toEqual({ from: 0, to: 4, text: "a�b�" });
  });

  test("byte budget: each character's escaped size", () => {
    expect(readWindow(doc('""""'), 0, 10, 5)).toMatchObject({ to: 2 });
    expect(readWindow(doc("\u0001\u0001"), 0, 10, 11)).toMatchObject({ to: 1 });
    expect(readWindow(doc("日日日"), 0, 10, 6)).toMatchObject({ to: 2 });
  });

  test("jsonBytes / stringBytes equal the real JSON size", () => {
    const enc = new TextEncoder();
    const samples = ["a", '"', "\\", "\n", "\t", "\b", "\f", "\r", "\u0001", "\u001f", "\u007f", "é", "߿", "ࠀ", "日", "ꀀ", "￿", "😀", "𝐀", " "];
    for (const s of samples) {
      const real = enc.encode(JSON.stringify(s)).length - 2;
      expect(stringBytes(s), JSON.stringify(s)).toBe(real);
      if (s.length === 1) expect(jsonBytes(s.charCodeAt(0))).toBe(real);
    }
    expect(stringBytes("\uD800")).toBe(3); // as U+FFFD
  });

  test("prefixUnits keeps pairs whole", () => {
    expect(prefixUnits("ab😀", 3)).toBe("ab");
    expect(prefixUnits("ab😀", 4)).toBe("ab😀");
    expect(prefixUnits("abc", 2)).toBe("ab");
  });
});

describe("round 3 (R3-02): occurrences / countOccurrences boundaries", () => {
  test("an empty needle occurs at every offset including the end; edits on it follow", () => {
    expect([...occurrences("", "")]).toEqual([0]);
    expect([...occurrences("a", "")]).toEqual([0, 1]);
    expect(resolveEdits(Text.of([""]), [{ oldText: "", newText: "x" }])).toEqual([{ from: 0, to: 0, insert: "x" }]);
    expect(resolveEdits(Text.of(["a"]), [{ oldText: "", newText: "x" }])).toMatchObject({ code: "ambiguous_match" });
  });

  test("a zero limit counts nothing", () => {
    expect(countOccurrences("a", "a", 0)).toEqual({ count: 0, first: -1 });
    expect(countOccurrences("a", "", 0)).toEqual({ count: 0, first: -1 });
  });
});
