import type { MessageRecord } from "../persistence/backend.ts";

export const INPUT_EXECUTION_UNCERTAINTY =
  "User records marked executionEvidence=unconfirmed have queued, received, taken, or unknown delivery evidence. "
  + "Preserve that uncertainty in the continuation summary/context: do not claim the request was executed or completed, "
  + "and do not automatically replay it. An unrelated assistant reply is not proof of its execution. "
  + "Legacy user records without input identity retain their existing interpretation.";

/** Prompt-only annotation: never mutate canonical records or infer a delivery milestone. */
export function inputExecutionEvidence(message: MessageRecord): { executionEvidence?: "unconfirmed" } {
  if (message.role === "user" && message.inputMessageId
    && ["queued", "received", "taken", "unknown"].includes(message.deliveryStatus ?? "unknown")) {
    return { executionEvidence: "unconfirmed" };
  }
  return {};
}
