import { extname, join, resolve, sep } from "node:path";
import type { ServerWebSocket } from "bun";
import {
  CLOSE_AUTH_TIMEOUT,
  CLOSE_BAD_MESSAGE,
  CLOSE_UNAUTHORIZED,
  clientMessage,
  type EventName,
  type Events,
  type MethodName,
  methods,
  type ServerMessage,
  type SystemInfo,
} from "../shared/protocol.ts";
import { handlers } from "./handlers.ts";
import { createToken, securityHeaders, tokenMatches } from "./security.ts";

interface SocketData {
  authed: boolean;
  authTimer?: ReturnType<typeof setTimeout>;
}

type Socket = ServerWebSocket<SocketData>;

/** Default cap on sockets that have not sent their token yet. More are refused with 503. */
const MAX_UNAUTHED_SOCKETS = 16;
/** Limit for the first message of a socket that has not authenticated. */
const MAX_UNAUTHED_MESSAGE_BYTES = 1024;
const MAX_PAYLOAD_BYTES = 1024 * 1024;

export interface ServerOptions {
  /** Built web app to serve. Leave out in dev, where Vite serves the app. */
  webDir?: string;
  /** 0 picks a free port. */
  port?: number;
  /** How long a new socket gets to send its token. */
  authTimeoutMs?: number;
  /** How many sockets may wait to authenticate at once (default 16). */
  maxUnauthedSockets?: number;
  info: SystemInfo;
  /** Dev supervisor only: use this token instead of making a new one, so a restart keeps the open tab. */
  token?: string;
  /** Called with the number of authenticated clients whenever it changes. */
  onClientCount?: (count: number) => void;
}

export interface AppServer {
  /** http://127.0.0.1:<port> */
  origin: string;
  port: number;
  token: string;
  /** Also accept pages served from this origin (the Vite dev server). */
  allowOrigin(origin: string): void;
  broadcast<E extends EventName>(name: E, data: Events[E]): void;
  stop(): Promise<void>;
}

export function startServer(options: ServerOptions): AppServer {
  const token = options.token ?? createToken();
  // Differs on every start, so a tab can tell that the CLI was restarted.
  const instance = crypto.randomUUID();
  const authTimeoutMs = options.authTimeoutMs ?? 5000;
  const allowedOrigins = new Set<string>();
  const allowedHosts = new Set<string>();
  const clients = new Set<Socket>();
  const maxUnauthed = options.maxUnauthedSockets ?? MAX_UNAUTHED_SOCKETS;
  let unauthedCount = 0;

  const send = (ws: Socket, message: ServerMessage): void => {
    ws.send(JSON.stringify(message));
  };

  const broadcast: AppServer["broadcast"] = (name, data) => {
    const message = { type: "event", name, data } as ServerMessage;
    for (const ws of clients) send(ws, message);
  };

  const reject = (ws: Socket) => ws.close(CLOSE_UNAUTHORIZED, "unauthorized");

  async function onMessage(ws: Socket, raw: string | Buffer): Promise<void> {
    // A token message is tiny: do not even parse a big first message.
    if (!ws.data.authed && raw.length > MAX_UNAUTHED_MESSAGE_BYTES) {
      return ws.close(CLOSE_BAD_MESSAGE, "bad message");
    }
    let json: unknown;
    try {
      json = JSON.parse(String(raw));
    } catch {
      return ws.close(CLOSE_BAD_MESSAGE, "bad message");
    }
    // Everything the browser sends is checked against the schema before use.
    const parsed = clientMessage.safeParse(json);

    if (!ws.data.authed) {
      if (!parsed.success) return ws.close(CLOSE_BAD_MESSAGE, "bad message");
      const message = parsed.data;
      // The first message must be the token. Anything else ends the connection.
      if (message.type !== "auth" || !tokenMatches(token, message.token)) return reject(ws);
      clearTimeout(ws.data.authTimer);
      ws.data.authed = true;
      unauthedCount--;
      clients.add(ws);
      send(ws, { type: "ready", info: options.info, instance });
      broadcast("clients", { count: clients.size });
      options.onClientCount?.(clients.size);
      return;
    }

    if (!parsed.success) {
      // Answer only if there is a numeric id to answer to. Never echo the input.
      const id = (json as { id?: unknown } | null)?.id;
      if (typeof id === "number") send(ws, { type: "response", id, ok: false, error: "Invalid message" });
      return;
    }
    if (parsed.data.type !== "request") return;
    const { id, method, params } = parsed.data;
    if (!Object.hasOwn(handlers, method) || !Object.hasOwn(methods, method)) {
      return send(ws, { type: "response", id, ok: false, error: `Unknown method: ${method}` });
    }
    const name = method as MethodName;
    const checked = methods[name].params.safeParse(params);
    if (!checked.success) {
      return send(ws, { type: "response", id, ok: false, error: "Invalid params" });
    }
    try {
      const handler = handlers[name] as (p: unknown) => unknown;
      send(ws, { type: "response", id, ok: true, result: await handler(checked.data) });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      send(ws, { type: "response", id, ok: false, error: text });
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1", // loopback only: never reachable from the network
    port: options.port ?? 0,

    // Never show Bun's error page (it leaks paths and source).
    development: false,
    error() {
      return new Response("Internal Server Error", { status: 500 });
    },

    async fetch(request, server): Promise<Response | undefined> {
      // Blocks DNS rebinding: a hostile site pointing its own name at 127.0.0.1.
      // Checked first, before anything else parses the request.
      if (!allowedHosts.has(request.headers.get("host") ?? "")) {
        return new Response("Forbidden", { status: 403 });
      }

      const url = new URL(request.url);
      if (/%00|\0/i.test(url.pathname)) return new Response("Bad request", { status: 400 });

      if (url.pathname === "/ws") {
        // Browsers do not apply CORS to WebSockets, so the origin is checked here.
        if (!allowedOrigins.has(request.headers.get("origin") ?? "")) {
          return new Response("Forbidden", { status: 403 });
        }
        if (unauthedCount >= maxUnauthed) {
          return new Response("Too many connections", { status: 503 });
        }
        unauthedCount++;
        const upgraded = server.upgrade(request, { data: { authed: false } });
        if (upgraded) return undefined;
        unauthedCount--;
        return new Response("Expected a WebSocket", { status: 426 });
      }

      if (!options.webDir || request.method !== "GET") {
        return new Response("Not found", { status: 404 });
      }
      return serveStatic(options.webDir, url.pathname, securityHeaders(origin));
    },

    websocket: {
      data: {} as SocketData,
      maxPayloadLength: MAX_PAYLOAD_BYTES,
      open(ws) {
        ws.data.authTimer = setTimeout(() => ws.close(CLOSE_AUTH_TIMEOUT, "auth timeout"), authTimeoutMs);
      },
      message: onMessage,
      close(ws) {
        clearTimeout(ws.data.authTimer);
        if (!ws.data.authed) unauthedCount--;
        if (clients.delete(ws)) {
          broadcast("clients", { count: clients.size });
          options.onClientCount?.(clients.size);
        }
      },
    },
  });

  const port = server.port!;
  const origin = `http://127.0.0.1:${port}`;
  const allowOrigin = (value: string) => {
    allowedOrigins.add(value);
    allowedHosts.add(new URL(value).host);
  };
  allowOrigin(origin);

  return {
    origin,
    port,
    token,
    allowOrigin,
    broadcast,
    stop: async () => {
      // Not awaited: Bun's promise never settles when the server closed a socket itself.
      void server.stop(true);
    },
  };
}

async function serveStatic(webDir: string, pathname: string, headers: Record<string, string>) {
  const root = resolve(webDir);
  const index = Bun.file(join(root, "index.html"));

  let relative: string;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    return new Response("Bad request", { status: 400, headers });
  }

  const path = resolve(root, `.${relative}`);
  const insideRoot = path.startsWith(root + sep);
  const file = insideRoot ? Bun.file(path) : index;

  if (await file.exists()) return new Response(file, { headers });
  // Unknown routes get the app (client-side routing); unknown assets get a 404.
  if (extname(relative) === "" && (await index.exists())) return new Response(index, { headers });
  return new Response("Not found", { status: 404, headers });
}
