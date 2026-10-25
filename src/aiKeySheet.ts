import type { AiError, AiKeys } from "./ai";

/** Same as src-tauri/src/ai/types.rs MIN_KEY_CHARS (checked there too). */
export const MIN_KEY_CHARS = 20;

/** The key sheet's state, without the DOM (aiKeyDialog.ts renders it). One operation at a time:
 *  while a save or clear is pending (a slow Keychain, or its authorization prompt), nothing else
 *  runs and the sheet can't be closed, so a save can't land after a Clear or a Cancel. The field
 *  is emptied only once the key is stored. */
export class KeySheet {
  field = "";
  busy = false;
  /** null: not known yet (or the Keychain couldn't be read). */
  keySet: boolean | null = null;
  error = "";

  constructor(
    private keys: AiKeys,
    private changed: () => void = () => {},
  ) {}

  /** Whether the sheet may close (Cancel, Escape, or the engine, e.g. a repeated Escape). While an
   *  operation is pending it may not: it stays open and shows the result when it settles. */
  get canClose(): boolean {
    return !this.busy;
  }

  /** Also when the status couldn't be read (an unreadable item can still be removed). */
  get canClear(): boolean {
    return !this.busy && this.keySet !== false;
  }

  async refresh(): Promise<void> {
    await this.run(async () => {
      this.keySet = await this.keys.isSet();
    });
  }

  /** True when the key was stored (the sheet then closes). */
  async save(): Promise<boolean> {
    if (!this.busy && this.field.trim().length < MIN_KEY_CHARS) {
      this.error = this.field.trim() ? "That's too short for an API key; paste the whole key." : "Paste a key first.";
      this.changed();
      return false;
    }
    let saved = false;
    await this.run(async () => {
      const before = this.keySet;
      try {
        await this.keys.set(this.field);
      } catch (e) {
        // Refused before the Keychain was touched (the key's format): the old key is as it was.
        if ((e as AiError)?.code === "invalid_request") throw e;
        // Rust deletes the old item before adding the new one: after a failure, ask again rather
        // than keep showing the status read before.
        this.keySet = await this.keys.isSet().catch(() => null);
        if (before !== false && this.keySet !== true) throw new Error(`${messageOf(e).replace(/\.?$/, ".")} The previous key may have been removed.`);
        throw e;
      }
      this.field = "";
      this.keySet = true;
      saved = true;
    });
    return saved;
  }

  async clear(): Promise<void> {
    if (!this.canClear) return;
    await this.run(async () => {
      await this.keys.clear();
      this.keySet = false;
    });
  }

  private async run(op: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.changed();
    try {
      await op();
    } catch (e) {
      this.error = messageOf(e);
    } finally {
      this.busy = false;
      this.changed();
    }
  }
}

function messageOf(e: unknown): string {
  return (e as AiError)?.message ?? String(e);
}
