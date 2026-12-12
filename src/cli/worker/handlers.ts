import type { Database } from "bun:sqlite";
import { arch, hostname, platform, release, uptime } from "node:os";
import packageJson from "../../../package.json" with { type: "json" };
import type { workerMethods } from "../../shared/worker-protocol.ts";
import type { HandlerTable } from "../rpc.ts";

/** One handler table per authenticated connection: `controllerId` is who is calling. */
export function createWorkerHandlers(context: {
  instance: string;
  startedAt: number;
  db: Database;
  controllerId: string;
  /** Called by `pairing.forget`; the daemon then closes the caller's socket after the reply. */
  onForgotten(): void;
}): HandlerTable<typeof workerMethods> {
  return {
    "system.info": () => ({
      hostname: hostname(),
      platform: platform(),
      release: release(),
      arch: arch(),
      uptimeSec: Math.round(uptime()),
      bunVersion: Bun.version,
      appVersion: packageJson.version,
      instance: context.instance,
      startedAt: context.startedAt,
    }),
    "pairing.forget": () => {
      context.db.query("DELETE FROM controllers WHERE controller_id = ?").run(context.controllerId);
      context.onForgotten();
      return {};
    },
  };
}
