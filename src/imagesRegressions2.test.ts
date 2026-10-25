// Round 2 regressions (#18), as found by review: the read cap across epochs and plugin instances,
// a read finishing after its source was deleted, delivery to a spelling added mid-read.
import { afterEach, expect, test, vi } from 'vitest';
import { createEditorState, toggleModeEffect } from './editor';
import { imageCache, imageField, imagePreview, loadVisible, MAX_LOADS, resetLoads, retryImages, setImageHost, type ImageFile } from './images';

const png = (key: string): ImageFile => ({ key, mime: 'image/png', bytes: new Uint8Array([1]) });
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
function viewOf(doc: string) {
  const view = {
    state: createEditorState(doc, 'rendered', undefined, undefined, undefined, '/d/doc.md'),
    visibleRanges: [{ from: 0, to: doc.length }],
    dispatch(spec: unknown) { view.state = view.state.update(spec as never).state; },
  };
  return view;
}
afterEach(() => { setImageHost(null); imageCache.documentReplaced(); resetLoads(); vi.restoreAllMocks(); });

test('a new epoch must count reads still pending in the previous epoch', async () => {
  const pending: (() => void)[] = [];
  const calls: string[] = [];
  setImageHost({ load: (_d, src) => {
    calls.push(src);
    return new Promise(resolve => pending.push(() => resolve(png(src))));
  }, pickFolder: async () => null });
  const view = viewOf('intro\n\n' + Array.from({ length: MAX_LOADS }, (_, i) => `![${i}](${i}.png)`).join(' ') + '\n');
  const inflight = new Set<string>();
  loadVisible(view, inflight, () => true);
  expect(calls).toHaveLength(MAX_LOADS);
  view.state = view.state.update({ effects: retryImages.of(null) }).state;
  loadVisible(view, inflight, () => true);
  const outstanding = calls.length;
  for (const resolve of pending) resolve();
  await flush();
  expect(outstanding).toBe(MAX_LOADS);
});

test('view toggles must share the read cap with destroyed plugins', async () => {
  const pending: (() => void)[] = [];
  const calls: string[] = [];
  setImageHost({ load: (_d, src) => {
    calls.push(src);
    return new Promise(resolve => pending.push(() => resolve(png(src))));
  }, pickFolder: async () => null });
  const view = viewOf('intro\n\n' + Array.from({ length: MAX_LOADS }, (_, i) => `![${i}](${i}.png)`).join(' ') + '\n');
  const loader = (imagePreview as any[])[2];
  const first = loader.create(view);
  expect(calls).toHaveLength(MAX_LOADS);
  first.destroy();
  view.state = view.state.update({ effects: toggleModeEffect(view.state) }).state;
  view.state = view.state.update({ effects: toggleModeEffect(view.state) }).state;
  const second = loader.create(view);
  const outstanding = calls.length;
  for (const resolve of pending) resolve();
  await flush();
  second.destroy();
  expect(outstanding).toBe(MAX_LOADS);
});

test('deleting a source while its read is pending must not orphan its completed blob', async () => {
  const create = vi.spyOn(URL, 'createObjectURL');
  let finish!: () => void;
  setImageHost({ load: () => new Promise(resolve => { finish = () => resolve(png('gone')); }), pickFolder: async () => null });
  const view = viewOf('intro\n\n![a](a.png) tail\n');
  const inflight = new Set<string>();
  loadVisible(view, inflight, () => true);
  const from = view.state.doc.toString().indexOf('!');
  view.state = view.state.update({ changes: { from, to: from + '![a](a.png)'.length } }).state;
  loadVisible(view, inflight, () => true);
  finish();
  await flush();
  expect(view.state.field(imageField).images.size).toBe(0);
  expect(view.state.field(imageField).status.size).toBe(0);
  if (create.mock.results.length) {
    const url = create.mock.results[0].value as string;
    await expect(fetch(url)).rejects.toThrow();
  }
});

test('a pending deduplicated read must serve a source spelling added after it started', async () => {
  let finish!: () => void;
  const calls: string[] = [];
  setImageHost({ load: (_d, src) => {
    calls.push(src);
    return new Promise(resolve => { finish = () => resolve(png('k')); });
  }, pickFolder: async () => null });
  const view = viewOf('intro\n\n![a](a.png) tail\n');
  const inflight = new Set<string>();
  loadVisible(view, inflight, () => true);
  const from = view.state.doc.toString().indexOf('a.png');
  view.state = view.state.update({ changes: { from, to: from + 5, insert: '<a.png>' } }).state;
  loadVisible(view, inflight, () => true);
  expect(calls).toEqual(['a.png']);
  finish();
  await flush();
  expect(view.state.field(imageField).status.get('<a.png>')).toMatchObject({ ok: true });
  expect(view.state.field(imageField).status.has('a.png')).toBe(false);
});
