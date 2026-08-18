# grok-build

Grok Build stores one session per directory under
`~/.grok/sessions/<escaped-cwd>/<sessionId>/`. Pass the complete
`chat_history.jsonl` file contents as the `transcript` to
`normalizeTranscript({ source: "grok-build", transcript })`.

The adapter does not read `events.jsonl`, `summary.json`, or other sidecar
files. Those are harness telemetry and listing/assembly remain caller work.

## Decoding

- `user` rows use a content-block array (`text`, `image`). Image blocks become
  `[image]`.
- `user` rows with `synthetic_reason` (project instructions, system reminders,
  compaction meta, and similar injected context) are dropped with
  `injected_context_dropped`.
- `reasoning` rows keep plaintext `summary` blocks. Encrypted reasoning blobs
  are not emitted.
- `assistant` rows emit prose when `content` is nonempty, then each
  `{id, name, arguments}` tool call. `arguments` is a JSON-object string in
  native files; valid objects are re-serialized, and the shared core reshapes
  anything else.
- `tool_result` rows link to the matching call by `tool_call_id`. Optional
  `images` append `[image]` markers. The source does not expose a structured
  success/failure flag, so `ok` is omitted.
- `backend_tool_call` rows (for example `web_search` / `x_search`) become
  tool-call records using `kind.call_id` or `kind.id` and `kind.name` or
  `kind.tool_type`.
- `system` rows are the session system prompt and are dropped as transport.
- Unsupported row types produce `noise_record_dropped`.

`chat_history.jsonl` has no per-row timestamps and no working-directory field.
The shared core synthesizes timestamps. `model_id` from the first assistant
row is recorded on session metadata when present.

## Listing

`listTrajectories({ source: "grok-build" })` scans
`~/.grok/sessions/*/*/chat_history.jsonl` and skips empty files. The listing
id is the session directory name. Listing is separate from normalization; the
adapter itself never reads the filesystem.
