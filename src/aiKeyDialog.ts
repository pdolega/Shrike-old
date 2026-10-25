import type { AiKeys } from "./ai";
import { KeySheet } from "./aiKeySheet";

/** Shrike › AI API Key…: a small modal to paste or clear the key. Behavior lives in KeySheet;
 *  this only renders it. The key is never read back. */
export async function showKeyDialog(keys: AiKeys, doc: Document = document): Promise<void> {
  const dialog = doc.createElement("dialog");
  dialog.className = "ai-key";
  dialog.innerHTML = `
    <form method="dialog">
      <h2>Anthropic API key</h2>
      <p class="ai-key-status">Checking…</p>
      <input type="password" name="key" autocomplete="off" spellcheck="false" placeholder="sk-ant-…" aria-label="API key" />
      <p class="ai-key-error" role="alert"></p>
      <p class="ai-key-note">Stored in your macOS login Keychain. Requests go from Shrike to Anthropic only.</p>
      <div class="ai-key-buttons">
        <button type="button" class="ai-key-clear">Clear Key</button>
        <span></span>
        <button type="button" class="ai-key-cancel">Cancel</button>
        <button type="submit" class="ai-key-save">Save</button>
      </div>
    </form>`;
  const q = <T extends Element>(sel: string) => dialog.querySelector(sel) as T;
  const input = q<HTMLInputElement>("input");
  const status = q<HTMLElement>(".ai-key-status");
  const error = q<HTMLElement>(".ai-key-error");
  const clearButton = q<HTMLButtonElement>(".ai-key-clear");
  const cancelButton = q<HTMLButtonElement>(".ai-key-cancel");
  const saveButton = q<HTMLButtonElement>(".ai-key-save");

  const sheet = new KeySheet(keys, () => {
    status.textContent = sheet.busy ? "Working…" : sheet.keySet === null ? "" : sheet.keySet ? "A key is set." : "No key is set.";
    error.textContent = sheet.error;
    input.value = sheet.field;
    input.disabled = saveButton.disabled = cancelButton.disabled = sheet.busy;
    clearButton.disabled = !sheet.canClear;
  });
  const close = () => sheet.canClose && dialog.close();

  doc.body.appendChild(dialog);
  // A close that got through anyway (a second Escape can fire a non-cancelable `cancel` under the
  // close-watcher rules) while an operation is pending: show the sheet again until it settles.
  const closed = new Promise<void>((resolve) =>
    dialog.addEventListener("close", () => {
      if (sheet.canClose) return resolve();
      dialog.showModal();
    }),
  );
  input.addEventListener("input", () => (sheet.field = input.value));
  // Escape: closes only when nothing is pending.
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  dialog.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (await sheet.save()) close();
  });
  clearButton.addEventListener("click", () => void sheet.clear());
  cancelButton.addEventListener("click", close);
  dialog.showModal();
  input.focus();
  await sheet.refresh();
  input.focus();
  await closed;
  sheet.field = "";
  input.value = "";
  dialog.remove();
}
