#!/usr/bin/env bun
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import packageJson from "../../package.json" with { type: "json" };
import { openBrowser } from "./open-browser.ts";
import { startServer } from "./server.ts";

/** How long to wait for the opened browser to authenticate before printing a hint. */
const BROWSER_CONNECT_HINT_MS = 10_000;

const HELP =`software-factory ${packageJson.version}

Usage: software-factory [options]

  --dev         Serve the web app through Vite with hot reload
  --no-open     Do not open the browser, only print the link
  --port <n>    Port to listen on (default: a free port)
  -h, --help    Show this help
`;

const { values } = parseArgs({
  options: {
    dev: { type: "boolean", default: false },
    "no-open": { type: "boolean", default: false },
    port: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

let port = 0;
if (values.port !== undefined) {
  port = /^\d{1,5}$/.test(values.port) ? Number(values.port) : -1;
  if (port > 65535 || port < 0) {
    console.error(`Invalid --port "${values.port}": use a whole number from 0 to 65535.`);
    process.exit(1);
  }
}

const webDir = resolve(import.meta.dir, "../../dist/web");
if (!values.dev && !(await Bun.file(resolve(webDir, "index.html")).exists())) {
  console.error("The web app is not built yet. Run `bun run build`, or start with --dev.");
  process.exit(1);
}

// Set once a browser tab has authenticated: the redirect file is no longer needed.
let connected = false;
let opened: Awaited<ReturnType<typeof openBrowser>>;

const server = startServer({
  webDir: values.dev ? undefined : webDir,
  port,
  info: { version: packageJson.version, pid: process.pid, cwd: process.cwd() },
  onClientCount(count) {
    if (count === 0) return;
    connected = true;
    void opened?.cleanup().catch(() => {});
  },
});

let appOrigin = server.origin;
let stopVite: (() => Promise<void>) | undefined;
if (values.dev) {
  const { startViteDevServer } = await import("./dev.ts");
  const vite = await startViteDevServer(server.port);
  server.allowOrigin(vite.origin);
  appOrigin = vite.origin;
  stopVite = vite.stop;
}

// The token rides in the URL fragment, which browsers never send to a server
// or put in a Referer header. The web app reads it and removes it from the URL.
const url = `${appOrigin}/#token=${server.token}`;

console.log(`software-factory is running${values.dev ? " (dev)" : ""}`);
console.log(`\n  ${url}\n`);
console.log("This link holds a secret for this run. Press Ctrl+C to stop.");

// The browser gets a private redirect file, never the URL: command lines are public to `ps`.
if (!values["no-open"]) {
  opened = await openBrowser(url);
  if (!opened) {
    console.log("Could not open a browser. Open the link above yourself.");
  } else if (connected) {
    // A tab authenticated while the browser was still being started.
    void opened.cleanup().catch(() => {});
  } else {
    const hint = setTimeout(() => {
      if (!connected) console.log("Browser did not connect? Open the link above.");
    }, BROWSER_CONNECT_HINT_MS);
    hint.unref();
  }
}

async function shutdown() {
  await opened?.cleanup();
  await stopVite?.();
  await server.stop();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
