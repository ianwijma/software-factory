import type { z } from "zod";

// Shared request handling, used by every link that speaks request/response/event
// (the browser link now, the controller-to-worker link later). It is generic over a
// method table: one Zod `params` and `result` schema per method, one handler each.

export interface MethodSchema {
  params: z.ZodType;
  result: z.ZodType;
}

export type MethodTable = Record<string, MethodSchema>;

/** One handler per method in the table. The type forces every method to have one. */
export type HandlerTable<T extends MethodTable> = {
  [M in keyof T]: (params: z.infer<T[M]["params"]>) => z.infer<T[M]["result"]> | Promise<z.infer<T[M]["result"]>>;
};

export type ResponseMessage =
  | { type: "response"; id: number; ok: true; result: unknown }
  | { type: "response"; id: number; ok: false; error: string };

/**
 * Runs one request: known method, valid params, then the handler.
 * Never throws; every failure becomes an `ok: false` response.
 */
export async function handleRequest<T extends MethodTable>(
  table: T,
  handlers: HandlerTable<T>,
  request: { id: number; method: string; params?: unknown },
): Promise<ResponseMessage> {
  const { id, method, params } = request;
  if (!Object.hasOwn(handlers, method) || !Object.hasOwn(table, method)) {
    return { type: "response", id, ok: false, error: `Unknown method: ${method}` };
  }
  const checked = table[method]!.params.safeParse(params);
  if (!checked.success) return { type: "response", id, ok: false, error: "Invalid params" };
  try {
    const handler = handlers[method] as (p: unknown) => unknown;
    return { type: "response", id, ok: true, result: await handler(checked.data) };
  } catch (error) {
    return { type: "response", id, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Answer for a message that failed its schema. Only answers when there is a
 * numeric id to answer to, and never echoes the input.
 */
export function invalidMessageResponse(json: unknown): ResponseMessage | undefined {
  const id = (json as { id?: unknown } | null)?.id;
  if (typeof id !== "number") return undefined;
  return { type: "response", id, ok: false, error: "Invalid message" };
}
