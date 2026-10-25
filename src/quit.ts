import type { Invoke } from "./host";

/** The quit action: ⌘Q / close button (no id) or a Dock/logout/AppleScript `quit-request` id.
 *  Runs the save guard, then always tells Rust: `quit_app` once approved, else `quit_cancelled`
 *  with the joined request id (or null). Quits while one runs join it instead of stacking. */
export function quitter(
  closeAndQuit: (exit: () => Promise<void>) => Promise<boolean>,
  invoke: Invoke,
): (request?: number) => Promise<void> {
  let running: Promise<void> | undefined;
  let request: number | null = null;
  const run = async () => {
    let approved = false;
    try {
      approved = await closeAndQuit(() => invoke<void>("quit_app"));
    } finally {
      const answered = request;
      running = undefined;
      request = null;
      if (!approved) await invoke<void>("quit_cancelled", { request: answered });
    }
  };
  return (req) => {
    if (req !== undefined) request = req;
    return (running ??= run());
  };
}
