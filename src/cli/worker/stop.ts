import { readFileSync } from "node:fs";
import { fetchHealth, runtimePaths } from "./paths.ts";
import { unlinkQuietly } from "./serve.ts";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * SIGTERMs the daemon of `instance`, but only when /health reports the pid from the pid file
 * (so a recycled pid is never signalled). Returns whether a daemon was stopped.
 */
export async function stopWorker(instance: string): Promise<boolean> {
  const paths = runtimePaths(instance);
  let pid = NaN;
  try {
    pid = Number(readFileSync(paths.pid, "utf8"));
  } catch {}
  const health = await fetchHealth(paths.socket);
  let stopped = false;
  if (Number.isInteger(pid) && health?.pid === pid) {
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(50);
    if (alive(pid)) throw new Error(`Worker pid ${pid} did not stop`);
    stopped = true;
  }
  // Nothing answers any more (or never did): clear leftovers.
  if (!(await fetchHealth(paths.socket))) {
    unlinkQuietly(paths.socket);
    unlinkQuietly(paths.pid);
  }
  return stopped;
}

export async function runStop(instance: string): Promise<void> {
  const stopped = await stopWorker(instance);
  console.log(stopped ? `worker ${instance} stopped` : `worker ${instance} was not running`);
}
