// Round 1 regressions (#18), as found by review: scroll-triggered loading, escaped destinations,
// cache release for removed aliases, deleting a loaded image.
import { afterEach, expect, test } from 'vitest';
import { createEditorState, toggleModeEffect } from './editor';
import { imageCache, imageField, imagePreview, loadVisible, resetLoads, setImageHost, type ImageFile } from './images';

const DOC = '/d/doc.md';
const png = (key: string): ImageFile => ({ key, mime: 'image/png', bytes: new Uint8Array([0x89, 0x50]) });
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const stateOf = (doc: string) => createEditorState(doc, 'rendered', undefined, undefined, undefined, DOC);
function viewOf(doc: string) {
  const view = {
    state: stateOf(doc), visibleRanges: [{ from: 0, to: doc.length }],
    dispatch(spec: unknown) { view.state = view.state.update(spec as never).state; },
  };
  return view;
}
afterEach(() => { setImageHost(null); imageCache.documentReplaced(); resetLoads(); });

test('scroll alone loads an image that was initially off screen', async () => {
  const calls: string[] = [];
  setImageHost({ load: async (_doc, src) => { calls.push(src); return png(src); }, pickFolder: async () => null });
  const text = 'intro\n\n' + 'filler\n\n'.repeat(100) + '![far](far.png)\n';
  const view = viewOf(text);
  view.visibleRanges = [{ from: 0, to: 5 }];
  const plugin = (imagePreview as any[])[2].create(view);
  await flush();
  expect(calls).toEqual([]);
  view.visibleRanges = [{ from: text.indexOf('![far]'), to: text.length }];
  plugin.update({ viewportChanged: true, state: view.state, startState: view.state, view });
  await flush();
  expect(calls).toEqual(['far.png']);
  expect(view.state.field(imageField).status.get('far.png')).toMatchObject({ ok: true });
  plugin.destroy();
});

test('valid Markdown escapes in an image destination resolve to the actual filename', async () => {
  const calls: string[] = [];
  setImageHost({ load: async (_doc, src) => {
    calls.push(src);
    if (src !== 'a(b).png') throw { code: 'missing', message: 'No filename containing backslashes exists' };
    return png('k1');
  }, pickFolder: async () => null });
  const view = viewOf('intro\n\n![a](a\\(b\\).png)\n');
  loadVisible(view, new Set(), () => true);
  await flush();
  expect(calls).toEqual(['a(b).png']);
  expect(view.state.field(imageField).status.get('a\\(b\\).png')).toMatchObject({ ok: true });
});

test('removing an alias must stop it retaining an obsolete blob after a refresh', async () => {
  let version = 'k1';
  setImageHost({ load: async () => png(version), pickFolder: async () => null });
  const view = viewOf('intro\n\n![a](a.png) ![alias](./a.png) tail\n');
  loadVisible(view, new Set(), () => true);
  await flush();
  const old = view.state.field(imageField).status.get('a.png') as { ok: true; url: string };
  expect(view.state.field(imageField).status.get('./a.png')).toEqual(old);
  const from = view.state.doc.toString().indexOf(' ![alias]');
  view.state = view.state.update({ changes: { from, to: from + ' ![alias](./a.png)'.length } }).state;
  version = 'k2';
  view.state = view.state.update({ effects: toggleModeEffect(view.state) }).state;
  view.state = view.state.update({ effects: toggleModeEffect(view.state) }).state;
  view.visibleRanges = [{ from: 0, to: view.state.doc.length }];
  loadVisible(view, new Set(), () => true);
  await flush();
  const current = view.state.field(imageField).status.get('a.png') as { ok: true; url: string };
  expect(current.url).not.toBe(old.url);
  await expect(fetch(old.url), 'obsolete blob is still accessible, although no image uses it').rejects.toThrow();
});

test('delete the final loaded image and move the cursor to another line', async () => {
  setImageHost({ load: async () => png('k'), pickFolder: async () => null });
  const view = viewOf('intro\n\n![a](a.png)\n');
  loadVisible(view, new Set(), () => true);
  await flush();
  const from = view.state.doc.toString().indexOf('!');
  view.state = view.state.update({ selection: { anchor: from, head: view.state.doc.length } }).state;
  view.state = view.state.update({ changes: { from, to: view.state.doc.length } }).state;
  expect(() => { view.state = view.state.update({ selection: { anchor: 0 } }).state; }).not.toThrow();
  expect(view.state.field(imageField).images.size).toBe(0);
});
