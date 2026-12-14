import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNoteAutosave } from "../web/pages/note-autosave.js";

function deferredWrite() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("My Notes autosave", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function editor() {
    const write = vi
      .fn<(value: string | null) => Promise<void>>()
      .mockResolvedValue(undefined);
    const report = vi.fn();
    const notes = createNoteAutosave("Original", write, report);
    return { notes, write, report };
  }

  it("waits 700 ms after the last edit and skips unchanged text", async () => {
    const { notes, write, report } = editor();
    notes.edit("Try");
    await vi.advanceTimersByTimeAsync(600);
    notes.edit("Try again");
    await vi.advanceTimersByTimeAsync(699);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledExactlyOnceWith("Try again");
    expect(report).toHaveBeenLastCalledWith("saved");
    notes.edit("Other");
    notes.edit("  Try again\n");
    await vi.runAllTimersAsync();
    expect(write).toHaveBeenCalledTimes(1);
    expect(notes.flush()).toBeUndefined();
  });

  it("flushes a clear immediately and queues an undo behind it", async () => {
    const { notes, write } = editor();
    const clear = deferredWrite();
    write.mockReturnValueOnce(clear.promise);
    notes.edit(" \n ");
    const pending = notes.flush();
    expect(write).toHaveBeenCalledExactlyOnceWith(null);
    notes.edit("Original");
    expect(notes.flush()).toBe(pending);
    expect(write).toHaveBeenCalledTimes(1);
    clear.resolve();
    await expect(pending).resolves.toBe(true);
    await vi.runAllTimersAsync();
    expect(write.mock.calls).toEqual([[null], ["Original"]]);
  });

  it("leaves a newer draft on its own timer when an earlier response arrives", async () => {
    const { notes, write, report } = editor();
    const first = deferredWrite();
    write.mockReturnValueOnce(first.promise);
    notes.edit("First");
    const pending = notes.flush();
    notes.edit("Second");
    first.resolve();
    await expect(pending).resolves.toBe(false);
    expect(report).toHaveBeenLastCalledWith("waiting");
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(700);
    expect(write.mock.calls).toEqual([["First"], ["Second"]]);
    expect(report).toHaveBeenLastCalledWith("saved");
  });

  it("retries a failed write, even if it might have reached the server", async () => {
    const { notes, write, report } = editor();
    write.mockRejectedValueOnce(new Error("Disconnected"));
    notes.edit("Possible change");
    await expect(notes.flush()).resolves.toBe(false);
    expect(report).toHaveBeenLastCalledWith("failed");
    notes.edit("Original");
    await expect(notes.flush()).resolves.toBe(true);
    expect(write.mock.calls).toEqual([["Possible change"], ["Original"]]);
    expect(report).toHaveBeenLastCalledWith("saved");
  });
});
