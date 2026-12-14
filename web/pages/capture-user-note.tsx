import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import { ActionButton } from "../components/ui/primitives";
import { api } from "../shared/api";
import { useUnsavedChanges } from "../unsaved-changes";
import { createNoteAutosave, type NoteSaveStatus } from "./note-autosave";

export type MyNotesHandle = {
  flush: () => Promise<boolean> | undefined;
  failed: boolean;
};

export function MyNotes({
  ref,
  captureId,
  userNote,
  onSaved,
}: {
  ref: Ref<MyNotesHandle>;
  captureId: string;
  userNote: string | null;
  onSaved: (value: string | null) => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(userNote ?? "");
  const [undo, setUndo] = useState<string | null>(null);
  const [status, setStatus] = useState<NoteSaveStatus>("idle");
  // MyNotes is keyed by capture ID. A slow response must never replace the
  // current draft, even when the server trims whitespace on save.
  const [autosave] = useState(() =>
    createNoteAutosave(
      userNote,
      async (note) => {
        const response = await api<{ userNote: string | null }>(
          `/api/v1/captures/${captureId}/user-note`,
          {
            method: "PATCH",
            body: JSON.stringify({ userNote: note }),
            keepalive: true,
          },
        );
        onSaved(response.userNote);
      },
      setStatus,
    ),
  );

  useImperativeHandle(ref, () => ({
    flush: autosave.flush,
    failed: status === "failed",
  }));
  useUnsavedChanges(
    status === "idle" || status === "saved"
      ? null
      : "Your note has unsaved changes.",
    undefined,
  );
  useEffect(() => {
    function onVisibilityChange() {
      if (document.hidden) void autosave.flush();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      autosave.stopTimer();
    };
  }, [autosave]);

  function edit(next: string) {
    // Backspacing through a note should restore the whole deletion, not
    // just the final character. Start a new undo point after each save.
    if (next.trim() && next.length >= value.length) setUndo(null);
    else if (value.trim() && (!undo || status === "saved")) setUndo(value);
    setValue(next);
    autosave.edit(next);
  }

  function restore() {
    if (!undo) return;
    edit(undo);
    void autosave.flush();
    input.current?.focus({ preventScroll: true });
  }

  return (
    <div className="nv-user-note">
      <textarea
        ref={input}
        aria-labelledby="tab-my-notes"
        aria-describedby="my-notes-limit my-notes-help"
        placeholder="What do you want to remember about this post?"
        rows={7}
        maxLength={2000}
        value={value}
        onChange={(event) => edit(event.target.value)}
      />
      <div className="nv-user-note-actions">
        <span id="my-notes-limit">{value.length} / 2,000</span>
        <span role="status">
          {(status === "waiting" || status === "saving") && "Saving…"}
          {status === "saved" && (value.trim() ? "Saved" : "Cleared")}
        </span>
        {!value.trim() && undo && (
          <ActionButton variant="ghost" onClick={restore}>
            Undo
          </ActionButton>
        )}
      </div>
      {status === "failed" && (
        <div className="note-dialog-error" role="alert">
          Couldn’t save your note.
          <ActionButton variant="ghost" onClick={() => void autosave.flush()}>
            Retry
          </ActionButton>
        </div>
      )}
      <p id="my-notes-help" className="nv-user-note-help">
        Notes stay out of summaries. Ask and connected assistants can read them
        on request.
      </p>
    </div>
  );
}
