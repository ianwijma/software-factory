// The wire protocol between the controller and a worker daemon (docs/spec-nodes.md sections 4, 5, 14).
// Zod schemas are the source of truth; types are derived. Imported by the worker and the controller.

import { z } from "zod";

/** Result of `system.info` (section 5). */
const systemInfoResult = z.object({
  hostname: z.string(),
  platform: z.string(),
  release: z.string(),
  arch: z.string(),
  uptimeSec: z.number(),
  bunVersion: z.string(),
  appVersion: z.string(),
  instance: z.string(),
  startedAt: z.number(),
});
export type WorkerSystemInfo = z.infer<typeof systemInfoResult>;

/** Requests the controller can make on a worker: a params and a result schema per method. */
export const workerMethods = {
  "system.info": {
    params: z.strictObject({}),
    result: systemInfoResult,
  },
  // Deletes the calling controller's pairing; the worker replies, then closes the socket with 4401 (section 4, Unpair).
  "pairing.forget": {
    params: z.strictObject({}),
    result: z.object({}),
  },
};

/** Messages a worker pushes to the controller: one data schema per event. None yet. */
export const workerEvents = {} satisfies Record<string, z.ZodType>;

export type WorkerMethodName = keyof typeof workerMethods;
export type WorkerEventName = keyof typeof workerEvents;

export type WorkerMethods = {
  [M in WorkerMethodName]: {
    params: z.infer<(typeof workerMethods)[M]["params"]>;
    result: z.infer<(typeof workerMethods)[M]["result"]>;
  };
};

const nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/); // 32 bytes, base64url
const proof = z.string().regex(/^[0-9a-f]{64}$/); // hex HMAC-SHA256

/** First line of every connection: who the worker is. Also the health check (docs/spec-nodes.md section 14). */
export const workerHello = z.object({
  type: z.literal("hello"),
  workerId: z.string(),
  workerName: z.string(),
  nonceW: nonce,
  version: z.string(),
  instance: z.string(),
  pid: z.number(),
});

/** Everything a worker receives. The worker parses each incoming message with this. */
export const controllerToWorker = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pair"), code: z.string().max(32), controllerId: z.string().min(1).max(64), controllerName: z.string().min(1).max(200) }),
  z.object({ type: z.literal("auth"), controllerId: z.string().min(1).max(64), nonceC: nonce, proof }),
  z.object({ type: z.literal("request"), id: z.number(), method: z.string(), params: z.unknown().optional() }),
]);
export type ControllerToWorker = z.infer<typeof controllerToWorker>;

/** Everything a worker sends. The controller parses each incoming message with this. */
export const workerToController = z.union([
  z.discriminatedUnion("type", [
    workerHello,
    // Last line before the worker ends the socket; `code` is a close-codes.ts value.
    z.object({ type: z.literal("close"), code: z.number() }),
    z.object({ type: z.literal("paired"), workerId: z.string(), workerName: z.string(), secret: nonce }),
    z.object({ type: z.literal("pairError"), error: z.string(), triesLeft: z.number() }),
    z.object({ type: z.literal("ready"), instance: z.string(), startedAt: z.number(), proof }),
    z.object({ type: z.literal("event"), name: z.string(), data: z.unknown() }),
  ]),
  // Two shapes share `type: "response"`, so they sit outside the discriminated union.
  z.object({ type: z.literal("response"), id: z.number(), ok: z.literal(true), result: z.unknown() }),
  z.object({ type: z.literal("response"), id: z.number(), ok: z.literal(false), error: z.string() }),
]);
export type WorkerToController = z.infer<typeof workerToController>;

export * from "./close-codes.ts";
