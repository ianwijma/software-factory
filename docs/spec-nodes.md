# Spec: controller and workers (nodes)

Input: decisions 7-12 in `docs/decisions.md`. Scope: connect, pair, and one proof call (`system.info`).
AI harnesses on workers come later. Linux and macOS only. Items marked **(proposal)** need user OK; see "Open questions".

## 1. Processes and commands

| Command | Runs on | Does |
|---|---|---|
| `software-factory` | controller | As today: serves the browser app. Also keeps one SSH link per worker in its list. |
| `software-factory --dev` | controller (dev box) | As today, plus dev sync to every worker in the list (section 5). |
| `software-factory worker ensure [--instance <id>]` | worker, run by the controller over SSH | Starts the worker daemon if not running (detached), checks it answers, prints one line `SF-ENSURE {"socket":...,"version":...,"workerId":...}`. Prefix lets us skip motd noise. |
| `software-factory worker serve [--instance <id>]` | worker | The long-lived daemon (foreground). `ensure` starts this. |
| `software-factory worker stop [--instance <id>]` | worker | Stops the daemon, removes runtime files. |
| `software-factory pair` | worker, by the user | Ensures the daemon runs, shows a code until paired, expiry or Ctrl+C. |
| `software-factory controllers` / `unpair <id\|--all>` | worker, by the user | List / remove paired controllers. |

Long-lived on a worker: exactly one `worker serve` per instance id. It keeps running when the controller disconnects (later: harnesses keep running).

| | Installed worker | Dev worker |
|---|---|---|
| Code | `software-factory` on the worker's PATH | Copied by the controller to the worker per instance |
| Instance id | `main` | `dev-<hash>` (section 6) |
| Started by | controller via `ensure` (or the user) | controller via `ensure`, run as `bun --watch` |
| Paired by | code (`pair`) | automatically over SSH (section 5) **(proposal)** |
| Lifetime | until `worker stop` / reboot | exits after 10 min with no controller connected; stopped on clean controller exit |

Engineering choices:
- Remote binary lookup: `software-factory`, else `~/.bun/bin/software-factory`; for dev: `bun`, else `~/.bun/bin/bun` (non-interactive SSH shells often lack the user PATH).
- Detach with `node:child_process` `spawn(..., { detached: true, stdio: ["ignore", log, log] }).unref()`; log to `worker.log`.

## 2. Transport (SSH)

- System `ssh` binary only. User's `~/.ssh/config`, agent and known_hosts apply as-is. We never pass `-F` or touch host key checking.
- One ControlMaster per (instance, worker), owned by the controller:
  `ssh -M -N -S <ctl> -o ControlPersist=no -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes [-p <port>] -- <target>`
- Everything else rides on it with `-S <ctl>`: `ensure`, rsync, the tunnel (`ssh -S <ctl> -O forward -L 127.0.0.1:<freeLocalPort>:<remoteSocket>`).
- Worker listener: Unix socket in a 0700 dir **(proposal, open question 1)**. The tunnel maps a local loopback port to it. Socket path comes from `ensure` output, so no port guessing.
- `BatchMode=yes`: no password or host-key prompts in our code. On failure, show ssh's stderr plus a hint ("run `ssh <target>` once in a terminal" / "set up a key").
- Link state machine (`nodes/link.ts`): `offline -> ssh -> ensure -> tunnel -> auth -> connected`. Any failure or master exit: back to `offline`, retry with backoff 1 s, 2 s ... 30 s max (+-20 % jitter), reset on success. Browser "Retry now" skips the wait.
- Controller-to-worker connection: Bun `WebSocket` client to `ws://127.0.0.1:<freeLocalPort>/ws`, Host `sf-worker`, no Origin.
- Shutdown: close sockets, `ssh -S <ctl> -O exit`.
- Target input is validated: `^[A-Za-z0-9._@\[\]:-]+$`, must not start with `-`, always after `--`. Remote commands are fixed strings plus validated instance ids; user input never reaches a remote shell.

## 3. Pairing protocol

Code: 8 chars Crockford base32 (40 bits), shown `ABCD-EFGH`. Valid while `pair` runs, max 15 min. 5 wrong tries: code is replaced by a new one (shown on screen). Max 1 try per second.

Flow:
1. User runs `software-factory pair` on the worker. It ensures the daemon, writes `pairing.json` (0600: sha256 of code, expiry), shows the code.
2. User adds the worker in the browser (name, SSH target). Controller connects (section 2). Worker says `hello` with `needsPairing` status for unknown controllers.
3. User types the code. Controller sends `{type:"pair", code, controllerId, controllerName, nonceC}`.
4. Worker checks the code (constant time on hash), makes a 256-bit `secret`, stores it, deletes `pairing.json`, replies `{type:"paired", workerId, workerName, secret}`.
5. `pair` sees its file gone and its controller listed, prints "Paired with <name>", exits.

Later connections (mutual, secret never sent again):
1. Worker: `{type:"hello", workerId, nonceW}`.
2. Controller: `{type:"auth", controllerId, nonceC, proof: HMAC(secret, "c"|nonceW|nonceC)}`.
3. Worker checks (constant time), replies `{type:"ready", instance, info, proof: HMAC(secret, "w"|nonceC|nonceW)}`.
4. Controller checks the worker proof before trusting anything. Wrong proof on either side: close 4401, status `needs pairing`.

Stored credentials **(proposal, open question 2)**:

| Side | File | Content |
|---|---|---|
| Controller | `~/.local/state/software-factory/<instance>/controller.json` | `controllerId` (uuid), `name` (hostname) |
| Controller | `.../<instance>/workers.json` | per worker: `id`, `name`, `sshTarget`, `sshPort?`, `kind`, `workerId?`, `secret?`, `addedAt`, `pairedAt?` |
| Worker | `~/.local/state/software-factory/<instance>/controllers.json` | `workerId`, per controller: `controllerId`, `name`, `secret`, `pairedAt`, `how: "code"\|"ssh"` |
| Worker | `.../<instance>/pairing.json` | only while `pair` runs |

All files 0600 in 0700 dirs, written atomically (tmp + rename). Secrets base64url.

Unpair: browser "Remove" calls `unpair` on the worker (removes its entry), then deletes the local entry. If the worker is offline, local delete only. On the worker: `software-factory unpair <id|--all>`.

What pairing adds on top of SSH:
- TCP option only: other local users on the worker host can reach a loopback port. Pairing blocks them.
- Shared login (e.g. a shared `dev` account at work): another person's controller can SSH in, but cannot use the worker without a code shown on the worker's screen. Honest limit: someone with the same Unix account can also read `controllers.json`; pairing is consent, not isolation, there.
- Mutual proof: the controller knows it talks to the worker it paired with, not a stale or squatting listener.

## 4. Wire protocol

- Same message shapes as today (`request` / `response` / `event`). New in `protocol.ts`: `workerMethods`, `workerEvents` (same Zod pattern), plus the hello/pair/auth/ready messages above.
- Dispatch is shared: extract `onMessage` logic from `server.ts` into `src/cli/rpc.ts`, generic over a method table. Used by the controller server and the worker server.
- New browser methods (controller): `workers.list`, `workers.add`, `workers.pair {id, code}`, `workers.remove {id}`, `workers.retry {id}`, `workers.call {id, method, params}`.
- `workers.call`: controller checks `method` is in `workerMethods` and validates `params`, forwards, then validates the worker's result with the result schema (the worker is a separate trust domain). Worker validates params again.
- Web: `connection.worker(id).request("system.info", {})`, typed from `workerMethods`.
- Events back: `workers.status {id, status, error?}` and `worker.event {id, name, data}` (controller wraps each worker event).
- Proof method `system.info`: `hostname, platform, release, arch, uptimeSec, bunVersion, appVersion, instance, startedAt`.

## 5. Dev mode across machines

- In a dev instance every worker in the list is `kind: "managed"`: the controller pushes its own code there. An installed controller uses `kind: "installed"`.
- Code location on the worker: `~/.cache/software-factory/dev/<instance>/code/`.
- Copy: `rsync -az --delete --exclude .git --exclude node_modules --exclude dist -e "ssh -S <ctl>" <worktree>/ <target>:<codeDir>/`.
- Fallback if rsync is missing (either side): `tar -cz` piped to `ssh -S <ctl> -- <target> <fixed extract cmd>` into `code.new`, then swap with `code`.
- Trigger: `fs.watch` on `src/`, `package.json`, `bun.lock`; debounce 300 ms; full rsync (it diffs itself). Also on every link (re)connect, before `ensure`.
- Deps: if the hash of `package.json` + `bun.lock` changed since last sync, run `bun install --frozen-lockfile` in the code dir before restart.
- Start: `ensure --dev` runs `bun --watch src/cli/main.ts worker serve --instance <id>`. Synced files trigger the restart; the controller link reconnects; new `instance` in `ready` means "restarted".
- Auto-pair **(proposal, open question 3)**: the controller makes the secret and sends it on `ensure --adopt`'s stdin (never argv). `ensure` writes it to `controllers.json` with `how: "ssh"`. Sound because anyone able to run commands as that user over SSH could write that file anyway.
- Cleanup on clean stop: `worker stop --instance <id>` per worker, then `-O exit`. Code dir is kept for a fast next start.
- Crash or no clean stop: dev worker exits after 10 min with no controller.
- Stale folders: each sync touches `<codeDir>/../last-used`. Every `ensure` removes `dev/*` dirs whose worker is not running and `last-used` is older than 7 days.

## 6. Instance identity

| Item | Installed | Dev (per worktree) |
|---|---|---|
| Instance id | `main` | `dev-` + first 10 hex of sha256(controller hostname + ":" + worktree realpath) |
| Browser port | free port / `--port` | stable per checkout (existing `stablePort`) |
| Browser token | per run (existing) | per run (existing) |
| Controller state | `~/.local/state/software-factory/main/` | `~/.local/state/software-factory/<id>/` |
| SSH control sockets | `$XDG_RUNTIME_DIR/software-factory/<id>/ssh/%C` (short path, 108-byte limit), else state dir | same |
| Worker state | `~/.local/state/software-factory/main/` | `~/.local/state/software-factory/<id>/` |
| Worker socket | `$XDG_RUNTIME_DIR/software-factory/<id>/worker.sock`, else state dir | same |
| Worker code | installed package | `~/.cache/software-factory/dev/<id>/code/` |

Hostname in the dev id keeps two dev boxes with the same path apart on a shared worker. Nothing is shared between instances, so they cannot disturb each other.

## 7. Browser app (minimum)

| Screen | Content |
|---|---|
| Workers list | name, SSH target, kind, status badge (offline / connecting / needs pairing / connected / error), "Add worker" |
| Add worker | name, SSH target (`user@host` or ssh config alias), optional port. Discovery: later (step 7 offers ssh config hosts as suggestions) |
| Pair | shown when status is `needs pairing`: hint "run `software-factory pair` on <host>", code field, error with tries left |
| Worker detail | `system.info` card + Refresh, last error (ssh stderr), Retry now, Remove |

## 8. Storage **(proposal)**

JSON files as in section 3 and 6. No database: a few dozen rows, read whole at start, written on change. Versioned with `"version": 1`.

## 9. Build order

Each step runs and shows something. Files are new unless marked (edit).

| # | Step | Files | Visible | Parallel |
|---|---|---|---|---|
| 1 | Groundwork: extract dispatcher, instance id, state dirs, atomic 0600 JSON | `src/cli/rpc.ts`, `src/cli/state.ts`, `server.ts` (edit), `protocol.ts` (edit) | app works as before | - |
| 2 | Worker daemon: `worker serve/ensure/stop`, socket WS, hello/auth/ready, `system.info` | `src/cli/worker/{main,serve,ensure,auth,handlers}.ts`, `main.ts` (edit) | `worker ensure` prints `SF-ENSURE ...` | with 3 |
| 3 | Browser UI shell: list, add form, detail; `workers.list/add/remove` on `workers.json` (no SSH yet) | `src/cli/nodes/registry.ts`, `handlers.ts` (edit), `src/web/{Workers,AddWorker,WorkerDetail}.tsx`, `App.tsx` (edit), `connection.ts` (edit) | add/remove workers, status "offline" | with 2 |
| 4 | SSH link: master, ensure, tunnel, WS client, backoff, `workers.status` event | `src/cli/nodes/{ssh,link}.ts`, `registry.ts` (edit) | test with target `localhost`: status reaches "needs pairing" | - |
| 5 | Pairing: `pair` command, pair message, `workers.pair`, Pair screen | `worker/pair.ts`, `worker/auth.ts` (edit), `link.ts` (edit), `src/web/PairDialog.tsx` | type code, status "connected" | - |
| 6 | Proof call: `workers.call`, result validation, system info card | `registry.ts`, `connection.ts`, `WorkerDetail.tsx` (edits) | hostname, OS, uptime shown | - |
| 7a | Unpair both ways, `controllers` / `unpair` commands | `worker/main.ts`, `handlers.ts`, `WorkerDetail.tsx` (edits) | Remove button unpairs | with 7b, 7c |
| 7b | Dev sync: rsync/tar, deps, `--dev` start, auto-pair, idle exit, sweep, cleanup | `src/cli/nodes/dev-sync.ts`, `dev.ts` (edit), `worker/ensure.ts` (edit) | edit a worker handler on dev box, detail shows new `startedAt` | with 7a, 7c |
| 7c | ssh config host suggestions in Add form | `src/cli/nodes/ssh-config.ts`, `AddWorker.tsx` (edit) | dropdown of hosts | with 7a, 7b |
| 8 | Docs: CLAUDE.md commands, architecture, invariants; decisions rows | `CLAUDE.md`, `docs/decisions.md` | - | after all |

Steps 4-7 can be checked by hand with `localhost` as SSH target (needs sshd + key locally). No tests (project rule).

## 10. Security

New invariants for CLAUDE.md:
- The worker never listens on a network address: Unix socket in a 0700 dir (or 127.0.0.1 if TCP is chosen).
- Worker WS rejects any request with an `Origin` header and any Host other than `sf-worker`.
- Controller and worker prove a shared 256-bit per-pair secret both ways by HMAC over fresh nonces; the secret is never sent after pairing; compares are constant time.
- Pairing is open only while `pair` runs; 40-bit code, stored only as a hash, 5 tries per code, 1 try/s, 15 min max.
- Credential files are 0600 in 0700 dirs, written atomically.
- No secret on any command line, local or remote; auto-pair secrets go over SSH stdin.
- `ssh` always runs with `BatchMode=yes`; the target is validated and placed after `--`; no user input in remote commands; host key checking is never weakened.
- The controller validates everything a worker sends (messages and results) with Zod; `workers.call` params are validated at the controller and again at the worker.

Threats considered:

| Threat | Answer |
|---|---|
| Other local user on the worker host | Socket in 0700 dir; plus pair secret |
| Other local user on the controller host (forwarded loopback port) | Needs the pair secret (HMAC) |
| Another person's controller on a shared account | Pairing needs the code on the worker's screen (consent; same-account file access is out of scope) |
| Stale or squatting worker listener | Worker proves the secret before the controller trusts it |
| Code brute force | 40 bits, 5 tries per code, 1 try/s |
| Network attacker | SSH encryption and host keys (user's known_hosts) |
| Compromised worker | Results validated; worker cannot call controller methods |
| ssh option or shell injection | Target regex, `--`, fixed remote commands |
| Leaked dev processes / folders | Idle exit 10 min, 7-day sweep |

## Open questions

1. Worker listener: **Unix socket in a 0700 dir** (rec) / 127.0.0.1 TCP port. Socket blocks other local users by file permissions and removes port guessing; OpenSSH forwards to it with `-L port:/path`.
2. Storage: **JSON files, 0600, under `~/.local/state/software-factory/<instance>/`** (rec) / SQLite / secrets in OS keychain. Tiny data, same protection as SSH keys, no new dependency.
3. Dev workers: **auto-pair over SSH when the controller launched them** (rec) / always type a code. Same trust as SSH access itself; avoids a code per worktree.
4. Installed worker start: **controller starts it on demand over SSH, it keeps running** (rec) / systemd user service / user starts it by hand. Zero setup; a service can come later.
5. SSH auth: **keys or agent only, fail with a hint on password or unknown host key** (rec) / password prompt in the browser. Keeps passwords out of our code.
6. Bun on workers: **user installs Bun (clear error if missing)** (rec) / controller installs Bun / ship a `bun build --compile` binary. Smallest build now.
