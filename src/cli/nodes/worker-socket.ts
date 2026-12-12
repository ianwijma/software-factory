import type { Socket } from "bun";
import { z } from "zod";
import {
  CLOSE_UNAUTHORIZED,
  workerEvents,
  workerMethods,
  workerToController,
  type WorkerMethodName,
  type WorkerMethods,
} from "../../shared/worker-protocol.ts";
import { LineFramer, LineWriter, MAX_LINE_BYTES } from "../line-socket.ts";
import { checkProof, createNonce, makeProof } from "../worker/auth.ts";
import { shq, tail, type Transport } from "./transport.ts";

const OPEN_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 30_000;

/** The worker closed with 4401: unknown controller or wrong secret. */
export class AuthRejected extends Error {
  constructor() {
    super("the worker rejected the pairing secret");
  }
}

/** The worker refused the pairing code. The message is shown to the user. */
export class PairRejected extends Error {
  constructor(error: string, triesLeft: number) {
    const tries = `${triesLeft} ${triesLeft === 1 ? "try" : "tries"} left`;
    super(
      error !== "wrong code"
        ? `The worker refused the code: ${error}.`
        : triesLeft > 0
          ? `Wrong code, ${tries}.`
          : "Wrong code, no tries left. The worker now shows a new code.",
    );
  }
}

export interface ControllerIdentity {
  id: string;
  name: string;
}

/**
 * The controller's connection to one worker: newline-delimited JSON over the worker's Unix
 * socket (docs/spec-nodes.md section 14). Opening it runs the whole handshake: hello, auth,
 * ready, and the worker's proof is verified before anything is trusted.
 */
export class WorkerSocket {
  private nextId = 1;
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; schema: z.ZodType; timer: ReturnType<typeof setTimeout> }>();
  /** Resolves when the socket is gone, with the close code. */
  readonly closed: Promise<number>;
  private resolveClosed!: (code: number) => void;
  instance = "";
  startedAt = 0;
  private conn?: Socket<unknown>;
  private writer?: LineWriter;
  private constructor(private onEvent: (name: string, data: unknown) => void) {
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve));
  }

  /**
   * With `pairing`, `secret` is not known yet: after hello the code is sent, and the secret from
   * `paired` is used for auth on the same socket. It is handed to `pairing.onPaired` (to be stored)
   * only after the worker's ready proof checked out.
   */
  static open(
    socketPath: string,
    secret: Uint8Array | undefined,
    controller: ControllerIdentity,
    onEvent: (name: string, data: unknown) => void = () => {},
    pairing?: { code: string; onPaired(workerId: string, secret: Uint8Array): void },
  ): Promise<WorkerSocket> {
    const socket = new WorkerSocket(onEvent);
    return new Promise((resolve, reject) => {
      let phase: "hello" | "paired" | "ready" | "open" = "hello";
      let nonceW = "";
      let nonceC = "";
      let pairedWorkerId = "";
      let closeCode = 1006; // closed without a close line
      let finished = false;
      const framer = new LineFramer(MAX_LINE_BYTES);
      const timer = setTimeout(() => fail(new Error("the worker did not answer the handshake in time")), OPEN_TIMEOUT_MS);
      const fail = (error: Error) => {
        clearTimeout(timer);
        reject(error);
        socket.close();
      };
      const sendAuth = () => {
        nonceC = createNonce();
        phase = "ready";
        socket.send({ type: "auth", controllerId: controller.id, nonceC, proof: makeProof(secret!, "c", nonceW, nonceC) });
      };
      const bad = (text: string) => (phase === "open" ? socket.close() : fail(new Error(text)));

      const onLine = (line: string) => {
        let json: unknown;
        try {
          json = JSON.parse(line);
        } catch {
          return bad("the worker sent invalid JSON");
        }
        const parsed = workerToController.safeParse(json);
        if (!parsed.success) return bad("the worker sent an unexpected message");
        const message = parsed.data;
        if (message.type === "close") {
          closeCode = message.code;
          return;
        }

        if (phase === "hello") {
          if (message.type !== "hello") return fail(new Error(`expected hello from the worker, got ${message.type}`));
          nonceW = message.nonceW;
          if (pairing) {
            phase = "paired";
            socket.send({ type: "pair", code: pairing.code, controllerId: controller.id, controllerName: controller.name });
          } else sendAuth();
        } else if (phase === "paired") {
          if (message.type === "pairError") return fail(new PairRejected(message.error, message.triesLeft));
          if (message.type !== "paired") return fail(new Error(`expected paired from the worker, got ${message.type}`));
          secret = new Uint8Array(Buffer.from(message.secret, "base64url"));
          pairedWorkerId = message.workerId;
          sendAuth();
        } else if (phase === "ready") {
          if (message.type !== "ready") return fail(new Error(`expected ready from the worker, got ${message.type}`));
          // The worker must prove it knows the secret too (a stale or squatting listener cannot).
          if (!checkProof(secret!, "w", nonceC, nonceW, message.proof)) return fail(new Error("the worker's proof is wrong; not trusting it"));
          // Only now is the secret worth storing.
          pairing?.onPaired(pairedWorkerId, secret!);
          phase = "open";
          socket.instance = message.instance;
          socket.startedAt = message.startedAt;
          clearTimeout(timer);
          resolve(socket);
        } else {
          socket.receive(message);
        }
      };

      const onClose = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (phase !== "open") reject(closeCode === CLOSE_UNAUTHORIZED ? new AuthRejected() : new Error(`the worker closed the connection during the handshake (code ${closeCode})`));
        for (const [id, waiting] of socket.pending) {
          clearTimeout(waiting.timer);
          waiting.reject(new Error("The worker connection was lost."));
          socket.pending.delete(id);
        }
        socket.resolveClosed(closeCode);
      };

      Bun.connect({
        unix: socketPath,
        socket: {
          open(conn) {
            socket.conn = conn;
            socket.writer = new LineWriter(conn);
          },
          data(_conn, chunk) {
            framer.push(chunk);
            try {
              for (let line = framer.next(); line !== undefined && !finished; line = framer.next()) onLine(line);
            } catch {
              bad("the worker sent a line that is too long");
            }
          },
          drain: () => socket.writer?.flush(),
          close: onClose,
          error: () => {}, // close follows and carries the outcome
          connectError: (_conn, error) => {
            clearTimeout(timer);
            finished = true;
            reject(new Error(`could not connect to the worker socket: ${error.message}`));
          },
        },
      }).catch((error: Error) => {
        clearTimeout(timer);
        finished = true;
        reject(new Error(`could not connect to the worker socket: ${error.message}`));
      });
    });
  }

  private send(message: unknown): void {
    this.writer?.send(message);
  }

  private receive(message: z.infer<typeof workerToController>): void {
    if (message.type === "event") {
      // Separate trust domain: only known events with valid data are passed on.
      const schemas: Record<string, z.ZodType> = workerEvents;
      if (!Object.hasOwn(schemas, message.name)) return;
      const checked = schemas[message.name]!.safeParse(message.data);
      if (checked.success) this.onEvent(message.name, checked.data);
      return;
    }
    if (message.type !== "response") return;
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (!message.ok) return waiting.reject(new Error(message.error));
    // The worker is a separate trust domain: its result must match the schema.
    const checked = waiting.schema.safeParse(message.result);
    if (checked.success) waiting.resolve(checked.data);
    else waiting.reject(new Error("The worker's answer did not match the expected shape."));
  }

  call<M extends WorkerMethodName>(method: M, params: WorkerMethods[M]["params"]): Promise<WorkerMethods[M]["result"]> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${CALL_TIMEOUT_MS / 1000} s`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, schema: workerMethods[method].result, timer });
      this.send({ type: "request", id, method, params });
    });
  }

  close(): void {
    if (this.writer) this.writer.end();
    else this.conn?.end();
    // The worker answers a FIN with its own; do not wait for a peer that never does.
    const conn = this.conn;
    if (conn) setTimeout(() => conn.terminate(), 2000).unref();
  }
}

const ensureOutput = z.union([
  z.object({ socket: z.string(), version: z.string(), workerId: z.string(), instance: z.string(), pid: z.number(), started: z.boolean().optional() }),
  z.object({ error: z.string(), log: z.string().optional() }),
]);
export type EnsureResult = { socket: string; version: string; workerId: string; instance: string; pid: number; started?: boolean };

export interface EnsureOptions {
  /** Folder of the worker's code (it holds src/cli/main.ts). */
  codeDir: string;
  /** Absolute Bun path on the worker machine; unset = `bun` on PATH, else ~/.bun/bin/bun. */
  bunPath?: string;
  instance: string;
  dev: boolean;
  /** Pairs the controller automatically. The secret goes over stdin, never argv. */
  adopt?: { controllerId: string; controllerName: string; secret: Uint8Array };
}

/** Runs `worker ensure` on the worker machine and parses its `SF-ENSURE` line (other output is ignored). */
export async function ensureWorker(transport: Transport, options: EnsureOptions): Promise<EnsureResult> {
  const bun = options.bunPath ? shq(options.bunPath) : `"$(command -v bun 2>/dev/null || echo "$HOME/.bun/bin/bun")"`;
  const flags = `${options.dev ? " --dev" : ""}${options.adopt ? " --adopt" : ""}`;
  const command = `exec ${bun} ${shq(`${options.codeDir}/src/cli/main.ts`)} worker ensure --instance ${options.instance}${flags}`;
  const stdin = options.adopt
    ? `${JSON.stringify({
        controllerId: options.adopt.controllerId,
        controllerName: options.adopt.controllerName,
        secret: Buffer.from(options.adopt.secret).toString("base64url"),
      })}\n`
    : undefined;

  const result = await transport.run(command, { stdin, timeoutMs: 60_000 });
  const line = result.stdout.split("\n").reverse().find((candidate) => candidate.startsWith("SF-ENSURE "));
  if (!line) throw new Error(`The worker did not start (exit ${result.code}):\n${tail(`${result.stderr}\n${result.stdout}`, 15)}`);
  let parsed: z.infer<typeof ensureOutput>;
  try {
    parsed = ensureOutput.parse(JSON.parse(line.slice("SF-ENSURE ".length)));
  } catch {
    throw new Error(`The worker's ensure answer was not understood: ${line.slice(0, 300)}`);
  }
  if ("error" in parsed) {
    if (parsed.error === "newer") throw new Error("worker is newer, update the controller");
    throw new Error(`The worker did not start: ${parsed.error}${parsed.log ? ` (see ${parsed.log})` : ""}`);
  }
  return parsed;
}

/** Runs `worker stop` for the instance on the worker machine (the daemon exits, its runtime files go). */
export async function stopRemoteWorker(transport: Transport, options: Pick<EnsureOptions, "codeDir" | "bunPath" | "instance">): Promise<void> {
  const bun = options.bunPath ? shq(options.bunPath) : `"$(command -v bun 2>/dev/null || echo "$HOME/.bun/bin/bun")"`;
  const result = await transport.run(`exec ${bun} ${shq(`${options.codeDir}/src/cli/main.ts`)} worker stop --instance ${options.instance}`, { timeoutMs: 20_000 });
  if (result.code !== 0) throw new Error(`worker stop failed:\n${tail(`${result.stderr}\n${result.stdout}`, 10)}`);
}
