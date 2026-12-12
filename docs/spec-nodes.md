# Spec: controller and workers (nodes)

Input: decisions 7-18 in `docs/decisions.md`. Scope: connect, pair, and one proof call (`system.info`).
AI harnesses on workers come later. Linux and macOS only. Open items: see "Open questions".

## 1. Processes and commands

| Command | Runs on | Does |
|---|---|---|
| `software-factory` | controller | As today: serves the browser app. Always also starts the built-in local worker and links it (section 12). Keeps one SSH link per remote worker in its list. |
| `software-factory worker` | worker, by the user | Main way to start a remote worker. Ensures the daemon runs (detached, survives logout). If no controller is paired: shows a pairing code and keeps running until paired (prints "Paired with <name>"), expiry (new code) or Ctrl+C. If paired: lists controllers and exits. `--new-code` shows a code even when already paired (adds another controller). Replaces the old `pair` command. |
| `software-factory --dev` | controller (dev box) | As today, plus dev sync to every worker in the list (section 5). |
| `software-factory worker ensure [--instance <id>]` | worker, run by the controller over SSH | Starts the worker daemon if not running (detached), checks it answers, prints one line `SF-ENSURE {"socket":...,"version":...,"workerId":...}`. Prefix lets us skip motd noise. |
| `software-factory worker serve [--instance <id>]` | worker | The long-lived daemon (foreground). `ensure` starts this. |
| `software-factory worker stop [--instance <id>]` | worker | Stops the daemon, removes runtime files. |
| `software-factory controllers` / `unpair <id\|--all>` | worker, by the user | List / remove paired controllers. |

Long-lived on a worker: exactly one `worker serve` per instance id. It keeps running when a controller disconnects (later: harnesses keep running). The one exception is the built-in local worker: Ctrl+C / SIGTERM on `software-factory` stops it too (decision 28), unless the user started it separately with `software-factory worker`.

| | Installed worker | Dev worker |
|---|---|---|
| Code | Copied by the controller to `~/.local/share/software-factory/<version>/` (section 13) | Copied by the controller to the worker per instance |
| Instance id | `main` | `dev-<hash>` (section 6) |
| Started by | controller via `ensure`, on demand (decision 16) | controller via `ensure`, run as `bun --watch` |
| Paired by | code (shown by `worker`) | automatically over SSH (decision 15, section 5) |
| Lifetime | until `worker stop` / reboot | exits after 10 min with no controller connected; stopped on clean controller exit |

Engineering choices:
- Remote binary lookup: `software-factory`, else `~/.bun/bin/software-factory`; for dev: `bun`, else `~/.bun/bin/bun` (non-interactive SSH shells often lack the user PATH).
- Detach with `node:child_process` `spawn(..., { detached: true, stdio: ["ignore", log, log] }).unref()`; log to `worker.log`.

## 2. Transport (SSH)

- System `ssh` binary only. User's `~/.ssh/config`, agent and known_hosts apply as-is. We never pass `-F` or touch host key checking.
- Keys or agent only (decision 17). No password handling anywhere.
- One ControlMaster per (instance, worker), owned by the controller:
  `ssh -M -N -S <ctl> -o ControlPersist=no -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes [-p <port>] -- <target>`
- Everything else rides on it with `-S <ctl>`: probe, Bun install, `ensure`, rsync, the tunnel (`ssh -S <ctl> -O forward -L <localSocket>:<remoteSocket>`; `-O cancel` on close).
- Worker listener: Unix socket in a 0700 dir (decision 13). The tunnel maps a local Unix socket (in the 0700 dir next to the control socket, short path for the 108-byte limit) to it. No TCP port anywhere (decision 25). Socket path comes from `ensure` output.
- `BatchMode=yes`: no password or host-key prompts in our code. On failure, show ssh's stderr plus a hint ("run `ssh <target>` once in a terminal" / "set up a key").
- Link state machine (`nodes/link.ts`): `offline -> ssh -> probe -> [install] -> ensure -> tunnel -> auth -> connected`. Any failure or master exit: back to `offline`, retry with backoff 1 s, 2 s ... 30 s max (+-20 % jitter), reset on success. Browser "Retry now" skips the wait.
- Controller-to-worker connection: `Bun.connect({unix})` to the worker socket (local: directly; ssh: the forwarded local socket), newline-delimited JSON (section 14).
- Shutdown: close sockets, `ssh -S <ctl> -O exit`.
- Target input is validated: `^[A-Za-z0-9._@\[\]:-]+$`, must not start with `-`, always after `--`. Remote commands are fixed strings plus validated instance ids / version strings; user input never reaches a remote shell.

## 3. Installing missing tools (decision 18)

Probe (one fixed remote command): `uname -sm`, `command -v bun`, `test -x ~/.bun/bin/bun`, `bun --version`, `command -v curl unzip rsync`. Parsed by prefix lines like `SF-ENSURE`.

| Case | Action |
|---|---|
| Bun found, major.minor equals the controller's `Bun.version` | go to `ensure` |
| Bun missing, or older major.minor | install (below) |
| `curl` missing, or `unzip` missing (and no BusyBox `unzip`) | stop, status `error`: "install curl and unzip on <host>" (needs sudo; we never run sudo) |
| OS not Linux/macOS, or arch not x64/arm64 | stop, status `error: unsupported` |

Install Bun:
- Command: `curl -fsSL https://bun.sh/install | bash -s "bun-v<controller Bun.version>"` (official script, version pinned to the controller's so both ends match).
- Lands in `~/.bun/bin/bun` (script default, `BUN_INSTALL` unset). The script is run with `SHELL=/bin/sh` so it does not edit the user's shell rc (found on a real machine: it appended to `~/.bashrc`); we never rely on PATH.
- `unzip` missing but BusyBox has an `unzip` applet: the script runs with a temporary `unzip` link to BusyBox first on PATH (inside the lock dir, removed after). Found on a real machine without sudo.
- Found afterwards by the fixed lookup in section 1 (`bun`, else `~/.bun/bin/bun`), so no PATH change is needed.
- One install at a time per worker host: `mkdir ~/.bun-sf-install.lock` as the lock (removed when done; stale after 10 min).
- Timeout 5 min; then status `error` with the last 20 lines of output.
- `rsync` missing is not installed: dev sync uses the tar fallback (section 5).

Browser app while it runs: status badge `installing Bun <version>`, a spinner, and the latest output line (event `workers.status {id, status:"installing", detail}`). On failure: the error card with the output tail and "Retry now".

## 4. Pairing protocol

Code: 8 chars Crockford base32 (40 bits), shown `ABCD-EFGH`. Valid while `worker` shows it, max 15 min. 5 wrong tries: code is replaced by a new one (shown on screen). Max 1 try per second.

Flow:
1. User runs `software-factory worker` on the worker (no controller paired yet, or `--new-code`). It ensures the daemon, writes the `pairing` row (salted hash of code, expiry, tries), shows the code.
2. User adds the worker in the browser (name, SSH target). Controller connects (section 2). Worker says `hello` with `needsPairing` status for unknown controllers.
3. User types the code. Controller sends `{type:"pair", code, controllerId, controllerName, nonceC}`.
4. Worker checks the code (constant time on hash), makes a 256-bit `secret`, inserts the `controllers` row and deletes the `pairing` row in one transaction, replies `{type:"paired", workerId, workerName, secret}`.
5. `worker` polls the db: row gone and its controller listed: prints "Paired with <name>", exits. Row gone after 5 wrong tries (daemon deletes it): writes a new code, shows it.

Later connections (mutual, secret never sent again):
1. Worker: `{type:"hello", workerId, nonceW}`.
2. Controller: `{type:"auth", controllerId, nonceC, proof: HMAC(secret, "c"|nonceW|nonceC)}`.
3. Worker checks (constant time), replies `{type:"ready", instance, info, proof: HMAC(secret, "w"|nonceC|nonceW)}`.
4. Controller checks the worker proof before trusting anything. Wrong proof on either side: close 4401, status `needs pairing`.

Unpair: browser "Remove" calls `unpair` on the worker (deletes its row), then deletes the local row. If the worker is offline, local delete only. On the worker: `software-factory unpair <id|--all>`.

Console (decision 29): `software-factory add <ssh-target> [--code - | --code <code>] [--name <name>]`, `workers [--json]` and `remove <name-or-target>` do what the browser's "Add worker", "enter code" and "Remove" do, through the same registry and link code (no second pairing implementation). Instance: `--dev` selects the dev instance, else `main`.
- A controller runs for the instance: the command talks to it over `control.sock` (Unix socket in the 0700 state folder; same newline JSON and handlers as the browser, only `workers.list|add|pair|remove|retry`). The registry broadcasts `workers.changed`, so open browser tabs reload the list at once.
- No controller: the command opens `controller.db`, runs the registry and the link in its own process until the worker is `connected` or `needs-pairing` (and pairs), then exits. Remote worker daemons keep running; `workers` then shows stored pairing with status `offline`.
- Code input: `--code -` reads stdin (the form for agents), `--code <code>` shows in `ps`, `SOFTWARE_FACTORY_PAIRING_CODE` is the fallback. The code is never printed. Wrong codes go through the same `pair` path and tries counter as the browser.
- `software-factory worker --json` prints one JSON object per line (`{"event":"code","code":"ABCD-EFGH",...}`, `paired`, `expired`, `already-paired`) so an agent can read the code. It is printed only on the worker's own stdout.
- Exit codes of `add`: 0 paired and connected, 2 needs pairing (prints the next command), 1 error.

What pairing adds on top of SSH: see the threats table in section 11.

## 5. Wire protocol

- Same message shapes as today (`request` / `response` / `event`). New in `protocol.ts`: `workerMethods`, `workerEvents` (same Zod pattern), plus the hello/pair/auth/ready messages above.
- Dispatch is shared: extract `onMessage` logic from `server.ts` into `src/cli/rpc.ts`, generic over a method table. Used by the controller server and the worker server.
- New browser methods (controller): `workers.list`, `workers.add`, `workers.pair {id, code}`, `workers.remove {id}`, `workers.retry {id}`, `workers.call {id, method, params}`.
- `workers.call`: controller checks `method` is in `workerMethods` and validates `params`, forwards, then validates the worker's result with the result schema (the worker is a separate trust domain). Worker validates params again.
- Web: `connection.worker(id).request("system.info", {})`, typed from `workerMethods`.
- Events back: `workers.status {id, status, detail?, error?}` and `worker.event {id, name, data}` (controller wraps each worker event).
- Proof method `system.info`: `hostname, platform, release, arch, uptimeSec, bunVersion, appVersion, instance, startedAt`.

## 6. Dev mode across machines

- In a dev instance every worker in the list is `kind: "managed"`: the controller pushes its own code there. An installed controller uses `kind: "installed"`.
- Code location on the worker: `~/.cache/software-factory/dev/<instance>/code/`.
- Copy: `rsync -az --delete --exclude .git --exclude node_modules --exclude dist -e "ssh -S <ctl>" <worktree>/ <target>:<codeDir>/`.
- Fallback if rsync is missing (either side): `tar -cz` piped to `ssh -S <ctl> -- <target> <fixed extract cmd>` into `code.new`, then swap with `code`.
- Trigger: `fs.watch` on `src/` and on the project folder (filtered to `package.json`, `bun.lock`: a watch on the file itself ends when an editor replaces it); debounce 300 ms; full rsync (it diffs itself; `--checksum`, because the default size+mtime check skips an edit saved twice in one second). Also on every link (re)connect, before `ensure`. A trigger while the link waits out a backoff skips the wait (a fixed syntax error recovers at once).
- Dev machine list: `~/.config/software-factory/dev-workers` (one SSH target per line, `#` comments). `add <target> --dev` writes the target to it once (0600, folder 0700) and `remove <target> --dev` takes it off; normal-mode add/remove do not touch it, hand edits keep working. A dev controller adds every listed target that its instance lacks, so a new worktree needs no `add --dev`.
- `main.ts` loads the controller modules lazily: the worker runs from the same entry under `bun --watch`, and each module it loads restarts it.
- Deps: if the hash of `package.json` + `bun.lock` changed since last sync, run `bun install --frozen-lockfile` in the code dir before restart.
- Start: `ensure --dev` runs `bun --watch src/cli/main.ts worker serve --instance <id>`. Synced files trigger the restart; the controller link reconnects; new `instance` in `ready` means "restarted".
- Auto-pair: the controller makes the secret and sends it on `ensure --adopt`'s stdin (never argv). `ensure` upserts the `controllers` row with `how = 'ssh'`. Sound because anyone able to run commands as that user over SSH could write that db anyway.
- Cleanup on clean stop: `worker stop --instance <id>` per worker, then `-O exit`. Code dir is kept for a fast next start.
- Crash or no clean stop: dev worker exits after 10 min with no controller.
- Stale folders: each sync touches `<codeDir>/../last-used`. Every `ensure` removes `dev/*` dirs (and the matching `~/.local/state/software-factory/dev-*` dirs) whose worker is not running and `last-used` is older than 7 days.

## 7. Instance identity

| Item | Installed | Dev (per worktree) |
|---|---|---|
| Instance id | `main` | `dev-` + first 10 hex of sha256(controller hostname + ":" + worktree realpath) |
| Browser port | free port / `--port` | stable per checkout (existing `stablePort`) |
| Browser token | per run (existing) | per run (existing) |
| Controller db | `~/.local/state/software-factory/main/controller.db` | `~/.local/state/software-factory/<id>/controller.db` |
| Worker db | `~/.local/state/software-factory/main/worker.db` | `~/.local/state/software-factory/<id>/worker.db` |
| SSH control sockets | `$XDG_RUNTIME_DIR/software-factory/<id>/ssh/c<12 hex of sha256(target:port)>` (short fixed name: ssh's `%C` plus its 17-char bind suffix overflowed the 108-byte limit), else state dir | same |
| Worker socket | `$XDG_RUNTIME_DIR/software-factory/<id>/worker.sock`, else state dir | same |
| Worker code | installed package | `~/.cache/software-factory/dev/<id>/code/` |

`$XDG_STATE_HOME` replaces `~/.local/state` when set. Controller and worker use different file names, so one machine can be both (e.g. target `localhost`). Hostname in the dev id keeps two dev boxes with the same path apart on a shared worker. Nothing is shared between instances.

## 8. Storage: SQLite (decision 14)

`bun:sqlite`, no new dependency. Module `src/cli/db.ts`: `openDb(path, migrations)`.

On open:
- Dir 0700 (it is the real guard); then `chmod 0600` on the db and, after the first write, on `-wal` / `-shm`.
- `PRAGMA busy_timeout = 5000` first, then `journal_mode = WAL; foreign_keys = ON; secure_delete = ON` (deleted secrets are zeroed on disk).
- WAL + busy timeout let the worker daemon and short CLI commands (`worker`, `unpair`, `ensure --adopt`) share `worker.db`.

Migrations:
- `PRAGMA user_version` = number of migrations applied. `migrations` is an ordered array of `{ up(db), fk?: false }`; never edited once shipped, only appended. Migration 1 also inserts the `identity` row, so first open cannot race.
- On open, in one `BEGIN IMMEDIATE` transaction: run `migrations[user_version..]`, then set `user_version = migrations.length`.
- Table rebuilds (SQLite's way to change a column or CHECK) set `fk: false`: `foreign_keys = OFF` before `BEGIN` (it is a no-op inside), `PRAGMA foreign_key_check` before commit, ON again after. Otherwise dropping `workers` would cascade-delete child rows.
- Prefer additive migrations (new table / nullable column).
- `user_version` > `migrations.length` (older code on a newer db): refuse to open. The worker reports it in `SF-ENSURE` as `{"error":"newer"}`; the browser shows "worker is newer, update the controller". Dev instances have their own db, so there it only hits a branch switch in one worktree.
- Times are integer Unix milliseconds. Ids are uuid v4 text. Secrets are 32-byte BLOBs. All tables `STRICT`.
- Dev deps hash (section 6) is not in the db: file `.deps-hash` in the worker code dir.

### controller.db, migration 1

```sql
CREATE TABLE identity (                  -- exactly one row, made on first open
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  controller_id TEXT    NOT NULL,          -- uuid, sent in pair/auth
  name          TEXT    NOT NULL,          -- hostname, shown on the worker
  created_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE workers (
  id          TEXT    PRIMARY KEY,         -- local uuid, used by the browser
  name        TEXT    NOT NULL UNIQUE,
  ssh_target  TEXT    NOT NULL,
  ssh_port    INTEGER CHECK (ssh_port BETWEEN 1 AND 65535),
  kind        TEXT    NOT NULL CHECK (kind IN ('installed', 'managed')),
  worker_id   TEXT    UNIQUE,              -- from `paired`; NULL until paired
  secret      BLOB    CHECK (length(secret) = 32),
  added_at    INTEGER NOT NULL,
  paired_at   INTEGER,
  CHECK ((worker_id IS NULL) = (secret IS NULL) AND (secret IS NULL) = (paired_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX workers_target ON workers (ssh_target, IFNULL(ssh_port, 0));  -- no duplicates

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;  -- JSON value
```

### worker.db, migration 1

```sql
CREATE TABLE identity (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  worker_id  TEXT    NOT NULL,             -- uuid, sent in hello/paired
  name       TEXT    NOT NULL,             -- hostname
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE controllers (
  controller_id TEXT    PRIMARY KEY,
  name          TEXT    NOT NULL,
  secret        BLOB    NOT NULL CHECK (length(secret) = 32),
  how           TEXT    NOT NULL CHECK (how IN ('code', 'ssh')),
  paired_at     INTEGER NOT NULL,
  last_seen_at  INTEGER                    -- shown by `controllers`
) STRICT;

CREATE TABLE pairing (                     -- at most one row, only while `worker` shows a code
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  salt       BLOB    NOT NULL CHECK (length(salt) = 16),
  code_hash  BLOB    NOT NULL CHECK (length(code_hash) = 32),  -- sha256(salt || code)
  expires_at INTEGER NOT NULL,
  tries_left INTEGER NOT NULL CHECK (tries_left BETWEEN 0 AND 5),
  owner_pid  INTEGER NOT NULL              -- `worker` process showing the code; row ignored if it is dead
) STRICT;

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
```

What is stored, and why:
- Pairing secret: raw on both sides. HMAC proofs need the key itself; a hash cannot sign.
- Pairing code: only a salted sha256, deleted on success, expiry or exit. Never the code.
- Re-pair of a known controller (code or `--adopt`): `INSERT ... ON CONFLICT(controller_id) DO UPDATE` replaces name, secret, how, paired_at.
- `settings`: key-value on purpose: a few UI/instance preferences, read whole, never queried or joined. Anything queried gets its own table.

Later data, without rework: new tables in later migrations on `controller.db`, e.g. `harness_sessions(id TEXT PK, worker_ref TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE, ...)` and `runs(id INTEGER PK, session_id REFERENCES harness_sessions(id), started_at, ...)` plus an index on `(worker_ref, started_at)`.
Big logs and transcripts go in files next to the db, referenced by path; the db keeps only metadata.

## 9. Browser app (minimum)

| Screen | Content |
|---|---|
| Workers list | name, SSH target, kind, status badge (offline / connecting / installing / needs pairing / connected / error), "Add worker" |
| Add worker | name, SSH target (`user@host` or ssh config alias), optional port. Discovery: later (step 7c offers ssh config hosts as suggestions) |
| Pair | shown when status is `needs pairing`: hint "run `software-factory worker` on <host>", code field, error with tries left |
| Worker detail | `system.info` card + Refresh, install progress line, last error (ssh stderr / install output), Retry now, Remove |

## 10. Build order

Each step runs and shows something. Files are new unless marked (edit).

| # | Step | Files | Visible | Parallel |
|---|---|---|---|---|
| 1 | Groundwork: extract dispatcher, instance id, state dirs, atomic 0600 JSON | `src/cli/rpc.ts`, `src/cli/state.ts`, `server.ts` (edit), `protocol.ts` (edit) | app works as before | - |
| 1b | SQLite: `openDb`, pragmas, perms, migrations, both schemas (section 8). Drop the step-1 JSON helper if nothing uses it | `src/cli/db.ts`, `src/cli/schema.ts` | db files appear with 0600 | - |
| 2 | Worker daemon: `worker serve/ensure/stop`, `ensure --adopt`, socket WS, hello/auth/ready, `system.info` | `src/cli/worker/{main,serve,ensure,auth,handlers}.ts`, `src/shared/worker-protocol.ts`, `main.ts` (edit) | `worker ensure` prints `SF-ENSURE ...` | with 3 |
| 3 | Browser UI shell: list, add form, detail; `workers.list/add/remove` on `controller.db` (no SSH yet) | `src/cli/nodes/registry.ts`, `handlers.ts` (edit), `src/web/{Workers,AddWorker,WorkerDetail}.tsx`, `App.tsx` (edit), `connection.ts` (edit) | add/remove workers, status "offline" | with 2 |
| 4 | Link: transports (local, ssh), master, probe, Bun install, code copy for installed (section 13), ensure, tunnel, WS client, backoff, `workers.status` event; local worker | `src/cli/nodes/{transport,local,ssh,link,install}.ts`, `registry.ts` (edit) | local worker "connected"; ssh target `localhost` reaches "needs pairing" (or shows ssh's error) | - |
| 5 | Pairing: `worker` command (code display), pair message, `workers.pair`, Pair screen | `worker/pair.ts`, `worker/auth.ts` (edit), `link.ts` (edit), `src/web/PairDialog.tsx` | type code, status "connected" | - |
| 6 | Proof call: `workers.call`, result validation, system info card | `registry.ts`, `connection.ts`, `WorkerDetail.tsx` (edits) | hostname, OS, uptime shown | - |
| 7a | Unpair both ways, `controllers` / `unpair` commands | `worker/main.ts`, `handlers.ts`, `WorkerDetail.tsx` (edits) | Remove button unpairs | with 7b, 7c |
| 7b | Dev sync: rsync/tar, deps, `--dev` start, auto-pair, idle exit, sweep, cleanup | `src/cli/nodes/dev-sync.ts`, `dev.ts` (edit), `worker/ensure.ts` (edit) | edit a worker handler on dev box, detail shows new `startedAt` | with 7a, 7c |
| 7c | ssh config host suggestions in Add form | `src/cli/nodes/ssh-config.ts`, `AddWorker.tsx` (edit) | dropdown of hosts | with 7a, 7b |
| 8 | Docs: CLAUDE.md commands, architecture, invariants | `CLAUDE.md` | - | after all |

Steps 4-7 can be checked by hand with `localhost` as SSH target (needs sshd + key locally). No tests (project rule).

## 11. Security

New invariants for CLAUDE.md:
- The worker never listens on a network address: Unix socket in a 0700 dir.
- No TCP on the controller-worker path (no HTTP, so no Host/Origin checks): only 0600 Unix sockets in 0700 dirs, so other local users cannot reach a worker.
- `pidAlive` treats EPERM as dead; `worker` removes its pairing row on SIGINT, SIGTERM and SIGHUP; the controller stores a pairing secret only after the worker's ready proof checks out.
- Controller and worker prove a shared 256-bit per-pair secret both ways by HMAC over fresh nonces; the secret is never sent after pairing; compares are constant time.
- Pairing is open only while `worker` shows a code; 40-bit code, stored only as a salted hash, 5 tries per code, 1 try/s, 15 min max.
- Databases are 0600 (incl. `-wal`/`-shm`) in 0700 dirs, `secure_delete` on.
- No secret on any command line, local or remote; auto-pair secrets go over SSH stdin.
- `ssh` always runs with `BatchMode=yes`; the target is validated and placed after `--`; no user input in remote commands; host key checking is never weakened.
- Bun is installed only from `https://bun.sh/install` over HTTPS, version pinned, as the SSH user; never with sudo.
- The controller validates everything a worker sends (messages and results) with Zod; `workers.call` params are validated at the controller and again at the worker.

| Threat | Answer |
|---|---|
| Other local user on the worker host | Socket and db in 0700 dirs; plus pair secret |
| Other local user on the controller host | Forwarded socket is a Unix socket in a 0700 dir (no TCP port); plus pair secret (HMAC) |
| Another person's controller on a shared account | Pairing needs the code on the worker's screen (consent; same-account file access is out of scope) |
| Stale or squatting worker listener | Worker proves the secret before the controller trusts it |
| Code brute force | 40 bits, 5 tries per code, 1 try/s |
| Network attacker | SSH encryption and host keys (user's known_hosts); install script over HTTPS |
| Compromised worker | Results validated; worker cannot call controller methods |
| ssh option or shell injection | Target regex, `--`, fixed remote commands |
| Leaked dev processes / folders | Idle exit 10 min, 7-day sweep |

## 12. Local worker (decision 19)

- The controller always has one built-in worker, `kind: "local"`, id `local`, name = hostname, listed first. It cannot be removed.
- Same code path as remote workers from the socket client on: `worker ensure --adopt` (secret on stdin), worker daemon on its Unix socket, `hello/auth/ready`, `workers.call`. Only the transport differs:

| Transport | Runs remote commands with | Socket the controller connects to | Code |
|---|---|---|---|
| `ssh` | `ssh -S <ctl> -- <target> <cmd>` | local Unix socket from `ssh -O forward -L <local.sock>:<remote.sock>` | synced (section 6 / below) |
| `local` | `sh -c <cmd>` locally, same fixed strings | the worker's own Unix socket, directly | the controller's own checkout |

- No SSH, no probe, no install, no pairing code: the controller makes the secret and auto-pairs through `ensure --adopt` stdin (`how = 'ssh'` row; local exec is the same trust as SSH exec).
- Worker instance id = the controller's instance id (files differ: `worker.db` vs `controller.db`).
- In `--dev` the local worker runs `bun --watch src/cli/main.ts worker serve` from the worktree: hot reload on one machine. The controller child restarting does not stop it; the link reconnects.
- Schema change (migration 1, not yet shipped): `kind IN ('local','installed','managed')`, `ssh_target` nullable with `CHECK ((kind = 'local') = (ssh_target IS NULL))`, `CREATE UNIQUE INDEX workers_one_local ON workers (kind) WHERE kind = 'local'`. The row is inserted on first open.

## 13. Installed worker code (open question 1, decided by the lead)

The controller copies its own code to the worker over SSH, the same way as dev sync (section 6): rsync (tar fallback) of the checkout without `.git`, `node_modules`, `dist`, into `~/.local/share/software-factory/<version>/`, then `bun install --frozen-lockfile --production` there. Bun is installed first when missing (section 3). Started as `bun <codeDir>/src/cli/main.ts worker ensure` (no `--watch`). No separate installer. Copy skipped when `<codeDir>/.complete` exists.

## 14. Implementation contract (lead)

- Worker wire protocol lives in `src/shared/worker-protocol.ts` (not `protocol.ts`): `workerMethods`, `workerEvents`, handshake schemas. Nonces 32 random bytes, base64url. Proofs: hex HMAC-SHA256. Secret in `paired`: base64url.
- Framing: one JSON object per `\n`-terminated line over a Unix stream socket (`src/cli/line-socket.ts`). A line over 1 MiB, or a first line over 1 KiB (until authed), closes the socket. A WS close code becomes a last `{type:"close", code}` line, then end. The health check is the `hello` line (ensure connects, reads it, closes).
- Messages worker -> controller: `hello {workerId, workerName, nonceW, version, instance, pid}`, `close {code}`, `paired {workerId, workerName, secret}`, `pairError {error, triesLeft}`, `ready {instance, startedAt, proof}`, `response`, `event`. Controller -> worker: `pair {code, controllerId, controllerName}`, `auth {controllerId, nonceC, proof}`, `request`.
- After `paired` the controller sends `auth` on the same socket. A worker closes sockets that are not authed after 30 s (4408), and with 4401 on wrong proof or unknown controller.
- At `needs pairing` the link keeps the SSH master and tunnel but closes the socket. `workers.pair` opens a new connection and sends `pair`.
- Worker close codes reuse `close-codes.ts`.
- Remote/local command runner interface (`nodes/transport.ts`): `run(cmd: string, stdin?: string): Promise<{code, stdout, stderr}>`, `forward(socketPath): Promise<localSocketPath>`, `close()`. `ssh.ts` and `local.ts` implement it.

## Open questions

1. ~~How `software-factory` gets onto an installed worker~~: decided, section 13.
