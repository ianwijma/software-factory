import { watch } from "node:fs";
import { join } from "node:path";

const DEBOUNCE_MS = 300;

/** Calls `onChange` (debounced 300 ms) when anything in src/, package.json or bun.lock changes. Returns a function that stops watching. */
export function watchCode(root: string, onChange: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(onChange, DEBOUNCE_MS);
  };
  const watchers = [
    watch(join(root, "src"), { recursive: true }, changed),
    watch(join(root, "package.json"), changed),
    watch(join(root, "bun.lock"), changed),
  ];
  for (const watcher of watchers) watcher.on("error", () => {});
  return () => {
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}
