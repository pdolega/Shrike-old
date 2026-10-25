// Round 4 regressions (#18), as found by review: tables inside blockquotes, Untitled and remote
// captions, decode failure through a reused widget after a source edit.
import { afterEach, expect, test, vi } from 'vitest';
import { createEditorState } from './editor';
import { buildDecorations } from './livePreview';
import { buildImageDecorations, imageField, imageStatus } from './images';
import type { EditorState } from '@codemirror/state';

const DOC = '/d/doc.md';
const stateOf = (text: string, path: string | null = DOC) => createEditorState(text, 'rendered', undefined, undefined, undefined, path);
const loaded = (state: EditorState, src: string, url: string) => state.update({ effects: imageStatus.of({
  epoch: state.field(imageField).epoch, path: DOC, src, status: { ok: true, url },
}) }).state;

class El {
  children: El[] = [];
  listeners = new Map<string, () => void>();
  textContent = '';
  className = '';
  appendChild(child: El) { this.children.push(child); }
  addEventListener(type: string, callback: () => void) { this.listeners.set(type, callback); }
}
type Widget = { toDOM(view: unknown): El; eq(other: Widget): boolean };
function widgetOf(state: EditorState): Widget {
  let widget!: Widget;
  buildImageDecorations(state).between(0, state.doc.length, (_a, _b, decoration) => { widget = decoration.spec.widget as Widget; });
  return widget;
}
afterEach(() => vi.unstubAllGlobals());

test('a table inside a blockquote keeps header, delimiter, and body table classes', () => {
  const doc = 'intro\n\n> | a | b |\n> |---|---|\n> | 1 | 2 |\n';
  const state = stateOf(doc);
  const classes = new Map<number, string>();
  buildDecorations(state, [{ from: 0, to: doc.length }]).between(0, doc.length, (from, to, decoration) => {
    if (from === to) classes.set(from, decoration.spec.class);
  });
  expect(classes.get(doc.indexOf('> | a'))).toBe('cm-table cm-table-header');
  expect(classes.get(doc.indexOf('> |---'))).toBe('cm-table cm-table-delim');
  expect(classes.get(doc.indexOf('> | 1'))).toBe('cm-table');
});

test('an Untitled image placeholder explains that saving enables its preview', () => {
  vi.stubGlobal('document', { createElement: () => new El() });
  const widget = widgetOf(stateOf('intro\n\n![a](a.png)\n', null));
  expect(widget.toDOM({}).textContent).toMatch(/save/i);
});

test('a remote image placeholder visibly explains that remote images are not loaded', () => {
  vi.stubGlobal('document', { createElement: () => new El() });
  const widget = widgetOf(stateOf('intro\n\n![a](https://example.test/a.png)\n'));
  expect(widget.toDOM({}).textContent).toMatch(/remote.*not loaded/i);
});

test('a reused image URL still reports decode failure for an edited source spelling', () => {
  vi.stubGlobal('document', { createElement: () => new El() });
  const doc = 'intro\n\n![pic](a.png)\n';
  const view = {
    state: loaded(stateOf(doc), 'a.png', 'blob:shared'),
    requestMeasure() {},
    dispatch(spec: unknown) { view.state = view.state.update(spec as never).state; },
  };
  const oldWidget = widgetOf(view.state);
  const oldDOM = oldWidget.toDOM(view);
  const from = doc.indexOf('a.png');
  view.state = view.state.update({ changes: { from, insert: './' } }).state;
  view.state = loaded(view.state, './a.png', 'blob:shared');
  const current = widgetOf(view.state);
  // CodeMirror reuses a widget's existing DOM when its replacement reports equality.
  const currentDOM = current.eq(oldWidget) ? oldDOM : current.toDOM(view);
  currentDOM.children[0].listeners.get('error')!();
  expect(view.state.field(imageField).status.get('./a.png')).toMatchObject({ ok: false, code: 'failed' });
});
