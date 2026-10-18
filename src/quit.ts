import type { Invoke } from "./host";

/** The quit action (⌘Q, close button, and Dock/logout/AppleScript quit via Rust's
 *  `applicationShouldTerminate:`). Runs the save guard and always tells Rust the outcome:
 *  `quit_app` once approved, `quit_cancelled` on Cancel, a failed save or an error, so a waiting
 *  terminate request is always answered. Quits requested while one is running join it instead of
 *  stacking a second prompt. */
export function quitter(
  closeAndQuit: (exit: () => Promise<void>) => Promise<boolean>,
  invoke: Invoke,
): () => Promise<void> {
  let running: Promise<void> | undefined;
  const run = async () => {
    let approved = false;
    try {
      approved = await closeAndQuit(() => invoke<void>("quit_app"));
    } finally {
      running = undefined;
      if (!approved) await invoke<void>("quit_cancelled");
    }
  };
  return () => (running ??= run());
}
