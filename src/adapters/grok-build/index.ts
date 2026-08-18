import type {
  DecodedEvent,
  DecodedSession,
  SourceAdapter,
} from "../../internal.js";
import type { Diagnostic } from "../../types.js";
import { blocksText, isObject, jsonString, parseJsonLines } from "../shared.js";

const TRANSPORT_TYPES = new Set(["system"]);

/** Decode Grok Build's native `chat_history.jsonl` session file. */
export const grokBuildAdapter: SourceAdapter = {
  source: "grok-build",

  decode(transcript: string): DecodedSession {
    const diagnostics: Diagnostic[] = [];
    const events: DecodedEvent[] = [];
    let model: string | undefined;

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
        if (model === undefined && rowModel) model = rowModel;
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
        const id =
          nonemptyString(kind.call_id) ?? nonemptyString(kind.id);
        const name =
          nonemptyString(kind.name) ?? nonemptyString(kind.tool_type);
        const args =
          kind.input !== undefined
            ? toolArgs(kind.input)
            : jsonString(kind.action);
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
