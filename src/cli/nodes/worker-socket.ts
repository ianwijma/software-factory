import { z } from "zod";
import {
  CLOSE_BAD_MESSAGE,
  CLOSE_UNAUTHORIZED,
  workerEvents,
  workerMethods,
  workerToController,
  type WorkerMethodName,
  type WorkerMethods,
} from "../../shared/worker-protocol.ts";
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

export interface ControllerIdentity {
  id: string;
  name: string;
}

/**
 * The controller's WebSocket to one worker (through a loopback port). Opening it runs the whole
 * handshake: hello, auth, ready, and the worker's proof is verified before anything is trusted.
 */
export class WorkerSocket {
  private nextId = 1;
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; schema: z.ZodType; timer: ReturnType<typeof setTimeout> }>();
  /** Resolves when the socket is gone, with the close code. */
  readonly closed: Promise<number>;
  private resolveClosed!: (code: number) => void;
  instance = "";
  startedAt = 0;
  private constructor(
    private ws: WebSocket,
    private onEvent: (name: string, data: unknown) => void,
  ) {
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve));
  }

  static open(port: number, secret: Uint8Array, controller: ControllerIdentity, onEvent: (name: string, data: unknown) => void = () => {}): Promise<WorkerSocket> {
    // The worker only accepts Host "sf-worker" and no Origin header.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Host: "sf-worker" } } as unknown as string[]);
    const socket = new WorkerSocket(ws, onEvent);
    return new Promise((resolve, reject) => {
      let phase: "hello" | "ready" | "open" = "hello";
      let nonceW = "";
      let nonceC = "";
      const timer = setTimeout(() => fail(new Error("the worker did not answer the handshake in time")), OPEN_TIMEOUT_MS);
      const fail = (error: Error) => {
        clearTimeout(timer);
        reject(error);
        ws.close(CLOSE_BAD_MESSAGE, "handshake failed");
      };

      ws.onmessage = (event) => {
        let json: unknown;
        try {
          json = JSON.parse(String(event.data));
        } catch {
          return phase === "open" ? ws.close(CLOSE_BAD_MESSAGE, "bad message") : fail(new Error("the worker sent invalid JSON"));
        }
        const parsed = workerToController.safeParse(json);
        if (!parsed.success) {
          return phase === "open" ? ws.close(CLOSE_BAD_MESSAGE, "bad message") : fail(new Error("the worker sent an unexpected message"));
        }
        const message = parsed.data;

        if (phase === "hello") {
          if (message.type !== "hello") return fail(new Error(`expected hello from the worker, got ${message.type}`));
          nonceW = message.nonceW;
          nonceC = createNonce();
          phase = "ready";
          ws.send(JSON.stringify({ type: "auth", controllerId: controller.id, nonceC, proof: makeProof(secret, "c", nonceW, nonceC) }));
        } else if (phase === "ready") {
          if (message.type !== "ready") return fail(new Error(`expected ready from the worker, got ${message.type}`));
          // The worker must prove it knows the secret too (a stale or squatting listener cannot).
          if (!checkProof(secret, "w", nonceC, nonceW, message.proof)) return fail(new Error("the worker's proof is wrong; not trusting it"));
          phase = "open";
          socket.instance = message.instance;
          socket.startedAt = message.startedAt;
          clearTimeout(timer);
          resolve(socket);
        } else {
          socket.receive(message);
        }
      };
      ws.onclose = (event) => {
        clearTimeout(timer);
        if (phase !== "open") reject(event.code === CLOSE_UNAUTHORIZED ? new AuthRejected() : new Error(`the worker closed the connection during the handshake (code ${event.code})`));
        for (const [id, waiting] of socket.pending) {
          clearTimeout(waiting.timer);
          waiting.reject(new Error("The worker connection was lost."));
          socket.pending.delete(id);
        }
        socket.resolveClosed(event.code);
      };
      ws.onerror = () => {}; // onclose follows and carries the outcome
    });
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
      this.ws.send(JSON.stringify({ type: "request", id, method, params }));
    });
  }

  close(): void {
    this.ws.close(1000, "closing");
  }
}

const ensureOutput = z.union([
  z.object({ socket: z.string(), version: z.string(), workerId: z.string(), instance: z.string(), pid: z.number() }),
  z.object({ error: z.string(), log: z.string().optional() }),
]);
export type EnsureResult = { socket: string; version: string; workerId: string; instance: string; pid: number };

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
