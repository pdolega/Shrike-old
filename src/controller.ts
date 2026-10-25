import type { EditorState, Text, TransactionSpec } from "@codemirror/state";
import { createEditorState, getMode } from "./editor";
import { getPersisted, metadataChanged, type Persisted } from "./bridge";
import { clearAgentMarks, hasAgentMarks, liveMarkIds, marksOfIds, retireAgentMarks } from "./agentMarks";
import { DEFAULT_FORMAT, decode, encode, type FileFormat } from "./doc";
import { entriesEqual, entriesFromDisk, getEntries, parseEntries, type Entries, type SidecarRead } from "./sidecar";
import { DIM_KIND, dimRestorer, droppedKey, droppedNotice, entriesForDisk } from "./dim";
import { setDocumentPath } from "./images";

export type SaveChoice = "save" | "discard" | "cancel";
export type ExternalChange = "changed" | "deleted";
export type ExternalChoice = "overwrite" | "reload" | "cancel";

/** `baseline`: opaque file identity + modification state (Rust), handed back on the next save.
 *  `sidecar`: what was found beside the file (#13); absent = none. */
export interface Loaded {
  text: string;
  baseline: string;
  sidecar?: SidecarRead;
}

/** `saved`: the document's new path (realpath of the written file) and its baseline; with
 *  `sidecarError` the text was written but its sidecar (#13) wasn't. Otherwise the file no longer
 *  matched the baseline the save was given, and nothing was written. */
export type Written =
  | { status: "saved"; path: string; baseline: string; sidecarError?: string }
  | { status: ExternalChange };

/** A crash-recovery snapshot (#11, recovery.rs): the editor's `\n` text, how to encode it, where it
 *  goes, the #10 baseline from the last load or successful save, and the identity to resume. */
export interface Snapshot extends Persisted {
  text: string;
  format: FileFormat;
  path: string | null;
  baseline: string | null;
  /** #13: `{ sidecar: entries }`, or null when there are none. */
  extra: unknown;
}

/** The recovery store (#11). `discard`: everything of `id` up to generation `highWater` was saved
 *  or dropped (save, Reload, Don't Save, quit): record the high-water and delete its snapshot
 *  unless a newer one is on disk. */
export interface Recovery {
  discard(id: string, highWater: number): Promise<void>;
  /** Snapshot (or, if clean, drop) the current state now, after any snapshot in progress. */
  flush?(): Promise<void>;
  /** The recovered snapshot `id` is now the open document (its guard passed, it loaded). */
  adopt?(id: string, generation: number): Promise<void>;
}

export interface Host {
  readFile(path: string): Promise<Loaded>;
  /** With `baseline`, writes only if the file at `path` still matches it; then its sidecar (#13)
   *  holds `sidecar` (empty: removed). */
  writeFile(path: string, contents: string, baseline: string | null, sidecar: Entries): Promise<Written>;
  /** Shows the Open panel; resolves to the chosen file's canonical path (now granted) or null. */
  pickOpenPath(): Promise<string | null>;
  /** Shows the Save panel; resolves to the chosen (granted) path or null. */
  pickSavePath(suggested: string): Promise<string | null>;
  askSaveChanges(name: string): Promise<SaveChoice>;
  /** The file changed or vanished since we read or saved it. Cancel must be the default. */
  askExternalChange(name: string, change: ExternalChange): Promise<ExternalChoice>;
  showError(title: string, message: string): Promise<void>;
  /** Information, not a failure (#16: dims dropped on load). */
  showNotice?(title: string, message: string): Promise<void>;
  setTitle(title: string): void;
  /** Launch: if a run didn't exit cleanly, offer its snapshot; resolves to it if the user chose
   *  Recover, else null. */
  takeRecovery(): Promise<Snapshot | null>;
}

export interface EditorHandle {
  getState(): EditorState;
  setState(s: EditorState): void;
  /** Like a view dispatch: update listeners (onDocChanged) run. */
  dispatch(spec: TransactionSpec): void;
  setEditable(on: boolean): void;
}

/** `openForAgent`'s outcome. */
export type AgentOpen = "opened" | "already_open" | "busy" | "dirty" | "closing";

export function displayName(path: string | null): string {
  return path ? path.split("/").pop() || path : "Untitled";
}

/** What is persisted: the text and the #13 entries. Both are immutable values whose identity
 *  changes with any edit, so `same` is an O(1) "nothing changed" check. */
type Content = { doc: Text; sidecar: Entries };
const contentOf = (state: EditorState): Content => ({ doc: state.doc, sidecar: getEntries(state) });
const same = (a: Content, b: Content) => a.doc === b.doc && a.sidecar === b.sidecar;

export class DocumentController {
  path: string | null = null;
  private format: FileFormat = DEFAULT_FORMAT;
  /** null: dirty until it is saved or discarded — a recovered document (#11), or one whose text
   *  was saved but its sidecar write failed (#13). */
  private saved: Content | null;
  /** What the file at `path` was when we last read or wrote it; null for a new document. */
  private baseline: string | null = null;
  private lastTitle = "";
  /** #16: dim-removal notices already shown this session, by (canonical path, the dropped dims'
   *  ids and stored text): reopening doesn't repeat a notice, but every further drop gets one. */
  private noticesShown = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private closing = false;
  private pending = 0;

  constructor(
    private host: Host,
    private editor: EditorHandle,
    private onDocChanged: () => void,
    private recovery?: Recovery,
  ) {
    this.editor.setState(createEditorState("", "rendered", onDocChanged));
    this.saved = contentOf(this.editor.getState());
    this.refreshTitle();
  }

  /** Run actions one at a time, in call order. After quitting is approved, actions return `idle`. */
  private exclusive<T>(fn: () => Promise<T>, idle: T): Promise<T> {
    const guarded = () => (this.closing ? Promise.resolve(idle) : fn());
    this.pending++;
    const run = this.queue.then(guarded, guarded).finally(() => this.pending--);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** An action (save guard, dialog, load, save) is running or queued: agent edits must wait. */
  isBusy(): boolean {
    return this.pending > 0;
  }

  /** Quitting was approved: the editor is frozen. Checked before `isBusy` by every agent op. */
  isClosing(): boolean {
    return this.closing;
  }

  /** Text or #13 entries differ from what was last loaded or saved, by value: undo back to the
   *  saved state is clean, redo dirty again. */
  isDirty(): boolean {
    const state = this.editor.getState();
    if (this.saved === null) return true;
    if (!entriesEqual(getEntries(state), this.saved.sidecar)) return true;
    const { doc } = state;
    const saved = this.saved.doc;
    if (doc === saved) return false;
    return doc.length !== saved.length || !doc.eq(saved);
  }

  title(dirty = this.isDirty()): string {
    const marked = hasAgentMarks(this.editor.getState()) ? " — edited by agent" : "";
    return displayName(this.path) + (dirty ? " •" : "") + marked;
  }

  /** Off the keystroke path (debounced). A document that became clean other than by saving (e.g.
   *  undone back to the saved text) clears its agent marks; history can still bring them back. */
  refreshTitle(): void {
    const dirty = this.isDirty(); // O(n) compare: once (clearing marks doesn't change the text)
    if (!dirty && hasAgentMarks(this.editor.getState())) this.editor.dispatch({ effects: clearAgentMarks.of(null) });
    const t = this.title(dirty);
    if (t !== this.lastTitle) {
      this.lastTitle = t;
      this.host.setTitle(t);
    }
  }

  newDocument = () => this.exclusive(async () => {
    if (!(await this.doConfirmDiscard())) return;
    const old = this.persisted();
    this.load("", DEFAULT_FORMAT, null, null);
    await this.release(old.id, old.generation);
  }, undefined);

  open = () => this.exclusive(async () => {
    if (!(await this.doConfirmDiscard())) return;
    const approved = contentOf(this.editor.getState());
    const p = await this.host.pickOpenPath();
    if (p) await this.doRead(p, approved);
  }, undefined);

  openPath = (path: string) => this.exclusive(async () => {
    if (path === this.path && !this.isDirty()) return;
    if (await this.doConfirmDiscard()) await this.doRead(path, contentOf(this.editor.getState()));
  }, undefined);

  save = () => this.exclusive(() => this.doSave(), false);
  saveAs = () => this.exclusive(() => this.doSaveAs(), false);
  confirmDiscard = () => this.exclusive(() => this.doConfirmDiscard(), false);

  /** `open_file` from an agent (#9). Fully synchronous: Rust already checked and read the file
   *  (`text`, `baseline` as `read_file` returns them), so no user action can interleave between
   *  these checks and the swap. Never raises a Save prompt or an error sheet: a dirty buffer is
   *  reported, not discarded. */
  openForAgent(
    path: string,
    text: string,
    baseline: string,
    deadlineMs: number,
    now: () => number = Date.now,
    sidecar?: SidecarRead,
  ): AgentOpen {
    if (this.closing) return "closing";
    if (path === this.path) return "already_open";
    if (this.isBusy()) return "busy";
    if (this.isDirty()) return "dirty";
    if (now() > deadlineMs) return "busy";
    const old = this.persisted();
    this.loadFromDisk(path, { text, baseline, sidecar });
    void this.release(old.id, old.generation);
    return "opened";
  }

  /** Guard, then freeze the editor and call `exit`. If `exit` fails, unfreeze and rethrow.
   *  Resolves true once quitting is approved (exit called, or already called), false if the guard
   *  was cancelled or the save failed. */
  closeAndQuit = (exit: () => Promise<void>) => this.exclusive(async () => {
    if (!(await this.doConfirmDiscard())) return false;
    this.closing = true;
    this.editor.setEditable(false);
    // Saved, clean or Don't Save: its snapshot goes, and the delete completes before exiting.
    const { id, generation } = this.persisted();
    await this.release(id, generation);
    try {
      await exit();
    } catch (e) {
      this.closing = false;
      this.editor.setEditable(true);
      // Its snapshot was deleted at this generation: a new one makes the next tick re-commit.
      this.editor.dispatch({ effects: metadataChanged.of(null) });
      throw e;
    }
    return true;
  }, true);

  /** Launch (#11): offer a crash snapshot. Recover restores it through the load path with its
   *  id, revision, generation, format, path and baseline, dirty against the file on disk (it stays
   *  until saved or discarded). Resolves true if restored. */
  recover = () => this.exclusive(async () => {
    const s = await this.host.takeRecovery();
    if (!s || !(await this.doConfirmDiscard())) return false;
    const old = this.persisted();
    // The snapshot's #13 entries, never the sidecar on disk.
    const sidecar = parseEntries((s.extra as { sidecar?: unknown } | null)?.sidecar, s.text.length);
    const identity = { id: s.id, revision: s.revision, generation: s.generation };
    this.load(s.text, s.format, s.path, s.baseline, { identity, recovered: true, sidecar });
    if (old.id !== s.id) await this.release(old.id, old.generation);
    // Only now (not when Recover was clicked): a cancelled guard leaves the snapshot unclaimed.
    try {
      await this.recovery?.adopt?.(s.id, s.generation);
    } catch (e) {
      console.error("Shrike: could not record the recovered document", e);
    }
    return true;
  }, false);

  /** Id, revision and generation of the current state (the highest issued under its id). */
  persisted(): Persisted {
    return getPersisted(this.editor.getState());
  }

  /** What recovery stores for the current state (#11). Read off the keystroke path. */
  snapshot(): Snapshot {
    const state = this.editor.getState();
    const { path, format, baseline } = this;
    const sidecar = entriesForDisk(state);
    return { ...getPersisted(state), text: state.doc.toString(), format, path, baseline, extra: sidecar.length ? { sidecar } : null };
  }

  /** Recovery's discard; a failure is logged, never blocks the action (a leftover snapshot is
   *  only offered again). */
  private async release(id: string, highWater: number): Promise<void> {
    try {
      await this.recovery?.discard(id, highWater);
    } catch (e) {
      console.error("Shrike: could not delete recovery snapshot", e);
    }
  }

  /** New, Open, Reload and recovery: a fresh state with `sidecar` (#13), so no undo history; clean
   *  unless `recovered`.
   *  Without `identity` (New, Open) a fresh document id (bridge.ts): agents holding the old id get
   *  `wrong_document`. Reload passes the kept id and values past the high-water: they get
   *  `stale_revision`. */
  private load(
    text: string,
    format: FileFormat,
    path: string | null,
    baseline: string | null,
    { identity, recovered = false, sidecar = [] }: { identity?: Persisted; recovered?: boolean; sidecar?: Entries } = {},
  ): void {
    const mode = getMode(this.editor.getState());
    this.editor.setState(createEditorState(text, mode, this.onDocChanged, identity, sidecar, path));
    this.saved = recovered ? null : contentOf(this.editor.getState());
    this.format = format;
    this.path = path;
    this.baseline = baseline;
    this.refreshTitle();
  }

  /** Open, Reload and an agent's open: the file as read (decoded) with its sidecar's entries,
   *  dims (#16) restored by their text, clean: a restore that moved or dropped dims is not an
   *  edit; the next save writes the restored dims. One notice if any were dropped, at most once
   *  per session for this path and these dropped dims. */
  private loadFromDisk(path: string, loaded: Loaded, identity?: Persisted): void {
    const { text, format } = decode(loaded.text);
    const { entries, dropped } = entriesFromDisk(loaded.sidecar, text, [dimRestorer]);
    this.load(text, format, path, loaded.baseline, { identity, sidecar: entries });
    const gone = dropped[DIM_KIND] ?? [];
    if (!gone.length) return;
    const key = `${path}\0${droppedKey(gone)}`;
    if (this.noticesShown.has(key)) return;
    this.noticesShown.add(key);
    this.host.showNotice?.("Dim", droppedNotice(gone.length)).catch((e) => console.error("Shrike: notice failed", e));
  }

  private async doConfirmDiscard(): Promise<boolean> {
    if (!this.isDirty()) return true;
    const choice = await this.host.askSaveChanges(displayName(this.path));
    if (choice === "discard") return true;
    if (choice === "save") return (await this.doSave()) && !this.isDirty();
    return false;
  }

  /** `approved` = the content the user already agreed to drop. */
  private async doRead(path: string, approved: Content): Promise<void> {
    for (;;) {
      let loaded: Loaded;
      try {
        loaded = await this.host.readFile(path);
      } catch (e) {
        await this.host.showError("Could not open file", String(e));
        return;
      }
      if (same(contentOf(this.editor.getState()), approved)) {
        const old = this.persisted();
        this.loadFromDisk(path, loaded);
        await this.release(old.id, old.generation);
        return;
      }
      // The user typed while the file was loading: ask again, then re-read
      // (they may have just saved into this very file).
      if (!(await this.doConfirmDiscard())) return;
      approved = contentOf(this.editor.getState());
    }
  }

  private async doSave(): Promise<boolean> {
    return this.path ? this.writeTo(this.path) : this.doSaveAs();
  }

  private async doSaveAs(): Promise<boolean> {
    const p = await this.host.pickSavePath(this.path ?? "Untitled.md");
    return p ? this.writeTo(p) : false;
  }

  /** Checked against the baseline only when `path` is the file it belongs to; Save As elsewhere
   *  or a new document just writes. A changed/deleted file asks Overwrite / Reload / Cancel. The
   *  text, then its sidecar (#13), in one write: a failed sidecar write is not a save. */
  private async writeTo(path: string): Promise<boolean> {
    const state = this.editor.getState(); // snapshot: edits typed during the write stay dirty
    const contents = encode(state.doc.toString(), this.format);
    const sidecar = getEntries(state); // as held (dirty compares these); written with dims' text now
    const onDisk = entriesForDisk(state);
    let expected = path === this.path ? this.baseline : null;
    for (;;) {
      let written: Written;
      try {
        written = await this.host.writeFile(path, contents, expected, onDisk);
      } catch (e) {
        await this.host.showError("Could not save file", String(e));
        return false;
      }
      if (written.status === "saved") {
        const { sidecarError } = written;
        // The text is on disk either way: its path and #10 baseline are the written file's.
        this.saved = sidecarError ? null : { doc: state.doc, sidecar };
        // Images (#18) resolve against the document's folder: a save that moved it re-bases them.
        if (written.path !== this.path) this.editor.dispatch({ effects: setDocumentPath.of(written.path) });
        this.path = written.path;
        this.baseline = written.baseline;
        // The agent text that was written is saved: retire the ranges of the agent edits marked in
        // the written snapshot (where they are now), so undo/redo across the save never re-marks
        // that text. Agent text not written (edits undone before, or redone during, the save; a
        // deleted part restored by undo) stays marked.
        const saved = marksOfIds(this.editor.getState(), liveMarkIds(state));
        if (saved.length) this.editor.dispatch({ effects: retireAgentMarks.of(saved) });
        this.refreshTitle();
        if (sidecarError) {
          // Still dirty: its snapshot stays, re-committed with the new path and baseline (a newer
          // generation) before the save resolves.
          this.editor.dispatch({ effects: metadataChanged.of(null) });
          await this.recovery?.flush?.();
          await this.host.showError("Sidecar not saved", `${sidecarError}\n\nThe text was saved; the document stays unsaved until its sidecar is.`);
          return false;
        }
        // Only now: a failed save keeps the snapshot. Edits typed during the write are at a higher
        // generation, so their snapshot is kept.
        const { id, generation } = getPersisted(state);
        await this.release(id, generation);
        // Typed during the write: their snapshot (kept) may carry the old path/baseline, or they
        // were undone back to the saved text. Re-commit with the new ones (a newer generation), or
        // discard if clean, before the save resolves: a crash right after must not recover into
        // the old file.
        if (this.persisted().generation > generation) {
          this.editor.dispatch({ effects: metadataChanged.of(null) });
          await this.recovery?.flush?.();
        }
        return true;
      }
      const choice = await this.host.askExternalChange(displayName(path), written.status);
      if (choice === "overwrite") expected = null;
      else {
        // Inline, inside this (queued) save: going through open/openPath would wait on the queue
        // this save holds. Not saved either way, so a guard that asked for this save stops.
        if (choice === "reload") await this.doReload(path);
        return false;
      }
    }
  }

  /** Re-read `path` into the current document: same id, revision and generation past the
   *  high-water, clean, no undo history (the Open path). Nothing changes unless the read succeeds.
   *  Counts as a discard for recovery (#11). */
  private async doReload(path: string): Promise<void> {
    const before = contentOf(this.editor.getState());
    let loaded: Loaded;
    try {
      loaded = await this.host.readFile(path);
    } catch (e) {
      await this.host.showError("Could not reload file", `${e}\n\nYour changes are still open.`);
      return;
    }
    // Typed while the file was loading: those edits weren't part of what the user chose to drop.
    if (!same(contentOf(this.editor.getState()), before)) {
      await this.host.showError("File not reloaded", "You edited the document while it was reloading, so your changes were kept.");
      return;
    }
    const { id, revision, generation } = this.persisted();
    this.loadFromDisk(path, loaded, { id, revision: revision + 1, generation: generation + 1 });
    await this.release(id, generation);
  }
}
