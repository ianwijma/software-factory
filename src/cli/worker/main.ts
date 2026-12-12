import { parseArgs } from "node:util";
import { NewerDbError } from "../db.ts";
import { runEnsure } from "./ensure.ts";
import { parseInstance } from "./paths.ts";
import { serveWorker } from "./serve.ts";
import { runStop } from "./stop.ts";

const USAGE = "Usage: software-factory worker serve|ensure|stop [--instance <id>] [--dev] [--adopt]";

/** `software-factory worker <command> ...`; `args` is everything after `worker`. */
export async function runWorker(args: string[]): Promise<void> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        instance: { type: "string" },
        dev: { type: "boolean", default: false },
        adopt: { type: "boolean", default: false },
      },
    });
    const instance = parseInstance(values.instance);
    const command = positionals[0];
    if (positionals.length !== 1 || !["serve", "ensure", "stop"].includes(command!)) throw new Error(USAGE);
    if (values.adopt && command !== "ensure") throw new Error("--adopt only works with ensure");

    if (command === "serve") await serveWorker(instance);
    else if (command === "ensure") await runEnsure({ instance, dev: values.dev, adopt: values.adopt });
    else await runStop(instance);
  } catch (error) {
    if (error instanceof NewerDbError) console.error("The worker database is newer than this code. Update software-factory.");
    else console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

await runWorker(process.argv.slice(3));
