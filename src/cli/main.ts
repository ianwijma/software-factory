#!/usr/bin/env bun
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import packageJson from "../../package.json" with { type: "json" };
import { ensureStateDir, instanceId } from "./state.ts";

// `software-factory worker ...` is the worker daemon's own CLI; it never starts the browser app.
if (process.argv[2] === "worker") {
  await import("./worker/main.ts"); // runs on import; `serve` never returns
  process.exit(0);
}

// `controllers` and `unpair` manage the paired controllers of this machine's worker.
if (process.argv[2] === "controllers" || process.argv[2] === "unpair") {
  await import("./worker/controllers.ts");
  process.exit(0);
}

// `add`, `workers` and `remove` manage this instance's workers from the console (no browser).
if (process.argv[2] === "add" || process.argv[2] === "workers" || process.argv[2] === "remove") {
  await import("./console.ts"); // runs on import and exits
}

/** How long to wait for the opened browser to authenticate before printing a hint. */
const BROWSER_CONNECT_HINT_MS = 10_000;

const HELP =`software-factory ${packageJson.version}

Usage: software-factory [options]

  --dev         Dev supervisor: Vite hot reload, and the CLI restarts on code changes
  --no-open     Do not open the browser, only print the link
  --port <n>    Port to listen on (default: a free port; with --dev: a stable port
                per checkout in 4000-4999, the next free one if taken)
  --tailnet     Also reachable from your other Tailscale machines (tailscale serve,
                HTTPS); a second link is printed. The app still listens on 127.0.0.1
  -h, --help    Show this help

Manage this instance's workers from the console, without the browser (an agent
can pair a machine this way). They use the running controller when there is one
(its browser app shows the change at once), else they act on the database and exit:

  software-factory add <ssh-target> [--code - | --code <code>] [--name <name>] [--dev]
                Adds the machine, prepares it over SSH (copies the tool, installs
                Bun if missing, starts the worker) and pairs it when a code is given.
                Exit 0 only when paired and connected; 2 when it needs a code.
                Agents: pipe the code on stdin (\`--code -\`). \`--code <code>\` shows
                in \`ps\`; the environment variable SOFTWARE_FACTORY_PAIRING_CODE also works.
  software-factory workers [--json] [--dev]
                Lists the workers with their status.
  software-factory remove <name-or-target> [--dev]
                Unpairs and removes a worker.

In an SSH session (SSH_CONNECTION set) no browser is opened; the command for an
SSH tunnel to run on your own machine is printed under the link.

On a machine you want to use as a worker (not the one running the app):

  software-factory worker [--new-code] [--json] [--instance <id>]
                Starts the worker in the background and shows a pairing code.
                Add the machine in the browser app and type the code there,
                or use \`software-factory add\` below.
                When already paired it only lists the controllers;
                --new-code shows a code to pair another controller;
                --json prints one JSON object per line (the code is in the
                {"event":"code","code":"ABCD-EFGH",...} line) for scripts and agents.

  software-factory controllers [--instance <id>]
                Lists the controllers paired with this worker.
  software-factory unpair <controllerId|--all> [--instance <id>]
                Removes a paired controller (or all); it must pair again.
`;

const { values } = parseArgs({
  options: {
    dev: { type: "boolean", default: false },
    // Internal: set by the dev supervisor, which passes token, port and Vite origin in the environment.
    "dev-child": { type: "boolean", default: false },
    "no-open": { type: "boolean", default: false },
    port: { type: "string" },
    tailnet: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

let port: number | undefined;
if (values.port !== undefined) {
  port = /^\d{1,5}$/.test(values.port) ? Number(values.port) : -1;
  if (port > 65535 || port < 0) {
    console.error(`Invalid --port "${values.port}": use a whole number from 0 to 65535.`);
    process.exit(1);
  }
}

if (values.dev) {
  const { runDevSupervisor } = await import("./dev.ts");
  await runDevSupervisor({ port, open: !values["no-open"], tailnet: values.tailnet });
} else {
  await runCli();
}

async function runCli() {
  // Only the dev supervisor's child (--dev-child) reads the environment; a normal run ignores it.
  let dev: { token: string; port: number; origin: string; tailnetOrigin?: string } | undefined;
  if (values["dev-child"]) {
    const { DEV_ENV } = await import("./dev.ts");
    const env = { token: process.env[DEV_ENV.token], port: Number(process.env[DEV_ENV.port]), origin: process.env[DEV_ENV.origin] };
    if (!env.token || !env.origin || !Number.isInteger(env.port)) {
      console.error("--dev-child is started by `--dev` and needs its environment.");
      process.exit(1);
    }
    dev = { token: env.token, port: env.port, origin: env.origin, tailnetOrigin: process.env[DEV_ENV.tailnetOrigin] || undefined };
  }

  // Which instance this is, and its private state folder (0700). Nothing is stored in it yet.
  const instance = instanceId(!!dev);
  const stateFolder = ensureStateDir(instance);
  console.log(`Instance ${instance}, state ${stateFolder}`);

  const webDir = resolve(import.meta.dir, "../../dist/web");
  if (!dev && !(await Bun.file(resolve(webDir, "index.html")).exists())) {
    console.error("The web app is not built yet. Run `bun run build`, or start with --dev.");
    process.exit(1);
  }

  // Loaded here, not at the top: a worker started from this same entry file (`bun --watch main.ts worker serve`)
  // must not load, and so must not restart on edits to, the controller's own modules.
  const { startControlServer } = await import("./control.ts");
  const { createHandlers } = await import("./handlers.ts");
  const { WorkerRegistry } = await import("./nodes/registry.ts");
  const { openBrowser } = await import("./open-browser.ts");
  const { openControllerDb } = await import("./schema.ts");
  const { startServer } = await import("./server.ts");

  // Set once a browser tab has authenticated: the redirect file is no longer needed.
  let connected = false;
  let opened: Awaited<ReturnType<typeof openBrowser>>;

  const registry = new WorkerRegistry(openControllerDb(instance), !!dev, instance);

  const server = startServer({
    webDir: dev ? undefined : webDir,
    port: dev?.port ?? port ?? 0,
    token: dev?.token,
    handlers: createHandlers(registry),
    info: { version: packageJson.version, pid: process.pid, cwd: process.cwd() },
    onClientCount(count) {
      if (count === 0) return;
      connected = true;
      void opened?.cleanup().catch(() => {});
    },
  });

  // Console commands (`add`, `workers`, `remove`) reach this controller over a Unix socket in the state folder.
  const stopControl = await startControlServer(instance, createHandlers(registry));

  registry.setStatusListener((change) => server.broadcast("workers.status", change));
  registry.setChangeListener(() => server.broadcast("workers.changed", {}));
  registry.setEventListener((event) => server.broadcast("worker.event", event));
  registry.start();

  let tailnet: { origin: string; stop(): Promise<void> } | undefined;

  async function shutdown() {
    await opened?.cleanup();
    await tailnet?.stop();
    stopControl();
    await server.stop();
    await registry.stop(); // closes sockets and ssh masters; stops the local worker (normal mode); remote daemons keep running
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (dev) {
    // The supervisor owns the token, Vite, the link and the browser tab.
    server.allowOrigin(dev.origin);
    if (dev.tailnetOrigin) server.allowOrigin(dev.tailnetOrigin);
    // SIGUSR2 = "final stop" from the supervisor (Ctrl+C): stop every worker daemon too. A `bun --watch` restart does not send it.
    process.on("SIGUSR2", () => void registry.stopWorkers().finally(shutdown));
    console.log(`CLI (re)started, pid ${process.pid}`);
    return;
  }

  // The token rides in the URL fragment, which browsers never send to a server
  // or put in a Referer header. The web app reads it and removes it from the URL.
  const url = `${server.origin}/#token=${server.token}`;

  console.log("software-factory is running");
  console.log(`\n  ${url}\n`);
  console.log("This link holds a secret for this run. Press Ctrl+C to stop.");

  if (values.tailnet) {
    const { startTailnetServe } = await import("./tailnet.ts");
    try {
      tailnet = await startTailnetServe(server.port);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      await shutdown();
    }
    server.allowOrigin(tailnet!.origin);
    console.log(`From your other Tailscale machines, open:\n\n  ${tailnet!.origin}/#token=${server.token}\n`);
  }

  const { remoteHint } = await import("./dev.ts");
  const remote = tailnet ? undefined : remoteHint(server.port);
  if (remote) console.log(remote);

  // The browser gets a private redirect file, never the URL: command lines are public to `ps`.
  if (!values["no-open"] && !remote && !(tailnet && process.env.SSH_CONNECTION)) {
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
}
