import { resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "../..");

/**
 * Starts Vite (hot reload) in front of the CLI server and returns its origin.
 * Vite serves the app and forwards /ws to the CLI (see vite.config.ts).
 *
 * Vite runs as a child process on Node: under Bun, node:http cannot upgrade
 * connections, so neither Vite's /ws proxy nor its hot reload socket work
 * in-process.
 */
export async function startViteDevServer(cliPort: number): Promise<{ origin: string; stop(): Promise<void> }> {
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
    async stop() {
      child.kill("SIGTERM");
      await child.exited;
    },
  };
}

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}
