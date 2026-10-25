// Round 3 regressions (#18), as found by review: overlapping revisions of one source, a destroyed
// plugin freeing its slot, dropping one pending source while another stays.
import { afterEach, expect, test, vi } from 'vitest';
import { createEditorState, toggleModeEffect } from './editor';
import { ImageCache, imageCache, imageField, imagePreview, loadVisible, MAX_LOADS, resetLoads, setImageHost, type ImageFile } from './images';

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

test('overlapping revisions of a source must both be released when the source is removed', async () => {
  const made: string[] = [];
  const revoked: string[] = [];
  const cache = new ImageCache(() => { const url = `blob:${made.length}`; made.push(url); return url; }, url => { revoked.push(url); });
  const pending: ((file: ImageFile) => void)[] = [];
  const host = { load: () => new Promise<ImageFile>(resolve => pending.push(resolve)), pickFolder: async () => null };
  cache.retain('/d/doc.md', new Set(['a.png']));
  const first = cache.load(host, '/d/doc.md', 'a.png');
  const second = cache.load(host, '/d/doc.md', 'a.png');
  pending[0](png('revision-1'));
  await first;
  pending[1](png('revision-2'));
  await second;
  cache.retain('/d/doc.md', new Set());
  expect(made).toHaveLength(2);
  expect(new Set(revoked)).toEqual(new Set(made));
});

test('overlapping plugin loads must release both revisions after an edit removes the image', async () => {
  const create = vi.spyOn(URL, 'createObjectURL');
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  const pending: ((file: ImageFile) => void)[] = [];
  setImageHost({ load: () => new Promise(resolve => pending.push(resolve)), pickFolder: async () => null });
  const view = viewOf('intro\n\n![a](a.png) tail\n');
  const loader = (imagePreview as any[])[2];
  const first = loader.create(view);
  first.destroy();
  view.state = view.state.update({ effects: toggleModeEffect(view.state) }).state;
  view.state = view.state.update({ effects: toggleModeEffect(view.state) }).state;
  const second = loader.create(view);
  expect(pending).toHaveLength(2);
  pending[0](png('revision-1'));
  await flush();
  pending[1](png('revision-2'));
  await flush();
  expect(create).toHaveBeenCalledTimes(2);
  const startState = view.state;
  const from = view.state.doc.toString().indexOf('![a]');
  view.state = view.state.update({ changes: { from, to: from + '![a](a.png)'.length } }).state;
  second.update({ state: view.state, startState, view, selectionSet: false, viewportChanged: false });
  second.destroy();
  const made = create.mock.results.map(result => result.value);
  expect(new Set(revoke.mock.calls.map(([url]) => url))).toEqual(new Set(made));
});

test('a destroyed plugin must free a shared slot and wake the current plugin', async () => {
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
  expect(calls).toHaveLength(MAX_LOADS);
  pending[0]();
  await flush();
  const afterOne = calls.length;
  second.destroy();
  for (const resolve of pending) resolve();
  await flush();
  expect(afterOne).toBe(MAX_LOADS + 1);
});

test('removing one pending source must drop its result while another source remains retained', async () => {
  const create = vi.spyOn(URL, 'createObjectURL');
  const pending = new Map<string, () => void>();
  setImageHost({ load: (_d, src) => new Promise(resolve => pending.set(src, () => resolve(png(src)))), pickFolder: async () => null });
  const view = viewOf('intro\n\n![a](a.png) ![b](b.png) tail\n');
  const inflight = new Set<string>();
  loadVisible(view, inflight, () => true);
  pending.get('b.png')!();
  await flush();
  expect(create).toHaveBeenCalledOnce();
  const from = view.state.doc.toString().indexOf('![a]');
  view.state = view.state.update({ changes: { from, to: from + '![a](a.png)'.length } }).state;
  loadVisible(view, inflight, () => true);
  pending.get('a.png')!();
  await flush();
  expect(view.state.field(imageField).status.get('b.png')).toMatchObject({ ok: true });
  expect(view.state.field(imageField).status.has('a.png')).toBe(false);
  expect(create).toHaveBeenCalledOnce();
});
