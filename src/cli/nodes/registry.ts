import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import type { WorkerInfo, WorkerStatus } from "../../shared/protocol.ts";
import { workerMethods, type WorkerMethodName } from "../../shared/worker-protocol.ts";
import { addDevWorkerTarget, readDevWorkerTargets, removeDevWorkerTarget } from "./dev-list.ts";
import { watchCode } from "./dev-watch.ts";
import { Link } from "./link.ts";
import { LocalTransport } from "./local.ts";

const projectRoot = resolve(import.meta.dir, "../../..");

const TARGET_PATTERN = /^[A-Za-z0-9._@[\]:-]+$/;
const COLUMNS = "id, name, ssh_target, ssh_port, kind, paired_at";

interface Row {
  id: string;
  name: string;
  ssh_target: string | null;
  ssh_port: number | null;
  kind: WorkerInfo["kind"];
  paired_at: number | null;
}

export interface StatusChange {
  id: string;
  status: WorkerStatus;
  detail?: string;
  error?: string;
}

/** The workers stored in controller.db, plus each worker's live status (kept in memory only). */
export class WorkerRegistry {
  private statuses = new Map<string, Omit<StatusChange, "id">>();
  private links = new Map<string, Link>();
  private controller: { id: string; name: string };

  constructor(
    private db: Database,
    private dev: boolean,
    private instance: string,
    private onStatus: (change: StatusChange) => void = () => {},
    private onWorkerEvent: (event: { id: string; name: string; data: unknown }) => void = () => {},
  ) {
    const identity = db.query<{ controller_id: string; name: string }, []>("SELECT controller_id, name FROM identity WHERE id = 1").get()!;
    this.controller = { id: identity.controller_id, name: identity.name };
  }

  /** Starts a link for every stored worker, the local one first. */
  start() {
    for (const worker of this.list()) this.startLink(worker.id);
    if (!this.dev) return;
    // Dev: the machines in the user's dev-workers list are added to every worktree's instance, so a new worktree needs no `add`.
    for (const target of readDevWorkerTargets()) {
      if (this.list().some((worker) => worker.sshTarget === target)) continue;
      try {
        this.add({ name: target, sshTarget: target });
      } catch (error) {
        console.log(`dev worker ${target} not added: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Dev: a code change is copied to every connected managed worker (it restarts under `bun --watch`).
    this.unwatch = watchCode(projectRoot, () => void Promise.allSettled([...this.links.values()].map((link) => link.resync())));
  }

  private unwatch?: () => void;

  /** Console commands print their own progress; the status log lines are for the controller's terminal. */
  quiet = false;

  private onChange: () => void = () => {};

  /** Dev clean stop: stops every worker daemon (managed and local), then the links. Plain `stop()` leaves the daemons running. */
  async stopWorkers() {
    this.unwatch?.();
    const links = [...this.links.values()];
    this.links.clear();
    await Promise.allSettled(links.map((link) => link.stopWorkerAndLink()));
  }

  /** Closes every link (sockets and ssh masters). Remote worker daemons keep running; the local one is stopped if this controller started it. */
  async stop() {
    this.unwatch?.();
    const links = [...this.links.entries()];
    this.links.clear();
    // Dev: the CLI child also stops on every `bun --watch` restart, which must not stop the local worker (the supervisor does that on Ctrl+C).
    const stopLocal = !this.dev;
    await Promise.allSettled(links.map(([id, link]) => (id === "local" && stopLocal ? link.stopOwnWorkerAndLink() : link.stop())));
  }

  /**
   * DEV-ONLY proof hook, used to test the whole remote path on one machine without SSH. Only in the `--dev-child`
   * process (`this.dev`), and only when SOFTWARE_FACTORY_DEV_FAKE_HOME is an absolute folder: a worker whose SSH target
   * is `fake-installed` or `fake-managed` runs through the local transport with that folder as HOME (all its files
   * live there), in the full remote pipeline, with that kind. Normal runs ignore the variable.
   */
  private devFake(target: string | null): { kind: "installed" | "managed"; transport(): LocalTransport } | undefined {
    const home = process.env.SOFTWARE_FACTORY_DEV_FAKE_HOME;
    if (!this.dev || !home?.startsWith("/") || (target !== "fake-installed" && target !== "fake-managed")) return undefined;
    // The XDG variables cannot be unset through the transport, so they point at the defaults under HOME
    // (an empty XDG_RUNTIME_DIR counts as unset in our code; an empty XDG_CACHE_HOME would make Bun cache in the cwd).
    const env = { HOME: home, XDG_RUNTIME_DIR: "", XDG_STATE_HOME: `${home}/.local/state`, XDG_CACHE_HOME: `${home}/.cache` };
    return { kind: target === "fake-installed" ? "installed" : "managed", transport: () => new LocalTransport(env) };
  }

  /** Pairs a worker that waits at `needs-pairing` with the code the user typed. */
  async pair(id: string, code: string): Promise<void> {
    const link = this.links.get(id);
    if (!link) throw new Error("This worker no longer exists.");
    await link.pair(code);
  }

  /** Starts the link of one stored worker if it has none (console commands without a running controller). */
  connect(id: string) {
    if (!this.links.has(id)) this.startLink(id);
  }

  /** Skips the backoff wait of a worker's link. */
  retry(id: string) {
    const link = this.links.get(id);
    if (!link) throw new Error("This worker no longer exists.");
    link.retry();
  }

  private startLink(id: string) {
    const row = this.db.query<Row, [string]>(`SELECT ${COLUMNS} FROM workers WHERE id = ?`).get(id);
    if (!row) return;
    const fake = this.devFake(row.ssh_target);
    const link = new Link({
      kind: fake?.kind ?? row.kind,
      sshTarget: row.ssh_target,
      sshPort: row.ssh_port,
      instance: this.instance,
      dev: this.dev,
      projectRoot,
      controller: this.controller,
      makeTransport: fake && (() => fake.transport()),
      host: {
        setStatus: (status, detail, error) => {
          if (this.links.get(id) === link) this.setStatus(id, status, detail, error);
        },
        loadPairing: () => {
          const pairing = this.db.query<{ worker_id: string | null; secret: Uint8Array | null }, [string]>("SELECT worker_id, secret FROM workers WHERE id = ?").get(id);
          return pairing?.worker_id && pairing.secret ? { workerId: pairing.worker_id, secret: pairing.secret } : undefined;
        },
        savePairing: (workerId, secret) => {
          this.db.query("UPDATE workers SET worker_id = ?, secret = ?, paired_at = ? WHERE id = ?").run(workerId, Buffer.from(secret), Date.now(), id);
          this.onChange();
        },
        clearPairing: () => {
          this.db.query("UPDATE workers SET worker_id = NULL, secret = NULL, paired_at = NULL WHERE id = ?").run(id);
          this.onChange();
        },
        onEvent: (name, data) => {
          if (this.links.get(id) === link) this.onWorkerEvent({ id, name, data });
        },
      },
    });
    this.links.set(id, link);
    link.start();
  }

  /** Sets the callback that runs on every status change (the server's broadcast is wired in after it starts). */
  setStatusListener(listener: (change: StatusChange) => void) {
    this.onStatus = listener;
  }

  /** Sets the callback that runs when a worker is added or removed, or a pairing is saved or cleared. */
  setChangeListener(listener: () => void) {
    this.onChange = listener;
  }

  /** Sets the callback that runs on every validated worker event. */
  setEventListener(listener: (event: { id: string; name: string; data: unknown }) => void) {
    this.onWorkerEvent = listener;
  }

  /** Calls a method on a worker. The method name is browser input: only `workerMethods` keys pass. */
  async call(id: string, method: string, params: unknown): Promise<unknown> {
    const link = this.links.get(id);
    if (!link) throw new Error("This worker no longer exists.");
    if (!Object.hasOwn(workerMethods, method)) throw new Error(`Unknown worker method "${method}".`);
    const name = method as WorkerMethodName;
    const checked = workerMethods[name].params.safeParse(params);
    if (!checked.success) throw new Error(`Invalid params for ${method}: ${checked.error.issues.map((issue) => issue.message).join("; ")}`);
    return link.call(name, checked.data);
  }

  /** All workers, the local one first. */
  list(): WorkerInfo[] {
    const rows = this.db.query<Row, []>(`SELECT ${COLUMNS} FROM workers ORDER BY kind <> 'local', added_at, name`).all();
    return rows.map((row) => this.toInfo(row));
  }

  add(input: { name: string; sshTarget: string; sshPort?: number }): WorkerInfo {
    const name = input.name.trim();
    const target = input.sshTarget.trim();
    const port = input.sshPort;
    if (name.length < 1 || name.length > 64) throw new Error("The name must be 1 to 64 characters.");
    if (!TARGET_PATTERN.test(target) || target.startsWith("-")) {
      throw new Error("The SSH target can only hold letters, digits and . _ @ : - [ ], and cannot start with a dash.");
    }
    if (port !== undefined && (port < 1 || port > 65535)) {
      throw new Error("The port must be a whole number from 1 to 65535.");
    }
    if (this.db.query("SELECT 1 FROM workers WHERE name = ?").get(name)) {
      throw new Error(`A worker named "${name}" already exists.`);
    }
    if (this.db.query("SELECT 1 FROM workers WHERE ssh_target = ? AND IFNULL(ssh_port, 0) = ?").get(target, port ?? 0)) {
      throw new Error(`A worker for ${target}${port ? ` port ${port}` : ""} already exists.`);
    }
    const id = crypto.randomUUID();
    this.db
      .query("INSERT INTO workers (id, name, ssh_target, ssh_port, kind, added_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, name, target, port ?? null, this.devFake(target)?.kind ?? (this.dev ? "managed" : "installed"), Date.now());
    // Dev: the machine goes on the shared dev-workers list, so every new worktree connects it by itself.
    if (this.dev && port === undefined && !this.devFake(target)) addDevWorkerTarget(target);
    this.startLink(id);
    this.onChange();
    return this.list().find((worker) => worker.id === id)!;
  }

  async remove(id: string): Promise<void> {
    const row = this.db.query<Row, [string]>(`SELECT ${COLUMNS} FROM workers WHERE id = ?`).get(id);
    if (!row) throw new Error("This worker no longer exists.");
    if (row.kind === "local") throw new Error("The local worker cannot be removed.");
    // Tell a connected, paired worker to forget us first; if it is (or goes) offline, the local delete still happens.
    if (row.paired_at !== null) await this.links.get(id)?.call("pairing.forget", {}).catch(() => {});
    const link = this.links.get(id);
    this.links.delete(id);
    this.db.query("DELETE FROM workers WHERE id = ?").run(id);
    if (this.dev && row.ssh_port === null && row.ssh_target) removeDevWorkerTarget(row.ssh_target);
    this.statuses.delete(id);
    this.onChange();
    // Wait (briefly) for the ssh master to close, so a console command that exits right after leaves nothing behind.
    if (link) await Promise.race([link.stop().catch(() => {}), Bun.sleep(5000)]);
  }

  setStatus(id: string, status: WorkerStatus, detail?: string, error?: string) {
    if (!this.quiet) console.log(`worker ${id}: ${status}${detail ? ` (${detail})` : ""}${error ? ` - ${error.split("\n")[0]}` : ""}`);
    this.statuses.set(id, { status, detail, error });
    this.onStatus({ id, status, ...(detail !== undefined && { detail }), ...(error !== undefined && { error }) });
  }

  private toInfo(row: Row): WorkerInfo {
    const live = this.statuses.get(row.id);
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      sshTarget: row.ssh_target,
      sshPort: row.ssh_port,
      paired: row.paired_at !== null,
      status: live?.status ?? "offline",
      ...(live?.detail !== undefined && { detail: live.detail }),
      ...(live?.error !== undefined && { error: live.error }),
    };
  }
}
