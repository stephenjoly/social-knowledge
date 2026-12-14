export type NoteSaveStatus = "idle" | "waiting" | "saving" | "saved" | "failed";

/** One writer per open capture. The editor keeps the raw text and caret. */
export function createNoteAutosave(
  initial: string | null,
  write: (note: string | null) => Promise<void>,
  report: (status: NoteSaveStatus) => void,
) {
  let latest = initial;
  let saved: string | null | undefined = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<boolean> | undefined;

  function stopTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  function edit(text: string) {
    stopTimer();
    latest = text.trim() || null;
    if (!writing && latest === saved) {
      report("idle");
      return;
    }
    if (!writing) report("waiting");
    timer = setTimeout(flush, 700);
  }

  async function saveLatest() {
    report("saving");
    while (saved !== latest) {
      const sent = latest;
      try {
        await write(sent);
        saved = sent;
      } catch {
        // The server may have accepted the write before the response was lost.
        saved = undefined;
        if (latest === sent) {
          stopTimer();
          report("failed");
          return false;
        }
      }
      // A newer edit may still be in its quiet period. If a flush already
      // consumed its timer, write it now before letting the viewer leave.
      if (timer !== undefined && latest !== saved) {
        report("waiting");
        return false;
      }
    }
    stopTimer();
    report("saved");
    return true;
  }

  function flush() {
    stopTimer();
    if (writing) return writing;
    if (latest === saved) return;
    writing = saveLatest().finally(() => {
      writing = undefined;
    });
    return writing;
  }

  return { edit, flush, stopTimer };
}
