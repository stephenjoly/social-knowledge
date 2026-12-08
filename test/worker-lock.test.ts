import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, link, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorkerLock } from "../src/worker-lock.js";

const roots: string[] = [];
const locks: WorkerLock[] = [];

afterEach(async () => {
  for (const lock of locks.splice(0)) lock.release();
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});

async function lockFile() {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "worker-lock-"));
  roots.push(root);
  return path.join(root, "new-data", "worker.lock.sqlite");
}

function lockAt(file: string) {
  const lock = new WorkerLock(file);
  locks.push(lock);
  return lock;
}

it("creates private storage and hands the lock to a waiting instance", async () => {
  const file = await lockFile();
  const first = lockAt(file);
  const second = lockAt(file);
  expect(first.tryAcquire()).toBe("acquired");
  expect(first.tryAcquire()).toBe("acquired");
  expect(first.isHeld()).toBe(true);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(second.tryAcquire()).toBe("busy");
  expect(second.isHeld()).toBe(false);
  first.release();
  expect(first.isHeld()).toBe(false);
  expect(second.tryAcquire()).toBe("acquired");
  expect(first.tryAcquire()).toBe("busy");
});

it.each(["", "-journal", "-wal", "-shm"])("rejects symlinks, hardlinks and unsafe modes (%s)", async suffix => {
  const file = await lockFile();
  const target = file + ".target";
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(target, "", { mode: 0o600 });
  const member = file + suffix;
  const lock = lockAt(file);
  await symlink(target, member);
  expect(lock.tryAcquire()).toBe("blocked");
  await rm(member);
  await link(target, member);
  expect(lock.tryAcquire()).toBe("blocked");
  await rm(member);
  await writeFile(member, "", { mode: 0o600 });
  await chmod(member, 0o644);
  expect(lock.tryAcquire()).toBe("blocked");
  expect(lock.isHeld()).toBe(false);
});

it("releases ownership after SIGKILL without deleting the lock file", async () => {
  const file = await lockFile();
  const moduleUrl = new URL("../src/worker-lock.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    const { WorkerLock } = await import(process.argv[1]);
    const lock = new WorkerLock(process.argv[2]);
    process.stdout.write(lock.tryAcquire() + "\\n");
    setInterval(() => {}, 1000);
  `, moduleUrl, file], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(child, "exit");
  try {
    const result = await Promise.race([
      once(child.stdout, "data").then(([data]) => String(data).trim()),
      exited.then(() => "child exited"),
    ]);
    expect(result).toBe("acquired");
    const contender = lockAt(file);
    expect(contender.tryAcquire()).toBe("busy");
    child.kill("SIGKILL");
    expect(await exited).toEqual([null, "SIGKILL"]);
    expect(contender.tryAcquire()).toBe("acquired");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});
