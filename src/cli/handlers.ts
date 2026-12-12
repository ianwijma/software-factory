import type { Methods } from "../shared/protocol.ts";

type Handlers = {
  [M in keyof Methods]: (
    params: Methods[M]["params"],
  ) => Methods[M]["result"] | Promise<Methods[M]["result"]>;
};

/** One function per method in the protocol. Only authenticated tabs reach these. */
export const handlers: Handlers = {
  ping: ({ sentAt }) => ({ sentAt, receivedAt: Date.now() }),
};
