import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { Socket } from "bun";
import packageJson from "../../../package.json" with { type: "json" };
import {
  CLOSE_AUTH_TIMEOUT,
  CLOSE_BAD_MESSAGE,
  CLOSE_UNAUTHORIZED,
  type ControllerToWorker,
  controllerToWorker,
  type WorkerToController,
  workerMethods,
} from "../../shared/worker-protocol.ts";
import { LineFramer, LineTooLong, LineWriter, MAX_FIRST_LINE_BYTES, MAX_LINE_BYTES } from "../line-socket.ts";
import { openWorkerDb } from "../schema.ts";
import { handleRequest, invalidMessageResponse } from "../rpc.ts";
import { checkProof, createNonce, makeProof, normalisePairingCode, pairingCodeMatches } from "./auth.ts";
import { createWorkerHandlers } from "./handlers.ts";
import { fetchHealth, pidAlive, runtimePaths } from "./paths.ts";

const AUTH_TIMEOUT_MS = 30_000;
const PAIR_MIN_INTERVAL_MS = 1000;
const MAX_UNAUTHED_SOCKETS = 16;
const DEV_IDLE_EXIT_MS = 10 * 60_000;

interface SocketData {
  authed: boolean;
  controllerId?: string;
  handlers?: ReturnType<typeof createWorkerHandlers>;
  /** Set by `pairing.forget`: close with 4401 once the reply is sent. */
  forgotten?: boolean;
  /** Counted in the unauthenticated limit until it authenticates or closes. */
  counted: boolean;
  closing: boolean;
  nonceW: string;
  framer: LineFramer;
  writer: LineWriter;
  authTimer?: ReturnType<typeof setTimeout>;
}
type Conn = Socket<SocketData>;

/** The long-lived worker daemon (foreground). Resolves never; exits on SIGTERM/SIGINT. */
export async function serveWorker(instance: string, options: { dev?: boolean } = {}): Promise<void> {
  const paths = runtimePaths(instance);
  const db = openWorkerDb(instance);
  const startedAt = Date.now();
  const identity = db.query("SELECT worker_id, name FROM identity WHERE id = 1").get() as { worker_id: string; name: string };
  const authedConns = new Set<Conn>();
  const stillPaired = (conn: Conn) => !!db.query("SELECT 1 FROM controllers WHERE controller_id = ?").get(conn.data.controllerId!);
  // `unpair` runs in another process: drop live sockets of controllers whose row is gone (also checked on each request).
  const sweep = setInterval(() => {
    for (const conn of authedConns) if (!stillPaired(conn)) close(conn, CLOSE_UNAUTHORIZED);
  }, 2000);
  sweep.unref();

  // A leftover socket file is removed only when nothing answers on it.
  if (existsSync(paths.socket)) {
    if (await fetchHealth(paths.socket)) throw new Error(`A worker is already running on ${paths.socket}`);
    unlinkSync(paths.socket);
  }

  let unauthedCount = 0;
  const send = (conn: Conn, message: WorkerToController) => conn.data.writer.send(message);
  /** Sends the close code as a last line, then ends the socket (the Unix-socket form of a WebSocket close). */
  const close = (conn: Conn, code: number) => {
    if (conn.data.closing) return;
    conn.data.closing = true;
    send(conn, { type: "close", code });
    conn.data.writer.end();
    // A peer that never closes its side must not hold the socket (and its slot) forever.
    setTimeout(() => conn.terminate(), 2000).unref();
  };

  // Pairing by code (docs/spec-nodes.md section 4): one try per second for the whole daemon.
  let lastPairTryAt = 0;
  function handlePair(message: Extract<ControllerToWorker, { type: "pair" }>): WorkerToController {
    const row = db.query("SELECT salt, code_hash, expires_at, tries_left, owner_pid FROM pairing WHERE id = 1").get() as
      | { salt: Uint8Array; code_hash: Uint8Array; expires_at: number; tries_left: number; owner_pid: number }
      | null;
    const now = Date.now();
    if (now - lastPairTryAt < PAIR_MIN_INTERVAL_MS) {
      return { type: "pairError", error: "too fast: wait a second and try again", triesLeft: row?.tries_left ?? 0 };
    }
    lastPairTryAt = now;
    if (!row || row.expires_at <= now || !pidAlive(row.owner_pid)) {
      return { type: "pairError", error: "pairing is not open: run `software-factory worker` on this machine", triesLeft: 0 };
    }
    if (!pairingCodeMatches(row.salt, row.code_hash, normalisePairingCode(message.code))) {
      const triesLeft = row.tries_left - 1;
      if (triesLeft <= 0) db.query("DELETE FROM pairing WHERE id = 1").run();
      else db.query("UPDATE pairing SET tries_left = ? WHERE id = 1").run(triesLeft);
      return { type: "pairError", error: "wrong code", triesLeft: Math.max(0, triesLeft) };
    }
    const secret = randomBytes(32);
    db.transaction(() => {
      db.query(
        `INSERT INTO controllers (controller_id, name, secret, how, paired_at) VALUES (?, ?, ?, 'code', ?)
         ON CONFLICT(controller_id) DO UPDATE SET name = excluded.name, secret = excluded.secret, how = 'code', paired_at = excluded.paired_at`,
      ).run(message.controllerId, message.controllerName, secret, now);
      db.query("DELETE FROM pairing WHERE id = 1").run();
    })();
    return { type: "paired", workerId: identity.worker_id, workerName: identity.name, secret: secret.toString("base64url") };
  }

  async function onLine(conn: Conn, line: string): Promise<void> {
    const { data } = conn;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return close(conn, CLOSE_BAD_MESSAGE);
    }
    const parsed = controllerToWorker.safeParse(json);

    if (!data.authed) {
      if (!parsed.success) return close(conn, CLOSE_BAD_MESSAGE);
      const message = parsed.data;
      if (message.type === "pair") {
        send(conn, handlePair(message));
        return;
      }
      if (message.type !== "auth") return close(conn, CLOSE_UNAUTHORIZED);
      const row = db.query("SELECT secret FROM controllers WHERE controller_id = ?").get(message.controllerId) as { secret: Uint8Array } | null;
      if (!row || !checkProof(row.secret, "c", data.nonceW, message.nonceC, message.proof)) {
        return close(conn, CLOSE_UNAUTHORIZED);
      }
      clearTimeout(data.authTimer);
      data.authed = true;
      data.controllerId = message.controllerId;
      data.handlers = createWorkerHandlers({ instance, startedAt, db, controllerId: message.controllerId, onForgotten: () => (data.forgotten = true) });
      authedConns.add(conn);
      data.framer.maxBytes = MAX_LINE_BYTES;
      if (data.counted) {
        data.counted = false;
        unauthedCount--;
      }
      db.query("UPDATE controllers SET last_seen_at = ? WHERE controller_id = ?").run(Date.now(), message.controllerId);
      send(conn, { type: "ready", instance, startedAt, proof: makeProof(row.secret, "w", message.nonceC, data.nonceW) });
      return;
    }

    if (!parsed.success) {
      const answer = invalidMessageResponse(json);
      if (answer) send(conn, answer);
      return;
    }
    if (parsed.data.type !== "request") return;
    if (!stillPaired(conn)) return close(conn, CLOSE_UNAUTHORIZED);
    send(conn, await handleRequest(workerMethods, data.handlers!, parsed.data));
    if (data.forgotten) close(conn, CLOSE_UNAUTHORIZED);
  }

  // Only a Unix socket in a 0700 dir: no TCP port, so no other user can reach the worker.
  const server = Bun.listen<SocketData>({
    unix: paths.socket,
    socket: {
      open(conn) {
        conn.data = { authed: false, counted: false, closing: false, nonceW: createNonce(), framer: new LineFramer(MAX_FIRST_LINE_BYTES), writer: new LineWriter(conn) };
        if (unauthedCount >= MAX_UNAUTHED_SOCKETS) {
          conn.data.closing = true;
          conn.end();
          return;
        }
        unauthedCount++;
        conn.data.counted = true;
        conn.data.authTimer = setTimeout(() => close(conn, CLOSE_AUTH_TIMEOUT), AUTH_TIMEOUT_MS);
        send(conn, {
          type: "hello",
          workerId: identity.worker_id,
          workerName: identity.name,
          nonceW: conn.data.nonceW,
          version: packageJson.version,
          instance,
          pid: process.pid,
        });
      },
      data(conn, chunk) {
        if (conn.data.closing) return;
        conn.data.framer.push(chunk);
        try {
          for (let line = conn.data.framer.next(); line !== undefined && !conn.data.closing; line = conn.data.framer.next()) {
            void onLine(conn, line).catch(() => close(conn, CLOSE_BAD_MESSAGE));
          }
        } catch (error) {
          if (error instanceof LineTooLong) close(conn, CLOSE_BAD_MESSAGE);
          else throw error;
        }
      },
      drain(conn) {
        conn.data.writer.flush();
      },
      close(conn) {
        clearTimeout(conn.data.authTimer);
        authedConns.delete(conn);
        if (conn.data.counted) {
          conn.data.counted = false;
          unauthedCount--;
        }
      },
      error() {},
    },
  });

  chmodSync(paths.socket, 0o600);
  writeFileSync(paths.pid, `${process.pid}\n`, { mode: 0o600 });
  console.log(`worker ${instance} listening on ${paths.socket}, pid ${process.pid}`);

  const shutdown = () => {
    server.stop(true);
    unlinkQuietly(paths.socket);
    // Only remove the pid file if it is still ours.
    try {
      if (Number(readFileSync(paths.pid, "utf8")) === process.pid) unlinkQuietly(paths.pid);
    } catch {}
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // A dev worker (started with --dev) whose controller crashed or never came back must not run forever.
  if (options.dev) {
    let idleSince = Date.now();
    setInterval(() => {
      if (authedConns.size > 0) idleSince = Date.now();
      else if (Date.now() - idleSince >= DEV_IDLE_EXIT_MS) {
        console.log("no controller for 10 minutes, exiting");
        shutdown();
      }
    }, 15_000).unref();
  }

  await new Promise<never>(() => {});
}

export function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}
