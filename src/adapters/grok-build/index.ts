import type {
  DecodedEvent,
  DecodedSession,
  SourceAdapter,
} from "../../internal.js";
import type { Diagnostic } from "../../types.js";
import {
  blocksText,
  isObject,
  jsonString,
  parseJsonLines,
  parseTimestamp,
} from "../shared.js";

const TRANSPORT_TYPES = new Set(["system"]);

/** Decode Grok Build `chat_history.jsonl`, or a `{chat_history, updates}` envelope. */
export const grokBuildAdapter: SourceAdapter = {
  source: "grok-build",

  decode(transcript: string): DecodedSession {
    const diagnostics: Diagnostic[] = [];
    const events: DecodedEvent[] = [];
    let model: string | undefined;
    const parts = splitTranscript(transcript);

    decodeChatHistory(parts.chat, events, diagnostics, (value) => {
      if (model === undefined) model = value;
    });

    const hasAssistantRole = events.some(
      (event) =>
        (event.type === "message" && event.role === "assistant") ||
        event.type === "tool_call",
    );
    if (!hasAssistantRole && parts.updates) {
      decodeUpdates(parts.updates, events, diagnostics, (value) => {
        if (model === undefined) model = value;
      });
    }

    return {
      events,
      context: {
        source: "grok-build",
        ...(model ? { model } : {}),
      },
      diagnostics,
    };
  },
};

function splitTranscript(transcript: string): { chat: string; updates?: string } {
  const trimmed = transcript.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isObject(parsed) && typeof parsed.chat_history === "string") {
        return {
          chat: parsed.chat_history,
          ...(typeof parsed.updates === "string" ? { updates: parsed.updates } : {}),
        };
      }
    } catch {
      // Native chat_history.jsonl is multi-value JSONL, not one JSON document.
    }
  }
  return { chat: transcript };
}

function decodeChatHistory(
  transcript: string,
  events: DecodedEvent[],
  diagnostics: Diagnostic[],
  noteModel: (model: string) => void,
): void {
  for (const { value: row, line, byteOffset } of parseJsonLines(
    transcript,
    diagnostics,
  )) {
    const recordType = row.type;
    if (typeof recordType === "string" && TRANSPORT_TYPES.has(recordType)) {
      continue;
    }

    let componentIndex = 0;
    const emit = (event: DecodedEvent): void => {
      events.push({
        ...event,
        sourceOffset: byteOffset,
        sourceAnchorKind: "byte",
        sourceSequence: line - 1,
        componentIndex: componentIndex++,
        inputLine: line,
      });
    };

    if (recordType === "user") {
      if (typeof row.synthetic_reason === "string" && row.synthetic_reason) {
        diagnostics.push({
          code: "injected_context_dropped",
          message: `Dropped Grok Build injected user content on line ${line}.`,
          inputLine: line,
        });
        continue;
      }
      emit({
        type: "message",
        role: "user",
        content: blocksText(row.content),
      });
      continue;
    }

    if (recordType === "reasoning") {
      const content = blocksText(row.summary);
      if (!content) continue;
      emit({
        type: "reasoning",
        content,
        ...(typeof row.id === "string" && row.id
          ? { sourceRecordId: row.id }
          : {}),
      });
      continue;
    }

    if (recordType === "assistant") {
      const rowModel = nonemptyString(row.model_id);
      if (rowModel) noteModel(rowModel);
      const content = typeof row.content === "string" ? row.content : "";
      if (content) {
        emit({
          type: "message",
          role: "assistant",
          content,
          ...(rowModel ? { model: rowModel } : {}),
        });
      }
      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      for (const call of toolCalls) {
        if (!isObject(call)) continue;
        emit({
          type: "tool_call",
          args: toolArgs(call.arguments),
          ...(typeof call.id === "string" && call.id ? { id: call.id } : {}),
          ...(typeof call.name === "string" && call.name
            ? { name: call.name }
            : {}),
          ...(rowModel ? { model: rowModel } : {}),
        });
      }
      continue;
    }

    if (recordType === "tool_result") {
      emit({
        type: "tool_result",
        content: toolResultContent(row.content, row.images),
        ...(typeof row.tool_call_id === "string" && row.tool_call_id
          ? { callId: row.tool_call_id }
          : {}),
      });
      continue;
    }

    if (recordType === "backend_tool_call") {
      const kind = isObject(row.kind) ? row.kind : {};
      const id = nonemptyString(kind.call_id) ?? nonemptyString(kind.id);
      const name = nonemptyString(kind.name) ?? nonemptyString(kind.tool_type);
      const args =
        kind.input !== undefined ? toolArgs(kind.input) : jsonString(kind.action);
      emit({
        type: "tool_call",
        args,
        ...(id ? { id } : {}),
        ...(name ? { name } : {}),
      });
      continue;
    }

    diagnostics.push({
      code: "noise_record_dropped",
      message: `Skipped unsupported Grok Build row on line ${line}.`,
      inputLine: line,
    });
  }
}

function decodeUpdates(
  transcript: string,
  events: DecodedEvent[],
  diagnostics: Diagnostic[],
  noteModel: (model: string) => void,
): void {
  let ordinal = 0;
  let producedAssistant = false;
  let pending:
    | { kind: "thought" | "message"; text: string; timestamp?: Date }
    | undefined;
  const lastAgentResult: { text: string; timestamp?: Date }[] = [];

  const emit = (event: DecodedEvent): void => {
    events.push({
      ...event,
      sourceOffset: ordinal,
      sourceAnchorKind: "ordinal",
      sourceSequence: ordinal,
      componentIndex: 0,
    });
    ordinal += 1;
    if (
      (event.type === "message" && event.role === "assistant") ||
      event.type === "tool_call"
    ) {
      producedAssistant = true;
    }
  };

  const flushPending = (): void => {
    if (!pending || !pending.text.trim()) {
      pending = undefined;
      return;
    }
    if (pending.kind === "thought") {
      emit({
        type: "reasoning",
        content: pending.text,
        ...(pending.timestamp ? { timestamp: pending.timestamp } : {}),
      });
    } else {
      emit({
        type: "message",
        role: "assistant",
        content: pending.text,
        ...(pending.timestamp ? { timestamp: pending.timestamp } : {}),
      });
    }
    pending = undefined;
  };

  const appendChunk = (
    kind: "thought" | "message",
    text: string,
    timestamp?: Date,
  ): void => {
    if (!text) return;
    if (pending && pending.kind === kind) {
      pending.text += text;
      return;
    }
    flushPending();
    pending = { kind, text, ...(timestamp ? { timestamp } : {}) };
  };

  for (const { value: row, line } of parseJsonLines(transcript, diagnostics)) {
    const params = isObject(row.params) ? row.params : {};
    const update = isObject(params.update) ? params.update : undefined;
    if (!update) {
      diagnostics.push({
        code: "noise_record_dropped",
        message: `Skipped unsupported Grok Build update on line ${line}.`,
        inputLine: line,
      });
      continue;
    }
    const kind = update.sessionUpdate;
    const timestamp = parseTimestamp(row.timestamp);
    const meta = isObject(update._meta) ? update._meta : {};
    const rowModel = nonemptyString(meta.modelId) ?? nonemptyString(update.model);
    if (rowModel) noteModel(rowModel);

    if (kind === "agent_thought_chunk") {
      appendChunk("thought", chunkText(update.content), timestamp);
      continue;
    }
    if (kind === "agent_message_chunk") {
      appendChunk("message", chunkText(update.content), timestamp);
      continue;
    }

    flushPending();

    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = nonemptyString(update.toolCallId);
      if (kind === "tool_call") {
        emit({
          type: "tool_call",
          args: toolArgs(update.rawInput ?? {}),
          ...(id ? { id } : {}),
          name: toolName(update),
          ...(timestamp ? { timestamp } : {}),
        });
      }
      if (update.rawOutput !== undefined) {
        emit({
          type: "tool_result",
          content: rawOutputText(update.rawOutput),
          ...(id ? { callId: id } : {}),
          ...(update.status === "failed" ? { ok: false } : {}),
          ...(update.status === "completed" ? { ok: true } : {}),
          ...(timestamp ? { timestamp } : {}),
        });
      }
      continue;
    }

    if (kind === "subagent_finished") {
      const output = nonemptyString(update.output);
      if (output) {
        emit({
          type: "message",
          role: "assistant",
          content: output,
          ...(timestamp ? { timestamp } : {}),
        });
      }
      continue;
    }

    if (kind === "turn_completed") {
      const result = nonemptyString(update.agent_result);
      if (result) lastAgentResult.push({ text: result, ...(timestamp ? { timestamp } : {}) });
      continue;
    }
  }

  flushPending();
  if (!producedAssistant) {
    for (const result of lastAgentResult) {
      emit({
        type: "message",
        role: "assistant",
        content: result.text,
        ...(result.timestamp ? { timestamp: result.timestamp } : {}),
      });
    }
  }
}

function chunkText(content: unknown): string {
  if (isObject(content) && typeof content.text === "string") return content.text;
  return blocksText(content);
}

function toolName(update: Record<string, unknown>): string {
  const meta = isObject(update._meta) ? update._meta : {};
  return (
    nonemptyString(meta["x.ai/tool"]) ??
    nonemptyString(update.kind) ??
    nonemptyString(update.title) ??
    "tool"
  );
}

function rawOutputText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!isObject(raw)) return jsonString(raw);
  for (const key of [
    "output",
    "FileContent",
    "stdout",
    "text",
    "Content",
    "message",
    "error",
  ]) {
    const value = raw[key];
    if (typeof value === "string" && value) return value;
  }
  return jsonString(raw);
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function toolArgs(value: unknown): string {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (isObject(parsed)) return jsonString(parsed);
    } catch {
      // Keep the raw string for the shared core to reshape.
    }
    return value;
  }
  return jsonString(value);
}

function toolResultContent(content: unknown, images: unknown): string {
  const text = typeof content === "string" ? content : blocksText(content);
  if (!Array.isArray(images) || images.length === 0) return text;
  const markers = images
    .filter((image) => isObject(image) && image.type === "image")
    .map(() => "[image]");
  if (markers.length === 0) return text;
  return text ? `${text}\n${markers.join("\n")}` : markers.join("\n");
}
