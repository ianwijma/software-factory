import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** One schema step. Never edit a shipped one; only append. `fk: false` is for table rebuilds. */
export type Migration = { up(db: Database): void; fk?: false };

/** The db has a higher `user_version` than this code knows: it was made by newer code. */
export class NewerDbError extends Error {
  constructor(
    readonly path: string,
    readonly found: number,
    readonly known: number,
  ) {
    super(`${path} has schema version ${found}, this code only knows ${known}`);
    this.name = "NewerDbError";
  }
}

function userVersion(db: Database): number {
  return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
}

/** Makes -wal / -shm (when they exist) readable only by the current user. */
function restrictFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
  }
}

/**
 * Opens (and creates) a SQLite db with the pragmas and migrations from docs/spec-nodes.md section 8.
 * Throws `NewerDbError` when the db is newer than `migrations`.
 */
export function openDb(path: string, migrations: Migration[]): Database {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true, strict: true });
  try {
    // busy_timeout first, so the pragmas below also wait for a lock held by another process.
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA secure_delete = ON");
    migrate(db, path, migrations);
    restrictFiles(path);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function migrate(db: Database, path: string, migrations: Migration[]): void {
  const known = migrations.length;
  const check = (found: number) => {
    if (found > known) throw new NewerDbError(path, found, known);
  };
  const before = userVersion(db);
  check(before);
  if (before === known) return;

  // foreign_keys is a no-op inside a transaction, so a rebuild step needs it OFF before BEGIN.
  const rebuild = migrations.slice(before).some((m) => m.fk === false);
  if (rebuild) db.run("PRAGMA foreign_keys = OFF");
  try {
    db.run("BEGIN IMMEDIATE");
    try {
      // Another process may have migrated while we waited for the lock.
      const current = userVersion(db);
      check(current);
      for (const migration of migrations.slice(current)) migration.up(db);
      if (rebuild) {
        const violations = db.query("PRAGMA foreign_key_check").all();
        if (violations.length > 0) throw new Error(`foreign key violations after migration: ${JSON.stringify(violations)}`);
      }
      // PRAGMA does not take bound parameters; `known` is a number we computed.
      db.run(`PRAGMA user_version = ${known}`);
      db.run("COMMIT");
    } catch (error) {
      db.run("ROLLBACK");
      throw error;
    }
  } finally {
    if (rebuild) db.run("PRAGMA foreign_keys = ON");
  }
}
