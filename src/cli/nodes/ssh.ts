import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "../state.ts";
import { freeLoopbackPort, type RunOptions, type RunResult, runProcess, shq, tail, type Transport } from "./transport.ts";

const START_TIMEOUT_MS = 30_000;

/** `$XDG_RUNTIME_DIR/software-factory/<instance>/ssh` (short path for the 108-byte socket limit), else the state dir. Created 0700. */
function controlDir(instance: string): string {
  const runtime = process.env.XDG_RUNTIME_DIR;
  const base = runtime?.startsWith("/") ? join(runtime, "software-factory", instance) : stateDir(instance);
  const dir = join(base, "ssh");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/**
 * System `ssh` with one ControlMaster per worker (spec section 2). Never `-F`, and host key
 * checking is never touched: the user's ~/.ssh/config and known_hosts apply as they are.
 * `target` and `port` are validated by the registry; the target always follows `--`.
 */
export class SshTransport implements Transport {
  lost: Promise<void> = new Promise(() => {});
  private abort = new AbortController();
  private master?: ReturnType<typeof Bun.spawn>;
  private ctl: string;
  private closed = false;

  constructor(
    private target: string,
    private port: number | null,
    instance: string,
  ) {
    this.ctl = join(controlDir(instance), "%C");
  }

  private portArgs(): string[] {
    return this.port ? ["-p", String(this.port)] : [];
  }

  private mux(...rest: string[]): string[] {
    return ["ssh", "-S", this.ctl, ...rest];
  }

  async start(): Promise<void> {
    // A master left over by a crashed controller would make the new one run without multiplexing.
    await runProcess(this.mux("-O", "exit", ...this.portArgs(), "--", this.target), { timeoutMs: 5000 }).catch(() => {});

    const master = Bun.spawn(
      [
        "ssh", "-M", "-N", "-S", this.ctl,
        "-o", "ControlPersist=no",
        "-o", "BatchMode=yes",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        "-o", "ExitOnForwardFailure=yes",
        ...this.portArgs(),
        "--", this.target,
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "pipe" },
    );
    this.master = master;
    const stderr = new Response(master.stderr as ReadableStream).text();
    this.lost = master.exited.then(() => {});

    const deadline = Date.now() + START_TIMEOUT_MS;
    let exited = false;
    void master.exited.then(() => (exited = true));
    while (!exited && Date.now() < deadline) {
      const check = await runProcess(this.mux("-O", "check", ...this.portArgs(), "--", this.target), { timeoutMs: 5000, signal: this.abort.signal });
      if (check.code === 0) return;
      await Bun.sleep(150);
    }
    if (this.closed) throw new Error("closed");
    if (!exited) {
      master.kill();
      throw new Error(`ssh did not connect to ${this.target} within ${START_TIMEOUT_MS / 1000} s.`);
    }
    const output = tail(await stderr).trim();
    throw new Error(
      `${output || `ssh exited with code ${master.exitCode}`}\n\nHint: run "ssh ${this.target}" once in a terminal to accept the host key and check the login, or set up a key (ssh-keygen, ssh-copy-id). Only keys and the ssh agent work here, never passwords.`,
    );
  }

  run(cmd: string, opts: RunOptions = {}): Promise<RunResult> {
    // `sh -c` makes the command independent of the remote login shell (fish, csh...).
    return runProcess(this.mux(...this.portArgs(), "--", this.target, `sh -c ${shq(cmd)}`), { ...opts, signal: this.abort.signal });
  }

  async forward(socketPath: string): Promise<number> {
    const port = freeLoopbackPort();
    const result = await runProcess(
      this.mux("-O", "forward", "-L", `127.0.0.1:${port}:${socketPath}`, ...this.portArgs(), "--", this.target),
      { timeoutMs: 15_000, signal: this.abort.signal },
    );
    if (result.code !== 0) throw new Error(`Could not forward the worker socket: ${tail(result.stderr || result.stdout, 5)}`);
    return port;
  }

  rsyncDest(dir: string) {
    return { args: ["-e", ["ssh", "-S", this.ctl, ...this.portArgs()].join(" ")], dest: `${this.target}:${dir}/` };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    if (!this.master) return;
    await runProcess(this.mux("-O", "exit", ...this.portArgs(), "--", this.target), { timeoutMs: 5000 }).catch(() => {});
    if (this.master.exitCode === null) this.master.kill();
  }
}
