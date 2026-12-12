import { createHash } from "node:crypto";
import { join } from "node:path";
import { runProcess, shq, tail, type Transport } from "./transport.ts";

// Copies the controller's checkout to a worker folder and installs its dependencies
// (docs/spec-nodes.md sections 6 and 13). Works with both transports.

const EXCLUDES = [".git", "node_modules", "dist"];
// Files the worker owns inside the code folder: `--delete` must not remove them.
const KEEP = [".deps-hash", ".complete"];
const DEPS_TIMEOUT_MS = 5 * 60_000;

/** sha256 of package.json + bun.lock of the checkout. */
export async function depsHash(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const name of ["package.json", "bun.lock"]) hash.update(await Bun.file(join(root, name)).bytes());
  return hash.digest("hex");
}

export interface SyncOptions {
  /** The controller's checkout (project root). */
  root: string;
  /** Absolute folder on the worker machine. */
  dir: string;
  /** Absolute path of Bun on the worker machine. */
  bun: string;
  /** Does the worker machine have rsync? */
  remoteRsync: boolean;
  onProgress(detail: string): void;
}

/** Has a finished copy: used to skip the work for an installed version. */
export async function isComplete(transport: Transport, dir: string): Promise<boolean> {
  return (await transport.run(`test -f ${shq(`${dir}/.complete`)}`)).code === 0;
}

/** Copies the code (rsync, else tar), installs production dependencies when they changed, writes `.complete`. */
export async function syncCode(transport: Transport, options: SyncOptions): Promise<{ depsInstalled: boolean }> {
  const { root, dir } = options;
  const fail = (what: string, text: string) => new Error(`${what} failed:\n${tail(text, 20)}`);

  options.onProgress("copying code");
  const prepare = await transport.run(`mkdir -p ${shq(dir)} && rm -f ${shq(`${dir}/.complete`)}`);
  if (prepare.code !== 0) throw fail(`Creating ${dir}`, prepare.stderr);

  if (options.remoteRsync && Bun.which("rsync")) {
    const target = transport.rsyncDest(dir);
    const rsync = await runProcess(
      [
        // --inplace: rsync's default temp-file + rename gives a file a new inode, which `bun --watch` on the worker does not notice.
        // --checksum: the default quick check (same size and same mtime to the second) skipped an edit saved twice within one second.
        "rsync", "-az", "--delete", "--inplace", "--checksum",
        ...[...EXCLUDES, ...KEEP].flatMap((pattern) => ["--exclude", pattern]),
        ...target.args,
        `${root}/`, target.dest,
      ],
      { timeoutMs: 5 * 60_000 },
    );
    if (rsync.code !== 0) throw fail("rsync", rsync.stderr || rsync.stdout);
  } else {
    // Fallback without rsync: tar the checkout, unpack next to the old folder, then swap.
    const tar = Bun.spawn(["tar", "-cz", ...EXCLUDES.map((pattern) => `--exclude=${pattern}`), "-C", root, "."], { stdout: "pipe", stderr: "pipe" });
    const [archive, tarErr] = await Promise.all([new Response(tar.stdout).bytes(), new Response(tar.stderr).text()]);
    if ((await tar.exited) !== 0) throw fail("tar", tarErr);
    const d = shq(dir);
    const swap = await transport.run(
      `set -e; rm -rf ${d}.new; mkdir -p ${d}.new; tar -xzf - -C ${d}.new; ` +
        `for k in node_modules .deps-hash; do if [ -e ${d}/$k ]; then mv ${d}/$k ${d}.new/$k; fi; done; ` +
        `rm -rf ${d}; mv ${d}.new ${d}`,
      { stdin: archive, timeoutMs: 5 * 60_000 },
    );
    if (swap.code !== 0) throw fail("Unpacking the code", swap.stderr);
  }

  const hash = await depsHash(root);
  const have = await transport.run(`cat ${shq(`${dir}/.deps-hash`)} 2>/dev/null`);
  const depsInstalled = have.stdout.trim() !== hash;
  if (depsInstalled) {
    options.onProgress("installing dependencies");
    const install = await transport.run(
      `cd ${shq(dir)} && ${shq(options.bun)} install --frozen-lockfile --production && printf %s ${shq(hash)} > .deps-hash`,
      { timeoutMs: DEPS_TIMEOUT_MS, onLine: (line) => options.onProgress(`installing dependencies: ${line}`) },
    );
    if (install.code !== 0) throw fail("bun install", `${install.stdout}\n${install.stderr}`);
  }

  const done = await transport.run(`touch ${shq(`${dir}/.complete`)}`);
  if (done.code !== 0) throw fail("Marking the copy complete", done.stderr);
  return { depsInstalled };
}
