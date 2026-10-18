import type { Invoke } from "./host";

/** The quit action (⌘Q, close button, and Dock/logout/AppleScript quit, which Rust's
 *  `applicationShouldTerminate:` sends as a `quit-request` with an id). Runs the save guard and
 *  always tells Rust the outcome: `quit_app` once approved (which answers any waiting request),
 *  `quit_cancelled` on Cancel, a failed save or an error, with the terminate request it answers
 *  (null if none), so a waiting request is always answered and a late cancel can't answer a newer
 *  one. Quits requested while one
 *  is running join it instead of stacking a second prompt. */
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
