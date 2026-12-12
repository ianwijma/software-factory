import { useState } from "react";
import type { WorkerInfo } from "../shared/protocol.ts";
import { connection } from "./connection.ts";
import { StatusBadge, targetLabel } from "./Workers.tsx";

export function WorkerDetail({ worker, onBack }: { worker: WorkerInfo | undefined; onBack(): void }) {
  const [error, setError] = useState<string>();

  async function remove() {
    if (!worker) return;
    setError(undefined);
    try {
      await connection.request("workers.remove", { id: worker.id });
      await connection.refreshWorkers();
      onBack();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function retry() {
    if (!worker) return;
    setError(undefined);
    try {
      await connection.request("workers.retry", { id: worker.id });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <section>
      <button type="button" className="link" onClick={onBack}>
        ← Workers
      </button>
      {!worker ? (
        <p className="hint">This worker no longer exists.</p>
      ) : (
        <>
          <h2>{worker.name}</h2>
          <dl>
            <dt>SSH target</dt>
            <dd>{targetLabel(worker)}</dd>
            <dt>Kind</dt>
            <dd>{worker.kind}</dd>
            <dt>Status</dt>
            <dd>
              <StatusBadge status={worker.status} />
              {worker.detail && <span className="hint"> {worker.detail}</span>}
            </dd>
            <dt>Last error</dt>
            <dd className="multiline">{worker.error ?? "none"}</dd>
          </dl>
          <div className="placeholder">
            <h3>System info</h3>
            <p className="hint" />
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="actions">
            {worker.status !== "connected" && (
              <button type="button" onClick={retry}>
                Retry now
              </button>
            )}
            {worker.kind !== "local" && (
              <button type="button" className="danger" onClick={remove}>
                Remove
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
