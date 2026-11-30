# App cards (thread list)

The desktop sidebar and the phone drawer group threads into one card per app (project folder).
"Newest first" is still available in Settings → Interface → Sidebar threads.

## What a card shows

- A coloured left edge, an icon tile and the app name in the app's colour.
- Counters on the right: an orange dot and number for threads waiting on you (`threadNeedsUser`:
  `requiresAttention`, or a recovery status), an indigo spinner and number for threads working. Zero shows nothing.
  Counters include threads that sit in the Working, Snoozed or Settled shelves.
- Clicking the heading folds the card to a heading with its thread count. The fold is remembered per app and
  per environment (`appCardsCollapsed` in the environment storage).
- Rows: title and status (or time) on the first line; the machine and the branch on the second line, then the
  pull request and the changed-line counts. The branch is hidden on `main`/`master`. Counts of 1000 or more are
  abbreviated (`+2.2k`).
- Pinned threads sit at the top of their card. The app holding the open thread comes first, then apps by latest activity.
- The machine is plain text for this device (`This Mac`, `This PC`, or the host name when the page is opened
  through another address). A coloured tag with the environment's label appears while a paired environment is open,
  or when a thread carries its own `environment` ({ id, label }).

## Colour and icon

- Colour: a fixed 12-colour palette, picked by hashing the normalised project path (`appColorFor`).
- Icon: `GET /api/workspace/project-appearance?path=` (remote observers need the `transfer` capability, like other file reads) returns `{ kind, icon }`. `icon` is the first of
  `favicon`, `icon`, `app-icon`, `logo` (`.svg`, `.png`, `.ico`; project root, `public`, `static`, `assets`,
  `frontend/public`) that is at most 96 KiB, matches its extension by file signature and stays inside the project
  folder after symlinks are resolved. The folder must be inside the allowed file roots. `kind` (terminal, web, game,
  library, generic) comes from manifests such as `package.json` and `Cargo.toml`, and picks the generated glyph.
  Until the answer arrives, the glyph is guessed from the project name.
- The user can override colour and glyph per project from the heading's ⋯ button. Overrides are saved in the user
  settings (`projectAppearance`, a JSON column on `user_settings`) with a copy in the environment storage. While a
  paired environment is open they stay in that copy only, like the other folder settings.

## Files

- `frontend/src/utils/appCards.js` – pure helpers (grouping, counters, palette, machine, abbreviation).
- `frontend/src/utils/appCardPreferences.js` – fold state and overrides.
- `frontend/src/utils/projectIcon.js` – icon and kind lookup with a per-folder cache.
- `frontend/src/components/AppCards.jsx` / `AppCards.css` – card, heading, counters, machine tag, customise popover.
- `rust/crates/api/src/project_appearance.rs` – the icon and kind endpoint.
