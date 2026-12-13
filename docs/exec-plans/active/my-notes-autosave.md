# Autosave My Notes

Status: approved and in progress
Owner: Codex
Started: 2026-12-13

## Context

Stephen wants **My Notes** to work like a notepad. On 2026-12-13 he
approved replacing the editor's Save, Cancel and Clear note controls
with automatic saving, Undo and Retry.

## Scope

In the desktop and phone capture viewer, save after 700 ms without edits.
Save pending changes immediately when closing or moving to another capture.
Keep the 2,000-character limit, existing access checks, search behavior and
separation from platform comments and generated analysis. No schema,
export, connected-app or model changes.

## Acceptance criteria

- Type in an empty or prefilled note without pressing Save. Show Saving…
  during a write and Saved on success. Reopening shows the latest text.
- Typing through a slow save keeps the latest input. Leaving before the
  debounce ends flushes the edit to the correct capture.
- Deleting the text clears the note and offers Undo. Undo restores the text
  and its search matches. Failed requests preserve the draft and offer Retry.

## Approach and progress

- [ ] Serialize writes per editor using the existing owner-only PATCH route.
- [ ] Protect navigation and verify failures, clear, Undo and indexing.
- [ ] Update the guides and verify the viewer at desktop and phone widths.

## Decisions

Keep drafts in memory in the keyed capture editor. A failed save leaves
the draft open for recovery. Reuse the viewer's discard warning for
explicitly leaving a failed edit.

## Verification and recovery

Run focused tests, the browser viewer suite, `npm run check` and a
synthetic preview walkthrough. Reverting the editor change restores
manual saving and leaves saved notes intact.
