// How the controller runs commands on a worker's machine and reaches its Unix socket
// (docs/spec-nodes.md sections 2 and 12). Implemented by local.ts and ssh.ts.

export interface RunOptions {
  /** Written to the command's stdin, then closed. Never put secrets in the command itself. */
  stdin?: string | Uint8Array;
  timeoutMs?: number;
  /** Called for every complete output line (stdout and stderr), while the command runs. */
  onLine?: (line: string) => void;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Transport {
  /** Sets up the connection (ssh: the ControlMaster). Throws with a readable message on failure. */
  start(): Promise<void>;
  /** Runs `cmd` in a POSIX shell on the worker machine. */
  run(cmd: string, opts?: RunOptions): Promise<RunResult>;
  /** Opens a loopback port on this machine that reaches `socketPath` on the worker machine. */
  forward(socketPath: string): Promise<number>;
  /** Resolves when the connection died (ssh master exited). Never resolves for local. */
  readonly lost: Promise<void>;
  /** Kills running commands and tears the connection down. Safe to call twice. */
  close(): Promise<void>;
  /** rsync arguments to copy a folder into `dir` on the worker machine: extra args plus the destination. */
  rsyncDest(dir: string): { args: string[]; dest: string };
}

/** Single-quotes `value` for a POSIX shell. */
export function shq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Spawns `argv`, collects its output and streams complete lines to `onLine`. Never throws on a non-zero exit. */
export async function runProcess(
  argv: string[],
  options: RunOptions & { env?: Record<string, string>; signal?: AbortSignal },
): Promise<RunResult> {
  let timedOut = false;
  const proc = Bun.spawn(argv, {
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin as BlobPart]),
    stdout: "pipe",
    stderr: "pipe",
    env: options.env,
    signal: options.signal,
  });
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
      }, options.timeoutMs)
    : undefined;

  const read = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const decoder = new TextDecoder();
    let all = "";
    let partial = "";
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      all += text;
      if (!options.onLine) continue;
      const lines = (partial + text).split(/\r?\n|\r/);
      partial = lines.pop()!;
      for (const line of lines) if (line.trim()) options.onLine(line);
    }
    if (partial.trim()) options.onLine?.(partial);
    return all;
  };

  const [stdout, stderr] = await Promise.all([read(proc.stdout), read(proc.stderr)]);
  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) return { code: 124, stdout, stderr: `${stderr}\ntimed out after ${Math.round(options.timeoutMs! / 1000)} s` };
  return { code: options.signal?.aborted ? 130 : code, stdout, stderr };
}

/** A free loopback port (probed by binding and releasing it). */
export function freeLoopbackPort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

/** Last `count` non-empty lines of `text`, for error messages. */
export function tail(text: string, count = 20): string {
  return text.trim().split("\n").slice(-count).join("\n");
}
