# Settings and AI

## Provider connections and task selections

Open the Settings modal, choose **AI & models**, connect keys, then assign tasks and save changes. Connecting a provider does not automatically assign it to a task. Transcription, Analysis and Ask AI default are separate. Ask uses an available per-chat choice first, then the Ask AI default, then Analysis. Supported thinking levels depend on the selected model. Queued captures retain their saved task selections.

Transcription and analysis are separate account-scoped selections. Provider definitions and routing live in `src/ai-providers.ts`. OpenAI supplies transcription and can also supply analysis; Cerebras supplies analysis only. The curated OpenAI analysis/Ask catalog includes GPT-6 Luna, GPT-6.1 Sol and GPT-6 Astra. GPT-5 family models are retired from current choices: saved provider settings, task selections and per-chat choices migrate to GPT-6 Luna, with Minimal effort mapped to Low. Existing answer provenance and queued-job snapshots remain unchanged. The three curated OpenAI models and Cerebras Qwen 3.8 27B offer Low, Medium and High thinking levels in the app, plus provider Default when no effort is set. `OPENAI_TRANSCRIPTION_MODEL`, `OPENAI_ANALYSIS_MODEL`, and `CEREBRAS_ANALYSIS_MODEL` add deployment-configured choices; credentials remain encrypted per user. The application does not require or fall back to a deployment-wide `OPENAI_API_KEY`.

Use **Test connection** after saving to explicitly test transcription, structured analysis, or streaming Ask. Transcription requires a short audio file you choose; analysis and Ask use synthetic text. These checks can incur provider usage, create no captures or conversations, and do not certify social downloads or the full capture pipeline.

Operators must preserve the [credential encryption keys](./self-hosting.md#credential-encryption) across restarts and backups.

## Usage & storage

Open **Settings → Usage & storage** to see estimated AI spend in US dollars for the current month in your time zone. The three rows show recording time submitted for capture transcription, analysis runs, and completed Ask AI replies. Spend includes recorded provider calls for those tasks and connection tests. Tracking starts when the feature is installed. Estimates use bundled public rates for supported models. If a provider supplies incomplete usage or the model has no bundled rate, the affected estimate is unavailable.

**Video storage** shows the current recorded size and count of your saved original videos. An original retained while analysis is pending or failed counts once, including after publication. Transcripts, audio extracts, thumbnails, and export files are outside this total.

## Languages

Language preferences live under Settings → Data & export. Changes apply to new captures; existing notes retain their language. Each user can select a default language and independently enable or disable translation of foreign-language captures. Both the original and translated transcript remain visible and searchable.

## Accounts and invitations

The first successful registration creates the archive administrator. Once claimed, new accounts are created only from an administrator-issued invitation in **Settings → People & access**. Invitations are single-use bearer links that expire after 24 hours; they can grant either member access or administrator access, and an administrator can revoke or regenerate them.

Treat an invitation link like a password: send it only through a trusted private channel, do not place it in tickets or chat transcripts, and revoke it if it may have been exposed. Administrators manage accounts and invitations, but every archive, provider credential, connection, export, and API key remains scoped to its owning account.

For connection revocation, see [MCP](./api-and-mcp.md#chatgpt-and-codex-via-mcp). For platform-cookie uploads, see [social connections](./self-hosting.md#social-connections). API key permissions and guided capture-only key setup are described in [Capture and Shortcuts](./capture.md#guided-shortcut-setup).
