// Newline-delimited JSON over a Unix stream socket: the framing of the controller-worker link
// (docs/spec-nodes.md section 14). One JSON object per `\n`-terminated line.

import type { Socket } from "bun";

export const MAX_LINE_BYTES = 1024 * 1024;
/** Limit for lines from a peer that has not authenticated yet. */
export const MAX_FIRST_LINE_BYTES = 1024;

export class LineTooLong extends Error {
  constructor() {
    super("line too long");
  }
}

/** Splits a byte stream into lines. `maxBytes` may be changed between lines (e.g. after auth). */
export class LineFramer {
  private buffer: Buffer = Buffer.alloc(0);
  constructor(public maxBytes: number) {}

  push(chunk: Uint8Array): void {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
  }

  /** The next complete line, or undefined when none is buffered. Throws `LineTooLong`. */
  next(): string | undefined {
    const end = this.buffer.indexOf(10);
    if (end < 0) {
      if (this.buffer.length > this.maxBytes) throw new LineTooLong();
      return undefined;
    }
    if (end > this.maxBytes) throw new LineTooLong();
    const line = this.buffer.toString("utf8", 0, end);
    this.buffer = this.buffer.subarray(end + 1);
    return line;
  }
}

/** Writes JSON lines to a socket, queueing what the socket does not take at once. */
export class LineWriter {
  private queue: Uint8Array[] = [];
  private ending = false;
  constructor(private socket: Socket<unknown>) {}

  send(message: unknown): void {
    if (this.ending) return;
    this.queue.push(Buffer.from(`${JSON.stringify(message)}\n`));
    this.flush();
  }

  /** Sends what is queued, then ends the socket. */
  end(): void {
    this.ending = true;
    this.flush();
  }

  flush(): void {
    while (this.queue.length > 0) {
      const chunk = this.queue[0]!;
      const written = this.socket.write(chunk);
      if (written < chunk.length) {
        if (written > 0) this.queue[0] = chunk.subarray(written);
        return;
      }
      this.queue.shift();
    }
    if (this.ending) this.socket.end();
  }
}
