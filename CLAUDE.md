# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

A CLI that opens the default browser on a local web app and keeps a secure WebSocket connection to it.
It is the base the rest of the tool is built on.

## Priorities: ship results, few tests

- Spend the effort on working features. Shipping fast comes first; tests must not slow it down.
- Default: write no tests at all. Skipping tests is the preferred outcome.
- Never write unit or component tests. If a test is really needed, it must be an end-to-end test that exercises the whole thing (CLI + server + browser app). That is the only kind allowed.
- Keep CI fast. If a CI run takes more than about 10 minutes, tell the user and suggest how to make it faster.

## Decide the "how" yourself

- The user cares about what the tool does, not how it is built. Technical choices (transport, storage layout, sync method, file locations, libraries, tooling) are yours: pick the logical, easy option and build it. If it turns out wrong, we iterate.
- Only ask about things the user will notice or must live with: what a feature does, how it looks and behaves, anything costly or hard to undo.
- Note the choices you made in `docs/decisions.md` and mention them in one line; do not turn them into questions.

## Finishing a task

Do these in order, without being asked:

1. Commit and push the changes to the branch we are on. No need to ask first.
2. Ask the user every open question and every decision that still needs confirming (question modal, one per item). The task is not done until these are answered.
3. End with a list of all PRs for the work, each with its link.

## Commands

| Command | Does |
|---|---|
| `bun run dev` | Dev supervisor (`--dev`): Vite hot reload; CLI restarts on code changes, the tab reloads itself |
| `bun run build` | `vite build` into `dist/web` (required before `start`) |
| `bun run start` | Run the CLI against `dist/web` |
| `bun run typecheck` | `tsc --noEmit` |
| `software-factory` | Controller + browser app. Always also starts and links a built-in local worker; Ctrl+C / SIGTERM stops that worker too (not one the user started with `worker`) |
| `software-factory worker [--new-code] [--json]` | User-facing, on a worker machine. Starts the daemon detached; while unpaired shows a pairing code and waits. `--new-code` pairs another controller; `--json` prints one JSON object per line (read `"event":"code"`) |
| `software-factory add <ssh-target> [--code - \| --code <code>] [--name n]` | Controller side, no browser: adds, prepares and pairs a worker (agents: code on stdin with `--code -`, never on the command line). Exit 0 paired+connected, 2 needs pairing, 1 error |
| `software-factory workers [--json]` / `remove <name-or-target>` | Lists / unpairs and removes workers. All three (and `--dev`) use the running controller via `control.sock`, else act on the database and exit |
| `software-factory controllers` | Lists the controllers paired with this worker |
| `software-factory unpair <id\|--all>` | Removes paired controllers |
| `worker serve\|ensure\|stop` | Internal (controller runs them, over SSH or locally). `serve` = daemon, `ensure` = start it and print `SF-ENSURE {...}` (`--adopt`: secret on stdin), `stop` = stop it |

- There are no tests (see Priorities).
- CLI flags (`src/cli/main.ts`): `--dev`, `--no-open` (print link only), `--port <n>` (integer 0-65535, default: free port; in dev it is the browser-facing Vite port), `--tailnet`, `-h/--help`
- `--tailnet` (decision 31, `src/cli/tailnet.ts`): runs `tailscale serve --bg --https=<port>` to the app and prints a second link `https://<machine>.<tailnet>.ts.net:<port>/#token=...` for the user's other Tailscale machines; turned off again on Ctrl+C. Its origin and host are added to the allowlists (and to Vite's `allowedHosts` in dev). Day to day: `bun run dev -- --no-open --tailnet`. One-time manual step: enable Serve/HTTPS for the tailnet (the error prints the link).
- Remote use (decision 12): the app stays on 127.0.0.1. Inside an SSH session (`SSH_CONNECTION`) no browser is opened and the `ssh -N -L <port>:127.0.0.1:<port> user@host` command for the user's own machine is printed (`remoteHint` in `dev.ts`). Same port on both ends, because of the Host allowlist.

## Architecture

- `src/cli`: Bun CLI. `main.ts` starts `server.ts` (HTTP + `/ws`), opens the browser, handles shutdown. `handlers.ts` implements the methods.
- `src/cli/rpc.ts`: shared request handling (known method, Zod params, handler, response), generic over a method table. `server.ts` uses it for the browser link; the controller-to-worker link will too.
- `src/cli/console.ts` (`add`/`workers`/`remove`) and `src/cli/control.ts` (the controller's `control.sock` server and client): console worker management on the same registry code as the browser.
- `src/cli/state.ts`: instance id (`main`, or `dev-` + 10 hex of sha256(hostname:checkout realpath) with `--dev`) and the per-instance state folder `$XDG_STATE_HOME` (default `~/.local/state`)`/software-factory/<id>/`, mode 0700, made at start. Holds `controller.db` and `worker.db`.
- `src/web`: React app (Vite root). `connection.ts` is the single WebSocket client; UI calls `connection.request(...)`.
- `src/shared/protocol.ts`: wire types imported by both sides, so a protocol change type-checks both ends.
- `src/shared/worker-protocol.ts`: controller-worker wire types (methods, events, handshake).
- `src/cli/line-socket.ts`: NDJSON framing over Unix sockets (1 MiB line cap).
- `src/cli/db.ts` + `schema.ts`: SQLite (`controller.db`, `worker.db`). Migrations are append-only; never edit a shipped one.
- `src/cli/nodes` (controller side):

| File | Role |
|---|---|
| `registry.ts` | Worker list, `workers.*` handlers, target validation |
| `link.ts` | Per-worker link state machine (connect, pair, reconnect) |
| `worker-socket.ts` | Socket client, handshake, Zod checks of worker messages |
| `ssh.ts`, `local.ts`, `transport.ts` | Transports `ssh` and `local` behind one interface |
| `install.ts` | Installs Bun on a worker when missing |
| `sync.ts`, `dev-watch.ts`, `dev-list.ts` | Copy code to a worker; watch `src`, `package.json`, `bun.lock` for dev sync; the user's list of dev machines |
| `ssh-config.ts` | Read-only host suggestions from `~/.ssh/config` |

- `src/cli/worker` (worker side): `serve.ts` daemon, `ensure.ts` start/health check, `pair.ts` pairing code UI, `controllers.ts` controllers/unpair, `auth.ts` HMAC + code hash, `handlers.ts` methods, `sweep.ts` old dev folders, `main.ts` subcommands.
- Dev-only hook `SOFTWARE_FACTORY_DEV_FAKE_HOME=<abs dir>`: a worker with target `fake-installed` or `fake-managed` runs through the local transport with that HOME (dev child only, `registry.ts`). It exists so installed/managed flows can be tried on one machine without SSH.

Modes:
- Production: Bun serves `dist/web` (static files, SPA fallback for extensionless paths) and `/ws` on one port.
- Dev: `--dev` runs the supervisor in `dev.ts`. It owns the token, a random CLI port, Vite on a stable port per checkout (hash of the repo path into 4000-4999, next free one if taken, or `--port`), the single browser tab and the link. Vite runs as a child on Node (`node` must be on PATH; under Bun, Vite's `/ws` proxy and HMR socket break); `vite.config.ts` proxies `/ws` to the CLI port (`SOFTWARE_FACTORY_CLI_PORT`). The CLI runs as a child `bun --watch main.ts --dev-child` (internal flag) and restarts on any code change. Each `ready` carries a per-start `instance` id; `connection.ts` reloads the page when it changes.

Add a method:
1. `protocol.ts`: add it to `methods` as a `params` (use `z.strictObject`) and a `result` Zod schema. Types are derived; never write them by hand.
2. `handlers.ts`: add the handler (the `Handlers` type forces one per method). The server already validates `params` against the schema before calling it.
3. Web: `connection.request("name", params)`.

Add a worker method:
1. `worker-protocol.ts`: add it to `workerMethods` (`z.strictObject` params + result).
2. `worker/handlers.ts`: add the handler.
3. Web: `connection.worker(id).request("name", params)`.

Add an event: add its data schema to `events` in `protocol.ts`, push it with `server.broadcast`, and handle it in `Connection.receive` in `connection.ts`.

Everything the browser sends is validated in `server.ts` `onMessage` (message shape, then params); the browser does not validate server messages.

## Dev across machines

Hot reload on a remote machine (checked with a real second machine, see spec section 6). From a fresh worktree:
- One time per user: `software-factory add <target> --dev` (an SSH alias from `~/.ssh/config` works; or "Add worker" in a dev instance's browser app). It also writes the target once to `~/.config/software-factory/dev-workers` (0600, folder 0700; `dev-list.ts`). `remove <name> --dev` (or Remove in a dev instance) takes it off. Normal-mode add/remove never touch the list. Hand edits to the file (one target per line, `#` comments) still work.
- In the worktree: `bun install`, then `bun run dev -- --no-open`. Every target in the list is added to this worktree's instance, copied (rsync, tar fallback), paired and started by itself; Bun is installed on the machine when missing.
- `workers --dev` / `remove <name> --dev` use the running dev controller.
- Edits: worker code restarts the remote worker only; `src/web` hot updates the open page only; controller code restarts the controller (page reloads, machines reconnect without a code, nothing is re-installed); `src/shared`, `package.json` and `bun.lock` restart everything and install dependencies on the machine when the hash changed. A syntax error shows as "Error ... retrying" with the line in the worker's page and heals on the next save.
- Keep `main.ts` free of static imports of controller modules (`registry`, `server`, ...): the workers run from the same entry file under `bun --watch`, and every module it loads restarts them.
- Ctrl+C on the supervisor stops the local and the remote dev worker. What stays on the machine, per instance: `~/.cache/software-factory/dev/<id>` (code, ~1 MB-17 MB), `~/.local/state/software-factory/<id>/worker.db`, `$XDG_RUNTIME_DIR/software-factory/<id>/worker.log`. A later `ensure` (any instance) deletes the ones idle for 7 days.
- Measured (dev box under load average 30-50): save to visible on the remote page, median 3.5 s (best 1.9 s; 3 of 10 runs took 15-37 s while the dev box was starved); controller edit to reconnected 2.7 s; fresh worktree to connected remote worker 1 s (11 s when Bun packages must be installed there first); Ctrl+C to nothing left about 8 s.

Manual steps (not automatic):
- SSH key or agent login to the machine, and its host key accepted once (`ssh <target>` in a terminal). Passwords are never used.
- Adding the machine once with `add <target> --dev` (it writes the `dev-workers` list). Remove it with `remove <target> --dev`.
- `curl` and `unzip` (or BusyBox `unzip`) on the machine when Bun is not installed there; only a person with sudo can add them.
- Viewing the app from another machine: run the printed `ssh -N -L <port>:127.0.0.1:<port>` yourself, and open the link there.
- `remove` leaves that machine's dev worker running until its 10 minute idle exit.
- After a controller or shared edit the page reloads and returns to the worker list.

## Security invariants (do not break)

- Server binds to `127.0.0.1` only. `--tailnet` does not change that: Tailscale proxies to loopback, tailnet devices only, never `tailscale funnel`.
- A fresh 256-bit token is made per run (`createToken`), compared in constant time (`tokenMatches`).
- The token is printed in the URL fragment (`/#token=...`). `connection.ts` moves it to `sessionStorage` and strips it from the address bar.
- The token is never on a command line (`ps`). `open-browser.ts` opens a `file://` redirect page (mode 0600, in a 0700 `mkdtemp` dir) that does `location.replace(url)`. It is deleted as soon as the first tab authenticates (`onClientCount` in `main.ts`), after 30 s, and on shutdown. Measured: the default Snap Firefox can open it from the OS temp dir.
- In dev the supervisor passes token, port and Vite origin to the CLI child by environment variables (`DEV_ENV`), never argv. Only `--dev-child` reads them; normal runs ignore them.
- The token is sent as the first WebSocket message (`{type:"auth"}`), never in a URL or header. A wrong token or any other first message closes with `CLOSE_UNAUTHORIZED` (4401); the client then deletes its stored token. Only 4401 does that.
- Sockets that do not authenticate within `authTimeoutMs` (default 5000) close with `CLOSE_AUTH_TIMEOUT` (4408). Bad JSON or a first message over 1 KiB closes with `CLOSE_BAD_MESSAGE` (4400). The client reconnects on both.
- At most 16 unauthenticated sockets at once; more get 503 on upgrade.
- Host is checked first, a null byte in the path is a 400, and `development: false` plus an `error` handler give a bare 500.
- `/ws` checks the `Origin` header against an allowlist (browsers do not apply CORS to WebSockets).
- Every request checks the `Host` header against an allowlist (DNS rebinding). Origins added via `allowOrigin` add their host too.
- Static responses carry CSP, X-Frame-Options, nosniff, no-referrer, COOP/CORP same-origin, Permissions-Policy and `no-store`, all from `securityHeaders` in `src/cli/security.ts`.
- Static file paths are resolved and must stay inside `webDir`.
- WebSocket payloads are capped at 1 MiB.

Controller-worker link:
- Unix sockets only (0600, in 0700 dirs); no TCP, so no other local user can reach a worker (`Bun.listen({unix})` in `worker/serve.ts`).
- Both sides prove a per-pair 256-bit secret by HMAC over fresh nonces, constant time; the secret is not sent after pairing. The controller stores it only after the worker's `ready` proof checks out.
- `control.sock` (console commands to a running controller) is a Unix socket in the 0700 state folder, limited to `workers.list|add|pair|remove|retry`. The pairing code never goes on a command line: `--code -` (stdin) or the environment.
- Pairing is open only while `worker` shows a code: stored as a salted hash, 5 tries, 1 try/s, 15 min.
- Databases are 0600 (with `-wal`/`-shm`) in 0700 dirs, `secure_delete` on.
- No secret on any command line; adopt sends it over stdin.
- `ssh` runs with `BatchMode=yes`, validated target after `--`, fixed remote commands, no `-F`, host key checking never weakened.
- Bun is installed only from `https://bun.sh/install`, version pinned, as the SSH user, never with sudo.
- The controller validates every worker message and result with Zod; `workers.call` params are checked at the controller and again at the worker.
