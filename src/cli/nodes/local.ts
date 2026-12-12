import type { Socket, TCPSocketListener } from "bun";
import { type RunOptions, type RunResult, runProcess, type Transport } from "./transport.ts";

interface Pipe {
  down: Socket<Pipe>;
  up?: Socket<unknown>;
  toUp: Uint8Array[]; // received from the loopback client, waiting for the Unix socket
  toDown: Uint8Array[]; // received from the Unix socket, waiting for the loopback client
}

/** Writes as much of `queue` as `socket` takes now; the rest waits for its `drain`. */
function flush(socket: Socket<unknown> | undefined, queue: Uint8Array[]): void {
  if (!socket) return;
  while (queue.length > 0) {
    const chunk = queue[0]!;
    const written = socket.write(chunk);
    if (written < chunk.length) {
      if (written > 0) queue[0] = chunk.subarray(written);
      return;
    }
    queue.shift();
  }
}

/** The built-in local worker: `sh -c` for commands, an in-process loopback proxy for the socket. */
export class LocalTransport implements Transport {
  readonly lost = new Promise<void>(() => {});
  private abort = new AbortController();
  private listeners: TCPSocketListener<Pipe>[] = [];
  private pipes = new Set<Pipe>();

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

  async forward(socketPath: string): Promise<number> {
    const listener = Bun.listen<Pipe>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: (down) => {
          const pipe: Pipe = { down, toUp: [], toDown: [] };
          down.data = pipe;
          this.pipes.add(pipe);
          Bun.connect({
            unix: socketPath,
            socket: {
              open: (up) => {
                pipe.up = up;
                flush(up, pipe.toUp);
              },
              data: (_up, data) => {
                pipe.toDown.push(new Uint8Array(data));
                flush(pipe.down, pipe.toDown);
              },
              drain: (up) => flush(up, pipe.toUp),
              close: () => void pipe.down.end(),
              error: () => void pipe.down.end(),
              connectError: () => void pipe.down.end(),
            },
          }).catch(() => void pipe.down.end());
        },
        data: (down, data) => {
          const pipe = down.data;
          pipe.toUp.push(new Uint8Array(data));
          flush(pipe.up, pipe.toUp);
        },
        drain: (down) => flush(down, down.data.toDown),
        close: (down) => {
          this.pipes.delete(down.data);
          down.data.up?.end();
        },
        error: (down) => void down.data.up?.end(),
      },
    });
    this.listeners.push(listener);
    return listener.port;
  }

  rsyncDest(dir: string) {
    return { args: [], dest: `${dir}/` };
  }

  async close(): Promise<void> {
    this.abort.abort();
    for (const listener of this.listeners) listener.stop(true);
    for (const pipe of this.pipes) {
      pipe.down.end();
      pipe.up?.end();
    }
    this.pipes.clear();
    this.listeners = [];
  }
}
