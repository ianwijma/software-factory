import { CLOSE_UNAUTHORIZED } from "../shared/close-codes.ts";
import type {
  ClientMessage,
  MethodName,
  Methods,
  ServerMessage,
  SystemInfo,
  WorkerInfo,
} from "../shared/protocol.ts";
import type { WorkerMethodName, WorkerMethods } from "../shared/worker-protocol.ts";

export type Status = "connecting" | "connected" | "reconnecting" | "unauthorized" | "no-token";

export interface ConnectionState {
  status: Status;
  info?: SystemInfo;
  clients: number;
  /** The workers, with live status; undefined until the first list arrives. */
  workers?: WorkerInfo[];
}

const STORAGE_KEY = "software-factory.token";

/**
 * Takes the token out of the URL fragment and removes it from the address bar
 * and history. sessionStorage keeps it for this tab only, so a reload still works.
 */
function takeToken(): string | null {
  const fromUrl = new URLSearchParams(location.hash.slice(1)).get("token");
  try {
    if (fromUrl) {
      sessionStorage.setItem(STORAGE_KEY, fromUrl);
      history.replaceState(null, "", location.pathname + location.search);
      return fromUrl;
    }
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return fromUrl;
  }
}

class Connection {
  private state: ConnectionState;
  private listeners = new Set<() => void>();
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private token = takeToken();
  private ws?: WebSocket;
  private nextId = 1;
  private attempts = 0;
  private instance?: string;

  constructor() {
    this.state = { status: this.token ? "connecting" : "no-token", clients: 0 };
    if (this.token) this.open();
  }

  getState = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Calls a method on the CLI. Rejects if the connection is down or the CLI reports an error. */
  request<M extends MethodName>(method: M, params: Methods[M]["params"]): Promise<Methods[M]["result"]> {
    if (this.state.status !== "connected") return Promise.reject(new Error("Not connected"));
    const id = this.nextId++;
    this.send({ type: "request", id, method, params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    });
  }

  /** Calls a method on one worker, through the controller. Types come from `workerMethods` (type import only: no zod in the bundle). */
  worker(id: string) {
    return {
      request: <M extends WorkerMethodName>(method: M, params: WorkerMethods[M]["params"]) =>
        this.request("workers.call", { id, method, params }) as Promise<WorkerMethods[M]["result"]>,
    };
  }

  /** Loads the worker list again. Status events keep it current after that. */
  async refreshWorkers() {
    const { workers } = await this.request("workers.list", {});
    this.update({ workers });
  }

  private open() {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    this.ws = ws;
    // The token goes in the first message, never in the URL, so it stays out of logs.
    ws.onopen = () => this.send({ type: "auth", token: this.token! });
    ws.onmessage = (event) => this.receive(JSON.parse(event.data));
    ws.onclose = (event) => this.closed(event.code);
  }

  private send(message: ClientMessage) {
    this.ws?.send(JSON.stringify(message));
  }

  private receive(message: ServerMessage) {
    if (message.type === "ready") {
      // A new instance id means the CLI restarted (dev): reload to get matching code.
      if (this.instance !== undefined && this.instance !== message.instance) return location.reload();
      this.instance = message.instance;
      this.attempts = 0;
      this.update({ status: "connected", info: message.info });
      void this.refreshWorkers().catch(() => {});
    } else if (message.type === "response") {
      const waiting = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.ok) waiting?.resolve(message.result);
      else waiting?.reject(new Error(message.error));
    } else if (message.name === "clients") {
      this.update({ clients: message.data.count });
    } else if (message.name === "workers.changed") {
      void this.refreshWorkers().catch(() => {});
    } else if (message.name === "workers.status") {
      const { id, status, detail, error } = message.data;
      const workers = this.state.workers?.map((worker) => {
        if (worker.id !== id) return worker;
        const { detail: _d, error: _e, ...rest } = worker;
        return { ...rest, status, ...(detail !== undefined && { detail }), ...(error !== undefined && { error }) };
      });
      this.update({ workers });
    }
  }

  private closed(code: number) {
    for (const waiting of this.pending.values()) waiting.reject(new Error("Connection lost"));
    this.pending.clear();

    if (code === CLOSE_UNAUTHORIZED) {
      try {
        sessionStorage.removeItem(STORAGE_KEY);
      } catch {}
      this.update({ status: "unauthorized" });
      return;
    }
    this.update({ status: "reconnecting" });
    const delay = Math.min(5000, 100 * 2 ** this.attempts++);
    setTimeout(() => this.open(), delay);
  }

  private update(change: Partial<ConnectionState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}

export const connection = new Connection();
