import { createLabels } from "../model/labels.ts";
import { messageRef } from "../model/messages.ts";
import type { BoardLabels, JsonValue } from "../model/types.ts";

const labelApi = createLabels();

function isRecord(value: unknown): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLabelMap(value: JsonValue): value is BoardLabels {
  if (!isRecord(value)) return false;
  for (const carried of Object.values(value)) {
    if (typeof carried !== "string") return false;
  }
  return true;
}

/**
 * A stored journal payload as clients see it, keyed as the protocol carries it:
 * ids as refs, claim tokens stripped, backend label namespaces folded away, and
 * deleted-message fields redacted when `redacted` is true.
 */
export function toViewPayload(
  payload: JsonValue,
  redacted = false,
): Record<string, JsonValue> {
  if (!isRecord(payload)) return {};
  const view: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "token") continue; // a claim's token never reaches a view
    if (redacted) {
      if (key === "text" || key === "emoji" || key === "actor") {
        view[key] = "";
        continue;
      }
      if (key === "labels") {
        view[key] = {};
        continue;
      }
      if (key === "result" || key === "reason" || key === "kind") {
        view[key] = null;
        continue;
      }
    }
    if (key === "id" || key === "re" || key === "replyTo") {
      view[key] = typeof value === "number" ? messageRef(value) : value;
    } else if (key === "thread" && typeof value === "number") {
      view[key] = messageRef(value);
    } else if (key === "needs" && Array.isArray(value)) {
      view[key] = value.map((need) =>
        typeof need === "number" ? messageRef(need) : need,
      );
    } else if (key === "labels" && isLabelMap(value)) {
      view[key] = labelApi.fromStoredLabels(value);
    } else {
      view[key] = value;
    }
  }
  return view;
}
