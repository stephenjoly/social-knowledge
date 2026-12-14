# A separate My Notes tab and personal recall

Status: implemented and verified locally for staging review
Owner: Codex
Started: 2026-12-13

## Context

“I'd buy this for my parents” explains why someone saved a reel. It belongs
to the person who saved it. Before this change the capture analyzer received
that text on first processing and reanalysis. MCP could find a matching reel
but could not read the note that matched.

## Scope

- **Capture viewer** keeps Note as the default. Every capture has a separate
  **My Notes** tab with a free-text area ready to type in, blank or prefilled
  from save time. Save, Cancel, clear, draft protection, retry and the current
  2,000-character limit work on desktop and phone. Comments stay in Details.
- **Capture analysis** excludes personal notes from the input for titles,
  summaries, opinions, recommendations and classification, including reanalysis.
- **Ask** can look up the owner's notes for questions about personal intent.
  Attribute intent to the owner's words and link the relevant captures.
  A creator's statement or a platform comment cannot establish the user's intent.
- **MCP** lets authorized, read-only clients search just the owner's notes
  and explicitly request the text of one capture's note. Ordinary results
  omit the text. Keep Inbox and connected-app matching for existing notes.
- Exclude changes to other API response fields, bulk edits, retroactive
  summary rewrites, Markdown regeneration and new export behavior.

## Acceptance criteria

- Save a reel with a note and one without. Open each My Notes tab, edit,
  cancel, save, reopen and clear. Switching between tabs keeps an unsaved draft.
- Given two notes about buying gifts for parents and a third reel mentioning
  parents only in the post, “What did I say I wanted to buy for my parents?”
  finds the first two. Edits and clears change what can be recalled immediately.
- A personal note never enters either capture analysis prompt. MCP omits
  note text by default. Another account cannot search, read or edit it.

## Approach and progress

Reuse the linked job, existing owner-checked endpoints and note search index.
No schema changes. Extend the current viewer and draft PR.

- [x] Separate the tab and exclude notes from capture analysis.
- [x] Verify Ask recall and MCP access with synthetic data.
- [x] Check desktop and phone and update guides.

## Decisions

Stephen requested a separate free-text tab and recall independent of analysis.
On 2026-12-13 Stephen approved existing authorized MCP clients reading the
text of an individual note on explicit request.

## Verification and recovery

`npm run check` passed with 805 application and seven supervisor tests.
All 18 Chromium and 16 non-clipboard WebKit viewer checks passed. The Ask
test uses a simulated model and real SQLite retrieval for the gift question.
The [draft PR](https://github.com/stephenjoly/social-knowledge/pull/121)
tracks CI and live preview checks. Revert the feature changes to restore the
previous viewer and tool contracts while preserving `jobs.user_note`.
