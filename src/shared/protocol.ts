// The wire protocol between the CLI and the browser app. Both sides import
// this file. The Zod schemas are the single source of truth: the CLI validates
// everything the browser sends against them, and the TypeScript types are derived.

import { z } from "zod";

const systemInfo = z.object({
  version: z.string(),
  pid: z.number(),
  cwd: z.string(),
});
export type SystemInfo = z.infer<typeof systemInfo>;

export const workerStatuses = ["offline", "connecting", "installing", "needs-pairing", "connected", "error"] as const;
const workerStatus = z.enum(workerStatuses);
export type WorkerStatus = z.infer<typeof workerStatus>;

const workerInfo = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["local", "installed", "managed"]),
  sshTarget: z.string().nullable(),
  sshPort: z.number().nullable(),
  paired: z.boolean(),
  status: workerStatus,
  detail: z.string().optional(),
  error: z.string().optional(),
});
export type WorkerInfo = z.infer<typeof workerInfo>;

/** Requests the browser can make: a params and a result schema per method. Implemented in src/cli/handlers.ts. */
export const methods = {
  ping: {
    params: z.strictObject({ sentAt: z.number() }),
    result: z.object({ sentAt: z.number(), receivedAt: z.number() }),
  },
  "workers.list": {
    params: z.strictObject({}),
    result: z.object({ workers: z.array(workerInfo) }),
  },
  "workers.add": {
    params: z.strictObject({
      name: z.string(),
      sshTarget: z.string(),
      sshPort: z.number().int().optional(),
    }),
    result: z.object({ worker: workerInfo }),
  },
  // Concrete Host aliases from the user's ~/.ssh/config (read-only), for the Add worker suggestions.
  "workers.sshHosts": {
    params: z.strictObject({}),
    result: z.object({
      hosts: z.array(
        z.object({
          alias: z.string(),
          hostName: z.string().optional(),
          user: z.string().optional(),
          port: z.number().optional(),
        }),
      ),
    }),
  },
  "workers.remove": {
    params: z.strictObject({ id: z.string() }),
    result: z.object({}),
  },
  "workers.retry": {
    params: z.strictObject({ id: z.string() }),
    result: z.object({}),
  },
  // The code the user read on the worker's screen. Only works while the worker's status is `needs-pairing`.
  "workers.pair": {
    params: z.strictObject({ id: z.string(), code: z.string().max(32) }),
    result: z.object({}),
  },
  // Forwarded to the worker. `method` must be a key of `workerMethods` (worker-protocol.ts); the controller
  // checks it and validates params and result with that method's schemas.
  "workers.call": {
    params: z.strictObject({ id: z.string(), method: z.string(), params: z.unknown() }),
    result: z.unknown(),
  },
};

/** Messages the CLI pushes to every connected tab: one data schema per event. */
export const events = {
  clients: z.object({ count: z.number() }),
  "workers.status": z.object({
    id: z.string(),
    status: workerStatus,
    detail: z.string().optional(),
    error: z.string().optional(),
  }),
  // The worker list or a pairing changed (also from a console command): load `workers.list` again.
  "workers.changed": z.object({}),
  // A worker event, validated against `workerEvents` and wrapped by the controller.
  "worker.event": z.object({ id: z.string(), name: z.string(), data: z.unknown() }),
};

export type MethodName = keyof typeof methods;
export type EventName = keyof typeof events;

export type Methods = {
  [M in MethodName]: {
    params: z.infer<(typeof methods)[M]["params"]>;
    result: z.infer<(typeof methods)[M]["result"]>;
  };
};

export type Events = { [E in EventName]: z.infer<(typeof events)[E]> };

/** Everything the browser sends. The CLI parses each incoming message with this. */
export const clientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("auth"), token: z.string() }),
  z.object({ type: z.literal("request"), id: z.number(), method: z.string(), params: z.unknown().optional() }),
]);
export type ClientMessage = z.infer<typeof clientMessage>;

export type ServerMessage =
  | { type: "ready"; info: SystemInfo; instance: string }
  | { type: "response"; id: number; ok: true; result: unknown }
  | { type: "response"; id: number; ok: false; error: string }
  | { [E in EventName]: { type: "event"; name: E; data: Events[E] } }[EventName];

export * from "./close-codes.ts";
