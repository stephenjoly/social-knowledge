import Database from "better-sqlite3";
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";

export class ReanalysisLockError extends Error {
  constructor(readonly kind: "busy" | "blocked") {
    super(kind === "busy" ? "reanalysis_lock_busy" : "reanalysis_lock_blocked");
  }
}
function validate(filename: string): boolean {
  try {
    const stat = lstatSync(filename);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      realpathSync(filename) !== filename ||
      (stat.mode & 0o077) !== 0
    )
      throw new ReanalysisLockError("blocked");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
/** A separate database keeps OS locks alive across awaits without locking the catalog. */
export async function withManifestLock<T>(
  manifest: string,
  action: () => Promise<T>,
): Promise<T> {
  const filename = `${manifest}.lock.sqlite`;
  for (const suffix of ["", "-journal", "-wal", "-shm"])
    validate(filename + suffix);
  if (!validate(filename)) {
    try {
      closeSync(openSync(filename, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  validate(filename);
  const db = new Database(filename, { timeout: 0 });
  try {
    try {
      // Initialize a real SQLite header before holding a transaction: an empty
      // zero-byte database may otherwise defer OS locking.
      db.exec(
        "CREATE TABLE IF NOT EXISTS manifest_lock (id INTEGER PRIMARY KEY)",
      );
      db.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_BUSY")
        throw new ReanalysisLockError("busy");
      throw error;
    }
    const legacy = `${manifest}.lock`;
    if (validate(legacy)) {
      const stat = lstatSync(legacy);
      const token = readFileSync(legacy, "utf8");
      const pid = Number(/^(\d+):[a-f0-9-]+$/.exec(token)?.[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0)
        throw new ReanalysisLockError("blocked");
      try {
        process.kill(pid, 0);
        throw new ReanalysisLockError("blocked");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH")
          throw new ReanalysisLockError("blocked");
      }
      const current = lstatSync(legacy);
      if (
        current.ino !== stat.ino ||
        current.dev !== stat.dev ||
        !validate(legacy) ||
        readFileSync(legacy, "utf8") !== token
      )
        throw new ReanalysisLockError("blocked");
      unlinkSync(legacy);
    }
    return await action();
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
  }
}
