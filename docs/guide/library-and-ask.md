# Library and Ask

Save a supported Facebook or Instagram video from the Share Sheet or your browser. Social Knowledge keeps the media and source, extracts transcripts and takeaways, and makes your archive searchable—so you can find the recommendation, revisit the explanation, or ask a follow-up later.

*The screenshots below are October 2026 synthetic examples showing an older app interface. Navigation and controls have since changed. The Ask response is a seeded sample, not a live model result.*

## Find the clip you meant to come back to

Search your Inbox and narrow it by platform, category, or topic. Switch between rows and tiles while keeping your filters.

![Social Knowledge Inbox showing searchable saved clips with titles, creators, and category filters, populated with synthetic demo content.](../screenshots/inbox-framed.png)

## Keep the useful parts and the original source

Open a capture to review its takeaways, recommendations, and transcript alongside the saved media. Creator attribution and the original source link stay with the note, so you can check the context.

For video captures, open **Frames** to browse the saved samples. **Retained** shows the frames kept after similarity filtering; **All sampled** also shows skipped frames in gray with their reason. Timestamps include half seconds, and **Summary frame** marks an image selected to represent an item in the note. Open any card for a larger preview, then choose **Play from here** to watch that moment in the archived video. Arrow keys move between frames; Escape closes the larger preview.

Sampling does not save every encoded video frame. The tab reports the interval and how many retained frames visual analysis actually reviewed; longer videos may use an overview. Large galleries load in pages. Older captures may have no saved frame history and are not automatically reanalyzed.

### Add or edit My Notes

Open a capture from Inbox, Knowledge base or an Ask source. Choose the
**My Notes** tab. Every capture has a text box here, even if you left it
blank when saving the post. Any note you entered at save time appears here.
Type up to 2,000 characters. Your note saves automatically after a short
pause or as soon as you close the viewer or switch captures. **Saved**
confirms that the change went through.

Delete all the text to clear a note. Choose **Undo** in the same editor to
restore it. If a save fails, your text stays in the editor. Choose **Retry**
to save it again.

For example, write “I'd buy this for my parents” on a reel. Search Inbox for
“parents” or ask “What did I say I wanted to buy for my parents?” Ask can
search your notes, send matching text to your selected model and cite the
relevant reels. [Connected assistants](./api-and-mcp.md#my-notes) can request
the text of a specific note.

The **Note** tab shows the generated summary. Capture analysis excludes
personal notes, even when you reprocess a video. Platform comments remain
in **Details**. Editing a note leaves earlier summaries and previously
published Markdown unchanged.

### Reprocess a saved video

Choose **Reprocess video** beside the capture title, or from the Frames tab when frame history was not recorded. Confirm to analyze the archived video using your current AI settings. Normal provider usage applies. Reprocessing regenerates the title, generated note and frame gallery; it reuses the transcript and preserves your original media, source link, saved user note and manual filing. Automatic classification may change.

You can keep reading or close the capture while it runs. Progress appears in the capture, Activity and the processing indicator. The activity log distinguishes each reprocess run from individual processing steps. On success, **View frames** opens the updated gallery. If analysis fails, the prior capture remains available and **Try again** starts a new run. Publication interrupted after writing begins is recovered from its saved journal without repeating analysis.

If the saved video is missing, reprocessing cannot proceed and does not download it again automatically. Configure the selected analysis provider and an OpenAI connection for visual review in **Settings → AI & models**, even when another provider writes your summary. Temporary publication failures retry from the saved update while other work continues; a **Recovery needs attention** message means an administrator must inspect a legacy repair lock. Reprocessing is for one completed video at a time; **Retry** on a failed capture job remains a separate action.

![Capture detail showing a synthetic saved clip with its source, extracted takeaways, recommendations, and transcript controls.](../screenshots/capture-detail-framed.png)

## Ask your archive, then follow the sources

Ask questions about what you have saved and continue the conversation. Cited answers link back to the saved notes so you can inspect the evidence. Open **Sources** to review the captures cited by an answer. **Open note** opens the saved capture in a modal; the creator/source link opens the original post separately.

![Ask conversation showing a seeded sample answer based on synthetic captures, with citations and source cards linking to saved notes.](../screenshots/ask-framed.png)

## Navigate your library

The dashboard uses a desktop sidebar and mobile bottom navigation. Inbox has tile and table views, archive-wide sorting, and filters for search, platform, category, and topic. Capture opens a dialog on desktop or a mobile overlay; Activity separates failures, active processing, and completed jobs. Settings opens as a modal over the current page, with sections for AI & models, Connections, API keys, Data & export, and My account; administrators also see People & access. The app remembers the Inbox view on the current device.

Capture failures are stored as a stable category, friendly recovery guidance, and a separate bounded technical diagnostic. Activity keeps the diagnostic collapsed by default so normal users see what happened and what to do rather than raw downloader output.

## Manage chats and models

Start a new chat or reopen a conversation from the chat list. The chat title menu lets you rename, pin or unpin, export as Markdown, or delete a conversation. Deletion asks for confirmation.

Use the model picker to choose a connected provider, model and supported thinking level for a chat. You can also save that choice as the default for new chats. Ask resolves an available per-chat choice first, then the Ask AI default, then the Analysis task selection. Settings → AI & models manages provider connections and these defaults.

## Follow-up questions and context

Ask AI stores each user and assistant turn with its role and uses a dedicated turn planner to resolve follow-ups. Formatting-only follow-ups reuse the prior answer's cited captures, while new subjects run archive search. When the conversation approaches `ASK_CONTEXT_BUDGET_TOKENS` (default `24000`), older turns are replaced in the model request by a persisted, untrusted checkpoint; the original transcript remains intact in SQLite. If the summarizer is temporarily unavailable, a bounded local checkpoint excerpt keeps the turn usable and is marked in retrieval diagnostics. Tune `ASK_COMPACTION_THRESHOLD` (default `0.7`) to compact earlier or later.

For provider tasks and translation preferences, see [Settings and AI](./settings.md). To take your archive elsewhere, see [portable backups](./self-hosting.md#portable-library-backups).
