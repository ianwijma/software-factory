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

- There are no tests (see Priorities).
- CLI flags (`src/cli/main.ts`): `--dev`, `--no-open` (print link only), `--port <n>` (integer 0-65535, default: free port; in dev it is the browser-facing Vite port), `-h/--help`
- Remote use (decision 12): the app stays on 127.0.0.1. Inside an SSH session (`SSH_CONNECTION`) no browser is opened and the `ssh -N -L <port>:127.0.0.1:<port> user@host` command for the user's own machine is printed (`remoteHint` in `dev.ts`). Same port on both ends, because of the Host allowlist.

## Architecture

- `src/cli`: Bun CLI. `main.ts` starts `server.ts` (HTTP + `/ws`), opens the browser, handles shutdown. `handlers.ts` implements the methods.
- `src/cli/rpc.ts`: shared request handling (known method, Zod params, handler, response), generic over a method table. `server.ts` uses it for the browser link; the controller-to-worker link will too.
- `src/cli/state.ts`: instance id (`main`, or `dev-` + 10 hex of sha256(hostname:checkout realpath) with `--dev`) and the per-instance state folder `$XDG_STATE_HOME` (default `~/.local/state`)`/software-factory/<id>/`, mode 0700, made at start. Nothing is stored in it yet.
- `src/web`: React app (Vite root). `connection.ts` is the single WebSocket client; UI calls `connection.request(...)`.
- `src/shared/protocol.ts`: wire types imported by both sides, so a protocol change type-checks both ends.

Modes:
- Production: Bun serves `dist/web` (static files, SPA fallback for extensionless paths) and `/ws` on one port.
- Dev: `--dev` runs the supervisor in `dev.ts`. It owns the token, a random CLI port, Vite on a stable port per checkout (hash of the repo path into 4000-4999, next free one if taken, or `--port`), the single browser tab and the link. Vite runs as a child on Node (`node` must be on PATH; under Bun, Vite's `/ws` proxy and HMR socket break); `vite.config.ts` proxies `/ws` to the CLI port (`SOFTWARE_FACTORY_CLI_PORT`). The CLI runs as a child `bun --watch main.ts --dev-child` (internal flag) and restarts on any code change. Each `ready` carries a per-start `instance` id; `connection.ts` reloads the page when it changes.

Add a method:
1. `protocol.ts`: add it to `methods` as a `params` (use `z.strictObject`) and a `result` Zod schema. Types are derived; never write them by hand.
2. `handlers.ts`: add the handler (the `Handlers` type forces one per method). The server already validates `params` against the schema before calling it.
3. Web: `connection.request("name", params)`.

Add an event: add its data schema to `events` in `protocol.ts`, push it with `server.broadcast`, and handle it in `Connection.receive` in `connection.ts`.

Everything the browser sends is validated in `server.ts` `onMessage` (message shape, then params); the browser does not validate server messages.

## Security invariants (do not break)

- Server binds to `127.0.0.1` only.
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
