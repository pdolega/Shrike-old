import { describe, expect, test } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { decode, encode } from "./doc";

describe("lossless round-trip (single ending style)", () => {
  const cases: Record<string, string> = {
    lf: "# a\nb\n",
    crlf: "# a\r\nb\r\n",
    cr: "# a\rb\r",
    bomCrlf: "\uFEFF# bom\r\nx\r\n",
    noFinalNewline: "a\r\nno final newline",
    empty: "",
    bomOnly: "\uFEFF",
  };
  for (const [name, raw] of Object.entries(cases)) {
    test(name, () => {
      const { text, format } = decode(raw);
      expect(text).not.toMatch(/\r|\uFEFF/);
      expect(encode(text, format)).toBe(raw);
    });
  }
});

describe("format detection", () => {
  test("LF / CRLF / CR", () => {
    expect(decode("a\nb").format.eol).toBe("\n");
    expect(decode("a\r\nb").format.eol).toBe("\r\n");
    expect(decode("a\rb").format.eol).toBe("\r");
  });
  test("no breaks → LF default, not mixed", () => {
    expect(decode("abc").format).toEqual({ bom: false, eol: "\n", mixed: false });
  });
  test("mixed → dominant ending, flagged", () => {
    const { text, format } = decode("a\r\nb\r\nc\nd");
    expect(format).toEqual({ bom: false, eol: "\r\n", mixed: true });
    expect(encode(text, format)).toBe("a\r\nb\r\nc\r\nd");
  });
  test("mixed tie prefers LF", () => {
    expect(decode("a\r\nb\nc").format.eol).toBe("\n");
  });
});

describe("editor behaviour on decoded text", () => {
  test("text typed or pasted with LF is saved with the file's ending", () => {
    const { text, format } = decode("a\r\nb");
    const s = EditorState.create({ doc: text });
    const t = s.update({ changes: { from: s.doc.length, insert: "\nc\r\nd" } }).state; // CM normalizes input
    expect(encode(t.doc.toString(), format)).toBe("a\r\nb\r\nc\r\nd");
  });
  test("BOM does not stop a first-line heading from parsing", () => {
    const { text } = decode("\uFEFF# Title\n");
    const s = EditorState.create({ doc: text, extensions: [markdown({ base: markdownLanguage })] });
    ensureSyntaxTree(s, s.doc.length, 5000);
    expect(syntaxTree(s).topNode.firstChild?.name).toBe("ATXHeading1");
  });
});
