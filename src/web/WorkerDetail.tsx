import { useCallback, useEffect, useState } from "react";
import type { WorkerInfo } from "../shared/protocol.ts";
import type { WorkerSystemInfo } from "../shared/worker-protocol.ts";
import { connection } from "./connection.ts";
import { PairDialog } from "./PairDialog.tsx";
import { StatusBadge, targetLabel } from "./Workers.tsx";

function humanUptime(seconds: number): string {
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const parts = [days && `${days} d`, (days || hours) && `${hours} h`, `${minutes} min`, `${total % 60} s`];
  return parts.filter(Boolean).join(" ");
}

function SystemInfoCard({ id, connected }: { id: string; connected: boolean }) {
  const [info, setInfo] = useState<WorkerSystemInfo>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setInfo(await connection.worker(id).request("system.info", {}));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (connected) void load();
  }, [connected, load]);

  return (
    <div className="card">
      <h3>
        System info
        <button type="button" onClick={load} disabled={!connected || loading}>
          Refresh
        </button>
      </h3>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {!connected && <p className="hint">Available when the worker is connected.</p>}
      {connected && info && (
        <dl data-testid="system-info">
          <dt>Hostname</dt>
          <dd>{info.hostname}</dd>
          <dt>OS</dt>
          <dd>
            {info.platform} {info.release}
          </dd>
          <dt>Architecture</dt>
          <dd>{info.arch}</dd>
          <dt>Uptime</dt>
          <dd>{humanUptime(info.uptimeSec)}</dd>
          <dt>Bun</dt>
          <dd>{info.bunVersion}</dd>
          <dt>App version</dt>
          <dd>{info.appVersion}</dd>
          <dt>Instance</dt>
          <dd>{info.instance}</dd>
          <dt>Started at</dt>
          <dd>{new Date(info.startedAt).toLocaleString()}</dd>
        </dl>
      )}
    </div>
  );
}

export function WorkerDetail({ worker, onBack }: { worker: WorkerInfo | undefined; onBack(): void }) {
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);

  async function remove() {
    if (!worker) return;
    setError(undefined);
    setConfirming(false);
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
          {worker.status === "needs-pairing" && <PairDialog worker={worker} />}
          <SystemInfoCard id={worker.id} connected={worker.status === "connected"} />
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
            {worker.kind !== "local" &&
              (confirming ? (
                <>
                  <span className="hint" role="alert">
                    {worker.status === "connected" && worker.paired
                      ? "Remove this worker? It will forget this controller."
                      : "Remove this worker? Its own pairing stays until you run `software-factory unpair` there."}
                  </span>
                  <button type="button" className="danger" onClick={remove}>
                    Yes, remove
                  </button>
                  <button type="button" onClick={() => setConfirming(false)}>
                    Cancel
                  </button>
                </>
              ) : (
                <button type="button" className="danger" onClick={() => setConfirming(true)}>
                  Remove
                </button>
              ))}
          </div>
        </>
      )}
    </section>
  );
}
