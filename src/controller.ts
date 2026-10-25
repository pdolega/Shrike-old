import type { EditorState, Text } from "@codemirror/state";
import { createEditorState, getMode } from "./editor";
import { DEFAULT_FORMAT, decode, encode, type FileFormat } from "./doc";

export type SaveChoice = "save" | "discard" | "cancel";

export interface Host {
  readFile(path: string): Promise<string>;
  /** Resolves to the document's new path: realpath of the written file. */
  writeFile(path: string, contents: string): Promise<string>;
  /** Shows the Open panel; resolves to the chosen file's canonical path (now granted) or null. */
  pickOpenPath(): Promise<string | null>;
  /** Shows the Save panel; resolves to the chosen (granted) path or null. */
  pickSavePath(suggested: string): Promise<string | null>;
  askSaveChanges(name: string): Promise<SaveChoice>;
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
  private lastTitle = "";
  private queue: Promise<unknown> = Promise.resolve();
  private closing = false;
  private pending = 0;

  constructor(private host: Host, private editor: EditorHandle, private onDocChanged: () => void) {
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
    if (await this.doConfirmDiscard()) this.load("", DEFAULT_FORMAT, null);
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

  /** New and Open: a fresh state, so a fresh document id (bridge.ts); agents holding the old id
   *  get `wrong_document`. Reload (#10) must instead pass the kept identity to createEditorState. */
  private load(text: string, format: FileFormat, path: string | null): void {
    const mode = getMode(this.editor.getState());
    this.editor.setState(createEditorState(text, mode, this.onDocChanged));
    this.saved = this.editor.getState().doc;
    this.format = format;
    this.path = path;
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
      let raw: string;
      try {
        raw = await this.host.readFile(path);
      } catch (e) {
        await this.host.showError("Could not open file", String(e));
        return;
      }
      if (this.editor.getState().doc === approved) {
        const { text, format } = decode(raw);
        this.load(text, format, path);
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

  private async writeTo(path: string): Promise<boolean> {
    const state = this.editor.getState(); // snapshot: edits typed during the write stay dirty
    let written: string;
    try {
      written = await this.host.writeFile(path, encode(state.doc.toString(), this.format));
    } catch (e) {
      await this.host.showError("Could not save file", String(e));
      return false;
    }
    this.saved = state.doc;
    this.path = written;
    this.refreshTitle();
    return true;
  }
}
