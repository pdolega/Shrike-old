# Dim: mark text as tentative (#16)

Dim de-emphasises passages the writer is unsure about without deleting them. The markdown is
untouched; dim ranges are #13 sidecar entries (docs/specs/2026-10-19-sidecar-design.md).

## State

- A dim range is a sidecar entry `{ id, kind: "dim", v: 1, from, to, data: { text } }`: `[from,
  to)` the dimmed range, `text` the exact covered text.
  Ruling: dims live in the #13 `sidecarField`, not a field of their own — one mechanism maps them
  through changes and history, compares them for dirty, writes the sidecar and the #11 snapshot.
  Cost if wrong: dims share #13's mapping rule (below), so a kind needing a different rule would
  need a per-kind hook there.
- Mapping (the #13 / #9 rule): `from` maps with assoc +1, `to` with assoc −1, so text typed at
  either edge stays outside (edges are exclusive); text typed inside extends it; deleting part of a
  range shrinks it; deleting all of it removes the entry. An edit that leaves a dim covering only
  whitespace removes it in the same transaction (round 3; a transaction extender over the dims the
  change touches). It never overrides an entry the transaction sets itself (round 4): undo/redo
  restore a dim's exact prior range, which can differ from its old range mapped through the change. Undo/redo restores ranges with the text (#13 `invertedEffects`).
- `data.text` in memory is the covered text when the range was made or loaded. Every write (save,
  recovery snapshot) writes the covered text at that moment (`entriesForDisk`).
  Ruling: refreshed on write, not on every keystroke — the text is a function of the document and
  the range, so comparing in-memory entries for dirty stays exact; cost if wrong: none known.
- Only `v: 1` dims are interpreted (rendered, toggled, re-anchored). Another `v` is kept and
  written back as #13 does for unknown entries.

## Command

Edit › Dim, ⇧⌘D (`CmdOrCtrl+Shift+D`). Acts on the main selection.
Ruling: ⇧⌘D, not ⌥⌘D — ⌥⌘D is macOS's global "Show/Hide Dock" shortcut. Cost if wrong: one
accelerator to change.

- Empty or whitespace-only selection: no change, a notice "Select some text to dim."
- Selection fully dimmed (every character inside some dim range) → undim: the selection is cut
  out of every dim range overlapping it; remainders keep dimming (an empty or whitespace-only
  remainder is dropped).
- Otherwise → dim the union: the selection plus every dim range overlapping or touching it
  becomes one range (adjacent / overlapping dims merge).
- Each toggle is one transaction of #13 effects, one undo step (`isolateHistory`).
- Dims that become adjacent through later edits are not merged until a toggle or reopen touches
  them; rendering unions them anyway.

## Rendering

A decoration mark `cm-dim` over the union of dim ranges, independent of the view mode compartment,
so it shows in the rendered and the source view. Faded with `opacity: var(--dim-opacity)` (token
set for light and dark).

## Reopen: restore, re-anchor, drop

Applied to dims loaded from a sidecar (`loaded` or `stale`, below):

1. `[from, to)` lies inside the document and its text equals `data.text` → kept there (a `to`
   past the end is never "in place", round 3).
2. Else → re-anchored to the occurrence of `data.text` nearest the stored `from` (by `|start −
   from|`, ties → the earlier). Repeats allowed: two dims whose texts are equal may land on the same
   occurrence (e.g. the same phrase dimmed twice, one copy deleted elsewhere); they are then merged.
   Ruling: nearest, not "first unclaimed" — the issue says repeats are allowed, and claiming would
   move a dim onto an occurrence farther away; cost if wrong: two dims collapse into one.
3. `data.text` no longer occurs (or is missing / not a string) → dropped. After the load, one
   notice: "1 dimmed passage was removed: its text is no longer in the document." / "N dimmed
   passages were removed: their text is no longer in the document."
4. `data.text` empty or whitespace-only → dropped silently (not counted): nothing to fade. Shrike
   never writes one (`entriesForDisk` leaves out dims covering only whitespace).

The notice is shown at most once per app session per (canonical path, the dropped dims' ids and
stored text): an in-memory set in the controller, keyed by the path and a hash of that list.
Reopening with the same drops doesn't repeat it; any further drop — another edit elsewhere removing
another dim's text while the sidecar on disk is unchanged — gets its own notice (round 4; round 3
keyed on the whole sidecar, which hid that second drop). A new session shows it again.

Overlapping restored dims are merged; touching ones stay as written (rendered as one) — merging
them would make a no-op save rewrite the sidecar, which fails on a read-only one.

Limits (a planted sidecar must not freeze the open): at most `MAX_RESTORED_DIMS` (10 000) dims
are restored per load, and re-anchoring scans at most `SEARCH_BUDGET` (2^25) characters, each
distinct text charged the document's length plus its own; dims past either limit are dropped and
counted in the notice. The restore is one linear scan per distinct text — KMP (`occurrences`,
shared with #9 `countOccurrences`; `indexOf` stepping through overlapping occurrences is
O(doc × text) on repetitive text) with two pointers over that text's sorted stored offsets — one
sort and one merge sweep.

### Stale sidecar (#13 change)

#13 dropped every entry of a sidecar whose `textHash` doesn't match the markdown (edited
elsewhere). #16 must re-anchor dims after such an edit, so:

- Rust `SidecarRead::Stale` now carries the entries (`{ status: "stale", entries }`). Nothing else
  in the read/write rules changes (unreadable/newer never overwritten, mode rule, `O_NOFOLLOW`).
- The frontend re-anchors stale entries of a kind that can re-anchor (dim, v1); every other stale
  entry (alternatives, unknown kinds) is dropped as before.
  Ruling: alternatives aren't re-anchored — their entry stores the original text, not the covered
  text, so there is nothing exact to search for; cost if wrong: alternatives still lost after an
  outside edit (unchanged from #13).
- A read-only stale sidecar: an empty-state save fails ("Sidecar not saved", stays dirty), as
  for a loaded one — its dims would re-anchor on the next open.
- The stale file on disk is still only replaced by the next save (with the re-anchored dims) — a
  document opened and closed without saving leaves it, and the next open re-anchors the same way.
- Ruling (round 3, reverts round 2's "opens dirty"): the restored state is the loaded state —
  clean, loaded or stale alike. Opening dirty locked agents out of `open_file` ("dirty") and made
  the guard offer to rewrite an unedited file (normalising its line endings). The restored dims
  reach disk with the next save (any save writes the sidecar from the field); repetition of the
  drop notice is handled by the once-per-session rule above. Cost if wrong: until the user saves,
  the stale sidecar (with removed passages' text) stays on disk and each new session shows the
  notice once.

## Recovery (#11)

The snapshot's `extra.sidecar` carries dims (with refreshed `text`); Recover installs them.

## Tests

vitest: boundary typing (both edges), partial / full deletion, undo/redo, toggle (dim, undim, partial
undim, merge, whitespace refusal, one undo step), reopen (exact, nearest occurrence, repeats, drop
only if gone, notice count, prefix insert), stale delivery, dirty for dim-only changes, save →
reopen, recovery, decorations in both modes. cargo: `Stale` carries entries; an empty-state save over
a read-only sidecar fails, stale ones included (round 1); the other stale write rules are unchanged.
