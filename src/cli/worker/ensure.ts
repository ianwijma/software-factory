import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import packageJson from "../../../package.json" with { type: "json" };
import { NewerDbError } from "../db.ts";
import { openWorkerDb } from "../schema.ts";
import { fetchHealth, type Health, runtimePaths } from "./paths.ts";
import { stopWorker } from "./stop.ts";
import { sweepStaleDevDirs } from "./sweep.ts";

const mainPath = resolve(import.meta.dir, "../main.ts");
const START_TIMEOUT_MS = 10_000;

const adoptInput = z.object({
  controllerId: z.string().min(1).max(64),
  controllerName: z.string().min(1).max(200),
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/), // 32 bytes, base64url
});

/** Reads one JSON line from stdin (never argv: secrets stay off the command line). */
async function readAdoptLine(): Promise<z.infer<typeof adoptInput>> {
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes("\n")) break;
  }
  return adoptInput.parse(JSON.parse(text.split("\n")[0]!));
}

function print(result: unknown): void {
  console.log(`SF-ENSURE ${JSON.stringify(result)}`);
}

export async function runEnsure(options: { instance: string; dev: boolean; adopt: boolean }): Promise<void> {
  const { instance } = options;
  const paths = runtimePaths(instance);
  await sweepStaleDevDirs(instance);

  // Opening the db first reports a newer db, and `--adopt` needs it before the daemon starts.
  try {
    const db = openWorkerDb(instance);
    try {
      if (options.adopt) {
        const input = await readAdoptLine();
        db.query(
          `INSERT INTO controllers (controller_id, name, secret, how, paired_at) VALUES (?, ?, ?, 'ssh', ?)
           ON CONFLICT(controller_id) DO UPDATE SET name = excluded.name, secret = excluded.secret, how = 'ssh', paired_at = excluded.paired_at`,
        ).run(input.controllerId, input.controllerName, Buffer.from(input.secret, "base64url"), Date.now());
      }
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof NewerDbError) {
      print({ error: "newer" });
      process.exit(1);
    }
    throw error;
  }

  const started = await ensureDaemon(instance, options.dev);
  if ("error" in started) {
    print({ error: started.error, log: started.log });
    process.exit(1);
  }
  const health = started;
  print({ socket: paths.socket, version: health.version, workerId: health.workerId, instance: health.instance, pid: health.pid, started: health.started });
}

/** Makes sure the daemon of `instance` runs and answers (starting it detached, or replacing an older version). */
export async function ensureDaemon(instance: string, dev: boolean): Promise<(Health & { started: boolean }) | { error: string; log: string }> {
  const paths = runtimePaths(instance);
  let health = await fetchHealth(paths.socket);
  if (health && health.version !== packageJson.version) {
    await stopWorker(instance);
    health = undefined;
  }
  const started = !health; // false: it was already running (for example started by the user with `worker`)
  if (!health) {
    startDetached(instance, dev, paths.log);
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!health && Date.now() < deadline) {
      await Bun.sleep(100);
      health = await fetchHealth(paths.socket);
    }
    if (!health) return { error: "start failed", log: paths.log };
  }
  return { ...health, started };
}

function startDetached(instance: string, dev: boolean, logPath: string): void {
  const log = openSync(logPath, "a", 0o600);
  try {
    const args = [...(dev ? ["--watch"] : []), mainPath, "worker", "serve", "--instance", instance, ...(dev ? ["--dev"] : [])];
    spawn(process.execPath, args, { detached: true, stdio: ["ignore", log, log] }).unref();
  } finally {
    closeSync(log);
  }
}
