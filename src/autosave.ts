import type { Persisted } from "./bridge";
import type { Snapshot } from "./controller";

/** recovery.rs: `stale` = dropped (at or below the id's high-water or the snapshot on disk);
 *  `unavailable` = another Shrike process holds the recovery folder, so this one keeps none. */
export type Committed = "written" | "stale" | "unavailable";

export interface SnapshotStore {
  commit(snapshot: Snapshot): Promise<Committed>;
  discard(id: string, highWater: number): Promise<void>;
  adopt(id: string, generation: number): Promise<void>;
}

export interface Snapshotted {
  isDirty(): boolean;
  persisted(): Persisted;
  snapshot(): Snapshot;
}

/** Leaves room for a slow write within the 5 s promise. */
export const SNAPSHOT_INTERVAL_MS = 2000;

/** Snapshots the dirty document for crash recovery (#11), at most `interval` after a change. */
export class Autosave {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private warned = false;

  constructor(
    private store: SnapshotStore,
    private doc: Snapshotted,
    private interval = SNAPSHOT_INTERVAL_MS,
  ) {}

  /** After every persisted change, on the keystroke path: no IPC, no state read. Throttle, not
   *  debounce: a pending timer is never pushed back, so continuous typing still snapshots. */
  changed = (): void => {
    this.timer ??= setTimeout(this.fire, this.interval);
  };

  /** Ticks run one at a time; each reads the state when it starts. */
  private fire = (): void => {
    this.timer = undefined;
    this.chain = this.chain
      .then(() => this.tick())
      .catch((e) => {
        console.error("Shrike: recovery snapshot failed", e);
        // Retry while dirty: one transient failure must not leave an idle document unprotected.
        if (this.doc.isDirty()) this.changed();
      });
  };

  /** Dirty: commit a snapshot. Clean again (undo back to the saved text): drop it. */
  private async tick(): Promise<void> {
    if (this.doc.isDirty()) {
      if ((await this.store.commit(this.doc.snapshot())) === "unavailable" && !this.warned) {
        this.warned = true;
        console.warn("Shrike: another Shrike is running; this window keeps no crash-recovery snapshots");
      }
    } else {
      const { id, generation } = this.doc.persisted();
      await this.store.discard(id, generation);
    }
  }

  /** Tick now (after any tick in progress) instead of at the pending timer. Never rejects. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.fire();
    return this.chain;
  }

  /** Settles once every tick fired so far is done (tests). */
  idle(): Promise<void> {
    return this.chain;
  }
}
