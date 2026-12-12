# Decisions

Append only. Newest at the bottom.

| # | Date | Decision | Written into |
| --- | --- | --- | --- |
| 1 | 2026-12-12 | CLI is TypeScript on Bun. | `package.json`, `src/cli/` |
| 2 | 2026-12-12 | Browser app is React + Vite. | `src/web/`, `vite.config.ts` |
| 3 | 2026-12-12 | CLI and browser talk over a WebSocket. | `src/shared/protocol.ts`, `src/cli/server.ts` |
| 4 | 2026-12-12 | The CLI keeps running when the browser tab closes; Ctrl+C stops it. | `src/cli/main.ts` |
| 7 | 2026-12-12 | Multi-machine from day one: one controller (serves the browser app) and many workers. The controller runs on the user's side; workers run on other machines (later with AI harnesses). | `docs/spec-nodes.md` |
| 8 | 2026-12-12 | Controller reaches a worker through an SSH tunnel (works at home, over Tailscale and at SSH-only work). Other connection types may follow. | `docs/spec-nodes.md` |
| 9 | 2026-12-12 | Pairing is still required on top of SSH: `software-factory pair` on the worker shows a code while it runs; in the browser app the user enters the machine's SSH details (or discovery finds it), then enters the code. | `docs/spec-nodes.md` |
| 10 | 2026-12-12 | Parallel agent threads: one fully separate instance per git worktree (own controller, port, secret, and own code copy and worker process on each remote machine). | `docs/spec-nodes.md` |
| 11 | 2026-12-12 | Dev code sync: the controller copies changed files to workers over SSH; the worker restarts itself. | `docs/spec-nodes.md` |
| 12 | 2026-12-12 | Viewing the dev box's browser app from another machine: SSH tunnel; the app stays loopback-only. | `src/cli/dev.ts`, `src/cli/main.ts` |
| 13 | 2026-12-12 | A worker listens on a Unix socket in a folder only the user can open, not on a TCP port. | `docs/spec-nodes.md` |
| 14 | 2026-12-12 | Saved data (workers, pairing keys) lives in a SQLite database, not JSON files. Schema still to be confirmed. | `docs/spec-nodes.md` |
| 15 | 2026-12-12 | Dev workers started by the controller over SSH are paired automatically; installed workers need the pairing code. | `docs/spec-nodes.md` |
| 16 | 2026-12-12 | The controller starts a paired worker over SSH when needed; no service on the worker machine. | `docs/spec-nodes.md` |
| 17 | 2026-12-12 | SSH login uses keys or the agent only; the tool never handles SSH passwords. | `docs/spec-nodes.md` |
| 18 | 2026-12-12 | Tools missing on a worker (for example Bun) are installed by the tool itself, automatically. | `docs/spec-nodes.md` |
| 19 | 2026-12-12 | Other machines are optional. The tool must work fully on one machine, with hot reload. Lead's choice of how: the controller always has a built-in local worker that uses the same code path as remote workers, without SSH or pairing. | `docs/spec-nodes.md` |
| 6 | 2026-12-12 | No tests by default; only end-to-end tests are allowed. The existing server and opener tests were deleted. | `CLAUDE.md` |
| 5 | 2026-12-12 | Request validation: everything the browser sends is checked at runtime with Zod schemas in the shared protocol file; types are derived from the schemas. | `src/shared/protocol.ts`, `src/cli/server.ts` |
| 20 | 2026-12-12 | An installed worker gets the tool the same way as a dev worker: the controller copies its own code over SSH (and installs Bun when missing). No separate installer. Lead's choice. | `docs/spec-nodes.md` |
| 21 | 2026-12-12 | Local worker: runs commands with `sh -c` and reaches its Unix socket through an in-process loopback proxy, so everything after the transport is the remote code path. Auto-paired like a dev worker. Lead's choice. | `docs/spec-nodes.md` |
| 22 | 2026-12-12 | Worker wire protocol in its own file `src/shared/worker-protocol.ts`. Lead's choice. | `docs/spec-nodes.md` |
| 23 | 2026-12-12 | `software-factory` always starts a controller plus a linked local worker (normal and dev). `software-factory worker` starts only a worker; while unpaired it shows a pairing code and keeps running. No separate `pair` command. Dev workers are still copied, started and paired automatically. User decision. | `docs/spec-nodes.md` |
| 24 | 2026-12-12 | `software-factory worker` runs the daemon detached (survives logout) and stays in the foreground only to show the code; `--new-code` pairs an extra controller. Lead's choice. | `docs/spec-nodes.md` |
| 25 | 2026-12-12 | Controller-worker link is newline-delimited JSON over Unix sockets end to end (ssh forwards a local Unix socket); no TCP port, so other local users cannot reach a worker. Lead's choice, after security review. | docs/spec-nodes.md, src/cli/worker/serve.ts |
| 26 | 2026-12-12 | Dev-only hook `SOFTWARE_FACTORY_DEV_FAKE_HOME` (dev child only): targets `fake-installed` / `fake-managed` run the full remote pipeline through the local transport under another HOME, so everything up to the SSH boundary can be proven on one machine. Lead's choice. | `src/cli/nodes/registry.ts` |
| 27 | 2026-12-12 | In normal mode the local worker keeps running after the controller exits (like remote workers); in dev, a clean stop stops all workers. Lead's choice, open for the user. Superseded by 28. | `src/cli/nodes/link.ts`, `src/cli/dev.ts` |
| 28 | 2026-12-12 | Ctrl+C stops the local worker too; nothing is left running in the background. A local worker the user started separately (`software-factory worker`) is left running (the controller stops it only if its own `ensure` started it). User decision. | `src/cli/nodes/registry.ts`, `src/cli/nodes/link.ts`, `src/cli/dev.ts` |
| 29 | 2026-12-12 | Pairing and worker management are also available from the console (`add`, `workers`, `remove`), so an agent can pair a worker without the browser. User request. | `src/cli/console.ts`, `src/cli/control.ts`, `docs/spec-nodes.md` |
| 30 | 2026-12-12 | `add --dev` writes the machine to the shared dev-workers list and `remove --dev` takes it off, so every new worktree connects it automatically. User decision. | `src/cli/nodes/dev-list.ts`, `src/cli/nodes/registry.ts`, `CLAUDE.md` |
| 31 | 2026-12-12 | `--tailnet`: the app can be opened from the user's other Tailscale machines by link, with nothing to run there. `tailscale serve` (HTTPS, tailnet only, same port) forwards to the app, which still binds 127.0.0.1; the token is still required. User decision (link instead of SSH tunnel); mechanism is the lead's choice. | `src/cli/tailnet.ts`, `src/cli/dev.ts`, `src/cli/main.ts` |
| 32 | 2026-12-12 | Logo: a gear between code brackets. `public/favicon.svg` (dark background) is the browser tab icon and the project icon in T3 Code (found by its file name); `public/logo.svg` is the same mark without a background. Vite's `publicDir` is the repo-root `public/`. User request; file layout is the lead's choice. | `public/`, `vite.config.ts`, `src/web/index.html` |
| 33 | 2026-12-13 | App navigation shell (wireframe only, visual design still open): a ribbon on the far left (logo at the top, a divider, one icon per area, gear for Settings at the bottom), then the area menu (area name at the top, items with icon and name), then the content. Settings works like any other area. Ribbon shows icons only, the name on hover (V-A). The menu collapses to icons with a button next to the area name (V-C). On a narrow window the menu starts collapsed by itself. User decision. | `docs/wireframes/app-navigation.html` |
| 34 | 2026-12-13 | Correction to 33: the ribbon (icons only or with names), the collapse button position and the narrow-window behaviour were answered before the user had seen the mock-ups, so they are not decided yet. The three-column layout itself stands. | `docs/wireframes/app-navigation.html` |
| 35 | 2026-12-13 | The app must work on 4K, 1080p, tablet and phone (the control plane may become a phone app). Phone navigation is flow A: one screen with the ribbon on the left and the area menu filling the rest; tapping an item opens the content full screen; back returns to the menu. User decision. | `docs/wireframes/app-navigation.html` |
| 36 | 2026-12-13 | Every page has a content bar at the top of the content. Desktop: page name on the left, page actions supplied by the content on the right. Phone: back button, page name, and on the right one button that opens the page actions as a menu. User decision; details (overflow, dropdown or sheet) still open. | `docs/wireframes/app-navigation.html` |
