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
    // The folder, not the two files: an editor or git that replaces a file (new inode) ends a watch on the file itself after the first save.
    watch(root, (_event, name) => {
      if (name === "package.json" || name === "bun.lock") changed();
    }),
  ];
  for (const watcher of watchers) watcher.on("error", () => {});
  return () => {
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}
