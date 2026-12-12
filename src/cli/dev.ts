import { resolve } from "node:path";
import { openBrowser } from "./open-browser.ts";
import { createToken } from "./security.ts";

const projectRoot = resolve(import.meta.dir, "../..");

/**
 * Starts Vite (hot reload) in front of the CLI server and returns its origin.
 * Vite serves the app and forwards /ws to the CLI (see vite.config.ts).
 *
 * Vite runs as a child process on Node: under Bun, node:http cannot upgrade
 * connections, so neither Vite's /ws proxy nor its hot reload socket work
 * in-process.
 */
export async function startViteDevServer(cliPort: number): Promise<{ origin: string; exited: Promise<number>; stop(): Promise<void> }> {
  const port = freePort();
  const child = Bun.spawn(
    ["node", resolve(projectRoot, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(port), "--strictPort", "--clearScreen", "false"],
    {
      cwd: projectRoot,
      env: { ...process.env, SOFTWARE_FACTORY_CLI_PORT: String(cliPort) },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );

  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null) throw new Error(`Vite exited with code ${child.exitCode}`);
    if (await fetch(origin).then(() => true, () => false)) break;
    if (attempt > 100) {
      child.kill();
      throw new Error("Vite did not start in time");
    }
    await Bun.sleep(100);
  }

  return {
    origin,
    exited: child.exited,
    async stop() {
      child.kill("SIGTERM");
      await child.exited;
    },
  };
}

/** Names of the environment variables the supervisor uses to hand its secrets to the CLI child (never argv: `ps` shows that). */
export const DEV_ENV = {
  token: "SOFTWARE_FACTORY_DEV_TOKEN",
  port: "SOFTWARE_FACTORY_DEV_PORT",
  origin: "SOFTWARE_FACTORY_DEV_ORIGIN",
} as const;

/**
 * `bun run dev`. Lives for the whole session and owns the token, the CLI port,
 * Vite and the one browser tab. The CLI runs as a child under `bun --watch`, so
 * it restarts on a code change while the tab keeps its token and reconnects.
 */
export async function runDevSupervisor(options: { port: number; open: boolean }): Promise<void> {
  const token = createToken();
  const cliPort = options.port || freePort();
  const vite = await startViteDevServer(cliPort);

  const cli = Bun.spawn(
    [process.execPath, "--watch", "--no-clear-screen", resolve(projectRoot, "src/cli/main.ts"), "--dev-child"],
    {
      cwd: process.cwd(),
      env: { ...process.env, [DEV_ENV.token]: token, [DEV_ENV.port]: String(cliPort), [DEV_ENV.origin]: vite.origin },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );

  const url = `${vite.origin}/#token=${token}`;
  console.log("software-factory is running (dev)");
  console.log(`\n  ${url}\n`);
  console.log("This link holds a secret for this run. Edits to src/web hot reload; edits to src/cli restart the CLI. Press Ctrl+C to stop.");

  const opened = options.open ? await openBrowser(url) : undefined;
  if (options.open && !opened) console.log("Could not open a browser. Open the link above yourself.");

  let stopping = false;
  const shutdown = async (code: number) => {
    if (stopping) return;
    stopping = true;
    cli.kill("SIGTERM");
    await Promise.allSettled([opened?.cleanup(), vite.stop(), cli.exited]);
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  void cli.exited.then(() => shutdown(1));
  void vite.exited.then(() => shutdown(1));
}

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}
