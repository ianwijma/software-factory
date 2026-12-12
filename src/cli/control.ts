import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Socket } from "bun";
import { methods } from "../shared/protocol.ts";
import type { Handlers } from "./handlers.ts";
import { LineFramer, LineTooLong, LineWriter } from "./line-socket.ts";
import { handleRequest } from "./rpc.ts";
import { stateDir } from "./state.ts";

// The console commands `add`, `workers` and `remove` talk to a running controller over a Unix socket in the
// instance's state folder (0700, so only this user can reach it). Same newline-delimited JSON and the same
// handlers as the browser app, restricted to the worker-management methods.

export const CONTROL_METHODS = ["workers.list", "workers.add", "workers.pair", "workers.remove", "workers.retry"] as const;
const MAX_LINE = 4096;

export function controlSocketPath(instance: string): string {
  return join(stateDir(instance), "control.sock");
}

/** Is a controller answering on the instance's control socket? */
export async function controllerRunning(instance: string): Promise<boolean> {
  const path = controlSocketPath(instance);
  if (!existsSync(path)) return false;
  try {
    const socket = await Bun.connect({ unix: path, socket: { data() {}, error() {} } });
    socket.end();
    return true;
  } catch {
    return false; // stale file from a crashed controller
  }
}

interface ConnState {
  framer: LineFramer;
  writer: LineWriter;
}

/** Listens for console commands. Returns a stop function that removes the socket file. */
export async function startControlServer(instance: string, handlers: Handlers): Promise<() => void> {
  const path = controlSocketPath(instance);
  if (await controllerRunning(instance)) {
    console.log("Another controller already answers console commands for this instance; `add`, `workers` and `remove` will use that one.");
    return () => {};
  }
  try {
    unlinkSync(path);
  } catch {}

  const listener = Bun.listen<ConnState>({
    unix: path,
    socket: {
      open(socket) {
        socket.data = { framer: new LineFramer(MAX_LINE), writer: new LineWriter(socket) };
      },
      data(socket, chunk) {
        const { framer, writer } = socket.data;
        framer.push(chunk);
        try {
          for (let line = framer.next(); line !== undefined; line = framer.next()) void answer(line, writer);
        } catch (error) {
          if (error instanceof LineTooLong) socket.end();
          else throw error;
        }
      },
      drain(socket) {
        socket.data.writer.flush();
      },
      error() {},
    },
  });

  async function answer(line: string, writer: LineWriter) {
    let request: { id?: unknown; method?: unknown; params?: unknown };
    try {
      request = JSON.parse(line);
    } catch {
      return writer.end();
    }
    const id = typeof request.id === "number" ? request.id : 0;
    if (typeof request.method !== "string" || !(CONTROL_METHODS as readonly string[]).includes(request.method)) {
      return writer.send({ type: "response", id, ok: false, error: "Unknown method" });
    }
    writer.send(await handleRequest(methods, handlers, { id, method: request.method, params: request.params }));
  }

  return () => {
    listener.stop(true);
    try {
      unlinkSync(path);
    } catch {}
  };
}

/** One request to a running controller. Rejects with the controller's message when it refuses. */
export async function controlRequest(instance: string, method: (typeof CONTROL_METHODS)[number], params: unknown): Promise<unknown> {
  const framer = new LineFramer(1024 * 1024);
  const done = Promise.withResolvers<unknown>();
  const socket: Socket<undefined> = await Bun.connect({
    unix: controlSocketPath(instance),
    socket: {
      data(_socket, chunk) {
        framer.push(chunk);
        const line = framer.next();
        if (line === undefined) return;
        const response = JSON.parse(line) as { ok: boolean; result?: unknown; error?: string };
        if (response.ok) done.resolve(response.result);
        else done.reject(new Error(response.error ?? "The controller refused the request."));
      },
      close() {
        done.reject(new Error("The controller closed the connection."));
      },
      error(_socket, error) {
        done.reject(error);
      },
    },
  });
  socket.write(`${JSON.stringify({ id: 1, method, params })}\n`);
  try {
    return await done.promise;
  } finally {
    socket.end();
  }
}
