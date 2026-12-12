import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fetchHealth } from "./paths.ts";
import { stateDir } from "../state.ts";

const STALE_MS = 7 * 24 * 3600_000;
const DEV_INSTANCE = /^dev-[0-9a-f]{10}$/;

/**
 * Removes the code and state folders of old dev instances (spec section 6): `~/.cache/software-factory/dev/<id>`
 * and the matching state folder, when no worker answers on that instance and its `last-used` (touched by every
 * sync) is older than 7 days. Never touches `current`. Best effort: errors are ignored.
 */
export async function sweepStaleDevDirs(current: string): Promise<void> {
  try {
    const root = join(homedir(), ".cache", "software-factory", "dev");
    if (!existsSync(root)) return;
    for (const id of readdirSync(root)) {
      if (id === current || !DEV_INSTANCE.test(id)) continue;
      const dir = join(root, id);
      let usedAt: number;
      try {
        usedAt = statSync(join(dir, "last-used")).mtimeMs;
      } catch {
        usedAt = statSync(dir).mtimeMs;
      }
      if (Date.now() - usedAt < STALE_MS) continue;
      const state = stateDir(id);
      const runtime = process.env.XDG_RUNTIME_DIR?.startsWith("/") ? join(process.env.XDG_RUNTIME_DIR, "software-factory", id) : state;
      if (await fetchHealth(join(runtime, "worker.sock"))) continue; // still running
      for (const path of new Set([dir, state, runtime])) rmSync(path, { recursive: true, force: true });
    }
  } catch {}
}
