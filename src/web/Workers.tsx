import type { WorkerInfo, WorkerStatus } from "../shared/protocol.ts";

export const STATUS_LABELS: Record<WorkerStatus, string> = {
  offline: "Offline",
  connecting: "Connecting",
  installing: "Installing",
  "needs-pairing": "Needs pairing",
  connected: "Connected",
  error: "Error",
};

export function StatusBadge({ status }: { status: WorkerStatus }) {
  return (
    <span className="badge" data-status={status}>
      {STATUS_LABELS[status]}
    </span>
  );
}

export function targetLabel(worker: WorkerInfo): string {
  if (worker.sshTarget === null) return "this machine";
  return worker.sshPort ? `${worker.sshTarget}:${worker.sshPort}` : worker.sshTarget;
}

export function Workers({
  workers,
  onAdd,
  onOpen,
}: {
  workers: WorkerInfo[] | undefined;
  onAdd(): void;
  onOpen(id: string): void;
}) {
  return (
    <section>
      <div className="section-head">
        <h2>Workers</h2>
        <button type="button" onClick={onAdd}>
          Add worker
        </button>
      </div>
      {workers === undefined ? (
        <p className="hint">Loading…</p>
      ) : (
        <ul className="workers">
          {workers.map((worker) => (
            <li key={worker.id}>
              <button type="button" className="row" onClick={() => onOpen(worker.id)}>
                <span className="row-main">
                  <strong>{worker.name}</strong>
                  <span className="hint">
                    {targetLabel(worker)} · {worker.kind}
                  </span>
                </span>
                <StatusBadge status={worker.status} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
