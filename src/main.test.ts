import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { Host } from "./controller";

// Boot main.ts with Tauri, CodeMirror and the controller faked, and capture the Host it builds:
// covers the wiring in main.ts (host.test.ts covers fileHost itself).

const probe = vi.hoisted(() => ({
  invoke: vi.fn(),
  editorDispatch: vi.fn(),
  host: undefined as Host | undefined,
  listeners: {} as Record<string, (e: { payload: unknown }) => void>,
  /** Boot order of listen() and invoke() calls. */
  log: [] as string[],
  closeAndQuit: vi.fn(async (_exit: () => Promise<void>) => false),
  recover: vi.fn(async () => (probe.log.push("recover"), false)),
  /** The controller's constructor arguments after `host`. */
  args: [] as unknown[],
  mcpDeps: undefined as unknown,
  mcpFails: false,
  /** What main.ts passed to `new Alternatives`. */
  altDeps: undefined as unknown,
  altStart: vi.fn(async () => {}),
  altReplaced: vi.fn(() => void probe.log.push("documentReplaced")),
  /** What main.ts passed to `new InlineAssist`. */
  iaDeps: undefined as unknown,
  iaStart: vi.fn(() => {}),
  iaReplaced: vi.fn(() => void probe.log.push("inline documentReplaced")),
  focus: vi.fn(),
  viewSetState: vi.fn(() => void probe.log.push("setState")),
  /** #18: the image cache's documentReplaced, and the host main.ts installed. */
  imagesReplaced: vi.fn(() => void probe.log.push("images documentReplaced")),
  imageHost: undefined as unknown,
  message: vi.fn(async () => {}),
  /** toggleDim's arguments (#16). */
  dimArgs: undefined as unknown[] | undefined,
  /** Paths whose (fake) open fails after its delay, as an unreadable file does (#20). */
  openFails: new Set<string>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: probe.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    probe.listeners[name] = cb;
    probe.log.push(`listen ${name}`);
    return () => {};
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTitle: vi.fn(async () => {}),
    show: vi.fn(async () => void probe.log.push("show")),
    onCloseRequested: vi.fn(async () => () => {}),
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: probe.message }));
vi.mock("@codemirror/view", () => ({ EditorView: class { focus = probe.focus; dispatch = probe.editorDispatch; setState = probe.viewSetState; } }));
vi.mock("./editor", () => ({ setEditableEffect: { of: vi.fn() }, toggleModeEffect: vi.fn() }));
vi.mock("./agentMarks", () => ({
  nextAgentChange: vi.fn(() => (probe.log.push("next agent change"), true)),
  previousAgentChange: vi.fn(() => (probe.log.push("previous agent change"), true)),
}));
vi.mock("./dim", () => ({
  toggleDim: vi.fn((...args: unknown[]) => ((probe.dimArgs = args), true)),
}));
vi.mock("./bridge", () => ({ getIdentity: vi.fn(() => ({ id: "d", revision: 0 })) }));
vi.mock("./images", () => ({
  imageCache: { documentReplaced: probe.imagesReplaced },
  setImageHost: vi.fn((h: unknown) => void (probe.imageHost = h)),
}));
vi.mock("./alternatives", () => ({
  Alternatives: class {
    start = probe.altStart;
    documentReplaced = probe.altReplaced;
    constructor(deps: unknown) { probe.altDeps = deps; }
  },
}));
vi.mock("./inlineAssist", () => ({
  InlineAssist: class {
    start = probe.iaStart;
    documentReplaced = probe.iaReplaced;
    constructor(deps: unknown) { probe.iaDeps = deps; }
  },
}));
vi.mock("./mcp", () => ({
  installMcp: vi.fn(async (deps: unknown) => {
    probe.log.push("installMcp");
    probe.mcpDeps = deps;
    if (probe.mcpFails) throw new Error("no listen");
    return () => {};
  }),
}));
vi.mock("./controller", () => ({
  DocumentController: class {
    closeAndQuit = probe.closeAndQuit;
    recover = probe.recover;
    persisted = () => ({ id: "d", revision: 0, generation: 0 });
    isDirty = () => false;
    isBusy = () => true;
    // A slow launch-file open (round 1, L4).
    openPath = vi.fn(async (p: string) => {
      probe.log.push(`openPath ${p}`);
      await new Promise((r) => setTimeout(r, 20));
      probe.log.push("openPath done");
      if (probe.openFails.has(p)) throw new Error(`Could not open ${p}`);
    });
    constructor(host: Host, ...args: unknown[]) { probe.host = host; probe.args = args; }
  },
}));

/** Boots a fresh main.ts; `take` answers take_initial_file (and may fire open-path events). */
async function bootMain(take: () => Promise<string | null> = async () => "/d/launch.md") {
  vi.resetModules();
  probe.log.length = 0;
  probe.invoke.mockReset();
  probe.invoke.mockImplementation(async (cmd: string) => (probe.log.push(`invoke ${cmd}`), cmd === "take_initial_file" ? take() : null));
  probe.message.mockClear();
  vi.stubGlobal("document", { getElementById: () => ({}) });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await import("./main");
    await vi.waitFor(() => expect(probe.invoke).toHaveBeenCalledWith("mark_ready"));
  } finally {
    vi.unstubAllGlobals();
    error.mockRestore();
  }
}

beforeAll(async () => {
  await bootMain();
  expect(probe.host).toBeDefined();
});

test("production Host forwards write_file's canonical path and baseline", async () => {
  const saved = { status: "saved", path: "/d/real.md", baseline: "b2" };
  probe.invoke.mockResolvedValueOnce(saved);
  await expect(probe.host!.writeFile("/d/notes.md", "new", "b1", [])).resolves.toEqual(saved);
  expect(probe.invoke).toHaveBeenLastCalledWith("write_file", { path: "/d/notes.md", contents: "new", baseline: "b1", sidecar: [] });
});

test("production Host propagates write_file failure", async () => {
  probe.invoke.mockRejectedValueOnce("Could not save /d/notes.md: disk full");
  await expect(probe.host!.writeFile("/d/notes.md", "new", null, [])).rejects.toBe("Could not save /d/notes.md: disk full");
});

test("external-change prompt goes to ask_external_change; anything but overwrite/reload is cancel", async () => {
  const cases: [unknown, string][] = [["overwrite", "overwrite"], ["reload", "reload"], ["cancel", "cancel"], ["Overwrite", "cancel"], [null, "cancel"], [undefined, "cancel"], [{}, "cancel"]];
  for (const [answer, choice] of cases) {
    probe.invoke.mockResolvedValueOnce(answer);
    await expect(probe.host!.askExternalChange("a.md", "deleted")).resolves.toBe(choice);
    expect(probe.invoke).toHaveBeenLastCalledWith("ask_external_change", { name: "a.md", change: "deleted" });
  }
  probe.invoke.mockRejectedValueOnce("dialog failed");
  await expect(probe.host!.askExternalChange("a.md", "changed")).rejects.toBe("dialog failed");
});

test("menu quit runs the guard; cancel replies quit_cancelled, approval invokes quit_app", async () => {
  probe.closeAndQuit.mockResolvedValueOnce(false);
  probe.listeners.menu({ payload: "quit" });
  await vi.waitFor(() => expect(probe.invoke).toHaveBeenLastCalledWith("quit_cancelled", { request: null }));

  probe.invoke.mockClear();
  probe.closeAndQuit.mockImplementationOnce(async (exit) => (await exit(), true));
  probe.listeners.menu({ payload: "quit" });
  await vi.waitFor(() => expect(probe.invoke).toHaveBeenCalledWith("quit_app"));
  expect(probe.invoke).not.toHaveBeenCalledWith("quit_cancelled", expect.anything());
});

test("quit-request (Dock/logout/AppleScript) runs the guard and answers with its id", async () => {
  probe.invoke.mockClear();
  probe.closeAndQuit.mockResolvedValueOnce(false);
  probe.listeners["quit-request"]({ payload: 4 });
  await vi.waitFor(() => expect(probe.invoke).toHaveBeenLastCalledWith("quit_cancelled", { request: 4 }));
});

test("quit_guard_ready is sent only after the quit-request listener is installed", () => {
  const ready = probe.log.indexOf("invoke quit_guard_ready");
  expect(ready).toBeGreaterThan(probe.log.indexOf("listen quit-request"));
  expect(probe.log.indexOf("listen quit-request")).toBeGreaterThanOrEqual(0);
});

test("recovery is queued before any listener (first in the action queue); its prompt waits for the window", async () => {
  expect(probe.log.indexOf("recover")).toBeGreaterThanOrEqual(0);
  expect(probe.log.indexOf("recover")).toBeLessThan(probe.log.findIndex((l) => l.startsWith("listen")));
  // takeRecovery resolves only after show(): the window was shown during boot, so it goes through.
  expect(probe.log).toContain("show");
  probe.invoke.mockResolvedValueOnce({ id: "x" });
  await expect(probe.host!.takeRecovery()).resolves.toEqual({ id: "x" });
  expect(probe.invoke).toHaveBeenLastCalledWith("take_recovery");
});

test("the controller gets the Rust recovery store, and doc changes schedule a snapshot", async () => {
  const [, onChanged, store] = probe.args as [unknown, () => void, { commit: Function; discard: Function }];
  probe.invoke.mockClear();
  await store.discard("id", 3);
  expect(probe.invoke).toHaveBeenLastCalledWith("recovery_discard", { id: "id", highWater: 3 });
  vi.useFakeTimers();
  try {
    onChanged();
    expect(probe.invoke).toHaveBeenCalledTimes(1); // nothing on the keystroke path
  } finally {
    vi.useRealTimers();
  }
});

test("production editor adapter forwards dispatched transactions to the view", () => {
  const editor = probe.args[0] as { dispatch(spec: unknown): void };
  const spec = { effects: [] };
  editor.dispatch(spec);
  expect(probe.editorDispatch).toHaveBeenCalledExactlyOnceWith(spec);
});

test("the controller's recovery hook discards through Rust and flushes the scheduler", async () => {
  const [, , recovery] = probe.args as [unknown, unknown, { discard: Function; flush: () => Promise<void>; adopt: Function }];
  probe.invoke.mockClear();
  await recovery.discard("id", 4);
  expect(probe.invoke).toHaveBeenLastCalledWith("recovery_discard", { id: "id", highWater: 4 });
  await expect(recovery.flush()).resolves.toBeUndefined(); // fake controller: clean → discard
  await recovery.adopt("id", 7);
  expect(probe.invoke).toHaveBeenLastCalledWith("recovery_adopt", { id: "id", generation: 7 });
  expect(probe.invoke).toHaveBeenCalledWith("recovery_discard", { id: "d", highWater: 0 });
});

test("MCP: mcp_ready only after installMcp resolved and the launch file opened, before mark_ready; deps are the view and controller", () => {
  const install = probe.log.indexOf("installMcp");
  const ready = probe.log.indexOf("invoke mcp_ready");
  expect(install).toBeGreaterThanOrEqual(0);
  expect(ready).toBeGreaterThan(install);
  // Round 1 (L4): agents never see the throwaway Untitled document while the launch file loads
  // (Rust answers busy until mcp_ready).
  expect(probe.log.indexOf("openPath /d/launch.md")).toBeGreaterThanOrEqual(0);
  expect(install).toBeGreaterThan(probe.log.indexOf("openPath done"));
  expect(ready).toBeLessThan(probe.log.indexOf("invoke mark_ready"));
  const deps = probe.mcpDeps as { view: unknown; controller: unknown; compositionEnd: unknown };
  expect(deps.controller).toBeDefined();
  expect(deps.view).toBeDefined();
  expect(typeof deps.compositionEnd).toBe("function");
});

test("menu: next/previous agent change", () => {
  probe.listeners.menu({ payload: "next_agent_change" });
  probe.listeners.menu({ payload: "prev_agent_change" });
  expect(probe.log.slice(-2)).toEqual(["next agent change", "previous agent change"]);
});

test("menu: Alternatives… starts a session; its deps check the key through Rust, the controller's busy state, and show an info sheet", async () => {
  probe.listeners.menu({ payload: "alternatives" });
  expect(probe.altStart).toHaveBeenCalledOnce();
  const deps = probe.altDeps as { target: { isBusy(): boolean }; hasKey(): Promise<boolean>; notify(m: string): void; client: { request: unknown; cancel: unknown } };
  expect(deps.target.isBusy()).toBe(true);
  expect(typeof deps.client.request).toBe("function");
  probe.invoke.mockResolvedValueOnce(true);
  await expect(deps.hasKey()).resolves.toBe(true);
  expect(probe.invoke).toHaveBeenLastCalledWith("ai_key_status");
  deps.notify("Select the text to rewrite first.");
  expect(probe.message).toHaveBeenLastCalledWith("Select the text to rewrite first.", { title: "Alternatives", kind: "info" });
});

test("menu: Inline Assist… opens the prompt; its deps share the target and client, show an info sheet, focus the editor", () => {
  probe.listeners.menu({ payload: "inline_assist" });
  expect(probe.iaStart).toHaveBeenCalledOnce();
  const alt = probe.altDeps as { target: unknown; client: unknown; hasKey: unknown };
  const deps = probe.iaDeps as { target: unknown; client: unknown; hasKey: unknown; notify(m: string): void; focus(): void };
  expect(deps.target).toBe(alt.target);
  expect(deps.client).toBe(alt.client);
  expect(deps.hasKey).toBe(alt.hasKey);
  deps.notify("Select the text to work on first.");
  expect(probe.message).toHaveBeenLastCalledWith("Select the text to work on first.", { title: "Inline Assist", kind: "info" });
  probe.focus.mockClear();
  deps.focus();
  expect(probe.focus).toHaveBeenCalledOnce();
});

test("the editor adapter's setState cancels pending AI session requests first, then installs the state", () => {
  const editor = probe.args[0] as { setState(s: unknown): void };
  probe.log.length = 0;
  const s = {};
  editor.setState(s);
  expect(probe.log).toEqual(["documentReplaced", "inline documentReplaced", "images documentReplaced", "setState"]);
  expect(probe.viewSetState).toHaveBeenLastCalledWith(s);
});

test("MCP: installMcp failing → no mcp_ready, boot still completes", async () => {
  probe.mcpFails = true;
  await bootMain();
  expect(probe.log).toContain("installMcp");
  expect(probe.invoke).not.toHaveBeenCalledWith("mcp_ready");
  expect(probe.log).toContain("show");
});

test("menu: Dim toggles on the view, notices in an info sheet; the host's notice is an info sheet (#16)", async () => {
  probe.listeners.menu({ payload: "dim" });
  const [view, notify] = probe.dimArgs as [unknown, (m: string) => void];
  expect(view).toBeDefined();
  notify("Select some text to dim.");
  expect(probe.message).toHaveBeenLastCalledWith("Select some text to dim.", { title: "Dim", kind: "info" });
  await probe.host!.showNotice!("Dim", "1 dimmed passage was removed");
  expect(probe.message).toHaveBeenLastCalledWith("1 dimmed passage was removed", { title: "Dim", kind: "info" });
});

test("#18: the image host is installed and forwards to load_image / pick_image_folder", async () => {
  const h = probe.imageHost as { load(d: string, s: string, have: string | null): Promise<unknown>; pickFolder(d: string | null): Promise<unknown> };
  expect(h).toBeDefined();
  probe.invoke.mockClear();
  probe.invoke.mockResolvedValueOnce("/d");
  await expect(h.pickFolder("/d/a.md")).resolves.toBe("/d");
  expect(probe.invoke).toHaveBeenCalledExactlyOnceWith("pick_image_folder", { doc: "/d/a.md" });
});

describe("#20: a Finder open at launch delivered twice opens once", () => {
  const P = "/d/unreadable.md";
  const opens = (p: string) => probe.log.filter((l) => l === `openPath ${p}`).length;
  const errors = () => probe.message.mock.calls.filter((c) => (c as unknown[])[1] && ((c as unknown[])[1] as { kind: string }).kind === "error").length;
  const boot = (take: () => Promise<string | null>) => ((probe.mcpFails = false), bootMain(take));
  const finder = (p: string) => probe.listeners["open-path"]({ payload: p });
  beforeAll(() => void probe.openFails.add(P));
  afterAll(() => void probe.openFails.clear());

  test("event before the answer: one open, one error sheet; MCP still waits for it", async () => {
    await boot(async () => (finder(P), P));
    expect(opens(P)).toBe(1);
    expect(errors()).toBe(1);
    expect(probe.log.indexOf("installMcp")).toBeGreaterThan(probe.log.indexOf("openPath done"));
  });
  test("event before the answer, error already shown when the answer comes: not repeated", async () => {
    await boot(async () => {
      finder(P);
      await vi.waitFor(() => expect(errors()).toBe(1));
      return P;
    });
    expect(opens(P)).toBe(1);
    expect(errors()).toBe(1);
  });
  test("event after the answer, while the launch open runs: dropped", async () => {
    await boot(async () => (setTimeout(() => finder(P), 5), P));
    await new Promise((r) => setTimeout(r, 40));
    expect(opens(P)).toBe(1);
    expect(errors()).toBe(1);
  });
  test("a later open of the same path runs again (and shows its error again)", async () => {
    await boot(async () => (finder(P), P));
    finder(P);
    await vi.waitFor(() => expect(errors()).toBe(2));
    expect(opens(P)).toBe(2);
    finder(P);
    await vi.waitFor(() => expect(errors()).toBe(3));
  });
  test("an event after the launch open finished runs (a new Finder open)", async () => {
    await boot(async () => P);
    finder(P);
    await vi.waitFor(() => expect(opens(P)).toBe(2));
  });
  test("different paths are not merged: early event for another file and the launch file both open", async () => {
    await boot(async () => (finder("/d/other.md"), P));
    expect(opens("/d/other.md")).toBe(1);
    expect(opens(P)).toBe(1);
  });
  test("two early events for the same path before the answer: the answer joins them (Finder opens are not merged)", async () => {
    await boot(async () => (finder(P), finder(P), P));
    await vi.waitFor(() => expect(errors()).toBe(2));
    expect(opens(P)).toBe(2);
  });
  test("no launch file: open-path events open as usual", async () => {
    await boot(async () => null);
    finder("/d/a.md");
    await vi.waitFor(() => expect(opens("/d/a.md")).toBe(1));
  });
});
