import { type RunOptions, type RunResult, runProcess, type Transport } from "./transport.ts";

/** The built-in local worker: `sh -c` for commands; the worker's Unix socket is used directly. */
export class LocalTransport implements Transport {
  readonly lost = new Promise<void>(() => {});
  private abort = new AbortController();

  /** `env` overrides the environment of every command (used by proofs, e.g. a scratch HOME). */
  constructor(private env: Record<string, string> = {}) {}

  async start(): Promise<void> {}

  run(cmd: string, opts: RunOptions = {}): Promise<RunResult> {
    // The dev supervisor's token must not leak into the long-lived worker daemon's environment.
    const base = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("SOFTWARE_FACTORY_DEV_")),
    );
    return runProcess(["sh", "-c", cmd], { ...opts, env: { ...base, ...this.env }, signal: this.abort.signal });
  }

  async forward(socketPath: string): Promise<string> {
    return socketPath;
  }

  rsyncDest(dir: string) {
    return { args: [], dest: `${dir}/` };
  }

  async close(): Promise<void> {
    this.abort.abort();
  }
}
