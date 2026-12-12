import { type FormEvent, useState } from "react";
import { connection } from "./connection.ts";

export function AddWorker({ onDone, onCancel }: { onDone(id: string): void; onCancel(): void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const port = String(form.get("port") ?? "").trim();
    setBusy(true);
    setError(undefined);
    try {
      const { worker } = await connection.request("workers.add", {
        name: String(form.get("name") ?? ""),
        sshTarget: String(form.get("target") ?? ""),
        ...(port !== "" && { sshPort: Number(port) }),
      });
      await connection.refreshWorkers();
      onDone(worker.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <section>
      <h2>Add worker</h2>
      <form onSubmit={submit}>
        <label>
          Name
          <input name="name" required maxLength={64} autoComplete="off" placeholder="build-box" />
        </label>
        <label>
          SSH target
          <input name="target" required autoComplete="off" placeholder="user@host or an ssh config alias" />
        </label>
        <label>
          Port (optional)
          <input name="port" type="number" min={1} max={65535} placeholder="22" />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="submit" disabled={busy}>
            Add worker
          </button>
          <button type="button" className="secondary" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </section>
  );
}
