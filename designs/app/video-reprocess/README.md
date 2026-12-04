# Reprocess video mock-up

Static, offline, clickable prototype for reprocessing a completed video capture. The scope and acceptance criteria are in [spec.md](spec.md). All content is a synthetic demo of print accessories; nothing calls a server.

Serve this directory on its own (any static server) and open `index.html`. All assets are local: Inter (`assets/fonts`, OFL), Lucide icon paths inlined in `assets/proto.js` (ISC, `assets/LUCIDE-LICENSE.txt`) and a synthetic poster (`assets/poster.svg`). The modal styles are a condensed port of `web/note-viewer.css` and `web/design-tokens.css`.

In Paseo, start **Reprocess design**. Or run `node scripts/reprocess-design-preview.mjs` and open `http://127.0.0.1:4186`. This serves only the synthetic design directory.

## Verification

Chromium verification passed at 1280×800 and 390×844: all 11 review states fit horizontally; confirmation and unavailable dialogs fit both viewports; Cancel/Escape restores focus; the simulated run survives closing and reopening the note; success opens 18 retained / 96 sampled frames; retry logs distinguish run 2 from run 1. No browser errors. Screenshots are saved locally under `artifacts/video-reprocess/`. Safari and Firefox were not checked.

## Review states

The dark strip at the top is the design-review selector and is not product UI. Pick a state there, or load `index.html?state=<id>`:

| id | Shows |
|---|---|
| `entry` | Capture modal with `Reprocess video` |
| `legacy-frames` | Frames tab, `Frame history not recorded` with the action |
| `confirm` | Confirmation dialog |
| `queued`, `selecting`, `reviewing`, `updating` | Progress phases (`reviewing` opens the log) |
| `success` | Updated note with `View frames` |
| `failure` | Previous note kept, `Try again` |
| `no-video` | Saved video missing |
| `no-ai` | AI setup missing |

## Interaction script

1. From `entry`, click `Reprocess video`, then Cancel. Focus returns to the button.
2. Click it again and choose `Reprocess video`. The run advances through the four phases about every 2.6 s and ends in success. Expand `Show activity log` at any point.
3. Click `View frames` to see the gallery; Retained and All sampled can be toggled.
4. Select `failure`, then click `Try again`. Run 2 starts, and the log keeps a one-line summary of run 1.
5. Close the modal with Esc or ×. While a run is active, the Inbox row shows `Reprocessing…`. Click the row to reopen.

Useful selectors: `#review-state`, `#rp-trigger`, `[data-k="reprocess-frames"]`, `#rp-dialog[data-dialog="confirm|no-video|no-ai"]`, `[data-act="d-cancel"]`, `[data-act="d-start"]`, `#rp-panel[data-status="running|failed|success"]`, `.rp-steps [aria-current="step"]`, `.rp-log`, `[data-act="retry"]`, `[data-act="view-frames"]`, `#pane-frames`, and `body[data-state]`.

## Limitations

The review strip sits outside the modal's focus trap, so reach it with a pointer or the `?state=` URL. Video playback, Copy, Move, Ask and the frame viewer show a prototype toast because they are unchanged. Times and counts are illustrative.
