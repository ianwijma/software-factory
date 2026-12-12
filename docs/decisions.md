# Decisions

Append only. Newest at the bottom.

| # | Date | Decision | Written into |
| --- | --- | --- | --- |
| 1 | 2026-12-12 | CLI is TypeScript on Bun. | `package.json`, `src/cli/` |
| 2 | 2026-12-12 | Browser app is React + Vite. | `src/web/`, `vite.config.ts` |
| 3 | 2026-12-12 | CLI and browser talk over a WebSocket. | `src/shared/protocol.ts`, `src/cli/server.ts` |
| 4 | 2026-12-12 | The CLI keeps running when the browser tab closes; Ctrl+C stops it. | `src/cli/main.ts` |
| 6 | 2026-12-12 | No tests by default; only end-to-end tests are allowed. The existing server and opener tests were deleted. | `CLAUDE.md` |
| 5 | 2026-12-12 | Request validation: everything the browser sends is checked at runtime with Zod schemas in the shared protocol file; types are derived from the schemas. | `src/shared/protocol.ts`, `src/cli/server.ts` |
