import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** `$XDG_CONFIG_HOME/software-factory/dev-workers` (default `~/.config/...`): the user's own list, read by every dev controller. */
export function devWorkersPath(): string {
  const base = process.env.XDG_CONFIG_HOME?.startsWith("/") ? process.env.XDG_CONFIG_HOME : join(homedir(), ".config");
  return join(base, "software-factory", "dev-workers");
}

/** SSH targets from the list, one per line (`#` starts a comment). A missing or unreadable file gives an empty list. */
export function readDevWorkerTargets(): string[] {
  const path = devWorkersPath();
  try {
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .map((line) => line.replace(/#.*/, "").trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
