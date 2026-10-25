import { expect, test } from "vitest";
import { showKeyDialog } from "./aiKeyDialog";

// Codex R3-02: the dialog's event wiring, on a minimal DOM event fake (no browser, GUI or Keychain).
class FakeElement extends EventTarget {
  value = "";
  disabled = false;
  textContent = "";
  focus() {}
}
class FakeDialog extends FakeElement {
  open = false;
  removed = false;
  className = "";
  innerHTML = "";
  elements = new Map<string, FakeElement>();
  constructor() {
    super();
    for (const selector of ["input", ".ai-key-status", ".ai-key-error", ".ai-key-clear", ".ai-key-cancel", ".ai-key-save"])
      this.elements.set(selector, new FakeElement());
  }
  querySelector(selector: string) {
    return this.elements.get(selector)!;
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    setTimeout(() => this.dispatchEvent(new Event("close")), 0);
  }
  remove() {
    this.removed = true;
  }
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

function setup() {
  const dialog = new FakeDialog();
  const doc = { createElement: () => dialog, body: { appendChild() {} } } as unknown as Document;
  let finish!: () => void;
  const keys = { isSet: async () => true, set: () => new Promise<void>((resolve) => (finish = resolve)), clear: async () => {} };
  let returned = false;
  const shown = showKeyDialog(keys, doc).then(() => void (returned = true));
  const save = (key: string) => {
    const input = dialog.querySelector("input");
    input.value = key;
    input.dispatchEvent(new Event("input"));
    dialog.dispatchEvent(new Event("submit", { cancelable: true }));
  };
  return { dialog, shown, save, finish: () => finish(), returned: () => returned };
}

test("an engine close during a save reopens the sheet and keeps the operation attached", async () => {
  const t = setup();
  await tick();
  t.save("sk-fake-0123456789abcdef");
  expect(t.dialog.querySelector("input").disabled).toBe(true);
  t.dialog.close(); // the engine closes it despite the cancel-event guard
  await tick();
  expect(t.dialog.open).toBe(true);
  expect(t.dialog.removed).toBe(false);
  expect(t.returned()).toBe(false);
  t.finish();
  await t.shown;
  expect(t.dialog.removed).toBe(true);
  expect(t.dialog.querySelector("input").value).toBe("");
});

test("Escape (cancel event) while a save is pending is ignored; the save then closes the sheet", async () => {
  const t = setup();
  await tick();
  t.save("sk-fake-0123456789abcdef");
  const esc = new Event("cancel", { cancelable: true });
  t.dialog.dispatchEvent(esc);
  expect(esc.defaultPrevented).toBe(true);
  await tick();
  expect(t.dialog.open).toBe(true);
  expect(t.returned()).toBe(false);
  t.finish();
  await t.shown; // the successful save closes it
  expect(t.dialog.open).toBe(false);
});
