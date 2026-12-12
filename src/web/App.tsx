import { useState, useSyncExternalStore } from "react";
import { connection, type Status } from "./connection.ts";

const LABELS: Record<Status, string> = {
  connecting: "Connecting…",
  connected: "Connected to the CLI",
  reconnecting: "Connection lost, retrying…",
  unauthorized: "Not authorized",
  "no-token": "No access key",
};

const HINTS: Partial<Record<Status, string>> = {
  reconnecting: "Is the CLI still running?",
  unauthorized: "This link is from an earlier run. Open the link the CLI printed.",
  "no-token": "Open the link the CLI printed in your terminal.",
};

export function App() {
  const { status, info, clients } = useSyncExternalStore(connection.subscribe, connection.getState);
  const [ping, setPing] = useState<string>();

  async function sendPing() {
    try {
      const { sentAt } = await connection.request("ping", { sentAt: performance.now() });
      setPing(`${(performance.now() - sentAt).toFixed(1)} ms round trip`);
    } catch (error) {
      setPing(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <main className="card">
      <h1>Software Factory</h1>
      <p className="status" data-status={status} role="status">
        <span className="dot" aria-hidden="true" />
        {LABELS[status]}
      </p>

      {HINTS[status] && <p className="hint">{HINTS[status]}</p>}

      {status === "connected" && info && (
        <>
          <dl>
            <dt>Version</dt>
            <dd>{info.version}</dd>
            <dt>Process</dt>
            <dd>{info.pid}</dd>
            <dt>Folder</dt>
            <dd>{info.cwd}</dd>
            <dt>Open tabs</dt>
            <dd>{clients}</dd>
          </dl>
          <div className="actions">
            <button type="button" onClick={sendPing}>
              Ping the CLI
            </button>
            <span className="hint" aria-live="polite">
              {ping}
            </span>
          </div>
        </>
      )}
    </main>
  );
}
