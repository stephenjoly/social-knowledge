import Database from "better-sqlite3";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import path from "node:path";

type LockResult = "acquired" | "busy" | "blocked";
const sidecars = ["-journal", "-wal", "-shm"];

function validate(filename: string): boolean {
  try {
    const stat = lstatSync(filename);
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync(filename) !== filename ||
        (stat.mode & 0o7777) !== 0o600)
      throw new Error("unsafe_worker_lock");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Separate rollback-mode SQLite database; the OS releases its lock on exit. */
export class WorkerLock {
  private database: Database.Database | undefined;
  private readonly filename: string;

  constructor(filename: string) {
    this.filename = path.resolve(filename);
  }

  tryAcquire(): LockResult {
    if (this.isHeld()) return "acquired";
    let db: Database.Database | undefined;
    try {
      const parent = path.dirname(this.filename);
      mkdirSync(parent, { recursive: true });
      if (!lstatSync(parent).isDirectory()) return "blocked";
      // Canonicalize OS aliases in the ancestors (e.g. /var on macOS).
      const filename = path.join(realpathSync(parent), path.basename(this.filename));
      for (const suffix of sidecars) validate(filename + suffix);
      if (!validate(filename)) {
        try {
          closeSync(openSync(filename, "wx", 0o600));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      if (!validate(filename)) return "blocked";
      db = new Database(filename, { timeout: 0, fileMustExist: true });
      // EXCLUSIVE in WAL mode does not have rollback-mode semantics. Do not
      // accept a lock database that has been repurposed as a WAL database.
      if (db.pragma("journal_mode", { simple: true }) !== "delete")
        return "blocked";
      db.exec("CREATE TABLE IF NOT EXISTS worker_lock (id INTEGER PRIMARY KEY)");
      db.exec("BEGIN EXCLUSIVE");
      for (const suffix of ["", ...sidecars]) validate(filename + suffix);
      this.database = db;
      return "acquired";
    } catch (error) {
      const code = (error as { code?: string }).code;
      return code === "SQLITE_BUSY" || code?.startsWith("SQLITE_BUSY_") ? "busy" : "blocked";
    } finally {
      if (db && db !== this.database) db.close();
    }
  }

  isHeld() {
    return this.database?.inTransaction ?? false;
  }

  release() {
    // Closing rolls back the empty transaction; never unlink the lock inode.
    this.database?.close();
    this.database = undefined;
  }
}
