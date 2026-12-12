// Read-only view of the user's ~/.ssh/config, used only to suggest hosts in the Add worker form.
// Never writes any ssh file. Missing or unreadable files give an empty list.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Glob } from "bun";

export type SshHost = { alias: string; hostName?: string; user?: string; port?: number };

const MAX_DEPTH = 3;
const MAX_FILES = 200;

function readText(path: string): string | undefined {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

// Expands one Include argument (relative to the ssh dir, `~` allowed, globs allowed) to existing files.
function expandInclude(arg: string, sshDir: string): string[] {
  const pattern = arg.startsWith("~/") ? join(homedir(), arg.slice(2)) : isAbsolute(arg) ? arg : join(sshDir, arg);
  if (!/[*?[{]/.test(pattern)) return [pattern];
  const root = pattern.startsWith("/") ? "/" : sshDir;
  try {
    return [...new Glob(pattern.replace(/^\//, "")).scanSync({ cwd: root, absolute: true, onlyFiles: true })].sort();
  } catch {
    return [];
  }
}

// Splits `Keyword value` or `Keyword=value`, honouring double quotes.
function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|[^\s=]+/g)].map((m) => m[1] ?? m[0]);
}

export function readSshHosts(sshDir = join(homedir(), ".ssh")): SshHost[] {
  const hosts = new Map<string, SshHost>();
  const seen = new Set<string>();

  function parse(path: string, depth: number): void {
    if (seen.has(path) || seen.size >= MAX_FILES) return;
    seen.add(path);
    const text = readText(path);
    if (text === undefined) return;
    let current: SshHost[] = [];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === "" || line.startsWith("#")) continue;
      const [key, ...args] = words(line);
      if (key === undefined) continue;
      switch (key.toLowerCase()) {
        case "include":
          if (depth < MAX_DEPTH) for (const arg of args) for (const file of expandInclude(arg, sshDir)) parse(file, depth + 1);
          break;
        case "host": {
          current = [];
          for (const alias of args) {
            if (/[*?!]/.test(alias) || !/^[A-Za-z0-9._@-]+$/.test(alias)) continue;
            const host = hosts.get(alias) ?? { alias };
            hosts.set(alias, host);
            current.push(host);
          }
          break;
        }
        case "match":
          current = [];
          break;
        case "hostname":
          for (const h of current) h.hostName ??= args[0];
          break;
        case "user":
          for (const h of current) h.user ??= args[0];
          break;
        case "port": {
          const port = Number(args[0]);
          if (Number.isInteger(port) && port >= 1 && port <= 65535) for (const h of current) h.port ??= port;
          break;
        }
      }
    }
  }

  parse(join(sshDir, "config"), 0);
  return [...hosts.values()].sort((a, b) => a.alias.localeCompare(b.alias));
}
