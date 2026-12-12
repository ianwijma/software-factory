import { arch, hostname, platform, release, uptime } from "node:os";
import packageJson from "../../../package.json" with { type: "json" };
import type { workerMethods } from "../../shared/worker-protocol.ts";
import type { HandlerTable } from "../rpc.ts";

export function createWorkerHandlers(context: { instance: string; startedAt: number }): HandlerTable<typeof workerMethods> {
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
  };
}
