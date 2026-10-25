# Sidecar file for non-markdown state (#13)

Alternatives (#14) and dim (#16) need per-document state that is not markdown. The `.md` stays
plain; that state lives in a sidecar file and in the editor state. This ticket builds the generic
layer only; no consumer exists yet.

## Location, naming, grants

- **Beside the file, hidden:** `<dir>/.<filename>.shrike.json` for the document at canonical path
  `<dir>/<filename>` (e.g. `notes.md` → `.notes.md.shrike.json`).
  Ruling (controller default, kept): it travels with the folder (git, sync, zip) and needs no
  app-support index — cost if wrong: renames outside Shrike orphan the sidecar (below).
- **Grants (#6):** the sidecar is never granted on its own. Its path is derived only from a
  document path that passed `Grants::check` (`grants::sidecar_of(&Checked)`; the derivation,
  `grants::sidecar_file`, lives in grants.rs like `recovery_file`), with the same op,
  from the *canonical* document path (a symlinked document's sidecar sits beside the target). A
  `read_file`/`write_file` naming the sidecar path itself is refused like any ungranted file.
- **Symlink / non-file at the sidecar path:** never followed (opened `O_NOFOLLOW`); treated as
  unreadable (below).

## Format and versioning

```json
{ "format": "shrike-sidecar", "version": 1, "textHash": "fnv1a64:…", "entries": [ … ] }
```

- Pretty-printed JSON (readable diffs). Cap 8 MiB on read and write.
- Permissions: a written sidecar gets the document's rw bits, intersected with the existing
  sidecar's when replacing one, or with the umask's `0666 & ~umask` for a new one (#20) — never
  looser than the document or than it was (a 0600 document → 0600 sidecar; a document made
  private makes its sidecar private on the next save).
- `textHash`: FNV-1a 64 of the exact markdown bytes the sidecar was written with (Rust computes it
  on write and on read).
- Entry: `{ id, kind, v, from, to, data }` — `id` unique string, `kind` the consumer (`"alt"`,
  `"dim"`, …), `v` that kind's schema version, `[from, to)` UTF-16 offsets in the editor's text
  (`\n`-only, BOM-free), `data` any JSON. The generic layer never interprets `kind`/`v`/`data`: an
  entry of a kind or version this build has no consumer for is kept and written back verbatim.
- File `version`: 1. Bumped only for envelope changes.

Read outcomes (Rust `SidecarRead`; the frontend installs `loaded`, and from `stale` only what a
kind's restorer re-anchors):

| On disk | Status | Editor | Next save |
|---|---|---|---|
| no file | `none` | no entries | writes one only if entries exist |
| v1, hash matches | `loaded` | entries (structurally invalid ones dropped) | rewritten / removed to match state |
| v1, hash differs (markdown edited elsewhere) | `stale` (carries the entries) | only kinds that re-anchor by content (#16 dim); the rest dropped | rewritten / removed to match state |
| bad JSON, wrong shape (incl. missing/malformed `textHash`), too large, symlink, not a file | `unreadable` | no entries | **left untouched**; saving non-empty state fails |
| `version` > 1 | `newer` | no entries | **left untouched**; saving non-empty state fails |

Ruling (revised by #16, docs/specs/2026-10-19-dim-design.md): a stale sidecar's entries are
delivered (`{ status: "stale", entries }`) and the frontend's `entriesFromDisk` hands the kinds
with a `Restorer` (dim v1: placed by its stored text) to it, on `loaded` reads too; every other
stale entry is dropped as before — offsets into changed text would point at the wrong words.
Alternatives (#14) store the original, not the covered text, so they can't re-anchor and are
still lost after an edit in another editor. Nothing else changes: a stale sidecar is still
replaced/removed only by a save, and unreadable/newer ones are never touched.
Ruling: an unreadable or newer sidecar is never overwritten or deleted. With no entries the save
just leaves it; with entries the save writes the text, reports "sidecar not saved" and stays
dirty — the user moves the file aside. Cost if wrong: a garbage sidecar blocks saving sidecar
state until removed by hand (never silent data loss).
Ruling: no sidecar while state is empty; on save with empty state an existing v1 sidecar
(`loaded`/`stale`) is removed — unless it is read-only: it is never removed, and the save fails
with "Sidecar not saved" and stays dirty, like replacing a read-only sidecar: a loaded one's
entries would come back for this very text, a stale one's dims re-anchor on load (#16 round 1;
before #16 a read-only stale sidecar was ignored on load and left without an error). Cost if
wrong: a read-only stale sidecar whose entries would not come back (only kinds that can't
re-anchor, or dims whose text is gone) also blocks an empty-state save until moved aside.
Ruling: a save whose entries equal what a loaded sidecar already holds for the same text writes
nothing (no rewrite) — a no-op Cmd-S must not fail on a read-only sidecar. "Equal" is the
editor's dirty rule: by id, order-independent, over what a load yields (absent data = null,
later duplicate ids win, extra fields ignored, numbers by value). Its mode is still narrowed to the
document's if looser (never loosened) through the descriptor the classification read opened
(`fchmod`, never a path); a failed narrowing (e.g. another user's file) is logged and the save
still counts.
Ruling: a document name too long for a sidecar beside it (the sidecar adds 13 bytes; names over
242 bytes on a 255-byte-limit volume): read = no sidecar; saving with no entries is fine; saving
entries fails with "file name is too long to keep editor state beside it" (stays dirty).

## Document lifecycle

- **Untitled:** state only in memory and in recovery snapshots; the first save writes it beside
  the chosen path.
- **Save As:** the sidecar is written beside the new path; the old path's sidecar is untouched
  (like the old file).
- **Rename / move outside Shrike:** the open document keeps its path (#10 reports it deleted on
  save; Overwrite writes both files at the old path). A file renamed while closed opens without
  its sidecar (`none`); the old sidecar is orphaned. Documented limitation of the beside-the-file
  location.
- **Open, Reload (#10), MCP `open_file` (#9):** Rust reads text, then the sidecar of the same
  canonical path, in the same command; the controller's shared `load` installs both (clean).
- **Recovery (#11):** the snapshot's `extra` is `{ "sidecar": [entries] }` (null when there are
  none); Recover installs those entries, never the disk sidecar. A pre-#13 snapshot (`extra:
  null`) recovers with no entries.

## Editor state and history

- `sidecarField` (CodeMirror `StateField`) holds the entries. Every change maps them: a range maps
  inward (from +1, to −1) and an entry whose non-empty range is deleted is removed; a point entry
  maps with −1 and persists (same rules as #9 agent marks).
- `invertedEffects`: an add/update/remove inverts to restoring the prior entry; a text change that
  touches an entry restores the prior entry on undo. Undo/redo therefore restores sidecar state
  exactly with the text.
- Any transaction carrying a sidecar effect (API call, undo, redo) also carries `payloadChanged`
  (a transaction extender), so the #11 generation bumps and recovery snapshots it; the #8 text
  revision does not move.
- API (`src/sidecar.ts`): `addEntry`, `updateEntry`, `removeEntry` (each its own undo step; they
  refuse what a load would drop — one validity rule: id, non-empty kind, integer v, range), plus
  `newEntryEffect` (a new entry, same rule, as an effect) and `setEntryEffect` to bundle with a
  text change (#14 `applyRewrite`), `getEntries`, `getEntry`.

## Dirty

Dirty = text differs from the saved text **or** entries differ from the saved entries (compared by
value, id-keyed, order-independent). Ruling: value comparison, not a counter — undo back to the
saved state must read clean and redo dirty, which a monotonic generation can't express; the
generation orders snapshots only. After a sidecar write failure the saved entries are "unknown":
dirty until a save writes the sidecar. A load's saved entries are the entries as installed, including
dims (#16) re-anchored or dropped by the load: a restore is not an edit, so the document opens clean
and the next save writes the restored entries (#16 round 3; round 2's dirty-on-load was reverted —
it locked agents out of `open_file` and prompted to rewrite unedited files). #16's drop notice is
shown at most once per session per (path, dropped dims).

## Save ordering and failure

One `write_file` call: text first (temp + rename, #10 baseline check), then the sidecar (temp +
rename, or removal). Conflict (#10 changed/deleted): nothing written, as before.
If the text was written but the sidecar wasn't: the reply is `saved` with `sidecarError`; the
controller still adopts the new path and #10 baseline (so the next save isn't a false conflict),
retires the written agent marks, keeps the document dirty, shows "Sidecar not saved", keeps the
recovery snapshot (re-committed with the new baseline) and the save returns false — so the
Save/Don't Save guard on New/Open/quit does not proceed. Discard drops sidecar changes with the
text; quit runs the same guard, so sidecar-only changes are never silently lost.

## Residuals

- No #10-style external-change check on the sidecar itself: the text's baseline check covers the
  usual case (both edited together); a sidecar changed alone outside Shrike is replaced on save.
- A sidecar swapped in between the save's classification read and its rename is replaced, and one
  swapped in before an empty-state save's removal is removed (same residual as
  `files::write_at`'s last check; closing it needs locking).
- MCP `open_file` derives the sidecar from the canonical path its own checks produced
  (`grants::sidecar_file`), the same derivation `grants::sidecar_of` uses.
