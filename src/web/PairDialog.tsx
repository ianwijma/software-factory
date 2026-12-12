import { type FormEvent, useState } from "react";
import type { WorkerInfo } from "../shared/protocol.ts";
import { connection } from "./connection.ts";
import { targetLabel } from "./Workers.tsx";

/** Shown while a worker waits at `needs-pairing`: the user types the code the worker machine displays. */
export function PairDialog({ worker }: { worker: WorkerInfo }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await connection.request("workers.pair", { id: worker.id, code });
      setCode("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card" onSubmit={submit} data-testid="pair-dialog">
      <h3>Pair this worker</h3>
      <p className="hint">
        Run <code>software-factory worker</code> on {targetLabel(worker)}, then type the code it shows.
      </p>
      <label>
        Pairing code
        <input
          name="code"
          value={code}
          onChange={(event) => setCode(event.target.value.toUpperCase())}
          maxLength={32}
          required
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          placeholder="ABCD-EFGH"
        />
      </label>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy || code.trim() === ""}>
          Pair
        </button>
      </div>
    </form>
  );
}
