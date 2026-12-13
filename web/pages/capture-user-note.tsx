import { useState } from "react";
import { ActionButton } from "../components/ui/primitives";
import { api } from "../shared/api";
import { useUnsavedChanges } from "../unsaved-changes";

export function MyNotes({
  captureId,
  userNote,
  onSaved,
  onUnsavedChange,
}: {
  captureId: string;
  userNote: string | null;
  onSaved: (value: string | null) => void;
  onUnsavedChange: (summary: string | null) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "failed">(
    "idle",
  );
  const saving = status === "saving";
  const value = draft ?? userNote ?? "";
  const changed = draft !== null && draft.trim() !== (userNote ?? "");
  useUnsavedChanges(
    changed && !saving ? "Your note has unsaved changes." : null,
    onUnsavedChange,
  );

  function cancel() {
    setDraft(null);
    setStatus("idle");
  }

  async function save() {
    if (saving || !changed) return;
    setStatus("saving");
    try {
      const response = await api<{ userNote: string | null }>(
        `/api/v1/captures/${captureId}/user-note`,
        { method: "PATCH", body: JSON.stringify({ userNote: draft }) },
      );
      onSaved(response.userNote);
      setDraft(null);
      setStatus("saved");
    } catch {
      setStatus("failed");
    }
  }

  return (
    <form
      className="nv-user-note"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          draft !== null &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          if (!saving) cancel();
        }
      }}
    >
      <textarea
        aria-labelledby="tab-my-notes"
        aria-describedby="my-notes-limit my-notes-help"
        placeholder="What do you want to remember about this post?"
        rows={7}
        maxLength={2000}
        value={value}
        readOnly={saving}
        onChange={(event) => {
          setDraft(event.target.value);
          setStatus("idle");
        }}
      />
      {status === "failed" && (
        <p className="note-dialog-error" role="alert">
          Couldn’t save your note. Try again.
        </p>
      )}
      <div className="nv-user-note-actions">
        <span id="my-notes-limit">{value.length} / 2,000</span>
        <span role="status">
          {status === "saved" && (userNote ? "Saved" : "Cleared")}
        </span>
        <ActionButton
          variant="ghost"
          onClick={cancel}
          disabled={saving || draft === null}
        >
          Cancel
        </ActionButton>
        <ActionButton
          variant="primary"
          type="submit"
          disabled={saving || !changed}
        >
          {saving
            ? "Saving…"
            : userNote && !value.trim()
              ? "Clear note"
              : "Save"}
        </ActionButton>
      </div>
      <p id="my-notes-help" className="nv-user-note-help">
        Notes stay out of summaries. Ask and connected assistants can read them
        on request.
      </p>
    </form>
  );
}
