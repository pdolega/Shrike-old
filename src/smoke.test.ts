import { expect, test } from "vitest";
import { EditorState } from "@codemirror/state";

test("codemirror state loads in node", () => {
  expect(EditorState.create({ doc: "a\nb" }).doc.lines).toBe(2);
});
