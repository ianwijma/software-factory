import type { Database } from "bun:sqlite";
import { hostname } from "node:os";
import { join } from "node:path";
import { type Migration, openDb } from "./db";
import { ensureStateDir } from "./state";

// Schema: docs/spec-nodes.md sections 8 and 12. Never edit a shipped migration; append.

export const controllerMigrations: Migration[] = [
  {
    up(db: Database) {
      db.run(`CREATE TABLE identity (
        id            INTEGER PRIMARY KEY CHECK (id = 1),
        controller_id TEXT    NOT NULL,
        name          TEXT    NOT NULL,
        created_at    INTEGER NOT NULL
      ) STRICT`);
      db.run(`CREATE TABLE workers (
        id          TEXT    PRIMARY KEY,
        name        TEXT    NOT NULL UNIQUE,
        ssh_target  TEXT,
        ssh_port    INTEGER CHECK (ssh_port BETWEEN 1 AND 65535),
        kind        TEXT    NOT NULL CHECK (kind IN ('local', 'installed', 'managed')),
        worker_id   TEXT    UNIQUE,
        secret      BLOB    CHECK (length(secret) = 32),
        added_at    INTEGER NOT NULL,
        paired_at   INTEGER,
        CHECK ((kind = 'local') = (ssh_target IS NULL)),
        CHECK ((worker_id IS NULL) = (secret IS NULL) AND (secret IS NULL) = (paired_at IS NULL))
      ) STRICT`);
      db.run("CREATE UNIQUE INDEX workers_target ON workers (ssh_target, IFNULL(ssh_port, 0))");
      db.run("CREATE UNIQUE INDEX workers_one_local ON workers (kind) WHERE kind = 'local'");
      db.run("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");

      const now = Date.now();
      const name = hostname();
      db.query("INSERT INTO identity (id, controller_id, name, created_at) VALUES (1, ?, ?, ?)").run(crypto.randomUUID(), name, now);
      db.query("INSERT INTO workers (id, name, ssh_target, kind, added_at) VALUES ('local', ?, NULL, 'local', ?)").run(name, now);
    },
  },
];

export const workerMigrations: Migration[] = [
  {
    up(db: Database) {
      db.run(`CREATE TABLE identity (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        worker_id  TEXT    NOT NULL,
        name       TEXT    NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT`);
      db.run(`CREATE TABLE controllers (
        controller_id TEXT    PRIMARY KEY,
        name          TEXT    NOT NULL,
        secret        BLOB    NOT NULL CHECK (length(secret) = 32),
        how           TEXT    NOT NULL CHECK (how IN ('code', 'ssh')),
        paired_at     INTEGER NOT NULL,
        last_seen_at  INTEGER
      ) STRICT`);
      db.run(`CREATE TABLE pairing (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        salt       BLOB    NOT NULL CHECK (length(salt) = 16),
        code_hash  BLOB    NOT NULL CHECK (length(code_hash) = 32),
        expires_at INTEGER NOT NULL,
        tries_left INTEGER NOT NULL CHECK (tries_left BETWEEN 0 AND 5),
        owner_pid  INTEGER NOT NULL
      ) STRICT`);
      db.run("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");

      db.query("INSERT INTO identity (id, worker_id, name, created_at) VALUES (1, ?, ?, ?)").run(crypto.randomUUID(), hostname(), Date.now());
    },
  },
];

/** `<state dir>/controller.db` for this instance. */
export function openControllerDb(instance: string): Database {
  return openDb(join(ensureStateDir(instance), "controller.db"), controllerMigrations);
}

/** `<state dir>/worker.db` for this instance. */
export function openWorkerDb(instance: string): Database {
  return openDb(join(ensureStateDir(instance), "worker.db"), workerMigrations);
}
