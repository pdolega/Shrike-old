import type { Committed, SnapshotStore } from "./autosave";
import type { Host, Loaded, Written } from "./controller";

/** Tauri's `invoke`, as far as the file host uses it (injected so tests can fake the backend). */
export type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export type FileHost = Pick<Host, "readFile" | "writeFile" | "pickOpenPath" | "pickSavePath">;

/** The Host's file side: thin forwards to the Rust commands. Results and rejections pass through
 *  unchanged — `write_file` resolves to the document's new (canonical) path and baseline, or the
 *  external change that stopped it; a failed write must reject so the controller keeps the buffer
 *  dirty. */
export function fileHost(invoke: Invoke): FileHost {
  return {
    readFile: (path) => invoke<Loaded>("read_file", { path }),
    writeFile: (path, contents, baseline) => invoke<Written>("write_file", { path, contents, baseline }),
    // Shown by Rust, which records the file grant; read_file/write_file reject ungranted paths.
    pickOpenPath: () => invoke<string | null>("pick_open_path"),
    pickSavePath: (suggested) => invoke<string | null>("pick_save_path", { suggested }),
  };
}

/** The crash-recovery store (recovery.rs); every ordering decision is made there. */
export function recoveryStore(invoke: Invoke): SnapshotStore {
  return {
    commit: (snapshot) => invoke<Committed>("recovery_commit", { snapshot }),
    discard: (id, highWater) => invoke<void>("recovery_discard", { id, highWater }),
    adopt: (id, generation) => invoke<void>("recovery_adopt", { id, generation }),
  };
}
