import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** `$XDG_CONFIG_HOME/software-factory/dev-workers` (default `~/.config/...`): read by every dev controller, written by `add --dev` / `remove --dev`. */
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

/** Puts the target on the list once (file 0600, folder 0700, created when missing). Hand-written lines and comments stay. */
export function addDevWorkerTarget(target: string) {
  if (readDevWorkerTargets().includes(target)) return;
  const path = devWorkersPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const old = existsSync(path) ? readFileSync(path, "utf8") : "";
  writeFileSync(path, `${old}${old === "" || old.endsWith("\n") ? "" : "\n"}${target}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Takes the target off the list: lines that name only this target go; other lines and comments stay. */
export function removeDevWorkerTarget(target: string) {
  const path = devWorkersPath();
  if (!existsSync(path)) return;
  const lines = readFileSync(path, "utf8").split("\n");
  const kept = lines.filter((line) => line.replace(/#.*/, "").trim() !== target);
  if (kept.length !== lines.length) writeFileSync(path, kept.join("\n"), { mode: 0o600 });
}
