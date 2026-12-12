import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "../..");

/**
 * Which instance this process belongs to. Installed runs are `main`. A dev run
 * gets `dev-` plus 10 hex chars of sha256(hostname + ":" + realpath of the checkout),
 * so every worktree has its own instance and nothing is shared between them.
 */
export function instanceId(dev: boolean): string {
  if (!dev) return "main";
  const digest = createHash("sha256").update(`${hostname()}:${realpathSync(projectRoot)}`).digest("hex");
  return `dev-${digest.slice(0, 10)}`;
}

/** `$XDG_STATE_HOME/software-factory/<instance>` (default `~/.local/state/...`). */
export function stateDir(instance: string): string {
  const base = process.env.XDG_STATE_HOME?.startsWith("/") ? process.env.XDG_STATE_HOME : join(homedir(), ".local", "state");
  return join(base, "software-factory", instance);
}

/** Creates the instance's state folder, readable only by the current user (0700). */
export function ensureStateDir(instance: string): string {
  const dir = stateDir(instance);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir does not change a folder that already exists, and the umask may have trimmed the mode.
  chmodSync(dir, 0o700);
  return dir;
}
