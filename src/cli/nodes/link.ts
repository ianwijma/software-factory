import { randomBytes } from "node:crypto";
import packageJson from "../../../package.json" with { type: "json" };
import type { WorkerStatus } from "../../shared/protocol.ts";
import type { WorkerMethodName, WorkerMethods } from "../../shared/worker-protocol.ts";
import { bunMatches, installBun, probe } from "./install.ts";
import { LocalTransport } from "./local.ts";
import { SshTransport } from "./ssh.ts";
import { isComplete, syncCode } from "./sync.ts";
import type { Transport } from "./transport.ts";
import { AuthRejected, type ControllerIdentity, ensureWorker, WorkerSocket } from "./worker-socket.ts";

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

  constructor(private options: LinkOptions) {}

  start(): void {
    this.running ??= this.loop();
  }

  /** Skips the backoff wait (or the needs-pairing wait) and tries again now. */
  retry(): void {
    for (const wake of [...this.waiters]) wake();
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
        await this.transport?.close();
        this.transport = undefined;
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
    const { host, kind, instance, projectRoot } = this.options;
    const target = this.options.sshTarget ?? "";
    const status = (state: WorkerStatus, detail?: string) => host.setStatus(state, detail);
    const transport: Transport = kind === "local" ? new LocalTransport() : new SshTransport(target, this.options.sshPort, instance);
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
      // An installed version is copied once; a dev copy is refreshed on every connect (rsync diffs).
      if (kind === "managed" || !(await isComplete(transport, codeDir))) {
        await syncCode(transport, {
          root: projectRoot,
          dir: codeDir,
          bun: bunPath!,
          remoteRsync: found.has.has("rsync"),
          onProgress: (detail) => status("connecting", detail),
        });
      }
    }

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
      if (adopt) host.savePairing(ensured.workerId, adopt.secret);

      status("connecting", "opening the tunnel");
      const port = await transport.forward(ensured.socket);

      if (!secret) {
        // Installed worker, not paired yet: keep the master and the tunnel, no socket (step 5 adds the code).
        this.failures = 0;
        status("needs-pairing", `run "software-factory worker" on ${target} and enter the code`);
        await this.wait(undefined, transport.lost);
        return;
      }

      status("connecting", "authenticating");
      let socket: WorkerSocket;
      try {
        socket = await WorkerSocket.open(port, secret, this.options.controller, (name, data) => host.onEvent(name, data));
      } catch (error) {
        if (!(error instanceof AuthRejected)) throw error;
        host.clearPairing();
        if (auto && !readopted) {
          readopted = true; // the worker lost our secret (new db?): pair again once
          continue;
        }
        if (auto) throw error;
        this.failures = 0;
        status("needs-pairing", `the worker no longer knows this controller; run "software-factory worker" on ${target}`);
        await this.wait(undefined, transport.lost);
        return;
      }

      this.socket = socket;
      this.failures = 0;
      status("connected");
      await Promise.race([socket.closed, transport.lost, this.stopSignal.promise]);
      return;
    }
  }
}
