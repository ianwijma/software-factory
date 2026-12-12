import type { Methods } from "../shared/protocol.ts";
import { readSshHosts } from "./nodes/ssh-config.ts";
import type { WorkerRegistry } from "./nodes/registry.ts";

export type Handlers = {
  [M in keyof Methods]: (
    params: Methods[M]["params"],
  ) => Methods[M]["result"] | Promise<Methods[M]["result"]>;
};

/** One function per method in the protocol. Only authenticated tabs reach these. */
export function createHandlers(registry: WorkerRegistry): Handlers {
  return {
    ping: ({ sentAt }) => ({ sentAt, receivedAt: Date.now() }),
    "workers.list": () => ({ workers: registry.list() }),
    "workers.add": (params) => ({ worker: registry.add(params) }),
    "workers.sshHosts": () => ({ hosts: readSshHosts() }),
    "workers.remove": async ({ id }) => {
      await registry.remove(id);
      return {};
    },
    "workers.retry": ({ id }) => {
      registry.retry(id);
      return {};
    },
    "workers.pair": async ({ id, code }) => {
      await registry.pair(id, code);
      return {};
    },
    "workers.call": ({ id, method, params }) => registry.call(id, method, params),
  };
}
