import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { workerHello } from "../../shared/worker-protocol.ts";
import { LineFramer, MAX_LINE_BYTES } from "../line-socket.ts";
import { stateDir } from "../state.ts";

export const INSTANCE_PATTERN = /^(main|dev-[0-9a-f]{10})$/;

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

/** Is a process of this user with this pid running? EPERM means another user's process (a reused pid): not ours. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface Health {
  version: string;
  instance: string;
  workerId: string;
  pid: number;
}

/** Connects to the daemon on `socket`, reads its `hello` line and closes. Undefined when nothing (valid) answers. */
export function fetchHealth(socket: string): Promise<Health | undefined> {
  return new Promise((resolve) => {
    const framer = new LineFramer(MAX_LINE_BYTES);
    let done = false;
    const finish = (health: Health | undefined, conn?: { end(): void }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn?.end();
      resolve(health);
    };
    const timer = setTimeout(() => finish(undefined), 2000);
    Bun.connect({
      unix: socket,
      socket: {
        data(conn, chunk) {
          framer.push(chunk);
          try {
            const line = framer.next();
            if (line === undefined) return;
            const hello = workerHello.safeParse(JSON.parse(line));
            finish(hello.success ? hello.data : undefined, conn);
          } catch {
            finish(undefined, conn);
          }
        },
        close: () => finish(undefined),
        error: () => finish(undefined),
        connectError: () => finish(undefined),
      },
    }).catch(() => finish(undefined));
  });
}
