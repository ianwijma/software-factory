import { randomBytes } from "node:crypto";
import { openWorkerDb } from "../schema.ts";
import { createPairingCode, formatPairingCode, hashPairingCode } from "./auth.ts";
import { ensureDaemon } from "./ensure.ts";

const CODE_LIFETIME_MS = 15 * 60_000;
const POLL_MS = 500;
const TRIES = 5;

/**
 * `software-factory worker`: ensures the daemon, then shows a pairing code until a controller
 * pairs with it (docs/spec-nodes.md section 4). Returns when paired or when nothing needs doing.
 */
export async function runPair(options: { instance: string; newCode: boolean; json?: boolean }): Promise<void> {
  const { instance } = options;
  // --json: one JSON object per line on stdout instead of the human text, so an agent can read the code reliably.
  const say = (human: string, event: Record<string, unknown>) => console.log(options.json ? JSON.stringify(event) : human);
  const db = openWorkerDb(instance);
  try {
    const started = await ensureDaemon(instance, false);
    if ("error" in started) throw new Error(`The worker did not start: ${started.error} (see ${started.log})`);

    const controllers = db.query("SELECT name, paired_at FROM controllers ORDER BY paired_at").all() as { name: string; paired_at: number }[];
    if (controllers.length > 0 && !options.newCode) {
      if (options.json) {
        console.log(JSON.stringify({ event: "already-paired", instance, pid: started.pid, controllers: controllers.map((c) => ({ name: c.name, pairedAt: c.paired_at })) }));
        return;
      }
      console.log(`The worker is running (instance ${instance}, pid ${started.pid}) and paired with:`);
      for (const controller of controllers) console.log(`  ${controller.name} (since ${new Date(controller.paired_at).toLocaleString()})`);
      console.log("Run `software-factory worker --new-code` to pair another controller.");
      return;
    }

    let openedAt = 0;
    const openCode = () => {
      const code = createPairingCode();
      const salt = randomBytes(16);
      openedAt = Date.now();
      db.query(
        `INSERT INTO pairing (id, salt, code_hash, expires_at, tries_left, owner_pid) VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET salt = excluded.salt, code_hash = excluded.code_hash, expires_at = excluded.expires_at,
           tries_left = excluded.tries_left, owner_pid = excluded.owner_pid`,
      ).run(salt, hashPairingCode(salt, code), openedAt + CODE_LIFETIME_MS, TRIES, process.pid);
      if (options.json) {
        console.log(JSON.stringify({ event: "code", code: formatPairingCode(code), expiresInSeconds: CODE_LIFETIME_MS / 1000, tries: TRIES }));
        return;
      }
      console.log(`\n  Pairing code:  ${formatPairingCode(code)}\n`);
      console.log("Add this machine in the browser app, then type the code there.");
      console.log(`Or on the controller machine: software-factory add <ssh-target> --code -   (code on stdin)`);
      console.log(`The code works for 15 minutes and ${TRIES} tries. Press Ctrl+C to cancel.`);
    };

    // Our row is removed on Ctrl+C, SIGTERM or SIGHUP, so a dead `worker` never leaves pairing open.
    const cancel = () => {
      try {
        db.query("DELETE FROM pairing WHERE owner_pid = ?").run(process.pid);
      } catch {}
      process.exit(130);
    };
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    process.on("SIGHUP", cancel); // the terminal was closed

    openCode();
    for (;;) {
      await Bun.sleep(POLL_MS);
      const row = db.query("SELECT expires_at, owner_pid FROM pairing WHERE id = 1").get() as { expires_at: number; owner_pid: number } | null;
      if (row && row.owner_pid !== process.pid) throw new Error("Another `software-factory worker` took over pairing on this machine.");
      if (row && row.expires_at > Date.now()) continue;

      // The row is gone (paired, or 5 wrong tries) or ran out.
      const paired = db.query("SELECT name FROM controllers WHERE paired_at >= ? ORDER BY paired_at DESC LIMIT 1").get(openedAt) as { name: string } | null;
      if (paired) {
        say(`\nPaired with ${paired.name}.`, { event: "paired", controller: paired.name });
        return;
      }
      say(row ? "\nThe code expired. New code:" : "\nToo many wrong tries. New code:", { event: row ? "expired" : "too-many-tries" });
      openCode();
    }
  } finally {
    db.close();
  }
}
