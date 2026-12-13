import { Pencil, Plus } from "lucide-react";
import { useRef, useState } from "react";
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
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const changed = draft !== null && draft.trim() !== (userNote ?? "");
  useUnsavedChanges(
    changed && !saving ? "Your note has unsaved changes." : null,
    onUnsavedChange,
  );

  function finish() {
    setDraft(null);
    setFailed(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }

  async function save() {
    if (saving || !changed) return;
    setSaving(true);
    setFailed(false);
    try {
      const saved = await api<{ userNote: string | null }>(
        `/api/v1/captures/${captureId}/user-note`,
        { method: "PATCH", body: JSON.stringify({ userNote: draft }) },
      );
      onSaved(saved.userNote);
      finish();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="nv-sec nv-user-note" aria-labelledby="my-notes-heading">
      <div className="nv-user-note-heading">
        <h2 id="my-notes-heading">My Notes</h2>
        {draft === null && (
          <ActionButton
            ref={trigger}
            variant="ghost"
            icon={userNote ? Pencil : Plus}
            onClick={() => setDraft(userNote ?? "")}
          >
            {userNote ? "Edit note" : "Add note"}
          </ActionButton>
        )}
      </div>
      {draft === null ? (
        userNote && <p className="note-preserve">{userNote}</p>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!saving) finish();
            }
          }}
        >
          <textarea
            aria-labelledby="my-notes-heading"
            aria-describedby="my-notes-limit"
            autoFocus
            rows={4}
            maxLength={2000}
            value={draft}
            readOnly={saving}
            onChange={(event) => setDraft(event.target.value)}
          />
          {failed && (
            <p className="note-dialog-error" role="alert">
              Couldn’t save your note. Try again.
            </p>
          )}
          <div className="nv-user-note-actions">
            <span id="my-notes-limit">{draft.length} / 2,000</span>
            <ActionButton variant="ghost" onClick={finish} disabled={saving}>
              Cancel
            </ActionButton>
            <ActionButton
              variant="primary"
              type="submit"
              disabled={saving || !changed}
            >
              {saving ? "Saving…" : userNote && !draft.trim() ? "Clear note" : "Save"}
            </ActionButton>
          </div>
        </form>
      )}
    </section>
  );
}
