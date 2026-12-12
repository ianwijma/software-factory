import { parseArgs } from "node:util";
import type { WorkerInfo } from "../shared/protocol.ts";
import { NewerDbError } from "./db.ts";
import { controlRequest, controllerRunning } from "./control.ts";
import { addDevWorkerTarget } from "./nodes/dev-list.ts";
import { WorkerRegistry } from "./nodes/registry.ts";
import { openControllerDb } from "./schema.ts";
import { ensureStateDir, instanceId } from "./state.ts";

// `software-factory add | workers | remove`: worker management from the console, so an agent can pair a
// worker without the browser (docs/spec-nodes.md section 4). One flow, two ways in:
//  - a controller is running for this instance: the requests go to it over its control socket, so its browser app
//    shows the change at once (it runs the very same handlers as the browser app);
//  - none is running: the command opens the instance's database itself, runs the same registry and link code
//    in this process until the worker is connected, then exits (remote worker daemons keep running).

const USAGE = `Usage: software-factory add <ssh-target> [--code <code> | --code -] [--name <name>] [--dev]
       software-factory workers [--json] [--dev]
       software-factory remove <name-or-target> [--dev]`;

const CODE_ENV = "SOFTWARE_FACTORY_PAIRING_CODE";
const POLL_MS = 500;
const SETTLE_TIMEOUT_MS = 10 * 60_000;
const EXIT_NEEDS_PAIRING = 2;

class Fail extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
  }
}

interface Api {
  /** True when the requests go to a running controller. */
  readonly controller: boolean;
  list(): Promise<WorkerInfo[]>;
  add(input: { name: string; sshTarget: string }): Promise<WorkerInfo>;
  /** Makes sure the worker has a live link and does not wait out a backoff. */
  connect(worker: WorkerInfo): Promise<void>;
  pair(id: string, code: string): Promise<void>;
  remove(id: string): Promise<void>;
  close(): Promise<void>;
}

async function openApi(instance: string, dev: boolean): Promise<Api> {
  if (await controllerRunning(instance)) {
    const ask = <T>(method: Parameters<typeof controlRequest>[1], params: unknown) => controlRequest(instance, method, params) as Promise<T>;
    return {
      controller: true,
      list: async () => (await ask<{ workers: WorkerInfo[] }>("workers.list", {})).workers,
      add: async (input) => (await ask<{ worker: WorkerInfo }>("workers.add", input)).worker,
      connect: async (worker) => void (worker.status === "error" || worker.status === "offline" ? await ask("workers.retry", { id: worker.id }) : undefined),
      pair: async (id, code) => void (await ask("workers.pair", { id, code })),
      remove: async (id) => void (await ask("workers.remove", { id })),
      close: async () => {},
    };
  }
  ensureStateDir(instance);
  const registry = new WorkerRegistry(openControllerDb(instance), dev, instance);
  registry.quiet = true;
  return {
    controller: false,
    list: async () => registry.list(),
    add: async (input) => registry.add(input),
    connect: async (worker) => registry.connect(worker.id),
    pair: (id, code) => registry.pair(id, code),
    remove: (id) => registry.remove(id),
    close: () => registry.stop(),
  };
}

/** The pairing code from `--code <code>`, `--code -` (stdin) or the environment. Never printed. */
async function readCode(option: string | undefined): Promise<string | undefined> {
  const raw = option === "-" ? await Bun.stdin.text() : (option ?? process.env[CODE_ENV]);
  if (raw === undefined) return undefined;
  const code = raw.trim();
  if (code === "") throw new Fail(option === "-" ? "No code on stdin." : "The pairing code is empty.");
  return code;
}

function find(workers: WorkerInfo[], key: string): WorkerInfo | undefined {
  const matches = workers.filter((worker) => worker.name === key || worker.sshTarget === key);
  if (matches.length > 1) throw new Fail(`"${key}" matches more than one worker; use the name.`);
  return matches[0];
}

const line = (worker: WorkerInfo) =>
  [worker.name, worker.sshTarget ?? "local", worker.status, worker.paired ? "paired" : "not paired", worker.error?.split("\n")[0] ?? worker.detail ?? ""].join("  ").trimEnd();

/** Polls until `done` accepts the worker, printing each new status line. Fails on `error`, or when a started connection drops. */
async function waitFor(api: Api, id: string, done: (worker: WorkerInfo) => boolean, label: string): Promise<WorkerInfo> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let last = "";
  let seenActive = false;
  while (Date.now() < deadline) {
    const worker = (await api.list()).find((w) => w.id === id);
    if (!worker) throw new Fail("The worker disappeared (removed elsewhere?).");
    if (done(worker)) return worker;
    const text = `${worker.status}${worker.detail ? `: ${worker.detail}` : ""}`;
    if (text !== last && worker.status !== "offline") console.log(`  ${text}`);
    last = text;
    if (worker.status === "error") throw new Fail(`${label} failed: ${worker.error?.split("\n")[0] ?? worker.detail ?? "unknown error"}`);
    if (worker.status === "offline" && seenActive) throw new Fail(`${label} failed: ${worker.detail ?? "the connection was lost"}`);
    if (worker.status !== "offline") seenActive = true;
    await Bun.sleep(POLL_MS);
  }
  throw new Fail(`${label} timed out.`);
}

async function add(api: Api, target: string, name: string | undefined, codeOption: string | undefined, dev: boolean) {
  const code = await readCode(codeOption);
  let worker = find(await api.list(), target);
  if (worker && worker.sshTarget !== target) throw new Fail(`"${target}" is the name of another worker (${worker.sshTarget}); use its ssh target or another name.`);
  if (worker) {
    if (dev && worker.sshPort === null) addDevWorkerTarget(target); // already known to this instance: still belongs on the shared list
    console.log(`${worker.name} is already in the list (${worker.status}${worker.paired ? ", paired" : ""}).`);
    await api.connect(worker);
    if (worker.status === "error" || worker.status === "offline") await Bun.sleep(1000); // let the new attempt replace the old status
  } else {
    worker = await api.add({ name: name ?? target, sshTarget: target });
    console.log(`Added ${worker.name}${api.controller ? " to the running controller" : ""}. Preparing it over ssh...`);
  }
  const id = worker.id;

  const settled = await waitFor(api, id, (w) => w.status === "connected" || w.status === "needs-pairing", "Preparing the worker");
  if (settled.status === "connected") {
    console.log(`OK: ${settled.name} is paired and connected.${code !== undefined ? " (It was already paired; the code was not used.)" : ""}`);
    return;
  }

  if (code === undefined) {
    const flag = dev ? " --dev" : "";
    throw new Fail(
      `NEEDS PAIRING: ${settled.name} is ready but not paired.\n` +
        `  1. On ${target} run: software-factory worker --json   (read the code from the "code" line)\n` +
        `  2. Then run, with the code on stdin: software-factory add ${target}${flag} --code -`,
      EXIT_NEEDS_PAIRING,
    );
  }
  console.log("Pairing...");
  try {
    await api.pair(id, code);
  } catch (error) {
    throw new Fail(`ERROR: pairing refused. ${error instanceof Error ? error.message : String(error)}`);
  }
  await waitFor(api, id, (w) => w.status === "connected", "Connecting after pairing");
  console.log(`OK: ${settled.name} is paired and connected.`);
}

async function remove(api: Api, key: string) {
  const worker = find(await api.list(), key);
  if (!worker) throw new Fail(`No worker named or targeting "${key}". Run \`software-factory workers\`.`);
  if (worker.kind === "local") throw new Fail("The local worker cannot be removed.");
  if (worker.paired && worker.status !== "connected") {
    // The worker is told to forget this controller only while connected.
    console.log("Reaching the worker to unpair it...");
    await api.connect(worker);
    try {
      await waitFor(api, worker.id, (w) => w.status === "connected", "Reaching the worker");
    } catch (error) {
      console.log(`Warning: ${error instanceof Error ? error.message : String(error)} Removing it here only; run \`software-factory unpair --all\` on the worker.`);
    }
  }
  await api.remove(worker.id);
  console.log(`OK: removed ${worker.name}.`);
}

async function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dev: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      code: { type: "string" },
      name: { type: "string" },
    },
  });
  const [command, argument] = positionals;
  const valid =
    (command === "add" && argument !== undefined && positionals.length === 2 && !values.json) ||
    (command === "workers" && positionals.length === 1 && values.code === undefined && values.name === undefined) ||
    (command === "remove" && argument !== undefined && positionals.length === 2 && !values.json && values.code === undefined && values.name === undefined);
  if (!valid) throw new Fail(USAGE);

  const instance = instanceId(values.dev);
  const api = await openApi(instance, values.dev);
  try {
    if (command === "add") await add(api, argument!, values.name, values.code, values.dev);
    else if (command === "remove") await remove(api, argument!);
    else {
      const workers = await api.list();
      if (values.json) console.log(JSON.stringify({ instance, controllerRunning: api.controller, workers }, null, 2));
      else {
        if (!api.controller) console.log("(no controller running: statuses are not live; paired workers connect when it starts)");
        for (const worker of workers) console.log(line(worker));
      }
    }
  } finally {
    await api.close();
  }
}

try {
  await run();
  process.exit(0);
} catch (error) {
  if (error instanceof NewerDbError) console.error("The controller database is newer than this code. Update software-factory.");
  else console.error(error instanceof Error ? error.message : String(error));
  process.exit(error instanceof Fail ? error.exitCode : 1);
}
