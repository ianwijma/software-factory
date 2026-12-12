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

/** Requests the browser can make: a params and a result schema per method. Implemented in src/cli/handlers.ts. */
export const methods = {
  ping: {
    params: z.strictObject({ sentAt: z.number() }),
    result: z.object({ sentAt: z.number(), receivedAt: z.number() }),
  },
};

/** Messages the CLI pushes to every connected tab: one data schema per event. */
export const events = {
  clients: z.object({ count: z.number() }),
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
