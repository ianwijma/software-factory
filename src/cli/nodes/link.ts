import { randomBytes } from "node:crypto";
import packageJson from "../../../package.json" with { type: "json" };
import type { WorkerStatus } from "../../shared/protocol.ts";
import { CLOSE_UNAUTHORIZED, type WorkerMethodName, type WorkerMethods } from "../../shared/worker-protocol.ts";
import { bunMatches, installBun, probe } from "./install.ts";
import { LocalTransport } from "./local.ts";
import { SshTransport } from "./ssh.ts";
import { isComplete, syncCode } from "./sync.ts";
import { shq, type Transport } from "./transport.ts";
import { AuthRejected, type ControllerIdentity, ensureWorker, stopRemoteWorker, WorkerSocket } from "./worker-socket.ts";

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

/** What a link needs from the registry (storage and status reporting). */
export interface LinkHost {
  setStatus(status: WorkerStatus, detail?: string, error?: string): void;
  loadPairing(): { workerId: string; secret: Uint8Array } | undefined;
  savePairing(workerId: string, secret: Uint8Array): void;
  clearPairing(): void;
  /** A validated event from the worker. */
  onEvent(name: string, data: unknown): void;
}

export interface LinkOptions {
  kind: "local" | "installed" | "managed";
  sshTarget: string | null;
  sshPort: number | null;
  /** The controller's instance id; the worker uses the same one. */
  instance: string;
  /** The controller runs in --dev: the local worker runs under `bun --watch`. */
  dev: boolean;
  /** Replaces the transport the kind would pick. Dev-only proof hook (see registry.ts). */
  makeTransport?: () => Transport;
  /** The controller's own checkout: the local worker's code, and what remote workers get copied. */
  projectRoot: string;
  controller: ControllerIdentity;
  host: LinkHost;
}

/** Wait before retry number `failures` (1 s, 2 s ... 30 s) with +-20 % jitter. */
export function backoffMs(failures: number): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

/**
 * One controller-to-worker link. Runs forever until `stop()`:
 * offline -> ssh -> probe -> [install] -> [sync] -> ensure -> tunnel -> auth -> connected
 * (local: ensure -> tunnel -> auth -> connected). Any failure or lost connection goes back
 * to the start after a backoff; `retry()` skips the wait.
 */
export class Link {
  private stopped = false;
  private failures = 0;
  private transport?: Transport;
  private socket?: WorkerSocket;
  private waiters = new Set<() => void>();
  private stopSignal = Promise.withResolvers<void>();
  private running?: Promise<void>;
  /** Set while the link sits at `needs-pairing`: the tunnel's socket path and how to hand over the paired socket. */
  private awaitingCode?: { socketPath: string; done(socket: WorkerSocket): void };
  private pairedSocket?: WorkerSocket;
  private pairing = false;
  /** What a sync or a stop needs, set once the code folder is known; cleared when the connection ends. */
  private run?: { transport: Transport; codeDir: string; bunPath?: string; instance: string; rsync: boolean };
  private syncRun?: Promise<boolean>;
  private syncAgain = false;
  private workerStop?: Promise<void>;
  /** True once one of our `ensure` calls started the daemon (not when it was already running, e.g. started by the user). */
  private startedWorker = false;

  constructor(private options: LinkOptions) {}

  start(): void {
    this.running ??= this.loop();
  }

  /** Skips the backoff wait (or the needs-pairing wait) and tries again now. */
  retry(): void {
    for (const wake of [...this.waiters]) wake();
  }

  /** Copies the checkout to the worker again (watcher). A changed dependency set restarts the worker; the link then reconnects. */
  async resync(): Promise<void> {
    const ctx = this.run;
    if (this.options.kind === "installed" || this.stopped) return;
    if (!ctx || (!this.socket && this.waiters.size > 0)) {
      // Waiting out a backoff (for example the worker did not start after a bad edit): the next attempt picks up the
      // edit, so make it now. Mid-attempt nothing is needed: the attempt copies the edit or starts the worker on it.
      this.retry();
      return;
    }
    if (this.options.kind === "local") return; // `bun --watch` restarts the local worker itself
    try {
      if (await this.runSync(ctx, () => {})) await stopRemoteWorker(ctx.transport, ctx);
    } catch (error) {
      console.log(`worker sync failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  }

  /** One sync at a time per worker; a request during a running sync queues exactly one more run. Resolves true when dependencies were installed. */
  private runSync(ctx: NonNullable<Link["run"]>, onProgress: (detail: string) => void): Promise<boolean> {
    if (this.syncRun) {
      this.syncAgain = true;
      return this.syncRun;
    }
    this.syncRun = (async () => {
      let deps = false;
      try {
        do {
          this.syncAgain = false;
          const result = await syncCode(ctx.transport, { root: this.options.projectRoot, dir: ctx.codeDir, bun: ctx.bunPath!, remoteRsync: ctx.rsync, onProgress });
          deps ||= result.depsInstalled;
          if (this.options.kind === "managed") await ctx.transport.run(`touch ${shq(`${ctx.codeDir}/../last-used`)}`); // read by the stale-folder sweep
        } while (this.syncAgain && !this.stopped);
      } finally {
        this.syncRun = undefined;
      }
      return deps;
    })();
    return this.syncRun;
  }

  /** Dev clean stop: stops the worker daemon over the transport, then the link (it must not start the worker again). */
  async stopWorkerAndLink(): Promise<void> {
    this.stopped = true;
    const ctx = this.run;
    // The loop ends as soon as the daemon's socket closes; it waits for this before closing the transport (which would kill the `worker stop` command).
    if (ctx) this.workerStop = stopRemoteWorker(ctx.transport, ctx).catch((error) => console.log(`worker stop failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`));
    await this.workerStop;
    await this.stop();
  }

  /** Final stop of the local worker: stops the daemon only if this controller started it, then the link. */
  async stopOwnWorkerAndLink(): Promise<void> {
    if (this.startedWorker) await this.stopWorkerAndLink();
    else await this.stop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopSignal.resolve();
    this.retry();
    this.socket?.close();
    await this.transport?.close();
    await this.running;
  }

  /** A request on the worker, with its result validated. Rejects when the link is not connected. */
  call<M extends WorkerMethodName>(method: M, params: WorkerMethods[M]["params"]): Promise<WorkerMethods[M]["result"]> {
    if (!this.socket) return Promise.reject(new Error("The worker is not connected."));
    return this.socket.call(method, params);
  }

  /** Resolves after `ms`, or earlier on `retry()`, `stop()` or when one of `until` settles. */
  private wait(ms: number | undefined, ...until: Promise<unknown>[]): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = ms === undefined ? undefined : setTimeout(done, ms);
      this.waiters.add(done);
      for (const promise of [this.stopSignal.promise, ...until]) void promise.then(done, done);
    });
  }

  private async loop(): Promise<void> {
    const { host } = this.options;
    while (!this.stopped) {
      let reason: { status: WorkerStatus; message?: string } = { status: "offline" };
      try {
        await this.attempt();
        reason = { status: "offline" };
      } catch (error) {
        if (this.stopped) break;
        this.failures++;
        reason = { status: "error", message: error instanceof Error ? error.message : String(error) };
      } finally {
        this.socket?.close();
        this.socket = undefined;
        await this.workerStop;
        await this.transport?.close();
        this.transport = undefined;
        this.run = undefined;
      }
      if (this.stopped) break;
      const delay = backoffMs(this.failures);
      const detail = `retrying in ${Math.round(delay / 1000)} s`;
      host.setStatus(reason.status, reason.status === "offline" ? `connection lost, ${detail}` : detail, reason.message);
      await this.wait(delay);
    }
    host.setStatus("offline");
  }

  private async attempt(): Promise<void> {
    const { host, kind, projectRoot } = this.options;
    // An installed worker always runs the `main` instance (spec section 1); the others follow the controller's.
    const instance = kind === "installed" ? "main" : this.options.instance;
    const target = this.options.sshTarget ?? "";
    const status = (state: WorkerStatus, detail?: string) => host.setStatus(state, detail);
    const transport: Transport = this.options.makeTransport?.() ?? (kind === "local" ? new LocalTransport() : new SshTransport(target, this.options.sshPort, instance));
    this.transport = transport;
    const auto = kind !== "installed"; // local and managed workers pair themselves over the transport

    let codeDir = projectRoot;
    let bunPath: string | undefined;
    if (kind !== "local") {
      status("connecting", `ssh: connecting to ${target}`);
      await transport.start();
      status("connecting", `probing ${target}`);
      let found = await probe(transport, target);
      if (!bunMatches(found)) {
        status("installing", `installing Bun ${Bun.version}`);
        found = await installBun(transport, target, found, (line) => status("installing", line.slice(0, 200)));
      }
      bunPath = found.bunPath;
      codeDir =
        kind === "managed"
          ? `${found.home}/.cache/software-factory/dev/${instance}/code`
          : `${found.home}/.local/share/software-factory/${packageJson.version}`;
      this.run = { transport, codeDir, bunPath, instance, rsync: found.has.has("rsync") };
      // An installed version is copied once; a dev copy is refreshed on every connect (rsync diffs).
      if (kind === "managed" || !(await isComplete(transport, codeDir))) {
        await this.runSync(this.run, (detail) => status("connecting", detail));
      }
    }
    this.run ??= { transport, codeDir, bunPath, instance, rsync: false };
    if (this.stopped) return;

    let readopted = false;
    for (;;) {
      const pairing = host.loadPairing();
      let secret = pairing?.secret;
      let adopt: { controllerId: string; controllerName: string; secret: Uint8Array } | undefined;
      if (!secret && auto) {
        secret = new Uint8Array(randomBytes(32));
        adopt = { controllerId: this.options.controller.id, controllerName: this.options.controller.name, secret };
      }

      status("connecting", "starting the worker");
      const ensured = await ensureWorker(transport, { codeDir, bunPath, instance, dev: kind === "managed" || (kind === "local" && this.options.dev), adopt });
      if (ensured.started) this.startedWorker = true;
      if (adopt) host.savePairing(ensured.workerId, adopt.secret);

      status("connecting", "opening the tunnel");
      const socketPath = await transport.forward(ensured.socket);

      let socket: WorkerSocket | undefined;
      if (!secret) {
        // Installed worker, not paired yet: keep the master and the tunnel, no socket, until `pair()`.
        socket = await this.waitForCode(socketPath, `run "software-factory worker" on ${target} and enter the code`);
        if (!socket) return;
      } else {
        status("connecting", "authenticating");
        try {
          socket = await WorkerSocket.open(socketPath, secret, this.options.controller, (name, data) => host.onEvent(name, data));
        } catch (error) {
          if (!(error instanceof AuthRejected)) throw error;
          host.clearPairing();
          if (auto && !readopted) {
            readopted = true; // the worker lost our secret (new db?): pair again once
            continue;
          }
          if (auto) throw error;
          socket = await this.waitForCode(socketPath, `the worker no longer knows this controller; run "software-factory worker" on ${target}`);
          if (!socket) return;
        }
      }

      this.socket = socket;
      this.failures = 0;
      status("connected");
      const ended = await Promise.race([socket.closed, transport.lost, this.stopSignal.promise]);
      // The worker dropped us (4401: it unpaired us). A code-paired worker goes back to needs-pairing; local/managed re-adopt on reconnect.
      if (ended === CLOSE_UNAUTHORIZED && !this.stopped) {
        host.clearPairing();
        if (!auto) {
          this.socket = undefined;
          continue;
        }
      }
      return;
    }
  }

  /**
   * Keeps the master and the tunnel, no socket, until the user types the code (`pair`), the
   * connection is lost or the link stops. Resolves with the connected socket after a successful pairing.
   */
  private async waitForCode(socketPath: string, message: string): Promise<WorkerSocket | undefined> {
    this.failures = 0;
    this.options.host.setStatus("needs-pairing", message);
    const paired = Promise.withResolvers<WorkerSocket>();
    this.awaitingCode = { socketPath, done: paired.resolve };
    try {
      await this.wait(undefined, this.transport!.lost, paired.promise);
      return this.pairedSocket;
    } finally {
      this.awaitingCode = undefined;
      this.pairedSocket = undefined;
    }
  }

  /** Pairs with the code the user typed. Only works while the link waits at `needs-pairing`. Rejects with a readable message. */
  async pair(code: string): Promise<void> {
    const waiting = this.awaitingCode;
    if (!waiting) throw new Error("This worker is not waiting for a pairing code.");
    if (this.pairing) throw new Error("A pairing attempt is already running.");
    this.pairing = true;
    try {
      const { host, controller } = this.options;
      const socket = await WorkerSocket.open(waiting.socketPath, undefined, controller, (name, data) => host.onEvent(name, data), {
        code,
        onPaired: (workerId, secret) => host.savePairing(workerId, secret),
      });
      this.pairedSocket = socket;
      waiting.done(socket);
    } finally {
      this.pairing = false;
    }
  }
}
