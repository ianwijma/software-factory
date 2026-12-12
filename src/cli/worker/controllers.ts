import { parseArgs } from "node:util";
import { NewerDbError } from "../db.ts";
import { openWorkerDb } from "../schema.ts";
import { parseInstance } from "./paths.ts";

const USAGE = "Usage: software-factory controllers [--instance <id>]\n       software-factory unpair <controllerId|--all> [--instance <id>]";

interface Row {
  controller_id: string;
  name: string;
  how: string;
  paired_at: number;
  last_seen_at: number | null;
}

const when = (ms: number | null) => (ms === null ? "never" : new Date(ms).toLocaleString());

/** `software-factory controllers` and `software-factory unpair`; `args` starts with the command name. The daemon notices removed rows itself. */
export async function runControllers(args: string[]): Promise<void> {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { instance: { type: "string" }, all: { type: "boolean", default: false } } });
    const [command, id] = positionals;
    const instance = parseInstance(values.instance);
    if (command === "controllers" ? positionals.length > 1 || values.all : positionals.length > 2 || values.all === (id !== undefined)) throw new Error(USAGE);

    const db = openWorkerDb(instance);
    try {
      if (command === "controllers") {
        const rows = db.query("SELECT controller_id, name, how, paired_at, last_seen_at FROM controllers ORDER BY paired_at").all() as Row[];
        if (rows.length === 0) console.log("No controllers are paired.");
        for (const row of rows) console.log(`${row.name}\n  id:        ${row.controller_id}\n  how:       ${row.how}\n  paired at: ${when(row.paired_at)}\n  last seen: ${when(row.last_seen_at)}`);
        return;
      }
      const removed = values.all ? db.query("DELETE FROM controllers").run().changes : db.query("DELETE FROM controllers WHERE controller_id = ?").run(id!).changes;
      if (!values.all && removed === 0) throw new Error(`No paired controller with id "${id}". Run \`software-factory controllers\`.`);
      console.log(`Unpaired ${removed} controller${removed === 1 ? "" : "s"}.`);
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof NewerDbError) console.error("The worker database is newer than this code. Update software-factory.");
    else console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

await runControllers(process.argv.slice(2));
