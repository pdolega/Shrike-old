import { describe, expect, test } from "vitest";
import { MAX_CELLS, tokens, wordDiff, type DiffOp } from "./wordDiff";

const side = (ops: DiffOp[], keep: "delete" | "insert") => ops.filter((o) => o.type === "equal" || o.type === keep).map((o) => o.text).join("");
/** Compact form: `=text`, `-text`, `+text`. */
const show = (ops: DiffOp[]) => ops.map((o) => ({ equal: "=", delete: "-", insert: "+" })[o.type] + o.text);

describe("tokens", () => {
  test("words, whitespace runs, other runs; they spell the text", () => {
    expect(tokens("Hi,  there!\n")).toEqual(["Hi", ",", "  ", "there", "!", "\n"]);
    expect(tokens("snake_case and 42x")).toEqual(["snake_case", " ", "and", " ", "42x"]);
    expect(tokens("")).toEqual([]);
  });

  test("unicode: accents and marks stay in their word, surrogate pairs and ZWJ emoji are never split", () => {
    expect(tokens("café naïve")).toEqual(["café", " ", "naïve"]);
    expect(tokens("été")).toEqual(["été"]);
    expect(tokens("a 👨‍👩‍👧 b")).toEqual(["a", " ", "👨‍👩‍👧", " ", "b"]);
    expect(tokens("𝒳𝒴 z")).toEqual(["𝒳𝒴", " ", "z"]);
    for (const t of ["日本語のテキスト。次", "a b\tc", "x\ud800y"]) expect(tokens(t).join("")).toBe(t);
  });
});

describe("wordDiff", () => {
  test("one word changed", () => {
    expect(show(wordDiff("The quick fox.", "The fast fox."))).toEqual(["=The ", "-quick", "+fast", "= fox."]);
  });

  test("adjacent changed words join across the space between them", () => {
    expect(show(wordDiff("a quick brown fox", "a fast red fox"))).toEqual(["=a ", "-quick brown", "+fast red", "= fox"]);
  });

  test("a deletion, an insertion", () => {
    expect(show(wordDiff("one two three", "one three"))).toEqual(["=one ", "-two ", "=three"]);
    expect(show(wordDiff("one three", "one two three"))).toEqual(["=one ", "+two ", "=three"]);
  });

  test("a longest common run is kept: deletions before and between matches, an insertion after", () => {
    expect(show(wordDiff("alpha beta gamma delta", "beta delta epsilon"))).toEqual(["-alpha ", "=beta ", "-gamma ", "=delta", "+ epsilon"]);
  });

  test("property: reconstruction, and a shortest edit script (vs an LCS table), on random token strings", () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    const text = () => Array.from({ length: rnd(12) }, () => ["a", "b", "c", " ", ".", "dé"][rnd(6)]).join("");
    const lcs = (x: string[], y: string[]) => {
      const t = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
      for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
      return t[0][0];
    };
    for (let n = 0; n < 400; n++) {
      const a = text();
      const b = text();
      const ops = wordDiff(a, b);
      expect(side(ops, "delete")).toBe(a);
      expect(side(ops, "insert")).toBe(b);
      // Before clean-up folds whitespace into changes, the equal tokens are a longest common
      // subsequence: no whitespace-free pair can have fewer equal tokens than the LCS.
      const equal = ops.filter((o) => o.type === "equal").reduce((k, o) => k + tokens(o.text).length, 0);
      if (!ops.some((o) => o.type !== "equal" && /\s/.test(o.text))) expect(equal).toBe(lcs(tokens(a), tokens(b)));
    }
  });

  test("identical texts: one equal run", () => {
    expect(show(wordDiff("same text", "same text"))).toEqual(["=same text"]);
  });

  test("empty sides", () => {
    expect(wordDiff("", "")).toEqual([]);
    expect(show(wordDiff("", "new words"))).toEqual(["+new words"]);
    expect(show(wordDiff("old words", ""))).toEqual(["-old words"]);
  });

  test("whitespace-only changes are seen", () => {
    expect(show(wordDiff("a b", "a  b"))).toEqual(["=a", "- ", "+  ", "=b"]);
    expect(show(wordDiff("line\nnext", "line next"))).toEqual(["=line", "-\n", "+ ", "=next"]);
  });

  test("unicode words diff as words", () => {
    expect(show(wordDiff("Ça va très bien.", "Ça va bien."))).toEqual(["=Ça va ", "-très ", "=bien."]);
    expect(show(wordDiff("hi 👍 there", "hi 👎 there"))).toEqual(["=hi ", "-👍", "+👎", "= there"]);
  });

  test("each change region is one deletion then one insertion; no empty or adjacent same-type ops", () => {
    const ops = wordDiff("The cat sat on the mat today.", "A dog sat under the big mat.");
    for (let i = 0; i < ops.length; i++) {
      expect(ops[i].text).not.toBe("");
      if (i > 0) expect(ops[i].type).not.toBe(ops[i - 1].type);
      if (ops[i].type === "delete" && i > 0) expect(ops[i - 1].type).not.toBe("insert");
    }
    expect(side(ops, "delete")).toBe("The cat sat on the mat today.");
    expect(side(ops, "insert")).toBe("A dog sat under the big mat.");
  });

  test("reconstruction holds for assorted pairs", () => {
    const pairs: Array<[string, string]> = [
      ["**Bold** and _it_.", "**Strong** and _italic_ text."],
      ["- a\n- b\n", "- a\n- c\n- b\n"],
      ["日本語のテキスト", "日本のテキストです"],
      ["  lead and trail  ", "lead, trail"],
      ["x".repeat(50), "y".repeat(50)],
    ];
    for (const [a, b] of pairs) {
      const ops = wordDiff(a, b);
      expect(side(ops, "delete")).toBe(a);
      expect(side(ops, "insert")).toBe(b);
    }
  });

  test("Codex R2-05: the edit-search cap really falls back, even with a shared word inside the middle", () => {
    const many = (prefix: string) => Array.from({ length: 520 }, (_, i) => `${prefix}${i}`).join(" ");
    const a = many("a") + " KEEP " + many("c");
    const b = many("b") + " KEEP " + many("d");
    expect(a.length).toBeLessThan(6_000);
    expect(wordDiff(a, b).map((o) => o.type)).toEqual(["delete", "insert"]);
  });

  test("a changed middle too large for the table: one deletion and one insertion, prefix and suffix kept", () => {
    const n = Math.ceil(Math.sqrt(MAX_CELLS) / 2) + 1; // words; tokens ≈ 2n per side
    const a = "start " + Array.from({ length: n }, (_, i) => `a${i}`).join(" ") + " end";
    const b = "start " + Array.from({ length: n }, (_, i) => `b${i}`).join(" ") + " end";
    const ops = wordDiff(a, b);
    expect(ops.map((o) => o.type)).toEqual(["equal", "delete", "insert", "equal"]);
    expect(side(ops, "delete")).toBe(a);
    expect(side(ops, "insert")).toBe(b);
  });
});
