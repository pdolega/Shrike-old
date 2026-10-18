import type { EditorState, Text } from "@codemirror/state";
import { createEditorState, getMode } from "./editor";
import { getIdentity, type DocIdentity } from "./bridge";
import { DEFAULT_FORMAT, decode, encode, type FileFormat } from "./doc";

export type SaveChoice = "save" | "discard" | "cancel";
export type ExternalChange = "changed" | "deleted";
export type ExternalChoice = "overwrite" | "reload" | "cancel";

/** `baseline`: opaque file identity + modification state (Rust), handed back on the next save. */
export interface Loaded {
  text: string;
  baseline: string;
}

/** `saved`: the document's new path (realpath of the written file) and its baseline. Otherwise the
 *  file no longer matched the baseline the save was given, and nothing was written. */
export type Written = { status: "saved"; path: string; baseline: string } | { status: ExternalChange };

/** #11 plugs in here. `discarded`: the buffer under `id` was dropped for the file's contents
 *  (Reload); every revision up to `highWater` is gone, so its snapshot can be deleted and the
 *  mark recorded. */
export interface Recovery {
  discarded(id: string, highWater: number): void;
}

export interface Host {
  readFile(path: string): Promise<Loaded>;
  /** With `baseline`, writes only if the file at `path` still matches it. */
  writeFile(path: string, contents: string, baseline: string | null): Promise<Written>;
  /** Shows the Open panel; resolves to the chosen file's canonical path (now granted) or null. */
  pickOpenPath(): Promise<string | null>;
  /** Shows the Save panel; resolves to the chosen (granted) path or null. */
  pickSavePath(suggested: string): Promise<string | null>;
  askSaveChanges(name: string): Promise<SaveChoice>;
  /** The file changed or vanished since we read or saved it. Cancel must be the default. */
  askExternalChange(name: string, change: ExternalChange): Promise<ExternalChoice>;
  showError(title: string, message: string): Promise<void>;
  setTitle(title: string): void;
}

export interface EditorHandle {
  getState(): EditorState;
  setState(s: EditorState): void;
  setEditable(on: boolean): void;
}

export function displayName(path: string | null): string {
  return path ? path.split("/").pop() || path : "Untitled";
}

export class DocumentController {
  path: string | null = null;
  private format: FileFormat = DEFAULT_FORMAT;
  private saved: Text;
  /** What the file at `path` was when we last read or wrote it; null for a new document. */
  private baseline: { path: string; token: string } | null = null;
  /** Highest revision issued under the current document id (#8): Reload continues past it. */
  private highWater = 0;
  private lastTitle = "";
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
    this.saved = this.editor.getState().doc;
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

  isDirty(): boolean {
    const doc = this.editor.getState().doc;
    if (doc === this.saved) return false;
    return doc.length !== this.saved.length || !doc.eq(this.saved);
  }

  title(): string {
    return displayName(this.path) + (this.isDirty() ? " •" : "");
  }

  refreshTitle(): void {
    const t = this.title();
    if (t !== this.lastTitle) {
      this.lastTitle = t;
      this.host.setTitle(t);
    }
  }

  newDocument = () => this.exclusive(async () => {
    if (await this.doConfirmDiscard()) this.load("", DEFAULT_FORMAT, null, null);
  }, undefined);

  open = () => this.exclusive(async () => {
    if (!(await this.doConfirmDiscard())) return;
    const approved = this.editor.getState().doc;
    const p = await this.host.pickOpenPath();
    if (p) await this.doRead(p, approved);
  }, undefined);

  openPath = (path: string) => this.exclusive(async () => {
    if (path === this.path && !this.isDirty()) return;
    if (await this.doConfirmDiscard()) await this.doRead(path, this.editor.getState().doc);
  }, undefined);

  save = () => this.exclusive(() => this.doSave(), false);
  saveAs = () => this.exclusive(() => this.doSaveAs(), false);
  confirmDiscard = () => this.exclusive(() => this.doConfirmDiscard(), false);

  /** Guard, then freeze the editor and call `exit`. If `exit` fails, unfreeze and rethrow.
   *  Resolves true once quitting is approved (exit called, or already called), false if the guard
   *  was cancelled or the save failed. */
  closeAndQuit = (exit: () => Promise<void>) => this.exclusive(async () => {
    if (!(await this.doConfirmDiscard())) return false;
    this.closing = true;
    this.editor.setEditable(false);
    try {
      await exit();
    } catch (e) {
      this.closing = false;
      this.editor.setEditable(true);
      throw e;
    }
    return true;
  }, true);

  /** Revisions issued so far under the current document id (#11 reads it for snapshots). */
  revisionHighWater(): number {
    return Math.max(this.highWater, getIdentity(this.editor.getState()).revision);
  }

  /** New, Open and Reload: a fresh state, so a clean doc and no undo history. Without `identity`
   *  (New, Open) a fresh document id (bridge.ts): agents holding the old id get `wrong_document`.
   *  Reload passes the kept id and a revision past the high-water: they get `stale_revision`. */
  private load(text: string, format: FileFormat, path: string | null, baseline: string | null, identity?: DocIdentity): void {
    const mode = getMode(this.editor.getState());
    this.editor.setState(createEditorState(text, mode, this.onDocChanged, identity));
    this.saved = this.editor.getState().doc;
    this.highWater = getIdentity(this.editor.getState()).revision;
    this.format = format;
    this.path = path;
    this.baseline = path && baseline !== null ? { path, token: baseline } : null;
    this.refreshTitle();
  }

  private async doConfirmDiscard(): Promise<boolean> {
    if (!this.isDirty()) return true;
    const choice = await this.host.askSaveChanges(displayName(this.path));
    if (choice === "discard") return true;
    if (choice === "save") return (await this.doSave()) && !this.isDirty();
    return false;
  }

  /** `approved` = the doc the user already agreed to drop. */
  private async doRead(path: string, approved: Text): Promise<void> {
    for (;;) {
      let loaded: Loaded;
      try {
        loaded = await this.host.readFile(path);
      } catch (e) {
        await this.host.showError("Could not open file", String(e));
        return;
      }
      if (this.editor.getState().doc === approved) {
        const { text, format } = decode(loaded.text);
        this.load(text, format, path, loaded.baseline);
        return;
      }
      // The user typed while the file was loading: ask again, then re-read
      // (they may have just saved into this very file).
      if (!(await this.doConfirmDiscard())) return;
      approved = this.editor.getState().doc;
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
   *  or a new document just writes. A changed/deleted file asks Overwrite / Reload / Cancel. */
  private async writeTo(path: string): Promise<boolean> {
    const state = this.editor.getState(); // snapshot: edits typed during the write stay dirty
    const contents = encode(state.doc.toString(), this.format);
    let expected = this.baseline?.path === path ? this.baseline.token : null;
    for (;;) {
      let written: Written;
      try {
        written = await this.host.writeFile(path, contents, expected);
      } catch (e) {
        await this.host.showError("Could not save file", String(e));
        return false;
      }
      if (written.status === "saved") {
        this.saved = state.doc;
        this.path = written.path;
        this.baseline = { path: written.path, token: written.baseline };
        this.refreshTitle();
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

  /** Re-read `path` into the current document: same id, fresh revision past the high-water, clean,
   *  no undo history (the Open path). Nothing changes unless the read succeeds. Counts as a discard
   *  for recovery (#11). */
  private async doReload(path: string): Promise<void> {
    const before = this.editor.getState().doc;
    let loaded: Loaded;
    try {
      loaded = await this.host.readFile(path);
    } catch (e) {
      await this.host.showError("Could not reload file", `${e}\n\nYour changes are still open.`);
      return;
    }
    // Typed while the file was loading: those edits weren't part of what the user chose to drop.
    if (this.editor.getState().doc !== before) {
      await this.host.showError("File not reloaded", "You edited the document while it was reloading, so your changes were kept.");
      return;
    }
    const { id } = getIdentity(this.editor.getState());
    const highWater = this.revisionHighWater();
    const { text, format } = decode(loaded.text);
    this.load(text, format, path, loaded.baseline, { id, revision: highWater + 1 });
    this.recovery?.discarded(id, highWater);
  }
}
