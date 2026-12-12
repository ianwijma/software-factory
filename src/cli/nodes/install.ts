import { shq, tail, type Transport } from "./transport.ts";

// Probing a worker machine and installing Bun there (docs/spec-nodes.md section 3).

const INSTALL_TIMEOUT_MS = 5 * 60_000;

/** One fixed remote command. Every fact is a prefixed line, so shell noise (motd) is ignored. */
const majorMinor = (version: string) => version.split(".").slice(0, 2).join(".");

// Bun lookup: `bun` on PATH, else ~/.bun/bin/bun (non-interactive shells often lack the user PATH).
// When both exist, the one with the controller's major.minor wins.
const PROBE_COMMAND = `
WANT=${majorMinor(Bun.version)}
echo "SF-HOME $HOME"
echo "SF-UNAME $(uname -sm)"
B=""
for C in "$(command -v bun 2>/dev/null)" "$HOME/.bun/bin/bun"; do
  if [ -z "$C" ] || [ ! -x "$C" ]; then continue; fi
  V=$("$C" --version 2>/dev/null)
  if [ -z "$B" ]; then B="$C"; BV="$V"; fi
  case "$V" in "$WANT".*) B="$C"; BV="$V"; break;; esac
done
if [ -n "$B" ]; then echo "SF-BUN $B"; echo "SF-BUNVERSION $BV"; fi
for T in curl unzip rsync; do if command -v $T >/dev/null 2>&1; then echo "SF-HAS $T"; fi; done
if ! command -v unzip >/dev/null 2>&1 && command -v busybox >/dev/null 2>&1 && busybox --list 2>/dev/null | grep -qx unzip; then echo "SF-HAS busybox-unzip"; fi
true
`;

export interface Probe {
  home: string;
  os: string;
  arch: string;
  bunPath?: string;
  bunVersion?: string;
  has: Set<string>;
}

export async function probe(transport: Transport, host: string): Promise<Probe> {
  const result = await transport.run(PROBE_COMMAND, { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(`Probing ${host} failed (exit ${result.code}):\n${tail(result.stderr || result.stdout, 10)}`);
  const found: Probe = { home: "", os: "", arch: "", has: new Set() };
  for (const line of result.stdout.split("\n")) {
    const match = /^SF-([A-Z]+) (.*)$/.exec(line.trim());
    if (!match) continue;
    const [, key, value] = match as unknown as [string, string, string];
    if (key === "HOME") found.home = value;
    else if (key === "UNAME") [found.os = "", found.arch = ""] = value.split(" ");
    else if (key === "BUN") found.bunPath = value;
    else if (key === "BUNVERSION") found.bunVersion = value;
    else if (key === "HAS") found.has.add(value);
  }
  if (!found.home.startsWith("/")) throw new Error(`Probing ${host} gave no home folder. Output:\n${tail(result.stdout, 10)}`);
  if (!["Linux", "Darwin"].includes(found.os) || !["x86_64", "aarch64", "arm64"].includes(found.arch)) {
    throw new Error(`unsupported: ${host} is ${found.os} ${found.arch}. Only Linux and macOS on x64 or arm64 work.`);
  }
  return found;
}

/** Does the worker's Bun match the controller's major.minor? */
export function bunMatches(found: Probe): boolean {
  return !!found.bunPath && !!found.bunVersion && majorMinor(found.bunVersion) === majorMinor(Bun.version);
}

/**
 * Installs the controller's Bun version on the worker with the official script (as the ssh user,
 * never sudo). One install per host at a time; progress lines go to `onLine`. Returns a fresh probe.
 */
export async function installBun(transport: Transport, host: string, found: Probe, onLine: (line: string) => void): Promise<Probe> {
  const busyboxUnzip = !found.has.has("unzip") && found.has.has("busybox-unzip");
  if (!found.has.has("curl") || (!found.has.has("unzip") && !busyboxUnzip)) {
    throw new Error(`Bun is missing on ${host}. Install curl and unzip on ${host} (this needs sudo, which this tool never runs), then retry.`);
  }
  const lock = `${found.home}/.bun-sf-install.lock`;
  // Bun's install script needs `unzip`. Where only BusyBox has it, a temporary `unzip` link to BusyBox is put first on PATH for the script (removed after).
  const script = `
LOCK=${shq(lock)}
find "$LOCK" -maxdepth 0 -mmin +10 -exec rm -rf {} \\; 2>/dev/null
if ! mkdir "$LOCK" 2>/dev/null; then echo "another Bun install is running on this machine" >&2; exit 75; fi
trap 'rm -rf "$LOCK"' EXIT
${
  busyboxUnzip
    ? `mkdir "$LOCK/bin" && ln -s "$(command -v busybox)" "$LOCK/bin/unzip" && PATH="$LOCK/bin:$PATH"; export PATH`
    : ""
}
curl -fsSL https://bun.sh/install | SHELL=/bin/sh bash -s ${shq(`bun-v${Bun.version}`)}
`;
  const result = await transport.run(script, { timeoutMs: INSTALL_TIMEOUT_MS, onLine });
  if (result.code !== 0) {
    throw new Error(`Installing Bun ${Bun.version} on ${host} failed (exit ${result.code}):\n${tail(`${result.stdout}\n${result.stderr}`, 20)}`);
  }
  const after = await probe(transport, host);
  if (!bunMatches(after)) {
    throw new Error(`Bun is still not ${majorMinor(Bun.version)}.x on ${host} after the install (found ${after.bunVersion ?? "none"}).`);
  }
  return after;
}
