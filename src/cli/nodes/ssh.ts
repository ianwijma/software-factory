import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "../state.ts";
import { type RunOptions, type RunResult, runProcess, shq, tail, type Transport } from "./transport.ts";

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
  private dir: string;
  private forwards: { local: string; spec: string }[] = [];
  private closed = false;

  constructor(
    private target: string,
    private port: number | null,
    instance: string,
  ) {
    this.dir = controlDir(instance);
    // Not ssh's `%C` (40 hex): ssh adds a 17-character temporary suffix while binding, and `%C` overflowed the 108-byte limit with a dev instance id.
    this.ctl = join(this.dir, `c${createHash("sha256").update(`${target}:${port ?? 0}`).digest("hex").slice(0, 12)}`);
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

  /** Forwards a local Unix socket (in the 0700 control dir, so only this user can connect) to `socketPath` on the worker machine. */
  async forward(socketPath: string): Promise<string> {
    // The path is joined with ":" into the -L spec, so it must be plain.
    if (!/^\/[A-Za-z0-9_.\/@%+=,-]+$/.test(socketPath)) throw new Error("The worker reported an unusable socket path.");
    const local = join(this.dir, `f${randomBytes(4).toString("hex")}`);
    rmSync(local, { force: true }); // a stale file would make ssh fail to bind
    const spec = `${local}:${socketPath}`;
    const result = await runProcess(this.mux("-O", "forward", "-L", spec, ...this.portArgs(), "--", this.target), {
      timeoutMs: 15_000,
      signal: this.abort.signal,
    });
    if (result.code !== 0) throw new Error(`Could not forward the worker socket: ${tail(result.stderr || result.stdout, 5)}`);
    this.forwards.push({ local, spec });
    return local;
  }

  rsyncDest(dir: string) {
    return { args: ["-e", ["ssh", "-S", this.ctl, ...this.portArgs()].join(" ")], dest: `${this.target}:${dir}/` };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    if (!this.master) return;
    for (const { local, spec } of this.forwards) {
      await runProcess(this.mux("-O", "cancel", "-L", spec, ...this.portArgs(), "--", this.target), { timeoutMs: 5000 }).catch(() => {});
      rmSync(local, { force: true });
    }
    this.forwards = [];
    await runProcess(this.mux("-O", "exit", ...this.portArgs(), "--", this.target), { timeoutMs: 5000 }).catch(() => {});
    if (this.master.exitCode === null) this.master.kill();
  }
}
