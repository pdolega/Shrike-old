import { Compartment, EditorState, type Extension, type StateEffect } from "@codemirror/state";
import { EditorView, keymap, type KeyBinding } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, toggleBlockComment, toggleComment } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { tags as t } from "@lezer/highlight";
import { livePreview } from "./livePreview";
import { documentIdentity, getPersisted, type Persisted } from "./bridge";

export type ViewMode = "rendered" | "source";

const sourceHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: t.heading, fontWeight: "700" },
    { tag: t.strong, fontWeight: "700" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.monospace, backgroundColor: "var(--code-bg)" },
    { tag: [t.link, t.url], color: "var(--accent)" },
    { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: "var(--muted)" },
    { tag: t.quote, color: "var(--muted)" },
  ]),
);

const modeCompartment = new Compartment();
const editableCompartment = new Compartment();
const modeExtension = (mode: ViewMode): Extension => (mode === "rendered" ? livePreview : sourceHighlight);

export const editorKeymap: readonly KeyBinding[] = [
  ...defaultKeymap.filter((b) => b.key !== "Mod-/" && b.run !== toggleComment && b.run !== toggleBlockComment),
  ...historyKeymap,
];

// Frozen = no DOM input (`editable`), commands report read-only (`readOnly`), and any change
// that still gets dispatched — e.g. lang-markdown's Enter/Backspace ignore readOnly — is dropped.
const editableExtension = (on: boolean): Extension =>
  on ? [] : [EditorView.editable.of(false), EditorState.readOnly.of(true), EditorState.changeFilter.of(() => false)];

/** A transaction made a persisted change (text or #13 payload): the generation moved. */
export const persistedChange = (u: { state: EditorState; startState: EditorState }): boolean =>
  getPersisted(u.state).generation !== getPersisted(u.startState).generation;

/** `identity` omitted = a new document (fresh id, revision 0). `onDocChanged`: after any
 *  persisted change (text or payload). */
export function createEditorState(text: string, mode: ViewMode, onDocChanged?: () => void, identity?: Persisted): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [
      documentIdentity(identity),
      history(),
      keymap.of(editorKeymap),
      EditorView.lineWrapping,
      markdown({ base: markdownLanguage }),
      modeCompartment.of(modeExtension(mode)),
      editableCompartment.of(editableExtension(true)),
      onDocChanged ? EditorView.updateListener.of((u) => { if (persistedChange(u)) onDocChanged(); }) : [],
    ],
  });
}

export function getMode(state: EditorState): ViewMode {
  return modeCompartment.get(state) === livePreview ? "rendered" : "source";
}

export function toggleModeEffect(state: EditorState): StateEffect<unknown> {
  return modeCompartment.reconfigure(modeExtension(getMode(state) === "rendered" ? "source" : "rendered"));
}

export function setEditableEffect(on: boolean): StateEffect<unknown> {
  return editableCompartment.reconfigure(editableExtension(on));
}
