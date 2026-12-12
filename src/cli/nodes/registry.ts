import type { Database } from "bun:sqlite";
import type { WorkerInfo, WorkerStatus } from "../../shared/protocol.ts";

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

  constructor(
    private db: Database,
    private dev: boolean,
    private onStatus: (change: StatusChange) => void = () => {},
  ) {}

  /** Sets the callback that runs on every status change (the server's broadcast is wired in after it starts). */
  setStatusListener(listener: (change: StatusChange) => void) {
    this.onStatus = listener;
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
      .run(id, name, target, port ?? null, this.dev ? "managed" : "installed", Date.now());
    return this.list().find((worker) => worker.id === id)!;
  }

  remove(id: string): void {
    const row = this.db.query<Row, [string]>(`SELECT ${COLUMNS} FROM workers WHERE id = ?`).get(id);
    if (!row) throw new Error("This worker no longer exists.");
    if (row.kind === "local") throw new Error("The local worker cannot be removed.");
    this.db.query("DELETE FROM workers WHERE id = ?").run(id);
    this.statuses.delete(id);
  }

  setStatus(id: string, status: WorkerStatus, detail?: string, error?: string) {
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
