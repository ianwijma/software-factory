import { hostname, userInfo } from "node:os";
import { resolve } from "node:path";
import { openBrowser } from "./open-browser.ts";
import { createToken } from "./security.ts";
import { instanceId } from "./state.ts";
import { startTailnetServe } from "./tailnet.ts";

const projectRoot = resolve(import.meta.dir, "../..");

/**
 * Starts Vite (hot reload) in front of the CLI server and returns its origin.
 * Vite serves the app and forwards /ws to the CLI (see vite.config.ts).
 *
 * Vite runs as a child process on Node: under Bun, node:http cannot upgrade
 * connections, so neither Vite's /ws proxy nor its hot reload socket work
 * in-process.
 */
export async function startViteDevServer(cliPort: number, port: number, tailnetHost?: string): Promise<{ origin: string; exited: Promise<number>; stop(): Promise<void> }> {
  const child = Bun.spawn(
    ["node", resolve(projectRoot, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(port), "--strictPort", "--clearScreen", "false"],
    {
      cwd: projectRoot,
      env: { ...process.env, SOFTWARE_FACTORY_CLI_PORT: String(cliPort), SOFTWARE_FACTORY_TAILNET_HOST: tailnetHost ?? "" },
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
  tailnetOrigin: "SOFTWARE_FACTORY_DEV_TAILNET_ORIGIN",
} as const;

/**
 * `bun run dev`. Lives for the whole session and owns the token, the CLI port,
 * Vite and the one browser tab. The CLI runs as a child under `bun --watch`, so
 * it restarts on a code change while the tab keeps its token and reconnects.
 */
export async function runDevSupervisor(options: { port?: number; open: boolean; tailnet: boolean }): Promise<void> {
  const token = createToken();
  const cliPort = freePort();
  // The browser-facing port (Vite proxies /ws, so this is the only one to tunnel): explicit, or stable per checkout.
  const vitePort = options.port ?? stablePort(projectRoot);
  if (options.port !== undefined && !isPortFree(vitePort)) {
    console.error(`Port ${vitePort} is already in use.`);
    process.exit(1);
  }
  const tailnet = options.tailnet ? await startTailnetServe(vitePort).catch(fail) : undefined;
  const vite = await startViteDevServer(cliPort, vitePort, tailnet && new URL(tailnet.origin).hostname);

  const cli = Bun.spawn(
    [process.execPath, "--watch", "--no-clear-screen", resolve(projectRoot, "src/cli/main.ts"), "--dev-child"],
    {
      cwd: process.cwd(),
      env: { ...process.env, [DEV_ENV.token]: token, [DEV_ENV.port]: String(cliPort), [DEV_ENV.origin]: vite.origin, [DEV_ENV.tailnetOrigin]: tailnet?.origin ?? "" },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );

  const url = `${vite.origin}/#token=${token}`;
  console.log("software-factory is running (dev)");
  console.log(`\n  ${url}\n`);
  console.log("This link holds a secret for this run. Edits to src/web hot reload; edits to src/cli restart the CLI. Press Ctrl+C to stop.");

  if (tailnet) console.log(`\nFrom your other Tailscale machines, open:\n\n  ${tailnet.origin}/#token=${token}\n`);
  const remote = tailnet ? undefined : remoteHint(vitePort);
  if (remote) console.log(remote);

  const open = options.open && !remote && !(tailnet && process.env.SSH_CONNECTION);
  const opened = open ? await openBrowser(url) : undefined;
  if (open && !opened) console.log("Could not open a browser. Open the link above yourself.");

  let stopping = false;
  const shutdown = async (code: number) => {
    if (stopping) return;
    stopping = true;
    // SIGUSR2 tells the CLI child to stop its workers first (the links are its, not ours); SIGTERM if it takes too long.
    cli.kill("SIGUSR2");
    await Promise.race([cli.exited, Bun.sleep(30_000)]);
    cli.kill("SIGTERM");
    await Promise.allSettled([opened?.cleanup(), vite.stop(), cli.exited, tailnet?.stop()]);
    // The local worker daemon (bun --watch) outlives the restarting CLI child; a clean exit stops it.
    await Bun.spawn([process.execPath, resolve(projectRoot, "src/cli/main.ts"), "worker", "stop", "--instance", instanceId(true)], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    }).exited.catch(() => {});
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  void cli.exited.then(() => shutdown(1));
  void vite.exited.then(() => shutdown(1));
}

function fail(error: unknown): never {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

/**
 * Inside an SSH session: the command to run on the user's own machine to reach
 * this app. The Host allowlist is `127.0.0.1:<port>`, so both ends use the same port.
 */
export function remoteHint(port: number): string | undefined {
  if (!process.env.SSH_CONNECTION) return undefined;
  return `SSH session: no browser is opened. On your own machine run:\n\n  ssh -N -L ${port}:127.0.0.1:${port} ${userInfo().username}@${hostname()}\n\nThen open the link above there.`;
}

/** First free port at or above a hash of `root` in 4000-4999 (wrapping), so each checkout keeps its own port across restarts. */
function stablePort(root: string): number {
  const start = Number(BigInt(`0x${new Bun.CryptoHasher("sha256").update(root).digest("hex").slice(0, 8)}`) % 1000n);
  for (let i = 0; i < 1000; i++) {
    const port = 4000 + ((start + i) % 1000);
    if (isPortFree(port)) return port;
  }
  throw new Error("No free port in 4000-4999.");
}

function isPortFree(port: number): boolean {
  try {
    Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
    return true;
  } catch {
    return false;
  }
}

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}
