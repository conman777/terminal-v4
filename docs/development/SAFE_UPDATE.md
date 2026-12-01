# Safe update procedure (backend + frontend together)

The observations below are a historical, read-only snapshot from the Mac mini on
2026-10-29. Its PIDs, paths, ports and served assets are not current-state claims;
re-run the checks in "Verify current state" before using them.

## Three different things called "the build"

| Name | What it is | How to identify |
| --- | --- | --- |
| Source | Files in the checkout at the checked-out commit (and uncommitted edits) | `git rev-parse HEAD`, `git status --short` |
| Tested build | Output a verifier built from a specific commit, usually in a scratch `CARGO_TARGET_DIR` or a worktree | Only counts if the commit hash and dirty state were recorded when it was tested |
| Served build | Whatever process is actually listening, plus the `dist/` it reads | `lsof`, process cwd, hashed asset names in the served `index.html` |

Never assume one equals another. Check HEAD, uncommitted changes (`git status`), and the
served asset hashes separately and record all three before and after an update.

## Historical observed state on this Mac mini (2026-10-29)

- Port 3020 is held by PID 13050, `node --enable-source-maps dist/index.js` (parent
  `npm start`, PID 13034), cwd `/Users/conordart/terminal-v4/backend`, started 13:27.
  This is the legacy Node/Fastify backend, not the Rust `terminal-v4-api`.
- It serves `/Users/conordart/terminal-v4/frontend/dist`. The index.html it serves
  references `index-BipSlKl_.js`, `index-CqXwP4EZ.css`, `vendor-xterm-_gYuLAjD.js`; these
  are identical to the current `frontend/dist/index.html` and files on disk (built 13:26).
  So served == what is in `dist/` now. Whether that `dist/` matches the branch source was
  NOT proven: the working tree is on `fix/macos-app-verification` (HEAD 61f1e21) with
  10 modified tracked files and an untracked `delegation_prune.rs`; a bundle hash does
  not map to a commit. Rebuild in a scratch location and compare hashes to prove it.
- The log shows it bound `0.0.0.0:3020` (also listed as 127.0.0.1, 192.168.1.61,
  192.168.1.195, 100.71.88.107). `curl http://100.71.88.107:3020/api/health` and
  `http://127.0.0.1:3020/api/health` both returned `200 {"status":"ok"}`. The Tailscale
  address is therefore the Node server directly, with no gateway or identity check.
  This conflicts with the documented model (SETUP.md "Private Tailscale access":
  API on loopback, gateway on 127.0.0.1:3040).
- Nothing listens on 3030, 3040 or 8080 (`lsof -iTCP -sTCP:LISTEN`).
- Node data: SQLite at `/Users/conordart/terminal-v4/data/terminal.db` (open by PID 13050).
  A separate, older store exists at `~/Library/Application Support/terminal-v4`
  (`terminal.db`, `users/`, last modified May 9); that is the Rust/desktop default data
  dir. Two data stores exist; do not point a new server at one assuming it is the other.
- `restart.sh` is stale for this machine: it builds Rust and runs `systemctl`
  (Linux). `rebuild.sh` builds frontend + Rust only and does not restart anything.
  There is no `macos/` directory; the macOS app is `desktop/tauri` (Tauri).

## How the macOS app hosts the server (from `desktop/tauri/src-tauri/src/main.rs`)

- Spawns the Rust `terminal-v4-api` binary (checkout `rust/target/...` or the bundled
  resource), with `HOST` from share mode, `PORT=3030`, `TERMINAL_DATA_DIR` set to
  `~/Library/Application Support/terminal-v4` unless overridden, and
  `TERMINAL_V4_LOCAL_TESTING=1` unless share mode is `lan`. It refuses to start if the
  port is taken (`assert_backend_port_available`).
- Frontend: uses `<checkout>/frontend/dist` if present, else the bundled copy.
- Tailscale gateway: runs `scripts/tailscale-local-proxy.mjs` on `127.0.0.1:3040`, only
  if `tailscale status/serve status --json` show Serve forwarding to 3040; it needs a
  bundled/system Node. App quit kills both children.
- Consequence: the app (3030 + 3040) and the Node server on 3020 are independent and
  can run at once, on different data dirs. That is fine; running two servers on the SAME
  data dir is not (see below).

## Rules

1. Never run an old and a new worker/server against the same data directory at once.
   The Rust task worker records `workspace-tasks/worker-protocol.json`
   (`{"protocol":N}`, currently `WORKER_PROTOCOL = 2` in `rust/crates/api/src/workspace_tasks.rs`).
   A newer marker makes an older binary refuse to start; an unreadable marker makes
   startup refuse. Treat that refusal as correct behaviour, never delete the marker to
   get around it.
2. Stop the old process fully before the new one starts. Ports alone do not protect
   the data dir (Node 3020 and Rust 3030 can open the same files).
3. The Rust API and the frontend ship as a pair: build both from the same commit, record it.
4. Do not edit the preview-system files without explicit permission (CLAUDE.md).
5. A running server holds `server-instance.lock` in the data folder for as long as it lives, and a
   second server on the same folder refuses to start. Servers built before this lock existed do not
   take it, so stop those by hand before touching the folder.

The current Unix backend can automatically dispatch a locally authorized
delegation result and may create `queue-authority.key` and
`queue-authority.installation`. Preserve both with the data. The prior default
backend held proof-bearing items rather than dispatching or editing them, so a
rollback can leave those items awaiting review. Do not delete or recreate the
key to make a rollback work; follow the queue recovery guidance and review any
pending work before changing versions.

An approved interactive background input upgrades the background ledger guard
to v3. Older binaries reject that guard and cannot reopen the background manager;
do not rewrite the guard or remove its receipt table to enable a rollback. Keep
the ledger and guard together, and resolve or review outstanding commands before
switching versions. The guard remains v2 until the first input claim.

## Procedure

Run from the checkout. Replace `$DATA` with the data dir the target server really uses
(Node: `/Users/conordart/terminal-v4/data` in the historical snapshot; Rust/app:
`~/Library/Application Support/terminal-v4` or `$TERMINAL_DATA_DIR`).

### 0. Verify current state

```bash
git rev-parse HEAD; git branch --show-current; git status --short
lsof -nP -iTCP -sTCP:LISTEN | grep -E ':(3020|3030|3040|8080)\b'
lsof -p <PID> -a -d cwd -Fn; ps -o pid,lstart,command -p <PID>
curl -s http://127.0.0.1:3020/ | grep -oE 'assets/[^"]+' | sort > /tmp/served-assets.txt
grep -oE 'assets/[^"]+' frontend/dist/index.html | sort | diff - /tmp/served-assets.txt
curl -s http://127.0.0.1:3020/api/health
```

### 1. Build the new version without touching the served one

Build in a separate worktree/copy so the live `dist/` is untouched until cutover.

```bash
(cd frontend && npm install && npm run build)   # add --legacy-peer-deps if npm's resolver errors on peers
# Rust (app / gateway-backed server): needs a recent toolchain; 1.99.1 works,
# roughly >=1.95 is needed (atomic_try_update)
RUSTUP_TOOLCHAIN=1.99.1 cargo build --release -p terminal-v4-api --manifest-path rust/Cargo.toml
```

Record the commit and the new `index-*.js` / `*.css` hashes. Run the tests for the
parts changed (see TESTING_GUIDE.md) before cutover; a build that was not tested is
not a tested build.

### 2. Back up user data (server stopped, or at least quiescent)

```bash
STAMP=$(date +%Y%m%d-%H%M%S)
# Stop first (step 3) for a consistent SQLite copy; otherwise use sqlite3 .backup
cp -Rp "$DATA" "$HOME/terminal-v4-backup-$STAMP"
ls -la "$HOME/terminal-v4-backup-$STAMP"
# A copy has new inode numbers. The vault and owner-input locks no longer care (they carry a stored
# identity), but several other records still note where their files were. See "Copying, restoring or
# moving the data folder" below: a restored copy needs `rebind-identity` once before the server starts.
cat "$DATA/workspace-tasks/worker-protocol.json" 2>/dev/null   # note protocol marker
```

Also keep the old `frontend/dist` and the old `terminal-v4-api` binary: `cp -Rp frontend/dist frontend/dist.prev-$STAMP`, etc.
Back up `vault-encryption.key` (or keep `VAULT_ENCRYPTION_KEY`) with the data, or stored
secrets become unreadable. Keep the same `JWT_SECRET`/env so sessions survive.

### 3. Stop old, then start new

```bash
kill <PID of terminal-v4-api>   # SIGTERM, wait until the port is free (a leftover legacy `node dist/index.js` from backend/ is stopped the same way)
lsof -nP -iTCP:3020 -sTCP:LISTEN   # must print nothing
```
Quit the Tauri app too if it shares `$DATA`. Only then swap in the new `dist/`
(or point `TERMINAL_V4_FRONTEND_DIR` at it) and start the new server with the same env
and `$DATA`. Prefer binding loopback only and exposing it through the Tailscale
gateway (3040, SETUP.md) rather than `0.0.0.0`.

### 4. Health check

```bash
curl -fsS http://127.0.0.1:<port>/api/health
curl -s http://127.0.0.1:<port>/ | grep -oE 'assets/[^"]+'     # expect the new hashes
curl -fsS http://100.71.88.107:<port>/api/health               # only if Tailscale exposure is intended
cat "$DATA/workspace-tasks/worker-protocol.json"
```
Then sign in, open an existing session/notes and confirm prior data is present.

### 5. Rollback

1. Stop the new server (confirm port free).
2. If the protocol marker was raised by the new version, the old binary will refuse
   to start. Restore the whole backup: `mv "$DATA" "$DATA.failed-$STAMP" && cp -Rp
   "$HOME/terminal-v4-backup-$STAMP" "$DATA"` (this loses writes made since the backup).
   Then run the rebind from the next section with the **new** binary (the restored folder has new
   inode numbers) before starting any server on it.
3. Restore the previous `dist/` directories and binary, start the old server, repeat step 4.

## Copying, restoring or moving the data folder

Several fences record which files they guard, and a copy has different inode numbers. How each one
copes:

| Record | What it stores | After a copy or restore |
| --- | --- | --- |
| Vault admission lock (`vault-admission-<owner>.lock`, table `vault_owner_fences`) | A random 256-bit identity written inside the lock file and in the table; device and inode are noted but advisory | Admits (a notice is logged when the location changed). A lock file that is missing, empty or carries another identity is refused |
| Owner input lock (`auth-input-<owner>.lock`, table `owner_input_locks`) | Same scheme | Same |
| Authentication admission (`auth-admission.identity` + table `auth_admission_identity`) | Installation id **plus** the inode and device of the folder and lock file | **Refuses to start** ("Authentication admission identity changed") until rebound |
| Delegation outbox (`delegation-outbox.guard`) | Inode and device of the folder and outbox files, and the folder's path | Reports "Background delegation is unavailable" until rebound |

The OS file lock stays the only guard between two live processes; the identity guards against a
lock file being replaced or swapped, which would give an owner a second admission domain.

### After restoring or copying a data folder

With every server stopped (also an old one: it does not take `server-instance.lock`), run the
rebind with the build you are about to start:

```bash
/path/to/terminal-v4-api rebind-identity --data-dir "$DATA"      # --data-dir defaults to $TERMINAL_DATA_DIR
```

Use the **new** binary. A binary built before this command existed ignores the argument and starts
a server on the folder instead. The command takes `server-instance.lock` and refuses to run while
any new-style server holds it. It re-stamps, in this order: authentication admission (new marker file
written aside, SQLite record updated, marker renamed into place), the vault and owner-input locks
(lock file first, SQLite row as the commit point), then the outbox guard (format unchanged, checked by
reopening the outbox). It never invents trust: it keeps every identity the folder already carries,
creates one only for an old inode-only record, and refuses a lock file that carries a different
identity (delete that one lock file and run it again if you are sure). It writes the current device
and inode into the old columns and markers too, so an earlier build accepts the folder afterwards.
Every step is safe to repeat; if it stops part-way, fix what it names and run it again.

### First start of a build with stored identities, on an existing install

Nothing to do. For each owner, at first use:

1. Row has device and inode only, and they match the lock file exactly (the folder was not copied):
   the lock file gets a new identity (or keeps one a crashed earlier run already wrote), is synced,
   and then the row gets the same identity in one SQLite transaction. A crash between the two writes
   leaves a lock file with an identity and an old row, which the next start adopts.
2. Row has device and inode only, and they do not match (the folder was already copied): refused with
   a message that names `rebind-identity`. Nothing is adopted silently.
3. Row already has an identity: only the identity in the lock file is compared. The inode is never
   consulted.

The `identity` column is added on first use (nullable; the old columns are kept), so rolling back to
the previous build keeps working while the folder has not moved.

## Not verifiable from this machine / by this check

- Whether the served `frontend/dist` and `backend/dist` (legacy Node build) correspond to master, the branch
  HEAD, or the dirty working tree (no build provenance recorded; only hashes compared
  with on-disk `dist/`).
- `tailscale` CLI is not on PATH here: Serve/Funnel config, tailnet ACLs, who else can
  reach 100.71.88.107:3020, and whether `https://<device>.ts.net` is configured were not
  checked. The health curl only proves the Node server answers on that address locally.
- Whether the 3020 server enforces auth on all non-health routes over Tailscale
  (not exercised; only `/api/health` was requested).
- Which data dir clients rely on in practice (`repo/data` vs `~/Library/Application
  Support/terminal-v4`), and whether the app's stores should be migrated.
- Behaviour of the Tauri app, gateway and Rust worker under the new build (not launched).
- Rust and frontend test results for the dirty tree; the macOS app bundle was not built.
- How the Node process is supervised/restarted on reboot (no launchd job inspected).
