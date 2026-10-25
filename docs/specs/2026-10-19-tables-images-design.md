# Rendered view: tables and images (#18)

Tables and images showed as raw markdown. This records the decisions taken before any code;
controller rulings are marked as such. Builds on #6 (grants), #17 (active-line rule, widgets).

## Decision: styled source for tables, replace widgets for images

- Ruling (controller): **tables are styled source, not block widgets.** The table text stays the
  real, editable text in both views. The rendered view adds line decorations (header row, delimiter
  row, body rows) and mark decorations (the `|` pipes); nothing in a table is hidden or replaced
  by the table styling. Cell text is edited like any other text and needs no `StateField`.
  Cost if wrong: no column re-flow — columns line up only as far as the source is aligned (the
  editor font is monospace, so an aligned source shows aligned).
  - Header row: `cm-table cm-table-header` (bold). Delimiter row (`|---|:-:|`): `cm-table
    cm-table-delim` (faded). Body rows: `cm-table`. Pipes: `cm-table-pipe` (muted color).
  - Inline syntax inside cells (`**`, links, code) keeps the usual rendered-view rule: markers
    hidden off the active line. That is not table styling and hides no cell text.
  - Ruling: a table line's class takes precedence over a blockquote's (one line class per line,
    as today: heading 3 > code/table 2 > quote 1). Cost if wrong: a table inside a blockquote
    loses the quote bar.
  - Ruling: long rows wrap as other lines do (`lineWrapping`). Cost if wrong: a wide table wraps
    instead of scrolling.
- Ruling (controller): **images are replace widgets off the cursor line, from a `StateField`.** On
  the cursor line (any selection or `revealedRanges` range touching any line of the image) and in
  source view (⌘/) the raw `![alt](src)` shows.
  - Ruling: an **inline** replace widget (`<img>` in a `span.cm-image`, `max-width: 100%`), not a
    block widget, for every image: an image alone on its line then looks like a block, and an image
    inside a paragraph or table cell stays in its line. Inline replace decorations that may span a
    line break must come from state (a ViewPlugin can't provide them), hence the field. Cost if
    wrong: an image mid-paragraph draws inline with the text.
  - The image list is a `StateField` (all images of the document, positions mapped through edits;
    only the top-level blocks an edit touches are re-scanned — in the new tree, the old tree's
    block at the change mapped forward (an edit splitting a block, round 4 F2), and onward until
    the trees' blocks line up again; tree growth from background parsing re-scans the newly
    parsed span). Decorations are computed from it, the selection and
    `revealedRanges` — O(images) per selection change, nothing per keystroke beyond the touched
    block.
  - Loading is lazy: only images in the visible ranges are requested (a view plugin: on viewport,
    selection and image-list changes), each resolved source at most once per status cycle, at most
    **4** reads outstanding in all (round 1, L3: each can be a 20 MiB read) — one count across
    epochs, document paths and plugin instances, since a retry, a Save As or ⌘/ cancels no read
    already running (round 2, R2-02); spellings resolving to one source (`a.png`, `<a.png>`,
    `a.png?v=2`) share one load, delivered to every spelling present when it finishes. A pass that
    finds every slot taken is remembered and runs again when any read finishes (round 2, L2).
  - Rust holds its own 4 read slots, each released when the read on its blocking thread actually
    ends — a read that timed out (hung mount) keeps its slot; with none free `load_image` answers
    `failed` ("busy") without starting a thread (round 3, L2).
  - A loaded image the browser can't decode (Rust checks only the header) becomes a `failed`
    status — the markdown and a placeholder come back (round 3, L5).
  - Accepted residual (round 3, L3): the budgets are per image (20 MiB, 50 MP); nothing bounds the
    decoded pixels of all visible images together. Many large distinct images on one screen rely
    on WebKit's own memory-pressure handling (discarding decoded bitmaps); a total budget would
    need decoded sizes the webview doesn't track today.
  - Ruling (round 1, L6): an image on the active line is not requested until the cursor leaves it
    (and shows no "Loading…" there), so a path being typed isn't requested per keystroke — chosen
    over a debounce: no timer, and the markdown is what shows on that line anyway. Cost if wrong:
    an image typed and left shows "Loading…" briefly.
  - The editor re-measures when an image decodes or fails (CodeMirror doesn't observe content size).
  - Clicking a loaded image puts the cursor there (`ignoreEvent` false), which shows its markdown.

## Loading mechanism

- Ruling (controller): **Rust reads the bytes after a #6 grant check and returns them; the webview
  builds a `blob:` URL.** CSP gets `img-src 'self' blob:`. No asset protocol (its scope is a glob
  list in config, not the #6 table, and would let the webview fetch any path in scope without a
  per-file check), no `data:` (base64 in JSON is 4/3 the size and a `data:` allowance would admit
  any inline image the webview builds; `blob:` needs the bytes to exist in the page first).
- One command, `load_image(doc, src, have)`: a raw response (no JSON/base64): a 4-byte big-endian
  header length, a JSON header `{ key, mime, unchanged }`, then the bytes (none when `unchanged`).
  Errors reject with `{ code, message }`, `code` one of `untitled`, `remote`, `denied`,
  `missing`, `unsupported`, `too_large`, `failed`.
- Size cap: **20 MiB** (`fstat` before reading, and the read takes at most cap + 1 bytes).
- Pixel budget (round 1, L4): the header's dimensions (PNG IHDR, GIF logical screen, JPEG first
  SOFn before the scan, WebP VP8/VP8L/VP8X) must parse, be non-zero and total at most **50
  megapixels**; a malformed header is `unsupported`, a larger image `too_large`. Bounds the decoded
  bitmap (a few MB of file can declare gigabytes). Ruling: GIF is judged by its logical screen
  (frames are drawn clipped to it). Cost if wrong: a very large photo (> 50 MP) shows a placeholder.
- Ruling (controller): **types by magic bytes only: PNG, JPEG, GIF, WebP.** The extension is
  ignored. **SVG is refused**: it is an XML document format (scripts, external references,
  entity expansion) whose safety depends on the image context's restrictions, it has no magic
  bytes to sniff, and the issue doesn't need vector images. Cost if wrong: SVG diagrams show a
  placeholder.
- Checks, in order (as `mcp/open.rs`): resolve the source path → `realpath` → the canonical path
  must be inside a granted image folder (component-wise prefix on canonical paths) → `open` with
  `O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC` (a symlink swapped in at the last component fails with
  `ELOOP`) → `fcntl(F_GETPATH)` must name the canonical path (or, a hard link, another name inside
  a granted folder of the same file at the canonical path, through a canonical parent: the
  `same_file_at` rule of open.rs) → `fstat`: a regular file within the cap → read that descriptor
  → sniff. A directory component swapped for a symlink after `realpath` makes the descriptor's
  path differ and is refused.
- **No existence oracle outside grants — one rule** (round 2: R2-01, L4, L6, L7). Every answer
  about a path outside the granted folders is the same `denied`, with the same message (the source
  as resolved lexically, never its realpath: round 1, L1):
  1. Base = the document's folder (the canonical path Rust gave the webview; not re-resolved);
     join the decoded source; normalise `.` / `..` **lexically** (no file system call).
  2. The lexical path not spelled inside a granted image folder → `denied`. A grant is matched
     by its canonical path or by the folder as the user picked it (an alias: `/tmp/x` for
     `/private/tmp/x`, a symlinked `~/Dropbox`), component-wise, names compared
     case-insensitively (round 3, L4). Nothing has touched the file system yet, so nothing about
     outside paths (`<anything>/../granted/x`, `granted/../outside/x`) is observable.
     Ruling: case-insensitive (APFS's default). Cost if wrong, on a case-sensitive volume: a path
     differing only by case passes this step and is then denied by 2b (its components don't
     resolve to the grant) — still `denied`, no oracle. Names are not Unicode-normalised (round
     4): an absolute source typed in another normal form (NFC vs NFD) than the folder's on-disk
     name is denied; relative sources (from the canonical document folder) are unaffected.
  2b. The matched leading components must `realpath` to the grant's canonical folder (round 3,
     R3-01): a grant folder or any ancestor since replaced by a symlink, or an alias that no
     longer leads there → `denied`, before anything below it is looked at. Every grant matching
     in step 2 is tried; the first that passes 2b is used (round 4, F5: a stale grant must not
     shadow a valid one).
  3. `realpath`; the canonical path outside every grant → `denied`.
  4. `realpath` fails → walk the lexical path down from the granted folder with `lstat`: any
     existing component that is a symlink → `denied` (whether or not its target exists); the
     first absent component (`NotFound` only) → `missing` (so a missing subfolder is `missing`,
     not `denied`); any other error there (unreadable folder, a file used as a folder) → `failed`
     with the OS error (round 3, L7) — inside the grant, so no oracle.
  5. After `realpath`, a folder on the way swapped for a symlink before `open`: the descriptor's
     path outside (F_GETPATH) or an `open` failure while the parent no longer resolves to itself
     → `denied`, whether or not something existed out there (round 3).
  6. Only a regular file is opened: `lstat` of the canonical path before `open`, anything else
     (device, FIFO, folder) → `unsupported` without opening it (opening a serial device or FIFO
     has effects); the descriptor is checked again after `open` (round 4, F3).
  Accepted residual (round 4, F4): step 3 accepts any realpath that lands inside a grant, and
  `realpath` resolves a symlink *target's* `..` physically. Someone who pre-placed symlinks in a
  granted folder (e.g. a cloned repository granted for its images) can learn whether an outside
  directory on such a target's way exists (`a.png -> ../../exists/../repo/img.png` loads, the
  same through a missing directory is denied). Only directory existence; no outside bytes are
  read; the webview can't create symlinks.
     Ruling: a dangling symlink pointing inside the grant is also `denied` — one rule, no target
     inspection. Cost if wrong: such an image says "no access" instead of "not found".
  Ruling: `..` is lexical, as in a URL: `granted/link/../x.png` names `granted/x.png` even when
  `link` is a symlink. Cost if wrong: none known (a browser reads it the same way).
- The source reaches Rust decoded by the webview (`resolveSource`); `source_path` takes it as is
  (no trimming or `<…>` unwrapping: round 2, L5), so `\<a.png\>` names the file `<a.png>`.
- The descriptor checks (`fd_path`, `same_file_at`) and the read timeout live in `fdcheck.rs`,
  shared by MCP `open_file` and the image loader (round 1, L8).
- Off the async workers (`spawn_blocking`) and bounded (10 s, as `open_file`).

## Paths

- Ruling (controller): relative sources resolve against the **document's folder** (the folder of
  its canonical path); absolute local paths are allowed only inside a granted folder (the same
  check as every source); `file://` URLs are treated as paths (`file:///abs`, `file://localhost/abs`;
  another host is `unsupported`).
- Destinations are read as a browser reads what CommonMark gives it (round 1, R1-03/L5): `<…>`
  unwrapped, backslash escapes of ASCII punctuation and entity references decoded (numeric, and
  `&amp; &lt; &gt; &quot; &apos; &nbsp;` by name — ruling: no full HTML entity table; cost: a rare
  named entity stays literal), then a query or fragment (from the first `?` / `#`, e.g.
  `arch.png?raw=true`) dropped; then Rust decodes percent-escapes (`%20`, and `%23` / `%3F` for a
  literal `#` / `?`). Remote/Untitled classification judges the decoded source. Ruling: `%XX`
  decoded — cost if wrong: a file whose name literally contains `%XX` doesn't load.
- Remote (`http:`, `https:`, protocol-relative `//host/…`) is **never fetched**: the webview
  classifies it without any IPC and shows a placeholder; Rust refuses any scheme but `file:` too
  (defense in depth). Other schemes (`data:`, `javascript:`, …) are `unsupported`, also never
  loaded.
- Untitled documents: placeholders ("save the document to show images") until saved; no IPC.
  After Save / Save As the document's path is a state field (`documentPath`, outside the view-mode
  compartment) set by the controller, so images load as soon as the path exists or changes.

## Grant: per folder, read-only

- Ruling (controller): a **separate grant kind** in the #6 table: `image_folders` (canonical
  directory paths), read-only by construction — consulted only by the image loader.
  `Grants::check` never looks at it, so `read_file`/`write_file` can't touch a file in an approved
  folder, and the image loader never consults the file grants (a granted document doesn't make its
  folder's images readable).
- Recorded **only** by `pick_image_folder`: Rust shows a native folder panel (sheet on the window,
  rfd, behind a `FolderPicker` boundary that tests fake, as prompt.rs's `Dialog`); the folder the
  user picks is canonicalized and granted. The webview can only ask Rust to show the panel; no
  command takes a folder to grant. The panel starts in the document's folder only if the document
  is a granted file (as the Save panel), so the webview can't aim it elsewhere.
- Triggered from the placeholder of a `denied` image: "Allow images from this folder…". After a
  grant, every non-loaded image is retried.
- App-session lifetime (as every #6 grant). Ruling: the user may pick any folder (even `/`); it is
  their choice in a native panel. Cost if wrong: a broad pick allows reading images under it.
- Denied, missing, unsupported, too large: the raw markdown stays visible and a placeholder widget
  follows it, saying why.

## Security

- `../` traversal: resolved by `realpath` before the containment check, so `imgs/../../secret.png`
  is judged by where it really is.
- Symlink escapes: a symlink (file or directory) inside the granted folder pointing outside
  resolves outside and is refused; a swap after the check is caught by `O_NOFOLLOW` (last
  component) and the `F_GETPATH` re-check (directory components).

## Cache

- Ruling (controller): per document session (cleared and every blob URL revoked when the editor
  state is replaced: New, Open, Reload, recovery), keyed by **canonical path + (dev, inode,
  mtime, size)** — the #10 baseline string — which Rust computes. The webview sends the key it
  holds for a source as `have`; if the file still has it, Rust answers `unchanged` with no bytes
  and the existing blob URL is reused (view-mode toggles, re-scrolls). A changed key replaces the
  URL and revokes the old one once no source uses it. A load from a replaced session finishing
  late is dropped. On every load pass the cache is reconciled with the image list (round 1,
  R1-04/L7): sources edited away, and every source under a previous document path (a save moved
  it), let go of their URLs; the field drops their load results with them. A read finishing for
  a source the last reconciliation didn't keep (deleted, or the document moved, while it ran)
  creates no blob and caches nothing (round 2, R2-03). Overlapping loads of one source (a ⌘/ or
  retry mid-read) are numbered: committing releases whatever the source mapped to before, and an
  older load finishing after a newer one committed caches nothing and serves the newer URL
  (round 3, R3-02). An "unchanged" reply whose URL was released meanwhile (the source deleted and
  restored, or cut and pasted, during the read) asks Rust once more, for the bytes (round 4, F1).
- Files changed on disk are noticed the next time the image is (re)requested (new status cycle:
  view toggle, grant, path change, document reopen); there is no file watching.

## Not done

- No editing of tables as a grid (add column, tab between cells, re-align).
- No image resizing, captions, drag-and-drop or paste.
- No revocation UI for image folder grants (they end with the app session).
