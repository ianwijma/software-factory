import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { ServerWebSocket } from "bun";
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
import { openWorkerDb } from "../schema.ts";
import { handleRequest, invalidMessageResponse } from "../rpc.ts";
import { checkProof, createNonce, makeProof, normalisePairingCode, pairingCodeMatches } from "./auth.ts";
import { createWorkerHandlers } from "./handlers.ts";
import { fetchHealth, pidAlive, runtimePaths, WORKER_HOST } from "./paths.ts";

const AUTH_TIMEOUT_MS = 30_000;
const PAIR_MIN_INTERVAL_MS = 1000;
const MAX_UNAUTHED_SOCKETS = 16;
const MAX_UNAUTHED_MESSAGE_BYTES = 1024;
const MAX_PAYLOAD_BYTES = 1024 * 1024;

interface SocketData {
  authed: boolean;
  nonceW: string;
  authTimer?: ReturnType<typeof setTimeout>;
}
type Socket = ServerWebSocket<SocketData>;

/** The long-lived worker daemon (foreground). Resolves never; exits on SIGTERM/SIGINT. */
export async function serveWorker(instance: string): Promise<void> {
  const paths = runtimePaths(instance);
  const db = openWorkerDb(instance);
  const startedAt = Date.now();
  const identity = db.query("SELECT worker_id, name FROM identity WHERE id = 1").get() as { worker_id: string; name: string };
  const handlers = createWorkerHandlers({ instance, startedAt });

  // A leftover socket file is removed only when nothing answers on it.
  if (existsSync(paths.socket)) {
    if (await fetchHealth(paths.socket)) throw new Error(`A worker is already running on ${paths.socket}`);
    unlinkSync(paths.socket);
  }

  let unauthedCount = 0;
  const send = (ws: Socket, message: WorkerToController) => ws.send(JSON.stringify(message));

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

  async function onMessage(ws: Socket, raw: string | Buffer): Promise<void> {
    if (!ws.data.authed && raw.length > MAX_UNAUTHED_MESSAGE_BYTES) return ws.close(CLOSE_BAD_MESSAGE, "bad message");
    let json: unknown;
    try {
      json = JSON.parse(String(raw));
    } catch {
      return ws.close(CLOSE_BAD_MESSAGE, "bad message");
    }
    const parsed = controllerToWorker.safeParse(json);

    if (!ws.data.authed) {
      if (!parsed.success) return ws.close(CLOSE_BAD_MESSAGE, "bad message");
      const message = parsed.data;
      if (message.type === "pair") {
        send(ws, handlePair(message));
        return;
      }
      if (message.type !== "auth") return ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
      const row = db.query("SELECT secret FROM controllers WHERE controller_id = ?").get(message.controllerId) as { secret: Uint8Array } | null;
      if (!row || !checkProof(row.secret, "c", ws.data.nonceW, message.nonceC, message.proof)) {
        return ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
      }
      clearTimeout(ws.data.authTimer);
      ws.data.authed = true;
      unauthedCount--;
      db.query("UPDATE controllers SET last_seen_at = ? WHERE controller_id = ?").run(Date.now(), message.controllerId);
      send(ws, { type: "ready", instance, startedAt, proof: makeProof(row.secret, "w", message.nonceC, ws.data.nonceW) });
      return;
    }

    if (!parsed.success) {
      const answer = invalidMessageResponse(json);
      if (answer) send(ws, answer);
      return;
    }
    if (parsed.data.type !== "request") return;
    send(ws, await handleRequest(workerMethods, handlers, parsed.data));
  }

  const server = Bun.serve<SocketData>({
    unix: paths.socket,
    development: false,
    error() {
      return new Response("Internal Server Error", { status: 500 });
    },
    fetch(request, server) {
      // Browsers always send Origin on WebSockets; no legitimate client of this socket does.
      if (request.headers.has("origin") || request.headers.get("host") !== WORKER_HOST) {
        return new Response("Forbidden", { status: 403 });
      }
      const url = new URL(request.url);
      if (url.pathname === "/health" && request.method === "GET") {
        return Response.json({ version: packageJson.version, instance, workerId: identity.worker_id, pid: process.pid });
      }
      if (url.pathname === "/ws") {
        if (unauthedCount >= MAX_UNAUTHED_SOCKETS) return new Response("Too many connections", { status: 503 });
        unauthedCount++;
        if (server.upgrade(request, { data: { authed: false, nonceW: createNonce() } })) return undefined;
        unauthedCount--;
        return new Response("Expected a WebSocket", { status: 426 });
      }
      return new Response("Not found", { status: 404 });
    },
    websocket: {
      data: {} as SocketData,
      maxPayloadLength: MAX_PAYLOAD_BYTES,
      open(ws) {
        ws.data.authTimer = setTimeout(() => ws.close(CLOSE_AUTH_TIMEOUT, "auth timeout"), AUTH_TIMEOUT_MS);
        send(ws, { type: "hello", workerId: identity.worker_id, workerName: identity.name, nonceW: ws.data.nonceW, version: packageJson.version });
      },
      message: onMessage,
      close(ws) {
        clearTimeout(ws.data.authTimer);
        if (!ws.data.authed) unauthedCount--;
      },
    },
  });

  chmodSync(paths.socket, 0o600);
  writeFileSync(paths.pid, `${process.pid}\n`, { mode: 0o600 });
  console.log(`worker ${instance} listening on ${paths.socket}, pid ${process.pid}`);

  const shutdown = () => {
    void server.stop(true);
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

  await new Promise<never>(() => {});
}

export function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}
