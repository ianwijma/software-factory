import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "../state.ts";

export const INSTANCE_PATTERN = /^(main|dev-[0-9a-f]{10})$/;
/** The only Host header the worker accepts. */
export const WORKER_HOST = "sf-worker";

export function parseInstance(value: string | undefined): string {
  const id = value ?? "main";
  if (!INSTANCE_PATTERN.test(id)) throw new Error(`Invalid --instance "${id}": use main or dev-<10 hex chars>.`);
  return id;
}

export interface RuntimePaths {
  dir: string;
  socket: string;
  pid: string;
  log: string;
}

/** `$XDG_RUNTIME_DIR/software-factory/<instance>` (short path for the 108-byte socket limit), else the state dir. Created 0700. */
export function runtimePaths(instance: string): RuntimePaths {
  const runtime = process.env.XDG_RUNTIME_DIR;
  const dir = runtime?.startsWith("/") ? join(runtime, "software-factory", instance) : stateDir(instance);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return { dir, socket: join(dir, "worker.sock"), pid: join(dir, "worker.pid"), log: join(dir, "worker.log") };
}

/** Is a process with this pid running (any user)? */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface Health {
  version: string;
  instance: string;
  workerId: string;
  pid: number;
}

/** Asks the daemon on `socket` for /health. Undefined when nothing (valid) answers. */
export async function fetchHealth(socket: string): Promise<Health | undefined> {
  try {
    const response = await fetch(`http://${WORKER_HOST}/health`, { unix: socket, signal: AbortSignal.timeout(2000) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as Partial<Health>;
    if (typeof body.version !== "string" || typeof body.pid !== "number" || typeof body.workerId !== "string" || typeof body.instance !== "string") {
      return undefined;
    }
    return body as Health;
  } catch {
    return undefined;
  }
}
