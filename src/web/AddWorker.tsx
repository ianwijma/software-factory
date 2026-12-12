import { type FormEvent, useEffect, useState } from "react";
import type { Methods } from "../shared/protocol.ts";
import { connection } from "./connection.ts";

type SshHost = Methods["workers.sshHosts"]["result"]["hosts"][number];

export function AddWorker({ onDone, onCancel }: { onDone(id: string): void; onCancel(): void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [hosts, setHosts] = useState<SshHost[]>([]);

  useEffect(() => {
    connection
      .request("workers.sshHosts", {})
      .then((r) => setHosts(r.hosts))
      .catch(() => {});
  }, []);

  const picked = hosts.find((h) => h.alias === target);
  const hint = picked && [picked.user && `${picked.user}@`, picked.hostName, picked.port && `:${picked.port}`].filter(Boolean).join("");

  function pickTarget(value: string) {
    setTarget(value);
    if (name === "" && hosts.some((h) => h.alias === value)) setName(value);
  }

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
          <input
            name="name"
            required
            maxLength={64}
            autoComplete="off"
            placeholder="build-box"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          SSH target
          <input
            name="target"
            required
            autoComplete="off"
            placeholder="user@host or an ssh config alias"
            list="ssh-hosts"
            value={target}
            onChange={(e) => pickTarget(e.target.value)}
          />
          <datalist id="ssh-hosts">
            {hosts.map((h) => (
              <option key={h.alias} value={h.alias}>
                {h.hostName ?? ""}
              </option>
            ))}
          </datalist>
          {hint && <small>{hint}</small>}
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
